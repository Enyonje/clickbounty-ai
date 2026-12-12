import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SiteFooter } from "../components/brand/SiteFooter";
import { SiteHeader } from "../components/brand/SiteHeader";
import pageHtml from "./page.html?raw";
import { pageTokens } from "./page-tokens";
import type { BlueprintPlans } from "./plans";
import { fillTokens } from "./tokens";
import { wirePage } from "./wiring";
import { servedHost } from "./address";
import { noteServedAt } from "./address.server";

// brand.ts is fixed for the life of the isolate, so the filled page is built
// once; only the plan links change per request.
let filled: string | null = null;
// The address the filled page was made for: the page shows where it is served,
// so another address fills it again.
let filledFor = "";

function filledPage(): string {
	noteServedAt();
	if (filledFor !== servedHost()) {
		filled = null;
		filledFor = servedHost();
	}
	filled ??= fillTokens(pageHtml, pageTokens(), {
		"site.header": renderToStaticMarkup(createElement(SiteHeader, { variant: "page" })),
		"site.footer": renderToStaticMarkup(createElement(SiteFooter, { variant: "page" })),
	});
	return filled;
}

// The home page as served: page.html with every token filled from brand.ts,
// the shared header and footer rendered in, and each plan's link wired.
export function homePageHtml(plans: BlueprintPlans): string {
	return wirePage(filledPage(), plans);
}
