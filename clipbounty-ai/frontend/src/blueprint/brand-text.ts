import { brand } from "./brand";

// Text built from brand.ts, shared by the footer, checkout and order complete.

export function mailtoHref(subject?: string, body?: string): string {
	const query = [
		subject ? `subject=${encodeURIComponent(subject)}` : "",
		body ? `body=${encodeURIComponent(body)}` : "",
	].filter(Boolean);
	return `mailto:${brand.email}${query.length ? `?${query.join("&")}` : ""}`;
}
