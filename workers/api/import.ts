import { Hono } from "hono";
import type { EmailAddress } from "../../shared/api";
import { domainOf, isValidAddress, normalizeAddress } from "../../shared/address";
import { buildMime } from "../email/mime";
import { htmlToText } from "../email/parse";
import { tokensMatch } from "../lib/crypto";
import { HttpError } from "../lib/http";
import { getMailbox, type ImportInput } from "../mailbox/MailboxDO";
import { INLINE_HTML_LIMIT, messageKeys, TEXT_LIMIT } from "../mailbox/keys";
import { getRegistry } from "../registry/RegistryDO";

/**
 * One-off import endpoint for the agentic-inbox migration. It is mounted outside
 * `/api` so it does not depend on an Access token, and it checks a shared secret
 * instead. Cloudflare Access still protects the public hostname; the migration
 * Worker reaches this through a service binding, which bypasses Access.
 */

interface ImportedAttachment {
	filename?: string;
	mimeType?: string;
	disposition?: string;
	contentId?: string | null;
	/** Standard base64. */
	content: string;
}

interface ImportBody {
	mailboxId?: string;
	id?: string;
	threadId?: string | null;
	labels?: string[];
	sentAt?: number;
	receivedAt?: number;
	from?: EmailAddress;
	to?: EmailAddress[];
	cc?: EmailAddress[];
	bcc?: EmailAddress[];
	replyTo?: EmailAddress[];
	subject?: string;
	messageId?: string | null;
	inReplyTo?: string | null;
	references?: string[];
	text?: string | null;
	html?: string | null;
	attachments?: ImportedAttachment[];
}

const ALLOWED_LABELS = new Set(["INBOX", "SENT", "DRAFT", "SPAM", "TRASH", "STARRED", "IMPORTANT", "UNREAD"]);
const MAX_MESSAGE_BYTES = 30 * 1024 * 1024;

function cleanId(value: string | null | undefined): string | null {
	const id = (value ?? "").trim().replace(/^<|>$/g, "").split(/\s+/)[0];
	return id || null;
}

function addressList(list: EmailAddress[] | undefined): EmailAddress[] {
	return (list ?? [])
		.filter((a) => a && typeof a.address === "string" && a.address.includes("@"))
		.map((a) => ({ name: (a.name ?? "").slice(0, 200), address: normalizeAddress(a.address) }));
}

function decodeBase64(value: string): Uint8Array {
	const binary = atob(value);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

export const importApi = new Hono<{ Bindings: Env }>().basePath("/internal/import");

/**
 * The token can create mailboxes and write unauthenticated mail into any of them, so it must
 * be long and random (e.g. `openssl rand -hex 32`). A shorter one disables the endpoint.
 */
export const MIN_IMPORT_TOKEN_LENGTH = 32;

importApi.use("*", async (c, next) => {
	const expected = c.env.IMPORT_TOKEN ?? "";
	// Unset: the endpoint doesn't exist. Delete the secret once a migration is done.
	if (!expected) throw new HttpError(404, "Not found");
	if (expected.length < MIN_IMPORT_TOKEN_LENGTH) {
		console.error(`IMPORT_TOKEN is shorter than ${MIN_IMPORT_TOKEN_LENGTH} characters; the import endpoint is disabled`);
		throw new HttpError(404, "Not found");
	}
	const supplied = c.req.header("X-Import-Token") ?? "";
	if (!(await tokensMatch(supplied, expected))) throw new HttpError(403, "Forbidden");
	await next();
});

importApi.onError((err, c) => {
	if (err instanceof HttpError) return c.json({ error: err.message }, err.status);
	console.error(err);
	return c.json({ error: "Internal error" }, 500);
});

importApi.post("/mailbox", async (c) => {
	const body = await c.req.json<{ address?: string; displayName?: string }>();
	const address = (body.address ?? "").trim();
	if (!isValidAddress(address)) throw new HttpError(400, "Invalid email address");

	const registry = getRegistry(c.env);
	const domain = domainOf(address);
	const added = await registry.addDomain(domain);
	if (!added.ok && added.code !== "conflict") throw new HttpError(400, added.message);

	const existing = await registry.resolveAddress(address);
	if (existing) return c.json(existing);

	const created = await registry.createMailbox({
		address,
		displayName: (body.displayName ?? "").trim().slice(0, 100) || address.split("@")[0]!,
	});
	if (!created.ok) throw new HttpError(created.code === "conflict" ? 409 : 400, created.message);
	return c.json(created.value, 201);
});

importApi.post("/message", async (c) => {
	const declared = Number(c.req.header("content-length") ?? 0);
	if (declared > MAX_MESSAGE_BYTES) throw new HttpError(413, "Message is too large");

	const body = await c.req.json<ImportBody>();
	const mailboxId = (body.mailboxId ?? "").trim();
	const id = (body.id ?? "").trim();
	if (!mailboxId || !id || id.length > 100) throw new HttpError(400, "mailboxId and id are required");

	const registered = await getRegistry(c.env).getMailbox(mailboxId);
	if (!registered) throw new HttpError(404, "Mailbox not found");

	const mailbox = getMailbox(c.env, mailboxId);
	const existingThread = await mailbox.threadIdOf(id);
	if (existingThread) return c.json({ status: "duplicate", threadId: existingThread });

	const html = typeof body.html === "string" && body.html.length > 0 ? body.html : null;
	const text =
		typeof body.text === "string" && body.text.length > 0
			? body.text.slice(0, TEXT_LIMIT)
			: html
				? htmlToText(html).slice(0, TEXT_LIMIT)
				: null;

	const attachments = (body.attachments ?? []).map((attachment, index) => {
		const content = decodeBase64(attachment.content ?? "");
		const contentId = attachment.contentId?.replace(/^<|>$/g, "").trim() || null;
		return {
			filename: (attachment.filename ?? "").trim() || `attachment-${index + 1}`,
			mimeType: (attachment.mimeType ?? "").trim() || "application/octet-stream",
			disposition: attachment.disposition === "inline" ? ("inline" as const) : ("attachment" as const),
			contentId,
			content,
			size: content.byteLength,
		};
	});

	const sentAt = Number.isFinite(body.sentAt) && body.sentAt! > 0 ? body.sentAt! : Date.now();
	const receivedAt = Number.isFinite(body.receivedAt) && body.receivedAt! > 0 ? body.receivedAt! : sentAt;
	const from = addressList([body.from ?? { name: "", address: "" }])[0] ?? {
		name: "",
		address: registered.address,
	};

	const raw = buildMime({
		from,
		to: addressList(body.to),
		cc: addressList(body.cc),
		bcc: addressList(body.bcc),
		replyTo: addressList(body.replyTo),
		subject: (body.subject ?? "").slice(0, 998),
		date: sentAt,
		messageId: cleanId(body.messageId),
		inReplyTo: cleanId(body.inReplyTo),
		references: (body.references ?? []).map(cleanId).filter((x): x is string => !!x),
		text,
		html,
		attachments,
	});

	if (raw.byteLength > MAX_MESSAGE_BYTES) throw new HttpError(413, "Message is too large");

	const keys = messageKeys(mailboxId, id);
	const htmlInR2 = html !== null && html.length > INLINE_HTML_LIMIT;
	const stored = attachments.map((a) => ({ ...a, id: crypto.randomUUID() }));
	const uploaded = [keys.raw, ...(htmlInR2 ? [keys.html] : []), ...stored.map((a) => keys.attachment(a.id))];

	try {
		await Promise.all([
			c.env.BUCKET.put(keys.raw, raw, { httpMetadata: { contentType: "message/rfc822" } }),
			htmlInR2
				? c.env.BUCKET.put(keys.html, html, { httpMetadata: { contentType: "text/html; charset=utf-8" } })
				: null,
			...stored.map((a) =>
				c.env.BUCKET.put(keys.attachment(a.id), a.content, { httpMetadata: { contentType: a.mimeType } }),
			),
		]);

		const input: ImportInput = {
			id,
			messageId: cleanId(body.messageId),
			inReplyTo: cleanId(body.inReplyTo),
			references: (body.references ?? []).map(cleanId).filter((x): x is string => !!x),
			from,
			to: addressList(body.to),
			cc: addressList(body.cc),
			bcc: addressList(body.bcc),
			replyTo: addressList(body.replyTo),
			subject: (body.subject ?? "").slice(0, 998),
			sentAt,
			receivedAt,
			text,
			html: htmlInR2 ? null : html,
			htmlKey: htmlInR2 ? keys.html : null,
			rawKey: keys.raw,
			size: raw.byteLength,
			authResults: null,
			attachments: stored.map(({ content: _content, ...a }) => ({ ...a, r2Key: keys.attachment(a.id) })),
			labelIds: [...new Set((body.labels ?? []).filter((label) => ALLOWED_LABELS.has(label)))],
			threadId: body.threadId?.trim().slice(0, 200) || null,
		};

		const result = await mailbox.importMessage(input);
		if (result.status === "full") {
			await c.env.BUCKET.delete(uploaded).catch(() => {});
			throw new HttpError(503, "Mailbox is full");
		}
		return c.json(result);
	} catch (err) {
		await c.env.BUCKET.delete(uploaded).catch(() => {});
		throw err;
	}
});

importApi.get("/stats", async (c) => {
	const registry = getRegistry(c.env);
	const mailboxId = c.req.query("mailboxId");
	if (mailboxId) {
		const mailbox = await registry.getMailbox(mailboxId);
		if (!mailbox) throw new HttpError(404, "Mailbox not found");
		return c.json({ id: mailbox.id, address: mailbox.address, ...(await getMailbox(c.env, mailbox.id).usage()) });
	}
	const mailboxes = await registry.listMailboxes();
	const rows = [];
	for (const mailbox of mailboxes) {
		rows.push({
			id: mailbox.id,
			address: mailbox.address,
			...(await getMailbox(c.env, mailbox.id).usage()),
		});
	}
	return c.json(rows);
});
