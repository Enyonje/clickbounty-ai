import { brand } from "../../blueprint/brand";
import { type PlanKey, PLAN_KEYS } from "../../blueprint/plans";
import { findBlueprintPlans } from "../../blueprint/plans.server";
import { pageRead, storefrontAccountId } from "../../whop.server";
import type { WhopVisitor } from "../session.server";
import type { Usage } from "./shared";

// Source videos a plan may start per billing month.
export const MONTHLY_LIMITS: Record<PlanKey, number> = {
	starter: 10,
	standard: 40,
	pro: 120,
};

// Statuses that still give access: a canceling membership runs to its period end.
const ACTIVE = new Set(["active", "trialing", "canceling"]);

export type Membership = { plan: PlanKey; periodStart: number };

function monthStart(now = new Date()): number {
	return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
}

// The visitor's best active membership to this site's product, read with the
// company key, or null.
export async function activeMembership(visitor: WhopVisitor): Promise<Membership | null> {
	const plans = await findBlueprintPlans();
	const productId = Object.values(plans).find(Boolean)?.productId;
	if (!productId) {
		console.warn("[clips] no product found for this site; nobody can start jobs");
		return null;
	}
	const page = await pageRead((client, options) =>
		client.memberships.list(
			{ account_id: storefrontAccountId(), user_id: visitor.sub, product_id: productId, first: 50 },
			options,
		),
	);
	let best: Membership | null = null;
	for (const membership of page.data) {
		if (!ACTIVE.has(membership.status)) continue;
		// A plan this site doesn't list (an old or custom one) gets the smallest limit.
		const plan = PLAN_KEYS.find((key) => plans[key]?.id === membership.plan_id) ?? "starter";
		const started = membership.current_period_start ? Date.parse(membership.current_period_start) : Number.NaN;
		const candidate = { plan, periodStart: Number.isFinite(started) ? started : monthStart() };
		if (!best || MONTHLY_LIMITS[candidate.plan] > MONTHLY_LIMITS[best.plan]) best = candidate;
	}
	return best;
}

// Jobs started, per visitor, kept in this isolate's memory: a simple count
// that resets when the isolate is recycled and isn't shared between isolates.
// A database (or the backend counting by customer_id) makes it exact.
const started = new Map<string, number[]>();

function windowStart(membership: Membership): number {
	// A period longer than a month (a yearly plan) still counts by month.
	return Math.max(membership.periodStart, monthStart());
}

export function usageFor(visitor: WhopVisitor, membership: Membership): Usage {
	const since = windowStart(membership);
	const kept = (started.get(visitor.sub) ?? []).filter((at) => at >= since);
	started.set(visitor.sub, kept);
	return {
		planName: brand.plans[membership.plan].name,
		limit: MONTHLY_LIMITS[membership.plan],
		used: kept.length,
	};
}

export function recordJob(visitor: WhopVisitor) {
	const kept = started.get(visitor.sub) ?? [];
	kept.push(Date.now());
	started.set(visitor.sub, kept);
}
