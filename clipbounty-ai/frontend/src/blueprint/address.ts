// The site's own address, read from where the page is served, so a copy of this
// site shows its own address and never the one it was copied from. To show a
// custom domain or a real inbox, set `domain` or `email` in brand.ts.

let served = typeof window === "undefined" ? "" : window.location.host;

// The server calls this with the request's host before it renders a page.
export function servedAt(host: string): void {
	if (host) served = host;
}

export function servedHost(): string {
	return served;
}

export function siteDomain(typed: string): string {
	return typed || served;
}

export function siteEmail(typedEmail: string, typedDomain: string): string {
	const domain = siteDomain(typedDomain);
	return typedEmail || (domain ? `hello@${domain}` : "");
}
