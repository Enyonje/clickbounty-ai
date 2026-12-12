import { brand } from "../../blueprint/brand";
import markSvg from "../../../public/logo-mark.svg?raw";
import { siteColors } from "../../blueprint/palette";

// The mark, inline from the one mark file in public/: a roof over a play
// button, drawn in currentColor, which the logo's styles set to the primary.
const MARK = markSvg.trim();

// The tab icon, drawn from the palette in theme.css on every render so a rebrand has no
// icon file to replace: the mark in the primary.
export function faviconHref(): string {
	const svg = MARK.replaceAll("currentColor", siteColors.primary);
	return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

// The one logo: the mark beside the name in the page's font. `className`
// picks the look: the page's own `brand` class on the home page (page.css),
// `chrome-logo` on checkout and order complete (site-chrome.css).
export function Logo(props: { className: string; href: string; label?: string }) {
	return (
		<a className={props.className} href={props.href} aria-label={props.label ?? `${brand.name} home`}>
			<span className="logo-mark" aria-hidden="true" dangerouslySetInnerHTML={{ __html: MARK }} />
			<span>{brand.name}</span>
		</a>
	);
}
