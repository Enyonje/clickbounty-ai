import { brand } from "../../blueprint/brand";
import { Logo } from "./Logo";

export const SECTIONS = [
	{ href: "#how", label: "How it works" },
	{ href: "#features", label: "Features" },
	{ href: "#plans", label: "Pricing" },
	{ href: "#faq", label: "FAQ" },
];

export const DEMO_LINK = { href: "/app", label: "Try the demo" };

// Section links point into the home page; off it they need the home path.
export function sectionHref(href: string, onHome: boolean): string {
	return onHome ? href : `/${href}`;
}

// The site's one header. `page` is the home page's sticky bar and the phone
// menu panel the page script opens (styled by page.css, rendered into
// page.html on the server; page.server.ts wires its `href="#plans"
// data-plan` buttons to brand.ctaPlan's checkout); `compact` is the logo
// linking home in the checkout or order-complete template's header
// (`className` is that template's own header class). The demo page renders
// `page` off the home page with `onHome={false}` and its own wired `cta`.
export function SiteHeader(
	props:
		| { variant: "page"; onHome?: boolean; cta?: Record<string, string> }
		| { variant: "compact"; className: string },
) {
	if (props.variant === "compact") {
		return (
			<header className={props.className}>
				<Logo className="chrome-logo" href="/" label="Back to store" />
			</header>
		);
	}
	const onHome = props.onHome ?? true;
	const cta = props.cta ?? { href: "#plans", "data-plan": brand.ctaPlan };
	return (
		<header className="site-header">
			<div className="site-header__inner">
				<Logo className="brand" href={onHome ? "#main" : "/"} />
				<nav className="nav" aria-label="Primary">
					{SECTIONS.map((section) => (
						<a key={section.href} className="nav__link" href={sectionHref(section.href, onHome)}>
							{section.label}
						</a>
					))}
					<a className="nav__link" href={DEMO_LINK.href}>
						{DEMO_LINK.label}
					</a>
					<a className="button button--primary button--sm nav__cta" {...cta}>
						{brand.ctaLabel}
					</a>
				</nav>
				<button
					className="menu-toggle"
					type="button"
					aria-expanded="false"
					aria-controls="site-menu"
					data-menu-toggle=""
				>
					Menu
				</button>
				<div className="menu-panel" id="site-menu" hidden data-menu-panel="">
					{SECTIONS.map((section) => (
						<a key={section.href} href={sectionHref(section.href, onHome)}>
							{section.label}
						</a>
					))}
					<a href={DEMO_LINK.href}>{DEMO_LINK.label}</a>
					<a className="button button--primary button--sm" {...cta}>
						{brand.ctaLabel}
					</a>
				</div>
			</div>
		</header>
	);
}
