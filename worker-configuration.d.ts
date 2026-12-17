// Hand-maintained Env types (secrets are not in wrangler.jsonc, so `wrangler types` won't see them).

declare namespace Cloudflare {
	interface Env {
		MCP_RESOURCE: string;
		OAUTH_KV: KVNamespace;
		GOOGLE_CLIENT_ID: string;
		GOOGLE_CLIENT_SECRET: string;
		COOKIE_ENCRYPTION_KEY: string;
		/** Comma-separated Google emails allowed to sign in. */
		EMAIL_ALLOWLIST: string;
	}
}

interface Env extends Cloudflare.Env {}
