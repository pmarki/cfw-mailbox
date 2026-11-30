import { api } from "./api";
import { authenticate } from "./auth/access";
import { getRegistry } from "./registry/RegistryDO";
import { importApi } from "./api/import";
import { handleInboundWithFallback } from "./email/inbound";
import { withSecurityHeaders } from "./lib/security-headers";
import { handleMcp } from "./mcp";

export { MailboxDO } from "./mailbox/MailboxDO";
export { RegistryDO } from "./registry/RegistryDO";

/** The whole page someone sees when they're signed in but may open nothing here. */
const NOT_FOUND_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>404</title><style>html{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-items:center;font:16px system-ui,sans-serif;text-align:center}h1{margin:0;font-size:64px;font-weight:600}p{margin:8px 0 0;opacity:.6}</style></head><body><main><h1>404</h1><p>Not found</p></main></body></html>`;

/**
 * App pages for a signed-in person who is neither an admin nor a member of any mailbox get a
 * bare 404, so the app reveals nothing about itself. Anyone not signed in is left to the
 * normal flow (Cloudflare Access sends them to its sign-in page first).
 */
async function strangerPage(request: Request, env: Env): Promise<Response | null> {
	let identity;
	try {
		identity = await authenticate(request, env);
	} catch {
		return null;
	}
	if (identity.isAdmin) return null;
	if ((await getRegistry(env).mailboxesFor(identity.email, false)).length > 0) return null;
	return new Response(NOT_FOUND_PAGE, {
		status: 404,
		headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
	});
}

type Fallback = (request: Request, env: Env, ctx: ExecutionContext) => Promise<Response> | Response;

/**
 * The Worker's handlers. `/api/*` goes to the API; every other request goes to
 * `fallback` (the React Router app in production, a 404 in tests).
 */
export function createWorker(fallback: Fallback) {
	return {
		async fetch(request, env, ctx) {
			const { pathname } = new URL(request.url);
			const response =
				pathname === "/api" || pathname.startsWith("/api/")
					? await api.fetch(request, env, ctx)
					: pathname === "/internal/import" || pathname.startsWith("/internal/import/")
						? await importApi.fetch(request, env, ctx)
						: pathname === "/mcp"
							? await handleMcp(request, env)
							: ((await strangerPage(request, env)) ?? (await fallback(request, env, ctx)));
			return withSecurityHeaders(request, response);
		},
		async email(message, env, ctx) {
			await handleInboundWithFallback(message, env, ctx);
		},
	} satisfies ExportedHandler<Env>;
}
