import { type BlueprintPlan, type BlueprintPlans, isPlanKey, type PlanKey } from "./plans";

// Where a plan link goes when its plan isn't on Whop: the plans section.
export const PLAN_FALLBACK_HREF = "#plans";

export function planAttrs(key: PlanKey, plan: BlueprintPlan): Record<string, string> {
	return {
		href: `/checkout/${plan.id}`,
		"data-blueprint-plan": key,
		"data-whop-product-id": plan.productId,
		"data-whop-variant-id": plan.id,
		"data-whop-price": String(plan.price),
		"data-whop-currency": plan.currency,
	};
}

function attrText(attrs: Record<string, string>): string {
	return Object.entries(attrs)
		.map(([name, value]) => `${name}="${value}"`)
		.join(" ");
}

// Plan keys: letters, digits and underscores.
const PLAN_LINK = /href="#plans" data-plan="([a-z0-9_]+)"/g;

// Every `href="#plans" data-plan="<key>"` link in the page goes to its plan's
// checkout. A plan that isn't found keeps the plans-section link and logs once.
export function wirePage(html: string, plans: BlueprintPlans): string {
	return html.replace(PLAN_LINK, (_match, key: string) => {
		const plan = isPlanKey(key) ? plans[key] : undefined;
		if (!isPlanKey(key) || !plan) {
			console.warn(`[blueprint] ${key}: no plan found; its link goes to ${PLAN_FALLBACK_HREF}`);
			return `href="${PLAN_FALLBACK_HREF}" data-plan="${key}"`;
		}
		return `${attrText(planAttrs(key, plan))} data-plan="${key}"`;
	});
}
