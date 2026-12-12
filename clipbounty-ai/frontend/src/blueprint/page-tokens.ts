import { brand } from "./brand";
import type { TokenTree } from "./tokens";

// The values page.html's tokens name, all from brand.ts:
//   {{brand.<field>}}          brand.email, brand.fromLine, brand.billing.intro ...
//   {{plan.<key>.<field>}}     a plan's name, amount, per and perDay; the
//                              price figures are derived from its price and
//                              interval
export function pageTokens(): TokenTree {
	return {
		brand,
		plan: brand.plans,
	};
}
