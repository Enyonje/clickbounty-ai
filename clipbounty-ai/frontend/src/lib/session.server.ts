import { getCookie, setCookie } from "./request.server";

// Whop sign-in for visitors: the session lives in two httpOnly cookies, `wa`
// (access token, an hour) and `wr` (refresh token, 30 days, single use).

const COOKIE = {
	httpOnly: true,
	secure: true,
	sameSite: "lax",
	path: "/",
} as const;

type Token = {
	access_token: string;
	refresh_token: string;
	expires_in: number;
};

export type WhopVisitor = {
	sub: string;
	name?: string;
	preferred_username?: string;
	picture?: string;
	email?: string;
};

function apiOrigin(): string {
	return process.env.WHOP_API_ORIGIN ?? "https://api.whop.com";
}

// The origin the visitor's browser is on. Behind the dev preview's proxy the
// server sees its own address, so a dev build takes the public one it is given;
// a production build is served at the app's own domain.
export function publicOrigin(requestUrl: string): string {
	if (import.meta.env?.DEV === true && process.env.WHOP_DEV_PUBLIC_ORIGIN) {
		return new URL(process.env.WHOP_DEV_PUBLIC_ORIGIN).origin;
	}
	return new URL(requestUrl).origin;
}

export function callbackUrl(requestUrl: string): string {
	return `${publicOrigin(requestUrl)}/api/oauth/callback`;
}

/** The only place either session cookie is written. */
export function writeSession(token: Token) {
	setCookie("wa", token.access_token, { ...COOKIE, maxAge: token.expires_in });
	setCookie("wr", token.refresh_token, { ...COOKIE, maxAge: 60 * 60 * 24 * 30 });
}

/** Same attributes as the write, so the browser matches and drops them. */
export function clearSession() {
	for (const name of ["wa", "wr"]) setCookie(name, "", { ...COOKIE, maxAge: 0 });
}

export async function exchangeCode(code: string, verifier: string, redirectUri: string): Promise<Token | null> {
	const response = await fetch(`${apiOrigin()}/oauth/token`, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "authorization_code",
			client_id: process.env.APP_ID ?? "",
			code,
			code_verifier: verifier,
			redirect_uri: redirectUri,
		}),
	});
	if (!response.ok) {
		console.error("[oauth] token exchange failed", response.status);
		return null;
	}
	return (await response.json()) as Token;
}

async function refreshAccessToken(): Promise<string | null> {
	const refreshToken = getCookie("wr");
	if (!refreshToken) return null;
	const response = await fetch(`${apiOrigin()}/oauth/token`, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "refresh_token",
			client_id: process.env.APP_ID ?? "",
			refresh_token: refreshToken,
		}),
	});
	if (!response.ok) return null;
	const token = (await response.json()) as Token;
	writeSession(token);
	return token.access_token;
}

// The demo page polls every few seconds; a profile is kept briefly per access
// token (never shared between tokens) so each poll isn't a userinfo call.
const PROFILE_KEPT_MS = 60_000;
const profiles = new Map<string, { visitor: WhopVisitor; until: number }>();

async function fetchUserinfo(accessToken: string): Promise<WhopVisitor | null> {
	const kept = profiles.get(accessToken);
	if (kept && kept.until > Date.now()) return kept.visitor;
	const response = await fetch(`${apiOrigin()}/oauth/userinfo`, {
		headers: {
			Authorization: `Bearer ${accessToken}`,
			// Keeps the header above: otherwise the platform replaces it and
			// answers for the company rather than this visitor.
			"x-whop-inject-key": "none",
		},
	});
	if (!response.ok) return null;
	const visitor = (await response.json()) as WhopVisitor;
	if (profiles.size > 5000) profiles.clear();
	profiles.set(accessToken, { visitor, until: Date.now() + PROFILE_KEPT_MS });
	return visitor;
}

/** The signed-in visitor, or null. Refreshes once if the token has expired. */
export async function currentUser(): Promise<WhopVisitor | null> {
	let accessToken = getCookie("wa");
	if (!accessToken) accessToken = (await refreshAccessToken()) ?? undefined;
	if (!accessToken) return null;
	const profile = await fetchUserinfo(accessToken);
	if (profile) return profile;
	const retried = await refreshAccessToken();
	return retried ? await fetchUserinfo(retried) : null;
}
