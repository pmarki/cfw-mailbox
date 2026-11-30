import { describe, expect, it } from "vitest";
import { decideSessionAction, isSessionExpired, RELOAD_GUARD_MS } from "../app/lib/session";

describe("isSessionExpired", () => {
	it("treats the Worker's 401 as an expired session", () => {
		expect(isSessionExpired(new Response("{}", { status: 401 }))).toBe(true);
	});

	it("leaves other responses alone", () => {
		for (const status of [200, 204, 400, 403, 404, 429, 500]) {
			expect(isSessionExpired(new Response(status === 204 ? null : "{}", { status }))).toBe(false);
		}
	});

	it("treats an opaque redirect (Access sending us to sign in) as expired", () => {
		const opaque = { type: "opaqueredirect", status: 0 } as Response;
		expect(isSessionExpired(opaque)).toBe(true);
	});
});

describe("decideSessionAction", () => {
	const now = 10_000_000;

	it("reloads when nothing is at risk and it hasn't just reloaded", () => {
		expect(decideSessionAction({ hasUnsavedWork: false, lastReloadAt: 0, now })).toBe("reload");
		expect(decideSessionAction({ hasUnsavedWork: false, lastReloadAt: now - RELOAD_GUARD_MS, now })).toBe("reload");
	});

	it("asks instead of reloading while a compose window is open", () => {
		expect(decideSessionAction({ hasUnsavedWork: true, lastReloadAt: 0, now })).toBe("prompt");
	});

	it("never reloads twice within the guard window", () => {
		expect(decideSessionAction({ hasUnsavedWork: false, lastReloadAt: now - 5_000, now })).toBe("prompt");
	});

	it("asks when it can't remember the last reload (storage unavailable)", () => {
		expect(decideSessionAction({ hasUnsavedWork: false, lastReloadAt: null, now })).toBe("prompt");
	});
});
