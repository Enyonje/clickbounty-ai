import { rgbTriplet, themeVars } from "../../blueprint/palette";

// Colours are set once, in the palette block of src/blueprint/theme.css. This only adds what
// CSS can't work out from them: the rgb triplets that rgba(var(--color-*-rgb), a) tints read
// and the drawn ticks. Rendered in the document head by __root.tsx.
const NAMES = ["accent-2", "line-tint", "primary", "primary-ink", "walnut50"] as const;

export function BrandColors() {
	const values = themeVars(NAMES);
	const vars = [
		`--color-primary-rgb:${rgbTriplet(values["primary"], ", ")}`,
		`--color-accent-2-rgb:${rgbTriplet(values["accent-2"], ", ")}`,
		`--color-walnut50-rgb:${rgbTriplet(values["walnut50"], ", ")}`,
		`--color-line-tint-rgb:${rgbTriplet(values["line-tint"], ", ")}`,
		`--color-tick:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 12 12' fill='none' stroke='${encodeURIComponent(values["primary-ink"])}' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M2.5 6.2 5 8.5 9.5 3.5'/%3E%3C/svg%3E")`,
	];
	return <style dangerouslySetInnerHTML={{ __html: `:root{${vars.join(";")}}` }} />;
}

// A theme colour as a plain #rrggbb from the live stylesheet, for the one consumer that can't
// take var(): Whop Elements' fields render in their own frame. Empty on the server, where
// nothing is drawn.
export function themeValue(name: string): string {
	if (typeof document === "undefined") return "";
	const probe = document.createElement("span");
	probe.style.color = `var(${name})`;
	document.body.append(probe);
	const resolved = getComputedStyle(probe).color;
	probe.remove();
	const canvas = document.createElement("canvas");
	canvas.width = canvas.height = 1;
	const ctx = canvas.getContext("2d");
	if (!ctx) return resolved;
	ctx.fillStyle = resolved;
	ctx.fillRect(0, 0, 1, 1);
	const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
	return `#${[r, g, b].map((x) => x.toString(16).padStart(2, "0")).join("")}`;
}
