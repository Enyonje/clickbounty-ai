import { createFileRoute } from "@tanstack/react-router";
import { backendDownload, openJobHandle } from "../../lib/clips/backend.server";
import { currentUser } from "../../lib/session.server";

// `$id` is the signed job handle the page was given, so only the visitor who
// started the job can download it.
export const Route = createFileRoute("/api/jobs/$id/download")({
	server: {
		handlers: {
			GET: async ({ params }) => {
				const visitor = await currentUser();
				if (!visitor) {
					return new Response(null, {
						status: 302,
						headers: { Location: "/api/oauth/login?redirect_to=/app" },
					});
				}
				const jobId = await openJobHandle(params.id, visitor.sub);
				if (!jobId) return new Response("Not found", { status: 404 });
				return backendDownload(jobId);
			},
		},
	},
});
