// Everything business-specific on this site lives here: the name, contact
// details, plans and prices, and the brand colors. The page, header, footer,
// checkout and order complete all read from this file, so a rebrand edits
// this file (plus the mark in public/) and nothing else.
// Safe in the browser: no secrets, no ids.

import { siteDomain, siteEmail } from "./address";

type Interval = "month" | "year";

export type BrandPlan = {
	// The plan's metadata.blueprint_plan on Whop (letters, digits, underscores).
	key: string;
	// The plan's name on the page; its Whop plan title is this name plus its
	// interval ("Standard, per month"), shown at checkout under the product
	// title.
	name: string;
	// Major units. The live Whop plan must charge exactly this.
	price: number;
	currency: string;
	interval: Interval;
	// Built by plan(): the price ("$74") and the words after it on the plan
	// card ("a month").
	amount: string;
	per: string;
};

export type Brand = {
	name: string;
	shortName: string;
	domain: string;
	email: string;
	// As displayed; empty string if the business shows no phone.
	phone: string;
	city: string;
	nearbyTowns: string[];
	tagline: string;
	pageTitle: string;
	metaDescription: string;
	// The icon beside the name in the logo: public/logo-mark.svg, drawn in
	// currentColor, which the logo sets to the primary.
	logo: { mark: string };
	plans: Record<string, BrandPlan>;
	// The plan the header, hero and closing buttons open: the recommended card.
	ctaPlan: string;
	ctaLabel: string;
	// The hero and closing note's price line, "From $24 a month.": the
	// cheapest plan's price and its interval words.
	from: { amount: string; per: string };
	// How the plans bill, as the plans heading and the cancel FAQ say it.
	billing: { heading: string; renews: string };
};

function money(price: number, currency = "USD"): string {
	return new Intl.NumberFormat("en-US", {
		style: "currency",
		currency,
		minimumFractionDigits: 0,
		maximumFractionDigits: Number.isInteger(price) ? 0 : 2,
	}).format(price);
}

// The interval's words: after a price on the card, before "plans" in the
// pricing heading and meta description, and in the cancel FAQ.
const WORDS = {
	month: { per: "a month", adjective: "Monthly", adverb: "monthly" },
	year: { per: "a year", adjective: "Yearly", adverb: "yearly" },
} as const;

// Every price figure a plan shows is derived here from its price and interval.
function plan(fields: Pick<BrandPlan, "key" | "name" | "price" | "currency" | "interval">): BrandPlan {
	return {
		...fields,
		amount: money(fields.price, fields.currency),
		per: WORDS[fields.interval].per,
	};
}

const name = "ClipBounty";
// Leave domain and email empty: the site shows the address it is served at
// (address.ts). Set them to show a custom domain or a real inbox.
const domain = "";
const email = "";

const plans = {
	starter: plan({ key: "starter", name: "Starter", price: 24, currency: "USD", interval: "month" }),
	standard: plan({ key: "standard", name: "Standard", price: 74, currency: "USD", interval: "month" }),
	pro: plan({ key: "pro", name: "Pro", price: 149, currency: "USD", interval: "month" }),
};

const cheapest = Object.values(plans).reduce((a, b) => (b.price < a.price ? b : a));
const words = WORDS[cheapest.interval];

export const brand = {
	name,
	shortName: name,
	get domain() {
		return siteDomain(domain);
	},
	get email() {
		return siteEmail(email, domain);
	},
	phone: "",
	city: "",
	nearbyTowns: [],
	tagline: "Bounty-ready bulk clipper and multi-account publisher",
	pageTitle: `${name} | Bounty-ready bulk clipper & multi-account publisher`,
	metaDescription: `Paste a YouTube or stream link and get 5 to 10 vertical clips with face-tracked 9:16 crops, animated captions and unique variations, ready to post for Content Rewards and clipping bounties. ${words.adjective} plans from ${cheapest.amount}.`,
	logo: { mark: "/logo-mark.svg" },
	plans,
	ctaPlan: "standard",
	ctaLabel: "Get started",
	from: { amount: cheapest.amount, per: cheapest.per },
	billing: {
		heading: `${words.adjective} plans with no per-clip fees`,
		renews: `Plans renew ${words.adverb} with no setup fee`,
	},
} satisfies Brand;

export { money as formatPrice };
