import { env } from "cloudflare:workers";
import { createExecutionContext, runDurableObjectAlarm } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { importApi } from "../workers/api/import";
import { handleInboundWithFallback, parseCatchAll, type ForwardableInbound } from "../workers/email/inbound";
import { tokensMatch } from "../workers/lib/crypto";
import { createWorker } from "../workers/index";
import { getMailbox } from "../workers/mailbox/MailboxDO";
import { getRegistry } from "../workers/registry/RegistryDO";
// Same as TEST_ADMIN in vitest.config.ts (which can't be imported into the Workers runtime).
const TEST_ADMIN = "admin@example.test";
import { eml, inbound, makeMailbox } from "./helpers";

const TOKEN = "a".repeat(16) + crypto.randomUUID().replace(/-/g, "");
const DAY = 24 * 60 * 60 * 1000;

function importCall(path: string, token: string | undefined, header: string | undefined, body?: unknown) {
	const headers = new Headers({ "content-type": "application/json" });
	if (header !== undefined) headers.set("X-Import-Token", header);
	const request = new Request(`http://localhost/internal/import${path}`, {
		method: body === undefined ? "GET" : "POST",
		headers,
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	return importApi.fetch(request, { ...env, IMPORT_TOKEN: token as string }, createExecutionContext());
}

describe("tokensMatch", () => {
	it("matches only the exact token", async () => {
		expect(await tokensMatch("secret-token", "secret-token")).toBe(true);
		expect(await tokensMatch("secret-tokeN", "secret-token")).toBe(false);
		expect(await tokensMatch("secret", "secret-token")).toBe(false);
		expect(await tokensMatch("", "")).toBe(false);
	});
});

describe("import endpoint", () => {
	it("doesn't exist when IMPORT_TOKEN is unset", async () => {
		expect((await importCall("/stats", undefined, "")).status).toBe(404);
		expect((await importCall("/stats", "", "")).status).toBe(404);
	});

	it("is disabled when IMPORT_TOKEN is too short", async () => {
		expect((await importCall("/stats", "short-token", "short-token")).status).toBe(404);
	});

	it("refuses a wrong or missing token", async () => {
		expect((await importCall("/stats", TOKEN, undefined)).status).toBe(403);
		expect((await importCall("/stats", TOKEN, TOKEN.slice(0, -1) + "!")).status).toBe(403);
	});

	it("accepts the right token", async () => {
		expect((await importCall("/stats", TOKEN, TOKEN)).status).toBe(200);
	});

	it("gives imported Trash and Spam a fresh 30 days instead of purging old mail at once", async () => {
		const mb = await makeMailbox();
		const longAgo = Date.now() - 400 * DAY;
		for (const [id, label] of [
			["old-trash", "TRASH"],
			["old-spam", "SPAM"],
		] as const) {
			const res = await importCall("/message", TOKEN, TOKEN, {
				mailboxId: mb.id,
				id,
				labels: [label],
				sentAt: longAgo,
				receivedAt: longAgo,
				from: { name: "Old", address: "old@sender.test" },
				to: [{ name: "", address: mb.address }],
				subject: `Imported ${label}`,
				text: "From last year",
			});
			expect(res.status).toBe(200);
		}

		const stub = getMailbox(env, mb.id);
		// The import schedules the cleanup alarm; run it now, as if its time had come.
		expect(await runDurableObjectAlarm(stub)).toBe(true);

		const count = async (labelId: string) => (await stub.listThreads({ labelId, limit: 50 })).threads.length;
		expect(await count("TRASH")).toBe(1);
		expect(await count("SPAM")).toBe(1);
	});
});

describe("inbound fallback forward", () => {
	function failingMessage(to: string) {
		const { message } = inbound(eml({ to, subject: "Important", messageId: `fb-${crypto.randomUUID()}@x.test` }), to);
		const forwarded: { to: string; headers: Headers | undefined }[] = [];
		const forwardable: ForwardableInbound = {
			...message,
			forward: async (rcptTo: string, headers?: Headers) => {
				forwarded.push({ to: rcptTo, headers });
				return { messageId: "<fwd@x.test>" } as unknown as EmailSendResult;
			},
		};
		return { forwardable, forwarded };
	}

	// A bucket whose writes fail, standing in for an R2 outage.
	const brokenEnv = (extra: Partial<Env>): Env =>
		({
			...env,
			...extra,
			BUCKET: new Proxy(env.BUCKET, {
				get(target, prop) {
					if (prop === "put") return async () => Promise.reject(new Error("R2 is down"));
					const value = Reflect.get(target, prop);
					return typeof value === "function" ? value.bind(target) : value;
				},
			}),
		}) as Env;

	it("forwards to FALLBACK_FORWARD_TO when storing fails", async () => {
		const mb = await makeMailbox();
		const { forwardable, forwarded } = failingMessage(mb.address);
		await handleInboundWithFallback(forwardable, brokenEnv({ FALLBACK_FORWARD_TO: "backup@else.test" }));
		expect(forwarded).toHaveLength(1);
		expect(forwarded[0]!.to).toBe("backup@else.test");
		expect(forwarded[0]!.headers?.get("X-Cfw-Mailbox-Fallback")).toBe("store-failed");
	});

	it("still fails delivery when no fallback is configured", async () => {
		const mb = await makeMailbox();
		const { forwardable, forwarded } = failingMessage(mb.address);
		await expect(handleInboundWithFallback(forwardable, brokenEnv({ FALLBACK_FORWARD_TO: "" }))).rejects.toThrow("R2 is down");
		expect(forwarded).toHaveLength(0);
	});

	it("doesn't forward mail that was stored", async () => {
		const mb = await makeMailbox();
		const { forwardable, forwarded } = failingMessage(mb.address);
		await handleInboundWithFallback(forwardable, { ...env, FALLBACK_FORWARD_TO: "backup@else.test" } as Env);
		expect(forwarded).toHaveLength(0);
	});
});

describe("people without access", () => {
	const worker = createWorker(() => new Response("the app", { status: 200 }));
	const page = (email: string) =>
		worker.fetch(new Request("http://localhost/inbox") as Parameters<typeof worker.fetch>[0], { ...env, DEV_USER_EMAIL: email } as Env, createExecutionContext());

	it("get a bare 404 page when they're signed in but may open nothing", async () => {
		const res = await page("stranger@else.test");
		expect(res.status).toBe(404);
		const html = await res.text();
		expect(html).toContain("<h1>404</h1>");
		expect(html).toContain("Not found");
		expect(html).not.toContain("<script");
	});

	it("doesn't affect admins or mailbox members", async () => {
		expect(await (await page(TEST_ADMIN)).text()).toBe("the app");
		const mb = await makeMailbox();
		const member = `member-${crypto.randomUUID().slice(0, 8)}@else.test`;
		const added = await getRegistry(env).setMember(mb.id, member, "viewer");
		expect(added.ok).toBe(true);
		expect(await (await page(member)).text()).toBe("the app");
	});
});

describe("catch-all mailbox", () => {
	it("parses CATCH_ALL_MAILBOXES and ignores malformed entries", () => {
		const map = parseCatchAll(" Example.COM = All@Example.com , broken, x.org=not-an-address, other.org=inbox@other.org");
		expect([...map]).toEqual([
			["example.com", "all@example.com"],
			["other.org", "inbox@other.org"],
		]);
		expect(parseCatchAll(undefined).size).toBe(0);
	});

	async function setup() {
		const registry = getRegistry(env);
		const domain = `c${crypto.randomUUID().slice(0, 8)}.test`;
		await registry.addDomain(domain);
		const own = await registry.createMailbox({ address: `me@${domain}`, displayName: "Me" });
		const all = await registry.createMailbox({ address: `all@${domain}`, displayName: "All" });
		if (!own.ok || !all.ok) throw new Error("setup failed");
		const catchEnv = { ...env, CATCH_ALL_MAILBOXES: `${domain}=all@${domain}` } as Env;
		const deliver = async (to: string, e: Env = catchEnv) => {
			const { message, rejected } = inbound(eml({ to, subject: `For ${to}`, messageId: `${crypto.randomUUID()}@x.test` }), to);
			await handleInboundWithFallback({ ...message, forward: async () => ({}) as EmailSendResult }, e);
			return rejected;
		};
		const subjects = async (mailboxId: string) =>
			(await getMailbox(env, mailboxId).listThreads({ labelId: "INBOX", limit: 50 })).threads.map((t) => t.subject);
		return { domain, own: own.value, all: all.value, deliver, subjects };
	}

	it("files mail for unknown addresses in the catch-all mailbox", async () => {
		const { domain, own, all, deliver, subjects } = await setup();
		expect(await deliver(`shop@${domain}`)).toEqual([]);
		expect(await deliver(`random+tag@${domain}`)).toEqual([]);
		expect(await subjects(all.id)).toEqual(expect.arrayContaining([`For shop@${domain}`, `For random+tag@${domain}`]));
		expect(await subjects(own.id)).toEqual([]);
	});

	it("leaves mail for addresses with their own mailbox alone", async () => {
		const { domain, own, all, deliver, subjects } = await setup();
		expect(await deliver(`me@${domain}`)).toEqual([]);
		expect(await subjects(own.id)).toEqual([`For me@${domain}`]);
		expect(await subjects(all.id)).toEqual([]);
	});

	it("still rejects unknown addresses without a catch-all", async () => {
		const { domain, deliver } = await setup();
		expect(await deliver(`shop@${domain}`, { ...env, CATCH_ALL_MAILBOXES: "" } as Env)).toEqual(["Unknown recipient"]);
		expect(await deliver("someone@unconfigured.test")).toEqual(["Unknown recipient"]);
	});

	it("rejects when the configured catch-all mailbox doesn't exist", async () => {
		const { domain, deliver } = await setup();
		const e = { ...env, CATCH_ALL_MAILBOXES: `${domain}=missing@${domain}` } as Env;
		expect(await deliver(`shop@${domain}`, e)).toEqual(["Unknown recipient"]);
	});
});
