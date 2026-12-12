import { createServerFn } from "@tanstack/react-start";
import { currentUser } from "../session.server";
import { activeMembership, recordJob, usageFor } from "./access.server";
import {
	BackendError,
	backendJobStatus,
	jobHandle,
	mockMode,
	openJobHandle,
	startBackendJob,
} from "./backend.server";
import {
	type AppState,
	isPresetId,
	type JobStatus,
	parseSource,
	type Refusal,
	type RefusalCode,
	type Usage,
} from "./shared";

// Anyone can call these with any JSON: each validator only checks the shape,
// and every decision (who, which plan, how many) is made here on the server.

function refuse(code: RefusalCode, message: string): Refusal {
	return { ok: false, code, message };
}

function record(input: unknown): Record<string, unknown> {
	if (typeof input !== "object" || input === null) throw new Error("Bad request");
	return input as Record<string, unknown>;
}

const MEMBERSHIP_UNREAD = "Couldn't check your membership just now. Try again in a minute.";

// Who is here, on which plan, and whether jobs are mocked; the page reads it on load.
export const loadAppState = createServerFn({ method: "GET" }).handler(async (): Promise<AppState> => {
	const mock = mockMode();
	const visitor = await currentUser();
	if (!visitor) return { mock, visitor: null, usage: null };
	const name = visitor.name || visitor.preferred_username || "there";
	try {
		const membership = await activeMembership(visitor);
		return { mock, visitor: { name }, usage: membership ? usageFor(visitor, membership) : null };
	} catch (failure) {
		console.error("[clips] reading the membership failed", failure);
		return { mock, visitor: { name }, usage: null };
	}
});

export const startJob = createServerFn({ method: "POST" })
	.validator((input: { url: string; preset: string }) => {
		const { url, preset } = record(input);
		if (typeof url !== "string" || typeof preset !== "string") throw new Error("Bad request");
		return { url: url.slice(0, 4096), preset: preset.slice(0, 40) };
	})
	.handler(async ({ data }): Promise<{ ok: true; jobId: string; usage: Usage } | Refusal> => {
		const parsed = parseSource(data.url);
		if ("error" in parsed) return refuse("invalid_link", parsed.error);
		if (!isPresetId(data.preset)) return refuse("invalid_preset", "Pick one of the three style presets.");

		const visitor = await currentUser();
		if (!visitor) return refuse("signed_out", "Sign in with Whop to start a job.");

		let membership: Awaited<ReturnType<typeof activeMembership>>;
		try {
			membership = await activeMembership(visitor);
		} catch (failure) {
			console.error("[clips] reading the membership failed", failure);
			return refuse("backend_error", MEMBERSHIP_UNREAD);
		}
		if (!membership) {
			return refuse("no_membership", "You need an active ClipBounty plan to start jobs.");
		}
		const usage = usageFor(visitor, membership);
		if (usage.used >= usage.limit) {
			return refuse(
				"limit_reached",
				`You've used all ${usage.limit} source videos on ${usage.planName} this month.`,
			);
		}

		try {
			const jobId = await startBackendJob({
				url: parsed.source.url,
				preset: data.preset,
				customerId: visitor.sub,
			});
			recordJob(visitor);
			return {
				ok: true,
				jobId: await jobHandle(jobId, visitor.sub),
				usage: { ...usage, used: usage.used + 1 },
			};
		} catch (failure) {
			if (failure instanceof BackendError) return refuse("backend_error", failure.message);
			throw failure;
		}
	});

export const getJobStatus = createServerFn({ method: "GET" })
	.validator((input: { jobId: string }) => {
		const { jobId } = record(input);
		if (typeof jobId !== "string" || jobId.length > 512) throw new Error("Bad request");
		return { jobId };
	})
	.handler(async ({ data }): Promise<{ ok: true; job: JobStatus } | Refusal> => {
		const visitor = await currentUser();
		if (!visitor) return refuse("signed_out", "Your session ended. Sign in again to see this job.");
		const jobId = await openJobHandle(data.jobId, visitor.sub);
		if (!jobId) return refuse("not_found", "This job wasn't found.");
		try {
			const job = await backendJobStatus(jobId);
			return job ? { ok: true, job } : refuse("not_found", "This job wasn't found.");
		} catch (failure) {
			if (failure instanceof BackendError) return refuse("backend_error", failure.message);
			throw failure;
		}
	});
