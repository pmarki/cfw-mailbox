import { toast } from "sonner";

/**
 * Noticing an expired Cloudflare Access session.
 *
 * When the Access cookie expires, Access answers API calls with a redirect to its sign-in
 * page. API requests are made with `redirect: "manual"`, so instead of a confusing CORS
 * failure (or, with offline mail on, quietly stale cached data) the app sees an
 * opaque redirect, or a 401 from the Worker's own token check. Then it reloads: the page
 * navigation goes through Access's sign-in and comes back signed in.
 *
 * Compose windows keep unsaved text only in memory, so while one is open the app asks
 * instead of reloading. One automatic reload a minute at most, so a misconfiguration
 * can't cause a reload loop.
 */

const STORAGE_KEY = "cfw-mailbox:session-reload-at";
export const RELOAD_GUARD_MS = 60_000;
const TOAST_ID = "session-expired";

/** Fetch options for API calls: see a sign-in redirect instead of following it. */
export const API_REDIRECT: RequestRedirect = "manual";

/** A response meaning "no valid Access session": Access's redirect, or the Worker's 401. */
export function isSessionExpired(res: Response): boolean {
	return res.type === "opaqueredirect" || res.status === 401;
}

export type SessionAction = "reload" | "prompt";

/** Reload automatically only when no unsaved work is at risk and we haven't just reloaded. */
export function decideSessionAction(opts: { hasUnsavedWork: boolean; lastReloadAt: number | null; now: number }): SessionAction {
	if (opts.hasUnsavedWork) return "prompt";
	// Unknown (storage unavailable) counts as "just reloaded", so a loop is impossible.
	if (opts.lastReloadAt === null) return "prompt";
	return opts.now - opts.lastReloadAt < RELOAD_GUARD_MS ? "prompt" : "reload";
}

let unsavedWorkCheck: () => boolean = () => false;

/** Lets the compose store report open windows without an import cycle. */
export function setUnsavedWorkCheck(check: () => boolean) {
	unsavedWorkCheck = check;
}

function readLastReload(): number | null {
	try {
		return Number(sessionStorage.getItem(STORAGE_KEY)) || 0;
	} catch {
		return null;
	}
}

function writeLastReload(at: number): boolean {
	try {
		sessionStorage.setItem(STORAGE_KEY, String(at));
		return true;
	} catch {
		return false;
	}
}

const MESSAGE = "Your sign-in has expired.";

/** Called when an API response says the session is gone. Returns the error message to show. */
export function handleExpiredSession(): string {
	if (typeof window === "undefined") return MESSAGE;
	const now = Date.now();
	const action = decideSessionAction({ hasUnsavedWork: unsavedWorkCheck(), lastReloadAt: readLastReload(), now });
	if (action === "reload" && writeLastReload(now)) {
		window.location.reload();
		return `${MESSAGE} Signing you in again…`;
	}
	toast.error(MESSAGE, {
		id: TOAST_ID,
		duration: Infinity,
		description: unsavedWorkCheck()
			? "Copy anything you haven't saved, then reload to sign in again."
			: "Reload to sign in again.",
		action: {
			label: "Reload",
			onClick: () => {
				writeLastReload(Date.now());
				window.location.reload();
			},
		},
	});
	return `${MESSAGE} Reload to sign in again.`;
}
