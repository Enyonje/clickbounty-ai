// Safe in the browser: the home route renders with these types and keys.
import { brand } from "./brand";

export const BLUEPRINT = "ai_real_estate_video_generator";

// brand.ts's plans, in its order: three monthly plans.
export type PlanKey = keyof typeof brand.plans;

export const PLAN_KEYS = Object.keys(brand.plans) as PlanKey[];

// The recommended card, whose view the pixel records once.
export const FEATURED_PLAN: PlanKey = "standard";

export type BlueprintPlan = {
	id: string;
	productId: string;
	// Major units, as the pixel and data-whop-price take them.
	price: number;
	currency: string;
};

export type BlueprintPlans = Partial<Record<PlanKey, BlueprintPlan>>;

export function isPlanKey(value: unknown): value is PlanKey {
	return typeof value === "string" && PLAN_KEYS.some((key) => key === value);
}
