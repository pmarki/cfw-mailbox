import { env } from "cloudflare:workers";
import { createExecutionContext, runDurableObjectAlarm } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { importApi } from "../workers/api/import";
import { handleInboundWithFallback, type ForwardableInbound } from "../workers/email/inbound";
import { tokensMatch } from "../workers/lib/crypto";
import { getMailbox } from "../workers/mailbox/MailboxDO";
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
