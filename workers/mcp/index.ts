import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { EmailAddress, Mailbox, ThreadDetail, ThreadSummary } from "../../shared/api";
import { isValidAddress, normalizeAddress } from "../../shared/address";
import { adminEmails, authenticate, type Identity } from "../auth/access";
import { tokensMatch } from "../lib/crypto";
import { HttpError } from "../lib/http";
import { getMailbox } from "../mailbox/MailboxDO";
import { getRegistry } from "../registry/RegistryDO";
import { rateLimit } from "../api/common";

/**
 * The MCP endpoint at `/mcp`: read, search, draft and send mail from Claude
 * Code, Cursor and other Model Context Protocol clients.
 *
 * Authentication is either the regular Cloudflare Access identity (a browser
 * or a client that can present the Access JWT) or `Authorization: Bearer
 * $MCP_TOKEN` for command-line clients, which acts as `MCP_USER_EMAIL` (or
 * the first admin). Tool calls go through the same registry checks as the
 * HTTP API, so a read-only viewer cannot send or change anything.
 */

type ToolResult = { content: { type: "text"; text: string }[]; isError?: true };

const text = (value: unknown): ToolResult => ({
	content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
});

const failure = (message: string): ToolResult => ({
	content: [{ type: "text", text: JSON.stringify({ error: message }) }],
	isError: true,
});

/** Runs a tool body and turns thrown errors into MCP errors. */
async function run(fn: () => Promise<unknown>): Promise<ToolResult> {
	try {
		return text(await fn());
	} catch (err) {
		return failure(err instanceof Error ? err.message : String(err));
	}
}

function must<T>(result: { ok: true; value: T } | { ok: false; message: string }): T {
	if (!result.ok) throw new Error(result.message);
	return result.value;
}

const mailboxArg = z.string().min(1).describe("Mailbox ID or address, e.g. user@example.com");

/** A mailbox the caller may use, after checking access and (for writes) the role. */
async function access(env: Env, identity: Identity, mailboxIdOrAddress: string, write: boolean) {
	const registry = getRegistry(env);
	const mailbox: Mailbox | null =
		(await registry.getMailbox(mailboxIdOrAddress)) ?? (await registry.resolveAddress(mailboxIdOrAddress));
	if (!mailbox) throw new Error(`Mailbox "${mailboxIdOrAddress}" not found`);
	const role = await registry.roleFor(mailbox.id, identity.email, identity.isAdmin);
	if (!role) throw new Error(`You don't have access to ${mailbox.address}`);
	if (write && role === "viewer") throw new Error(`${mailbox.address} is read-only for you`);
	return { mailbox, stub: getMailbox(env, mailbox.id), role };
}

const addresses = (list: string[]): EmailAddress[] =>
	list.map((address) => {
		if (!isValidAddress(address)) throw new Error(`Invalid email address: ${address}`);
		return { name: "", address: normalizeAddress(address) };
	});

const iso = (ms: number) => new Date(ms).toISOString();

/** Folder names as people say them, mapped to the label IDs the mailbox uses. */
const FOLDER_IDS: Record<string, string> = {
	inbox: "INBOX",
	sent: "SENT",
	draft: "DRAFT",
	drafts: "DRAFT",
	spam: "SPAM",
	trash: "TRASH",
	bin: "TRASH",
	starred: "STARRED",
	important: "IMPORTANT",
	all: "ALL",
	snoozed: "SNOOZED",
	outbox: "OUTBOX",
	scheduled: "OUTBOX",
	muted: "MUTED",
};

async function labelIdFor(stub: ReturnType<typeof getMailbox>, label: string): Promise<string> {
	const known = FOLDER_IDS[label.trim().toLowerCase()];
	if (known) return known;
	const labels = await stub.listLabels();
	return labels.find((l) => l.id === label || l.name.toLowerCase() === label.trim().toLowerCase())?.id ?? label;
}

const people = (list: EmailAddress[]) => list.map((a) => (a.name ? `${a.name} <${a.address}>` : a.address));

function threadSummary(t: ThreadSummary) {
	return {
		id: t.id,
		subject: t.subject,
		from: people(t.participants),
		snippet: t.snippet,
		messages: t.messageCount,
		labels: t.labelIds,
		unread: t.unread,
		hasAttachments: t.hasAttachments,
		lastMessageAt: iso(t.lastMessageAt),
		snoozedUntil: t.snoozedUntil === null ? null : iso(t.snoozedUntil),
		scheduledFor: t.scheduledFor === null ? null : iso(t.scheduledFor),
	};
}

function threadDetail(detail: ThreadDetail, includeHtml: boolean) {
	return {
		thread: threadSummary(detail.thread),
		messages: detail.messages.map((m) => ({
			id: m.id,
			from: people([m.from])[0],
			to: people(m.to),
			cc: people(m.cc),
			subject: m.subject,
			date: iso(m.sentAt),
			labels: m.labelIds,
			text: m.text,
			html: includeHtml ? m.html : undefined,
			attachments: m.attachments.map((a) => ({ id: a.id, filename: a.filename, mimeType: a.mimeType, size: a.size })),
			spamSignals: m.spamSignals,
		})),
	};
}

/** Plain text to simple HTML, for tools that accept either. */
function textToHtml(value: string): string {
	const escape = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
	return value
		.split(/\n{2,}/)
		.map((p) => `<p>${escape(p).replace(/\n/g, "<br>")}</p>`)
		.join("");
}

function buildServer(env: Env, identity: Identity): McpServer {
	const server = new McpServer({ name: "cfw-mailbox", version: "1.0.0" });

	server.registerTool(
		"list_mailboxes",
		{
			description: "List the mailboxes this user can open, with their role (owner, member or viewer).",
			inputSchema: z.object({}),
		},
		async () =>
			run(async () => {
				const mailboxes = await getRegistry(env).mailboxesFor(identity.email, identity.isAdmin);
				return mailboxes.map((m) => ({ id: m.id, address: m.address, displayName: m.displayName, role: m.role }));
			}),
	);

	server.registerTool(
		"list_threads",
		{
			description: "List conversations in a folder or label, newest first. Use search_threads for anything more specific.",
			inputSchema: z.object({
				mailboxId: mailboxArg,
				label: z.string().default("INBOX").describe("INBOX, SENT, DRAFT, SPAM, TRASH, ALL, or a label name"),
				limit: z.number().int().min(1).max(50).default(20),
				cursor: z.string().optional().describe("nextCursor from the previous page"),
			}),
		},
		async ({ mailboxId, label, limit, cursor }) =>
			run(async () => {
				const { stub } = await access(env, identity, mailboxId, false);
				const page = await stub.listThreads({ labelId: await labelIdFor(stub, label), limit, cursor });
				return { threads: page.threads.map(threadSummary), nextCursor: page.nextCursor };
			}),
	);

	server.registerTool(
		"search_threads",
		{
			description:
				"Search with Gmail-style operators: words, \"exact phrase\", from:, to:, subject:, filename:, has:attachment, in:inbox, is:unread, after:2026/01/01, larger:1M, label:name.",
			inputSchema: z.object({
				mailboxId: mailboxArg,
				query: z.string().min(1).describe("Gmail-style search query"),
				limit: z.number().int().min(1).max(50).default(20),
				cursor: z.string().optional(),
				tzOffsetMinutes: z.number().int().min(-1000).max(1000).default(0),
			}),
		},
		async ({ mailboxId, query, limit, cursor, tzOffsetMinutes }) =>
			run(async () => {
				const { stub } = await access(env, identity, mailboxId, false);
				const page = must(await stub.search({ query, limit, cursor, tzOffsetMinutes }));
				return { threads: page.threads.map(threadSummary), nextCursor: page.nextCursor };
			}),
	);

	server.registerTool(
		"get_thread",
		{
			description:
				"Read a whole conversation, oldest message first. Set includeHtml to get the original HTML as well as text.",
			inputSchema: z.object({
				mailboxId: mailboxArg,
				threadId: z.string().min(1),
				includeHtml: z.boolean().default(false),
			}),
		},
		async ({ mailboxId, threadId, includeHtml }) =>
			run(async () => {
				const { stub } = await access(env, identity, mailboxId, false);
				const detail = await stub.getThread(threadId);
				if (!detail) throw new Error("Conversation not found");
				return threadDetail(detail, includeHtml);
			}),
	);

	server.registerTool(
		"list_labels",
		{
			description: "List the mailbox's labels with their thread and unread counts.",
			inputSchema: z.object({ mailboxId: mailboxArg }),
		},
		async ({ mailboxId }) =>
			run(async () => {
				const { stub } = await access(env, identity, mailboxId, false);
				return stub.listLabels();
			}),
	);

	server.registerTool(
		"create_draft",
		{
			description:
				"Save a draft without sending it. Give text or html. replyToMessageId makes it a reply in that message's conversation.",
			inputSchema: z.object({
				mailboxId: mailboxArg,
				to: z.array(z.string()).max(50).default([]),
				cc: z.array(z.string()).max(50).default([]),
				bcc: z.array(z.string()).max(50).default([]),
				subject: z.string().max(998).default(""),
				text: z.string().max(300_000).optional(),
				html: z.string().max(300_000).optional(),
				replyToMessageId: z.string().optional(),
			}),
		},
		async ({ mailboxId, to, cc, bcc, subject, text: bodyText, html, replyToMessageId }) =>
			run(async () => {
				const { mailbox, stub } = await access(env, identity, mailboxId, true);
				if (!bodyText && !html) throw new Error("Write text or html");
				const draft = must(
					await stub.createDraft({
						mailboxId: mailbox.id,
						sender: { name: mailbox.displayName, address: mailbox.address },
						request: {
							to: addresses(to),
							cc: addresses(cc),
							bcc: addresses(bcc),
							subject,
							html: html ?? textToHtml(bodyText ?? ""),
							...(replyToMessageId ? { parent: { messageId: replyToMessageId, kind: "reply" as const } } : {}),
						},
					}),
				);
				return { draftId: draft.id, threadId: draft.threadId, subject: draft.subject, to: people(draft.to), saved: true };
			}),
	);

	server.registerTool(
		"update_draft",
		{
			description: "Change a saved draft. Only the fields you pass are replaced.",
			inputSchema: z.object({
				mailboxId: mailboxArg,
				draftId: z.string().min(1),
				to: z.array(z.string()).max(50).optional(),
				cc: z.array(z.string()).max(50).optional(),
				bcc: z.array(z.string()).max(50).optional(),
				subject: z.string().max(998).optional(),
				text: z.string().max(300_000).optional(),
				html: z.string().max(300_000).optional(),
			}),
		},
		async ({ mailboxId, draftId, to, cc, bcc, subject, text: bodyText, html }) =>
			run(async () => {
				const { stub } = await access(env, identity, mailboxId, true);
				const current = await stub.getDraft(draftId);
				if (!current) throw new Error("Draft not found");
				const draft = must(
					await stub.updateDraft(draftId, {
						to: to ? addresses(to) : current.to,
						cc: cc ? addresses(cc) : current.cc,
						bcc: bcc ? addresses(bcc) : current.bcc,
						subject: subject ?? current.subject,
						html: html ?? (bodyText !== undefined ? textToHtml(bodyText) : current.html),
					}),
				);
				return { draftId: draft.id, subject: draft.subject, to: people(draft.to), saved: true };
			}),
	);

	server.registerTool(
		"send_draft",
		{
			description: "Send a saved draft. With `at` (ISO 8601), schedule it instead of sending now.",
			inputSchema: z.object({
				mailboxId: mailboxArg,
				draftId: z.string().min(1),
				at: z.string().datetime({ offset: true }).optional().describe("ISO 8601 time to schedule the send"),
			}),
		},
		async ({ mailboxId, draftId, at }) =>
			run(async () => {
				const { stub } = await access(env, identity, mailboxId, true);
				const result = must(await stub.sendDraft(draftId, at ? Date.parse(at) : undefined));
				return { status: result.status, draftId: result.draftId, threadId: result.threadId, sendAt: iso(result.sendAt) };
			}),
	);

	server.registerTool(
		"send_email",
		{
			description: "Create and send a message in one step. With `at`, schedule it instead of sending now.",
			inputSchema: z.object({
				mailboxId: mailboxArg,
				to: z.array(z.string()).min(1).max(50),
				cc: z.array(z.string()).max(50).default([]),
				bcc: z.array(z.string()).max(50).default([]),
				subject: z.string().max(998).default(""),
				text: z.string().max(300_000).optional(),
				html: z.string().max(300_000).optional(),
				replyToMessageId: z.string().optional(),
				at: z.string().datetime({ offset: true }).optional(),
			}),
		},
		async ({ mailboxId, to, cc, bcc, subject, text: bodyText, html, replyToMessageId, at }) =>
			run(async () => {
				const { mailbox, stub } = await access(env, identity, mailboxId, true);
				if (!bodyText && !html) throw new Error("Write text or html");
				const draft = must(
					await stub.createDraft({
						mailboxId: mailbox.id,
						sender: { name: mailbox.displayName, address: mailbox.address },
						request: {
							to: addresses(to),
							cc: addresses(cc),
							bcc: addresses(bcc),
							subject,
							html: html ?? textToHtml(bodyText ?? ""),
							...(replyToMessageId ? { parent: { messageId: replyToMessageId, kind: "reply" as const } } : {}),
						},
					}),
				);
				const result = must(await stub.sendDraft(draft.id, at ? Date.parse(at) : undefined));
				return { status: result.status, draftId: draft.id, threadId: result.threadId, sendAt: iso(result.sendAt) };
			}),
	);

	server.registerTool(
		"modify_thread",
		{
			description:
				"Add or remove labels on a conversation: archive (remove INBOX), trash (add TRASH), spam (add SPAM), read (remove UNREAD), star (add STARRED), mute (add MUTED and remove INBOX), or a label ID.",
			inputSchema: z.object({
				mailboxId: mailboxArg,
				threadId: z.string().min(1),
				addLabels: z.array(z.string()).max(20).default([]),
				removeLabels: z.array(z.string()).max(20).default([]),
			}),
		},
		async ({ mailboxId, threadId, addLabels, removeLabels }) =>
			run(async () => {
				const { stub } = await access(env, identity, mailboxId, true);
				const result = must(await stub.modifyThreads([threadId], addLabels, removeLabels));
				return { changes: result.changes.length, labels: addLabels, removed: removeLabels };
			}),
	);

	server.registerTool(
		"list_blocked_senders",
		{
			description: "List the addresses and domains this mailbox blocks.",
			inputSchema: z.object({ mailboxId: mailboxArg }),
		},
		async ({ mailboxId }) =>
			run(async () => {
				const { stub } = await access(env, identity, mailboxId, false);
				return stub.listBlockedSenders();
			}),
	);

	server.registerTool(
		"block_sender",
		{
			description: "Block an address (person@example.com) or a whole domain (example.com). Their mail goes to Spam.",
			inputSchema: z.object({
				mailboxId: mailboxArg,
				value: z.string().min(1).describe("person@example.com or example.com"),
			}),
		},
		async ({ mailboxId, value }) =>
			run(async () => {
				const { stub } = await access(env, identity, mailboxId, true);
				return must(await stub.blockSender(value));
			}),
	);

	server.registerTool(
		"unblock_sender",
		{
			description: "Remove an entry from the blocked senders list (use list_blocked_senders for its id).",
			inputSchema: z.object({ mailboxId: mailboxArg, blockedId: z.string().min(1) }),
		},
		async ({ mailboxId, blockedId }) =>
			run(async () => {
				const { stub } = await access(env, identity, mailboxId, true);
				must(await stub.unblockSender(blockedId));
				return { unblocked: true };
			}),
	);

	return server;
}

async function identityFor(request: Request, env: Env): Promise<Identity> {
	const expected = env.MCP_TOKEN;
	const header = request.headers.get("authorization") ?? "";
	if (expected && header.toLowerCase().startsWith("bearer ")) {
		if (await tokensMatch(header.slice(7).trim(), expected)) {
			const email = env.MCP_USER_EMAIL || [...adminEmails(env)][0];
			if (!email) throw new HttpError(500, "Set MCP_USER_EMAIL (or ADMIN_EMAILS) to say who the MCP token acts as");
			const normalized = normalizeAddress(email);
			return { email: normalized, isAdmin: adminEmails(env).has(normalized) };
		}
	}
	return authenticate(request, env);
}

export async function handleMcp(request: Request, env: Env): Promise<Response> {
	let identity: Identity;
	try {
		identity = await identityFor(request, env);
		await rateLimit(env.API_LIMITER, identity.email);
	} catch (err) {
		if (err instanceof HttpError) return new Response(JSON.stringify({ error: err.message }), { status: err.status, headers: { "Content-Type": "application/json" } });
		throw err;
	}

	const handler = createMcpHandler(() => buildServer(env, identity));
	return handler.fetch(request);
}
