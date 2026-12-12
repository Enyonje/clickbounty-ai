// Fills `{{path.to.value}}` tokens in the page HTML on the server, so the
// served page is complete with JavaScript off. Values are HTML-escaped; `raw`
// tokens (server-rendered components) are inserted as they are. A token with
// no value is left out and logged, never shown to a visitor.

// Nested objects and arrays; a token names a path to a string or number.
export type TokenTree = { [key: string]: unknown };

const TOKEN = /\{\{\s*([A-Za-z0-9_.]+)\s*\}\}/g;

function escapeHtml(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");
}

function lookup(tree: TokenTree, path: string): string | null {
	let node: unknown = tree;
	for (const part of path.split(".")) {
		if (node === null || typeof node !== "object") return null;
		node = (node as Record<string, unknown>)[part];
	}
	return typeof node === "string" || typeof node === "number" ? String(node) : null;
}

export function fillTokens(
	html: string,
	values: TokenTree,
	raw: Record<string, string> = {},
): string {
	return html.replace(TOKEN, (_match, path: string) => {
		if (path in raw) return raw[path];
		const value = lookup(values, path);
		if (value === null) {
			console.warn(`[blueprint] page token {{${path}}} has no value`);
			return "";
		}
		return escapeHtml(value);
	});
}
