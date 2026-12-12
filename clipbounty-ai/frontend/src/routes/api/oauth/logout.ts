import { createFileRoute } from "@tanstack/react-router";
import { clearSession } from "../../../lib/session.server";

export const Route = createFileRoute("/api/oauth/logout")({
	server: {
		handlers: {
			GET: () => {
				clearSession();
				return new Response(null, { status: 302, headers: { Location: "/app" } });
			},
		},
	},
});
