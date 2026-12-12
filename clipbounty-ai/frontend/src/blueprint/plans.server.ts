import { pageRead, storefrontAccountId } from "../whop.server";
import { planPrice } from "../lib/storefront-account";
import { brand } from "./brand";
import { BLUEPRINT, type BlueprintPlans, isPlanKey, PLAN_KEYS } from "./plans";

const PLAN_ID = /^plan_[A-Za-z0-9]+$/;
const PRODUCT_ID = /^prod_[A-Za-z0-9]+$/;
// The largest page Whop's list endpoints return. A blueprint business holds
// one product and a handful of plans, so one page of each is the whole set.
const PAGE_SIZE = 100;
// Every home page view would otherwise read Whop twice; a found set is kept
// for a minute per isolate, so a price or plan change shows within that.
const KEPT_MS = 60_000;

let kept: { plans: BlueprintPlans; until: number } | null = null;

function log(message: string) {
	console.warn(`[blueprint ${BLUEPRINT}] ${message}`);
}

// The product with metadata.blueprint, and each of its visible plans keyed by
// metadata.blueprint_plan. A plan that isn't found is left out, so its button
// keeps the page's own href; nothing here invents an id.
async function readPlans(): Promise<BlueprintPlans> {
	const accountId = storefrontAccountId();
	const products = await pageRead((client, options) =>
		client.products.list(
			{ account_id: accountId, visibilities: ["visible"], first: PAGE_SIZE },
			options,
		),
	);
	const product = products.data.find(
		(item) => item.metadata?.blueprint === BLUEPRINT,
	);
	if (!product || !PRODUCT_ID.test(product.id)) {
		log("no visible product has this blueprint's metadata; plan buttons keep their page hrefs");
		return {};
	}
	const variants = await pageRead((client, options) =>
		client.variants.list(
			{
				account_id: accountId,
				product_ids: [product.id],
				visibilities: ["visible"],
				first: PAGE_SIZE,
			},
			options,
		),
	);
	const plans: BlueprintPlans = {};
	for (const variant of variants.data) {
		const key = variant.metadata?.blueprint_plan;
		const price = planPrice(variant);
		if (!isPlanKey(key) || plans[key] || !PLAN_ID.test(variant.id) || !price) {
			continue;
		}
		plans[key] = {
			id: variant.id,
			productId: product.id,
			price: price.units / 10 ** price.money.decimals,
			currency: price.money.currency.toUpperCase(),
		};
		const shown = brand.plans[key];
		if (plans[key].price !== shown.price || plans[key].currency !== shown.currency) {
			log(
				`${key}: Whop charges ${plans[key].price} ${plans[key].currency} but brand.ts shows ${shown.price} ${shown.currency}; fix brand.ts or the plan`,
			);
		}
	}
	const missingKeys = PLAN_KEYS.filter((key) => !plans[key]);
	if (missingKeys.length > 0) {
		log(`no visible plan for ${missingKeys.join(", ")}; those options keep the page's href`);
	}
	return plans;
}

export async function findBlueprintPlans(): Promise<BlueprintPlans> {
	if (import.meta.env.DEV && import.meta.env.VITE_BLUEPRINT_FIXTURE) {
		const { fixturePlans } = await import("./plans.fixture");
		return fixturePlans(import.meta.env.VITE_BLUEPRINT_FIXTURE);
	}
	if (kept && kept.until > Date.now()) return kept.plans;
	try {
		const plans = await readPlans();
		kept = { plans, until: Date.now() + KEPT_MS };
		return plans;
	} catch (failure) {
		log(
			`reading the plans failed (${failure instanceof Error ? failure.message : String(failure)}); plan buttons keep their page hrefs`,
		);
		return {};
	}
}
