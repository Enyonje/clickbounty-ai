import "@tanstack/react-router";

declare module "@tanstack/react-router" {
	interface StaticDataRouteOption {
		/**
		 * Where a funnel page sends the buyer next, as page paths: one for a plain step, two for an
		 * offer the buyer can accept or decline. The website editor draws these steps as arrows.
		 */
		funnel?: { next: string[] };
		/** The page's stable id: `pg_` plus 12 letters and digits, unique in the site. */
		pageId?: string;
	}
}
