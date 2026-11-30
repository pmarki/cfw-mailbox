import { domainOf, isValidAddress, normalizeAddress, normalizeDomain } from "../../shared/address";
import { INLINE_HTML_LIMIT, messageKeys, TEXT_LIMIT } from "../mailbox/keys";
import { getMailbox, type IngestInput } from "../mailbox/MailboxDO";
import { SystemLabel } from "../mailbox/schema";
import { notifyNewMail } from "../push/notify";
import { getRegistry } from "../registry/RegistryDO";
import { htmlToText, parseMessage, type ParsedMessage } from "./parse";
import { notifyReplyWebhook } from "./reply-webhook";
import { splitSubaddress } from "./subaddress";

export { INLINE_HTML_LIMIT, messageKeys };

/** Email Routing caps messages at 25 MiB; refuse anything bigger before reading it. */
export const MAX_INBOUND_BYTES = 25 * 1024 * 1024;
/** A Date header further in the future than this is treated as bogus. */
const MAX_CLOCK_SKEW_MS = 24 * 60 * 60 * 1000;

/**
 * Parses CATCH_ALL_MAILBOXES, e.g. "example.com=all@example.com, other.org=inbox@other.org":
 * per domain, the mailbox that receives mail for addresses that have no mailbox of their own.
 * Malformed entries are ignored.
 */
export function parseCatchAll(value: string | undefined): Map<string, string> {
	const map = new Map<string, string>();
	for (const entry of (value ?? "").split(",")) {
		const [domain, address] = entry.split("=").map((s) => s?.trim() ?? "");
		if (!domain || !address || !isValidAddress(address)) continue;
		map.set(normalizeDomain(domain), normalizeAddress(address));
	}
	return map;
}

/** The catch-all mailbox address for this recipient's domain, if any. */
export function catchAllFor(env: Pick<Env, "CATCH_ALL_MAILBOXES">, address: string): string | null {
	return parseCatchAll(env.CATCH_ALL_MAILBOXES).get(domainOf(address)) ?? null;
}

/** The parts of Email Routing's message object we use, so tests can pass a fake one. */
export type InboundMessage = Pick<ForwardableEmailMessage, "from" | "to" | "raw" | "rawSize" | "setReject">;


/**
 * Entry point for mail delivered by Cloudflare Email Routing: check the
 * recipient, parse, put blobs in R2, then file the message in the mailbox.
 * Throwing makes Email Routing report a temporary failure so the sender retries.
 */
export async function handleInbound(message: InboundMessage, env: Env, ctx?: Pick<ExecutionContext, "waitUntil">): Promise<void> {
	if (message.rawSize > MAX_INBOUND_BYTES) {
		message.setReject("Message too large");
		return;
	}

	const recipient = splitSubaddress(message.to);
	const registry = getRegistry(env);
	let mailboxEntry = await registry.resolveAddress(recipient.address);
	if (!mailboxEntry) {
		// No mailbox of its own: the domain's catch-all mailbox takes it, if one is configured.
		const catchAll = catchAllFor(env, recipient.address);
		if (catchAll) mailboxEntry = await registry.resolveAddress(catchAll);
	}
	if (!mailboxEntry) {
		message.setReject("Unknown recipient");
		return;
	}

	const raw = new Uint8Array(await new Response(message.raw).arrayBuffer());
	const receivedAt = Date.now();
	const parsed = await parseMessage(raw).catch((err) => {
		console.warn("Unparseable message, storing as raw only", err);
		return unparseable(message);
	});

	const mailbox = getMailbox(env, mailboxEntry.id);
	// A tagged reply also goes to the webhook. It may be a redelivery, so the receiver
	// should deduplicate by Message-ID.
	const handOff = async (fallbackId: string) => {
		if (!recipient.tag) return;
		const notified = notifyReplyWebhook(env, recipient.tag, parsed, fallbackId);
		if (ctx) ctx.waitUntil(notified);
		else await notified;
	};
	// Email Routing may redeliver; skip before uploading anything.
	if (parsed.messageId && (await mailbox.hasMessage(parsed.messageId))) {
		await handOff(parsed.messageId);
		return;
	}

	const id = crypto.randomUUID();
	const keys = messageKeys(mailboxEntry.id, id);
	const attachments = parsed.attachments.map((a) => ({ ...a, id: crypto.randomUUID() }));
	const htmlInR2 = parsed.html !== null && parsed.html.length > INLINE_HTML_LIMIT;
	const uploaded = [keys.raw, ...(htmlInR2 ? [keys.html] : []), ...attachments.map((a) => keys.attachment(a.id))];

	try {
		await Promise.all([
			env.BUCKET.put(keys.raw, raw, { httpMetadata: { contentType: "message/rfc822" } }),
			htmlInR2 ? env.BUCKET.put(keys.html, parsed.html!, { httpMetadata: { contentType: "text/html; charset=utf-8" } }) : null,
			...attachments.map((a) => env.BUCKET.put(keys.attachment(a.id), a.content, { httpMetadata: { contentType: a.mimeType } })),
		]);

		const input: IngestInput = {
			id,
			messageId: parsed.messageId,
			inReplyTo: parsed.inReplyTo,
			references: parsed.references,
			from: parsed.from.address ? parsed.from : { name: "", address: normalizeAddress(message.from) },
			to: parsed.to,
			cc: parsed.cc,
			bcc: parsed.bcc,
			replyTo: parsed.replyTo,
			subject: parsed.subject,
			sentAt: parsed.sentAt !== null && parsed.sentAt <= receivedAt + MAX_CLOCK_SKEW_MS ? parsed.sentAt : receivedAt,
			receivedAt,
			// HTML-only mail gets a derived text version, for search and the plain-text fallback.
			text: (parsed.text ?? (parsed.html ? htmlToText(parsed.html) : null))?.slice(0, TEXT_LIMIT) || null,
			html: htmlInR2 ? null : parsed.html,
			htmlKey: htmlInR2 ? keys.html : null,
			rawKey: keys.raw,
			size: raw.byteLength,
			authResults: parsed.authResults,
			attachments: attachments.map(({ content: _content, ...a }) => ({ ...a, r2Key: keys.attachment(a.id) })),
			labelIds: [SystemLabel.INBOX, SystemLabel.UNREAD],
		};

		const result = await mailbox.ingest(input);
		if (result.status === "full") {
			await env.BUCKET.delete(uploaded);
			// A permanent refusal, so the sender gets a bounce instead of silent loss.
			message.setReject("Mailbox is full");
			return;
		}
		if (result.status === "duplicate") {
			await env.BUCKET.delete(uploaded);
			await handOff(id);
			return;
		}
		await handOff(id);
		// The message is stored now: a vacation reply that fails (even at the RPC level) must not
		// reach the catch below, which would delete the stored message's files.
		await mailbox
			.autoReply({
				messageId: id,
				mailbox: { name: mailboxEntry.displayName, address: mailboxEntry.address },
				from: input.from,
				subject: parsed.subject,
				inReplyTo: parsed.inReplyTo,
				references: parsed.references,
				automated: parsed.automated,
			})
			.catch((err) => console.warn("Vacation reply failed", String(err)));
		if (result.notify) {
			const notified = notifyNewMail(env, mailboxEntry, {
				threadId: result.threadId,
				from: input.from,
				subject: parsed.subject,
				snippet: result.notify.snippet,
			});
			// Don't hold up delivery for push services; tests (no ctx) wait for it.
			if (ctx) ctx.waitUntil(notified);
			else await notified;
		}
	} catch (err) {
		await env.BUCKET.delete(uploaded).catch(() => {});
		throw err;
	}
}

/** What the fallback needs on top of InboundMessage. */
export type ForwardableInbound = InboundMessage & Pick<ForwardableEmailMessage, "forward">;

/**
 * handleInbound with a safety net: if the message can't be stored (an R2 or Durable Object
 * error), forward it to FALLBACK_FORWARD_TO so it isn't lost. Without a fallback address, or if
 * forwarding fails too, the error propagates as before.
 */
export async function handleInboundWithFallback(
	message: ForwardableInbound,
	env: Env,
	ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<void> {
	try {
		await handleInbound(message, env, ctx);
	} catch (err) {
		const backup = (env.FALLBACK_FORWARD_TO ?? "").trim();
		if (!backup) throw err;
		console.error("Storing inbound mail failed; forwarding to the fallback address", { to: message.to, err: String(err) });
		try {
			await message.forward(backup, new Headers({ "X-Cfw-Mailbox-Fallback": "store-failed" }));
		} catch (forwardErr) {
			console.error("Fallback forward failed too", String(forwardErr));
			throw err;
		}
	}
}

/** Fallback when MIME parsing fails: keep the message, readable via "Show original". */
function unparseable(message: InboundMessage): ParsedMessage {
	return {
		messageId: null,
		inReplyTo: null,
		references: [],
		from: { name: "", address: normalizeAddress(message.from) },
		to: [{ name: "", address: normalizeAddress(message.to) }],
		cc: [],
		bcc: [],
		replyTo: [],
		subject: "(message could not be displayed)",
		sentAt: null,
		text: "This message couldn't be read. Use “Show original” to see it as received.",
		html: null,
		attachments: [],
		authResults: null,
		autoSubmitted: null,
		automated: true,
	};
}
