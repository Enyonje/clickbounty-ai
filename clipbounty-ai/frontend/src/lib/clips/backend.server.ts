import { type Clip, type JobStatus, type PresetId, STAGES } from "./shared";

// The clipping backend. With CLIP_API_URL set, jobs go to it with
// CLIP_API_KEY as a bearer token; without it, a mock answers from the job
// handle alone, so any isolate can serve any poll.

const API_TIMEOUT_MS = 15_000;

export function mockMode(): boolean {
	return !process.env.CLIP_API_URL;
}

function apiBase(): string {
	return (process.env.CLIP_API_URL ?? "").replace(/\/+$/, "");
}

function apiHeaders(): Record<string, string> {
	return {
		Authorization: `Bearer ${process.env.CLIP_API_KEY ?? ""}`,
		accept: "application/json",
	};
}

export class BackendError extends Error {}

// ---------------------------------------------------------------- job handles

// The page holds `<job id>.<signature>`, signed over the job id and the
// visitor who started it, so a handle is useless to anyone else.
function base64url(bytes: ArrayBuffer | Uint8Array): string {
	const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
	return btoa(String.fromCharCode(...view))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

function signingKey(): Promise<CryptoKey> {
	const secret = process.env.CLIP_API_KEY || `clipbounty-mock:${process.env.APP_ID ?? ""}`;
	return crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign", "verify"],
	);
}

async function signature(jobId: string, userId: string): Promise<string> {
	const mac = await crypto.subtle.sign(
		"HMAC",
		await signingKey(),
		new TextEncoder().encode(`${jobId}\n${userId}`),
	);
	return base64url(mac).slice(0, 32);
}

export async function jobHandle(jobId: string, userId: string): Promise<string> {
	return `${jobId}.${await signature(jobId, userId)}`;
}

// The job id inside a handle this visitor was given, or null.
export async function openJobHandle(handle: string, userId: string): Promise<string | null> {
	const dot = handle.lastIndexOf(".");
	if (dot <= 0) return null;
	const jobId = handle.slice(0, dot);
	const given = handle.slice(dot + 1);
	const expected = await signature(jobId, userId);
	if (given.length !== expected.length) return null;
	let diff = 0;
	for (let i = 0; i < given.length; i++) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
	return diff === 0 ? jobId : null;
}

// ---------------------------------------------------------------------- mock

const MOCK_STAGE_MS = [2200, 2000, 1800, 1600, 1400];
const MOCK_TOTAL_MS = MOCK_STAGE_MS.reduce((sum, ms) => sum + ms, 0);
const MOCK_PREFIX = "mock_";

// FNV-1a with a final mix, so nearby inputs ("url#1", "url#2") land far apart.
function hashText(text: string): number {
	let h = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		h ^= text.charCodeAt(i);
		h = Math.imul(h, 0x01000193);
	}
	h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
	h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
	return (h ^ (h >>> 16)) >>> 0;
}

function mockStart(url: string, preset: PresetId): string {
	return `${MOCK_PREFIX}${Date.now().toString(36)}_${hashText(`${url}|${preset}`).toString(36)}`;
}

function mockClips(seed: string): Clip[] {
	let score = 90 + (hashText(seed) % 8);
	return Array.from({ length: 10 }, (_, index) => {
		const h = hashText(`${seed}#${index}`);
		const clip: Clip = {
			id: `${seed}-${index + 1}`,
			url: null,
			thumbnailUrl: null,
			duration: 30 + (h % 26),
			score,
			hash: h.toString(16).padStart(8, "0"),
		};
		score -= 1 + (h % 3);
		return clip;
	});
}

function mockStatus(jobId: string): JobStatus | null {
	const match = jobId.match(/^mock_([0-9a-z]+)_([0-9a-z]+)$/);
	if (!match) return null;
	const startedAt = Number.parseInt(match[1], 36);
	const elapsed = Date.now() - startedAt;
	if (!Number.isFinite(startedAt) || elapsed < 0) return null;
	if (elapsed >= MOCK_TOTAL_MS) {
		return { status: "done", stage: "done", progress: 1, error: null, clips: mockClips(match[2]) };
	}
	let left = elapsed;
	let stage = 0;
	while (left >= MOCK_STAGE_MS[stage]) {
		left -= MOCK_STAGE_MS[stage];
		stage++;
	}
	return {
		status: elapsed < 400 ? "queued" : "processing",
		stage: STAGES[stage].id,
		progress: elapsed / MOCK_TOTAL_MS,
		error: null,
		clips: [],
	};
}

// --------------------------------------------------------------------- real

function httpUrl(value: unknown): string | null {
	if (typeof value !== "string") return null;
	try {
		const url = new URL(value);
		return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
	} catch {
		return null;
	}
}

function finite(value: unknown, fallback = 0): number {
	return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

const STATUSES = new Set(["queued", "processing", "done", "failed"]);

// The backend's answer, read field by field: nothing it sends reaches the page
// unchecked.
function statusOf(body: unknown): JobStatus {
	const record = (body ?? {}) as Record<string, unknown>;
	const status = STATUSES.has(String(record.status)) ? (record.status as JobStatus["status"]) : "processing";
	const clips = Array.isArray(record.clips) ? record.clips : [];
	return {
		status,
		stage: typeof record.stage === "string" ? record.stage.slice(0, 80) : "",
		progress: Math.min(1, Math.max(0, finite(record.progress))),
		error: typeof record.error === "string" ? record.error.slice(0, 300) : null,
		clips: clips.slice(0, 20).map((item: unknown, index): Clip => {
			const clip = (item ?? {}) as Record<string, unknown>;
			return {
				id: typeof clip.id === "string" || typeof clip.id === "number" ? String(clip.id) : String(index + 1),
				url: httpUrl(clip.url),
				thumbnailUrl: httpUrl(clip.thumbnail_url),
				duration: Math.max(0, Math.round(finite(clip.duration))),
				score: Math.min(100, Math.max(0, Math.round(finite(clip.score)))),
				hash: typeof clip.hash === "string" ? clip.hash.slice(0, 64) : "",
			};
		}),
	};
}

async function call(path: string, init: RequestInit = {}): Promise<Response> {
	try {
		return await fetch(`${apiBase()}${path}`, {
			...init,
			headers: { ...apiHeaders(), ...(init.headers as Record<string, string> | undefined) },
			signal: AbortSignal.timeout(API_TIMEOUT_MS),
		});
	} catch (failure) {
		console.error("[clips] backend unreachable", path, failure);
		throw new BackendError("The clipping service didn't answer. Try again in a minute.");
	}
}

// ------------------------------------------------------------------ the API

export async function startBackendJob(input: { url: string; preset: PresetId; customerId: string }): Promise<string> {
	if (mockMode()) return mockStart(input.url, input.preset);
	const response = await call("/jobs", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ url: input.url, preset: input.preset, customer_id: input.customerId }),
	});
	if (!response.ok) {
		console.error("[clips] starting a job failed", response.status);
		throw new BackendError("The clipping service couldn't start this job. Try again in a minute.");
	}
	const body = (await response.json().catch(() => null)) as { job_id?: unknown } | null;
	const jobId = body?.job_id;
	if (typeof jobId !== "string" && typeof jobId !== "number") {
		throw new BackendError("The clipping service gave no job id. Try again in a minute.");
	}
	return String(jobId);
}

// The job's status, or null when the backend doesn't know it.
export async function backendJobStatus(jobId: string): Promise<JobStatus | null> {
	if (jobId.startsWith(MOCK_PREFIX)) return mockMode() ? mockStatus(jobId) : null;
	if (mockMode()) return null;
	const response = await call(`/jobs/${encodeURIComponent(jobId)}`);
	if (response.status === 404) return null;
	if (!response.ok) {
		console.error("[clips] reading a job failed", response.status);
		throw new BackendError("Couldn't read this job's progress. Retrying…");
	}
	return statusOf(await response.json().catch(() => null));
}

// The zip of a finished job, passed through without buffering: a redirect the
// backend gives (a signed storage link) is handed to the browser as is.
export async function backendDownload(jobId: string): Promise<Response> {
	if (jobId.startsWith(MOCK_PREFIX)) {
		const status = mockMode() ? mockStatus(jobId) : null;
		if (!status || status.status !== "done") return new Response("Not ready", { status: 404 });
		const lines = [
			"ClipBounty preview demo",
			"Mock mode is on (CLIP_API_URL is not set), so no MP4s were made.",
			"With the clipping backend connected, this link downloads a zip of every clip.",
			"",
			...status.clips.map((clip, i) => `Clip ${i + 1}: ${clip.duration}s, score ${clip.score}, hash ${clip.hash}`),
		];
		return new Response(lines.join("\n"), {
			headers: {
				"content-type": "text/plain; charset=utf-8",
				"content-disposition": `attachment; filename="clipbounty-demo-${jobId.slice(-8)}.txt"`,
			},
		});
	}
	if (mockMode()) return new Response("Not found", { status: 404 });
	const upstream = await call(`/jobs/${encodeURIComponent(jobId)}/download`, {
		redirect: "manual",
		headers: { accept: "application/zip, */*" },
	});
	const location = upstream.headers.get("location");
	if (upstream.status >= 300 && upstream.status < 400 && location) {
		return new Response(null, {
			status: 302,
			headers: { Location: new URL(location, `${apiBase()}/`).toString(), "cache-control": "no-store" },
		});
	}
	if (!upstream.ok || !upstream.body) {
		console.error("[clips] download failed", upstream.status);
		return new Response("The download isn't available yet.", { status: upstream.status === 404 ? 404 : 502 });
	}
	const headers = new Headers({ "cache-control": "no-store" });
	headers.set("content-type", upstream.headers.get("content-type") ?? "application/zip");
	headers.set(
		"content-disposition",
		upstream.headers.get("content-disposition") ?? `attachment; filename="clipbounty-${jobId}.zip"`,
	);
	const length = upstream.headers.get("content-length");
	if (length) headers.set("content-length", length);
	return new Response(upstream.body, { status: 200, headers });
}
