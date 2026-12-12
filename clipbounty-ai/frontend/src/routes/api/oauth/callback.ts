import { createFileRoute } from "@tanstack/react-router";
import { getCookie, setCookie } from "../../../lib/request.server";
import { callbackUrl, exchangeCode, writeSession } from "../../../lib/session.server";

function backTo(path: string): Response {
	return new Response(null, { status: 302, headers: { Location: path } });
}

export const Route = createFileRoute("/api/oauth/callback")({
	server: {
		handlers: {
			GET: async ({ request }) => {
				const url = new URL(request.url);
				const code = url.searchParams.get("code");
				const state = url.searchParams.get("state");
				const verifier = getCookie("oauth_verifier");
				const expectedState = getCookie("oauth_state");
				const returnTo = getCookie("oauth_return") ?? "/";

				for (const name of ["oauth_verifier", "oauth_state", "oauth_nonce", "oauth_return"]) {
					setCookie(name, "", { path: "/", maxAge: 0 });
				}

				// A missing or mismatched state is a forged callback, not something to retry.
				if (!code || !state || !verifier || state !== expectedState) {
					return backTo("/app?error=auth_failed");
				}

				const token = await exchangeCode(code, verifier, callbackUrl(request.url));
				if (!token) return backTo("/app?error=auth_failed");

				writeSession(token);
				// returnTo came from our own httpOnly cookie, which login checked.
				return backTo(returnTo);
			},
		},
	},
});
