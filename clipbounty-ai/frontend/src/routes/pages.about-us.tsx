import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/pages/about-us")({
	beforeLoad: () => {
		throw redirect({ to: "/" });
	},
});
