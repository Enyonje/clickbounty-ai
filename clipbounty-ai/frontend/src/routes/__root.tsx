import type { ReactNode } from "react";
import { useEffect } from "react";
import {
	createRootRoute,
	HeadContent,
	Outlet,
	Scripts,
} from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { useCartStore } from "../lib/cart";
import { locatedOrUnknown } from "../lib/checkout/countries";
import { buyerCountry } from "../lib/checkout/order.server";
// This file replaces the one the scaffold generated, which is where the global
// stylesheet was imported; without this line Tailwind and the reset never load.
import styles from "../styles.css?url";
import themeCss from "../blueprint/theme.css?url";
import chromeCss from "../components/brand/site-chrome.css?url";
import { noteServedAt } from "../blueprint/address.server";
import { brand } from "../blueprint/brand";
import { BrandColors } from "../components/brand/BrandColors";
import { faviconHref } from "../components/brand/Logo";

// The home route is the approved blueprint page on its own: its stylesheet and
// none of the store's header, footer, cart or Tailwind. The demo app shares it.
const PAGE_ROUTES = ["/", "/app"];

function RootDocument({ children }: { children: ReactNode }) {
	return (
		// The page script adds the "js" class to <html>.
		<html lang="en" suppressHydrationWarning>
			<head>
				<HeadContent />
				<BrandColors />
			</head>
			{/* Scripts belongs inside body: as a sibling of body the browser moves
			    it on parse, and the relocated nodes no longer match hydration. */}
			<body>
				{children}
				<Scripts />
			</body>
		</html>
	);
}

// Read when the server renders the first page: Cloudflare places the buyer by
// IP, which doesn't change between pages, so navigating never reads it again.
const loadBuyerCountry = createServerFn({ method: "GET" }).handler(() => {
	// Also the moment the server learns which address this page is served at.
	noteServedAt();
	return { buyerCountry: buyerCountry() ?? null };
});

// Every page draws its own chrome: the blueprint page, checkout and order
// confirmation. Every other path redirects home, so the store's header,
// footer and cart drawer never show. Checkout reads the rehydrated cart.
function RootLayout() {
	useEffect(() => {
		void useCartStore.persist.rehydrate();
	}, []);
	return <Outlet />;
}

export const Route = createRootRoute({
	head: ({ matches }) => ({
		meta: [
			{ charSet: "utf-8" },
			{ content: "width=device-width, initial-scale=1", name: "viewport" },
			{ title: brand.name },
		],
		// Every page: the page's fonts (the logo uses them everywhere), the
		// theme's colors and the logo's styles. Tailwind only off the home page.
		links: [
			{ rel: "icon", type: "image/svg+xml", href: faviconHref() },
			{ rel: "preconnect", href: "https://fonts.googleapis.com" },
			{ rel: "preconnect", href: "https://fonts.gstatic.com", crossOrigin: "anonymous" },
			{
				rel: "stylesheet",
				href: "https://fonts.googleapis.com/css2?family=Geist:wght@300..600&family=Geist+Mono:wght@400;500&display=swap",
			},
			{ rel: "stylesheet", href: themeCss },
			{ rel: "stylesheet", href: chromeCss },
			...(matches.some((match) => PAGE_ROUTES.includes(String(match.routeId)))
				? []
				: [{ rel: "stylesheet", href: styles }]),
		],
	}),
	loader: () => locatedOrUnknown(loadBuyerCountry()),
	staleTime: Number.POSITIVE_INFINITY,
	component: RootLayout,
	shellComponent: RootDocument,
});
