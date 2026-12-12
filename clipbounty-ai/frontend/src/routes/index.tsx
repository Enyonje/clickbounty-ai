import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import pageCss from "../blueprint/page.css?url";
import { brand } from "../blueprint/brand";
import { loadHomePage } from "../blueprint/plans.functions";
import { FEATURED_PLAN } from "../blueprint/plans";
import { trackPixel } from "../lib/checkout/pixel";

// The page script only runs the phone menu and the FAQ accordion; the page is complete
// and buyable without it.
export const Route = createFileRoute("/")({
	staticData: { pageId: "pg_d6twSOMwHKXs" },
	loader: () => loadHomePage(),
	head: () => ({
		meta: [
			{ title: brand.pageTitle },
			{ name: "description", content: brand.metaDescription },
		],
		links: [
			{ rel: "stylesheet", href: pageCss },
		],
	}),
	component: HomePage,
});

function HomePage() {
	const { plans, html } = Route.useLoaderData();
	const tracked = useRef(false);

	useEffect(() => {
		import("../blueprint/page-script.js").catch((failure) => {
			console.warn("[blueprint] the page script didn't load; showing the page without it", failure);
		});
	}, []);

	useEffect(() => {
		const featured = plans[FEATURED_PLAN];
		if (!featured || tracked.current) return;
		tracked.current = true;
		trackPixel("view_content", {
			variant_id: featured.id,
			product_id: featured.productId,
			value: featured.price,
			currency: featured.currency,
		});
	}, [plans]);

	return <div id="top" dangerouslySetInnerHTML={{ __html: html }} />;
}
