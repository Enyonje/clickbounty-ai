// The site's colors are defined once, in the palette block of theme.css. This reads
// them for the code that needs concrete values (the favicon and logo mark, order
// complete, the checkout's Whop Elements, rgb triplets). Never put a color in here.
import themeCss from "./theme.css?raw";

const RENAMED: Record<string, string> = { accent: "accent-2" };

export function varName(key: string): string {
	const name = key.includes("-") ? key : RENAMED[key] ?? key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`).replace(/(\D)(\d)/g, "$1-$2");
	return name;
}

function declarations(): Map<string, string> {
	const css = themeCss.replace(/\/\*[\s\S]*?\*\//g, "");
	const out = new Map<string, string>();
	for (const m of css.matchAll(/(--color-[a-z0-9-]+)\s*:\s*([^;]+);/g)) out.set(m[1], m[2].trim());
	return out;
}

type Rgb = [number, number, number];

function parse(value: string): Rgb | null {
	if (value === "black") return [0, 0, 0];
	const hex = value.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
	if (hex) {
		const h = hex[1].length === 3 ? [...hex[1]].map((c) => c + c).join("") : hex[1];
		return [0, 2, 4].map((i) => Number.parseInt(h.slice(i, i + 2), 16)) as Rgb;
	}
	const fn = value.match(/^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/);
	return fn ? [Number(fn[1]), Number(fn[2]), Number(fn[3])] : null;
}

function toHex(c: Rgb): string {
	return `#${c.map((x) => Math.round(Math.max(0, Math.min(255, x))).toString(16).padStart(2, "0")).join("")}`;
}

function split(args: string): string[] {
	const parts: string[] = [];
	let depth = 0;
	let cur = "";
	for (const ch of args) {
		if (ch === "(") depth++;
		if (ch === ")") depth--;
		if (ch === "," && depth === 0) {
			parts.push(cur.trim());
			cur = "";
		} else cur += ch;
	}
	parts.push(cur.trim());
	return parts;
}

function resolve(value: string, decl: Map<string, string>, depth = 0): string {
	if (depth > 12) return value;
	let v = value.trim();
	for (;;) {
		const m = v.match(/^var\(\s*(--[a-z0-9-]+)\s*(?:,\s*(.*))?\)$/);
		if (!m) break;
		const next = decl.get(m[1]) ?? m[2];
		if (next === undefined) return v;
		v = next.trim();
	}
	const mix = v.match(/^color-mix\(\s*in srgb\s*,\s*(.*)\)$/);
	if (mix) {
		const parts = split(mix[1]);
		if (parts.length === 2) {
			const read = (s: string): [Rgb | null, number | null] => {
				const pm = s.match(/^(.*?)\s+(\d+(?:\.\d+)?)%$/);
				const color = resolve((pm ? pm[1] : s).trim(), decl, depth + 1);
				return [parse(color), pm ? Number(pm[2]) : null];
			};
			const [a, pa] = read(parts[0]);
			const [b, pb] = read(parts[1]);
			if (a && b) {
				const wa = pa ?? (pb === null ? 50 : 100 - pb);
				const t = wa / 100;
				return toHex(a.map((x, i) => x * t + b[i] * (1 - t)) as Rgb);
			}
		}
	}
	return v;
}

export function themeColors<K extends string>(keys: readonly K[]): Record<K, string> {
	const decl = declarations();
	const out = {} as Record<K, string>;
	for (const key of keys) out[key] = resolve(`var(--color-${varName(key)})`, decl);
	return out;
}

export function rgbTriplet(value: string, sep = ", "): string {
	const c = parse(value);
	return (c ?? [0, 0, 0]).join(sep);
}

// The same, by variable name: "accent-2" reads --color-accent-2.
export function themeVars<K extends string>(names: readonly K[]): Record<K, string> {
	const decl = declarations();
	const out = {} as Record<K, string>;
	for (const name of names) out[name] = resolve(`var(--color-${name})`, decl);
	return out;
}

export const siteColors = themeColors(["primary"] as const);
