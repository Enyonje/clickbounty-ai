import { brand } from "../../blueprint/brand";
import { mailtoHref } from "../../blueprint/brand-text";
import { Logo } from "./Logo";
import { DEMO_LINK, SECTIONS, sectionHref } from "./SiteHeader";

type FooterLink = { label: string; href: string };

// The site's one footer. `page` is the home page's footer (styled by
// page.css, rendered into page.html on the server); `compact` is the quiet
// footer on checkout and order complete: the template's policy links (if
// any), then the name, email and a link home (`className` is the template's
// own class, the line's look is site-chrome.css).
export function SiteFooter(
	props:
		| { variant: "page"; onHome?: boolean }
		| { variant: "compact"; className: string; links: FooterLink[] },
) {
	const year = new Date().getFullYear();
	if (props.variant === "compact") {
		return (
			<footer className={`chrome-foot ${props.className}`}>
				{props.links.map((link) => (
					<a key={link.href} href={link.href}>
						{link.label}
					</a>
				))}
				<p className="chrome-foot-line">
					<span>{`© ${year} ${brand.name}`}</span>
					<a href={mailtoHref()}>{brand.email}</a>
					<a href="/" aria-label={`${brand.name} home`}>
						{brand.domain}
					</a>
				</p>
			</footer>
		);
	}
	const onHome = props.onHome ?? true;
	return (
		<footer className="site-footer">
			<div className="wrap">
				<div className="footer-grid">
					<div>
						<Logo className="brand" href={onHome ? "#main" : "/"} />
						<p className="small muted">{brand.tagline}</p>
					</div>
					<ul className="footer-links">
						{SECTIONS.map((section) => (
							<li key={section.href}>
								<a href={sectionHref(section.href, onHome)}>{section.label}</a>
							</li>
						))}
						<li>
							<a href={DEMO_LINK.href}>{DEMO_LINK.label}</a>
						</li>
					</ul>
				</div>
				<div className="footer-meta">
					<span>{`© ${year} ${brand.name}. All rights reserved.`}</span>
					<a href={mailtoHref()}>{brand.email}</a>
				</div>
			</div>
		</footer>
	);
}
