import { brand } from "./brand";
import { type BlueprintPlans, PLAN_KEYS, type PlanKey } from "./plans";

// Development only: plans.server.ts imports this behind import.meta.env.DEV
// and VITE_BLUEPRINT_FIXTURE, so a production build never includes it. The ids
// are made up and name no real plan: they prove the wiring, and the checkout
// shows its load-failure state for them. Prices come from brand.ts.
//   VITE_BLUEPRINT_FIXTURE=all      every plan
//   VITE_BLUEPRINT_FIXTURE=partial  no pro plan, to show a link left
//                                   unwired
const PRODUCT = "prod_dev";
const LEFT_OUT_OF_PARTIAL: PlanKey[] = ["pro"];

export function fixturePlans(mode: string): BlueprintPlans {
	const plans: BlueprintPlans = {};
	for (const key of PLAN_KEYS) {
		if (mode === "partial" && LEFT_OUT_OF_PARTIAL.includes(key)) continue;
		const plan = brand.plans[key];
		plans[key] = {
			id: `plan_dev${key.replace(/(^|_)([a-z0-9])/g, (_m, _s, c: string) => c.toUpperCase())}`,
			productId: PRODUCT,
			price: plan.price,
			currency: plan.currency,
		};
	}
	return plans;
}
