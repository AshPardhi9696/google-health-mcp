// Context from the auth process, encrypted & stored in the MCP access token.
// Read it inside tools with `getMcpAuthContext()?.props`.
export type Props = {
	userId: string;
	name: string;
	email: string;
	accessToken: string;
	accessTokenExpiresAt: number; // epoch ms
	refreshToken?: string;
};

export const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_USERINFO_URL = "https://openidconnect.googleapis.com/v1/userinfo";

// Every read-only Google Health scope that gives access to data. Left out because the
// API has nothing readable behind them: logged_symptoms, reproductive_health,
// pregnancy, sexual_health.
const HEALTH_SCOPES = [
	"activity_and_fitness",
	"health_metrics_and_measurements",
	"sleep",
	"ecg",
	"irn",
	"location",
	"mindfulness",
	"nutrition",
	"profile",
	"settings",
];

// openid + email are only used to check the email allowlist.
export const GOOGLE_SCOPES = [
	"openid",
	"email",
	...HEALTH_SCOPES.map((s) => `https://www.googleapis.com/auth/googlehealth.${s}.readonly`),
].join(" ");

export function getUpstreamAuthorizeUrl({
	upstreamUrl,
	clientId,
	scope,
	redirectUri,
	state,
	loginHint,
}: {
	upstreamUrl: string;
	clientId: string;
	scope: string;
	redirectUri: string;
	state?: string;
	loginHint?: string;
}) {
	const upstream = new URL(upstreamUrl);
	upstream.searchParams.set("client_id", clientId);
	upstream.searchParams.set("redirect_uri", redirectUri);
	upstream.searchParams.set("scope", scope);
	upstream.searchParams.set("response_type", "code");
	// Offline access so we get a refresh token; consent forces Google to re-issue it.
	upstream.searchParams.set("access_type", "offline");
	upstream.searchParams.set("prompt", "consent");
	if (state) upstream.searchParams.set("state", state);
	if (loginHint) upstream.searchParams.set("login_hint", loginHint);
	return upstream.href;
}

export type GoogleTokenResponse = {
	access_token: string;
	expires_in: number;
	refresh_token?: string;
	scope?: string;
	token_type: string;
	id_token?: string;
};

export async function fetchUpstreamAuthToken({
	clientId,
	clientSecret,
	code,
	redirectUri,
	upstreamUrl,
}: {
	code: string;
	upstreamUrl: string;
	clientSecret: string;
	redirectUri: string;
	clientId: string;
}): Promise<[GoogleTokenResponse, null] | [null, Response]> {
	const resp = await fetch(upstreamUrl, {
		body: new URLSearchParams({
			client_id: clientId,
			client_secret: clientSecret,
			code,
			grant_type: "authorization_code",
			redirect_uri: redirectUri,
		}).toString(),
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		method: "POST",
	});
	if (!resp.ok) {
		console.log("Google token exchange failed:", resp.status, await resp.text());
		return [null, new Response("Failed to fetch access token", { status: 500 })];
	}
	const body = (await resp.json()) as GoogleTokenResponse;
	if (!body.access_token) {
		return [null, new Response("Missing access token", { status: 400 })];
	}
	return [body, null];
}

export async function refreshGoogleToken(
	env: Env,
	refreshToken: string,
): Promise<GoogleTokenResponse> {
	const resp = await fetch(GOOGLE_TOKEN_URL, {
		body: new URLSearchParams({
			client_id: env.GOOGLE_CLIENT_ID,
			client_secret: env.GOOGLE_CLIENT_SECRET,
			grant_type: "refresh_token",
			refresh_token: refreshToken,
		}).toString(),
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		method: "POST",
	});
	if (!resp.ok) {
		const text = await resp.text();
		throw new Error(
			`Google token refresh failed (${resp.status}). In Testing mode refresh tokens expire after 7 days — reconnect the MCP server to sign in again. ${text}`,
		);
	}
	return (await resp.json()) as GoogleTokenResponse;
}

/** Parse EMAIL_ALLOWLIST ("a@x.com, b@y.com") into a lowercase set. */
export function parseAllowlist(raw: string | undefined): Set<string> {
	return new Set(
		(raw ?? "")
			.split(",")
			.map((s) => s.trim().toLowerCase())
			.filter(Boolean),
	);
}

export function isEmailAllowed(env: Env, email: string | undefined): boolean {
	if (!email) return false;
	const allow = parseAllowlist(env.EMAIL_ALLOWLIST);
	// Fail closed: an empty allowlist lets nobody in.
	return allow.has(email.trim().toLowerCase());
}
