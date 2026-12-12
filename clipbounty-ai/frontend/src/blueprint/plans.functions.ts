import { createServerFn } from "@tanstack/react-start";
import { homePageHtml } from "./page.server";
import { findBlueprintPlans } from "./plans.server";

// The home page's plans and its finished HTML (tokens filled from brand.ts,
// header and footer rendered, plan links wired), both made on the server.
export const loadHomePage = createServerFn({ method: "GET" }).handler(
	async () => {
		const plans = await findBlueprintPlans();
		return { plans, html: homePageHtml(plans) };
	},
);

// The plans alone, for pages that draw their own plan buttons.
export const loadPlans = createServerFn({ method: "GET" }).handler(() =>
	findBlueprintPlans(),
);
