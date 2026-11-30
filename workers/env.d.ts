// Secrets aren't in wrangler.jsonc, so `wrangler types` only sees them when a .dev.vars defines
// them. Declaring them here keeps the Env type the same everywhere; at runtime an unset secret
// is undefined, which the code treats like an empty string.
interface CfwMailboxSecrets {
	ACCESS_TEAM_DOMAIN: string;
	ACCESS_AUD: string;
	ADMIN_EMAILS: string;
	DEV_USER_EMAIL: string;
	/** Encrypts users' AI provider keys at rest. Any long random string. */
	ENCRYPTION_KEY: string;
	/** Optional bearer token for the MCP endpoint (`/mcp`). */
	MCP_TOKEN: string;
	/** Optional email the MCP token acts as. Defaults to the first admin. */
	MCP_USER_EMAIL: string;
	/** Optional; enables /internal/import when at least 32 characters. Unset after migrating. */
	IMPORT_TOKEN: string;
	/**
	 * Optional backup address (verified as an Email Routing destination). Incoming mail that
	 * can't be stored is forwarded there instead of failing delivery.
	 */
	FALLBACK_FORWARD_TO: string;
	/**
	 * Optional: "domain=mailbox@domain" pairs, comma-separated. Mail to an address on that
	 * domain with no mailbox of its own goes to that mailbox instead of being rejected.
	 */
	CATCH_ALL_MAILBOXES: string;
	/** Optional URL for plus-addressed replies. Unset: no webhook is sent. */
	REPLY_WEBHOOK_URL: string;
	/** Optional bearer token sent with each reply-webhook request. */
	REPLY_WEBHOOK_SECRET: string;
}
interface Env extends CfwMailboxSecrets {}
declare namespace Cloudflare {
	interface Env extends CfwMailboxSecrets {}
}
