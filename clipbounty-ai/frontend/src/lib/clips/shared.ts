// Safe in the browser: what the demo page and the clip server functions share.

export const PRESETS = [
	{
		id: "podcast-split",
		name: "Podcast Split-Screen",
		desc: "Two speakers stacked top and bottom, captions across the middle.",
		tile: "tile--split",
	},
	{
		id: "bold-captions",
		name: "High-Contrast Bold Captions",
		desc: "One speaker, big word-by-word captions in heavy type.",
		tile: "tile--bold",
	},
	{
		id: "clean-reaction",
		name: "Clean Reaction",
		desc: "Face-tracked single frame with small, clean captions.",
		tile: "tile--b tile--clean",
	},
] as const;

export type PresetId = (typeof PRESETS)[number]["id"];

export function isPresetId(value: unknown): value is PresetId {
	return PRESETS.some((preset) => preset.id === value);
}

// The stages a job reports, in order. A backend stage that isn't listed here
// is shown by its own name.
export const STAGES = [
	{ id: "transcribing", name: "Transcribing", detail: "Turning speech into timestamped text" },
	{ id: "finding_moments", name: "Finding viral moments", detail: "Scoring hooks and picking the top segments" },
	{ id: "cropping", name: "9:16 face-tracked crop", detail: "Keeping the speaker in a vertical frame" },
	{ id: "captions", name: "Animated captions", detail: "Burning in word-by-word captions" },
	{ id: "variations", name: "Unique variations", detail: "Giving every clip its own visual and audio tweaks" },
] as const;

export type Source = { url: string; platform: "YouTube" | "Twitch" | "Kick" };

const YOUTUBE_ID = /^[\w-]{11}$/;

// The one link check, run in the page for a quick answer and again on the
// server, which is the one that counts.
export function parseSource(raw: string): { source: Source } | { error: string } {
	const text = raw.trim();
	if (!text) return { error: "Paste a YouTube or stream link to start." };
	if (text.length > 2048) return { error: "That link is too long." };
	let url: URL;
	try {
		url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
	} catch {
		return { error: "That doesn't look like a link. Paste the full URL of the video or stream." };
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") {
		return { error: "Paste a YouTube, Twitch or Kick link." };
	}
	const host = url.hostname.replace(/^(www\.|m\.)/, "").toLowerCase();
	const path = url.pathname;
	if (host === "youtube.com" || host === "youtu.be") {
		const id =
			host === "youtu.be"
				? path.slice(1).split("/")[0]
				: path === "/watch"
					? (url.searchParams.get("v") ?? "")
					: (path.match(/^\/(?:live|shorts|embed)\/([^/]+)/)?.[1] ?? "");
		if (!YOUTUBE_ID.test(id)) {
			return { error: "That YouTube link doesn't point to a video. Use one like youtube.com/watch?v=…" };
		}
		return { source: { url: `https://www.youtube.com/watch?v=${id}`, platform: "YouTube" } };
	}
	if (host === "twitch.tv") {
		if (/^\/videos\/\d+\/?$/.test(path) || /^\/\w{3,25}\/?$/.test(path)) {
			return { source: { url: `https://www.twitch.tv${path.replace(/\/$/, "")}`, platform: "Twitch" } };
		}
		return { error: "Use a Twitch VOD link like twitch.tv/videos/123… or a channel link." };
	}
	if (host === "kick.com") {
		if (/^\/[\w-]+(\/videos?\/[\w-]+)?\/?$/.test(path)) {
			return { source: { url: `https://kick.com${path.replace(/\/$/, "")}`, platform: "Kick" } };
		}
		return { error: "Use a Kick VOD or channel link." };
	}
	return { error: "Paste a YouTube, Twitch or Kick link." };
}

export type Clip = {
	id: string;
	// The MP4, or null while there is none to fetch (mock mode).
	url: string | null;
	thumbnailUrl: string | null;
	duration: number;
	score: number;
	hash: string;
};

export type JobStatus = {
	status: "queued" | "processing" | "done" | "failed";
	stage: string;
	progress: number;
	error: string | null;
	clips: Clip[];
};

export type Usage = { planName: string; limit: number; used: number };

// Why a start or a status read was refused; the page words each one.
export type RefusalCode =
	| "invalid_link"
	| "invalid_preset"
	| "signed_out"
	| "no_membership"
	| "limit_reached"
	| "backend_error"
	| "not_found";

export type Refusal = { ok: false; code: RefusalCode; message: string };

export type AppState = {
	mock: boolean;
	visitor: { name: string } | null;
	usage: Usage | null;
};
