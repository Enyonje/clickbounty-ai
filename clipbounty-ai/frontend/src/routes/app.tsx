import { createFileRoute } from "@tanstack/react-router";
import { type FormEvent, useEffect, useRef, useState } from "react";
import pageCss from "../blueprint/page.css?url";
import appCss from "../blueprint/app.css?url";
import { brand } from "../blueprint/brand";
import { loadPlans } from "../blueprint/plans.functions";
import { isPlanKey } from "../blueprint/plans";
import { planAttrs } from "../blueprint/wiring";
import { SiteFooter } from "../components/brand/SiteFooter";
import { SiteHeader } from "../components/brand/SiteHeader";
import { trackPixel } from "../lib/checkout/pixel";
import { getJobStatus, loadAppState, startJob } from "../lib/clips/clips.functions";
import {
	type AppState,
	type Clip,
	type JobStatus,
	PRESETS,
	type PresetId,
	parseSource,
	type Source,
	STAGES,
} from "../lib/clips/shared";

export const Route = createFileRoute("/app")({
	staticData: { pageId: "pg_GbJveSMtECo1" },
	loader: async () => {
		const [plans, state] = await Promise.all([loadPlans(), loadAppState()]);
		return { plans, state };
	},
	head: () => ({
		meta: [
			{ title: `Bulk clipper: turn one stream into 10 clips | ${brand.name}` },
			{
				name: "description",
				content: `Paste a YouTube or stream link, pick a style preset and get a grid of 9:16 clips with captions, virality scores and unique hashes, ready to download or post.`,
			},
		],
		links: [
			{ rel: "stylesheet", href: pageCss },
			{ rel: "stylesheet", href: appCss },
		],
	}),
	component: AppPage,
});

const POLL_MS = 3000;
// Status reads that fail in a row before the page stops waiting.
const POLL_FAILURES_ALLOWED = 5;
const SIGN_IN_HREF = "/api/oauth/login?redirect_to=/app";

const SAMPLE_ACCOUNTS = [
	{ id: "tt", handle: "@yourclips", platform: "TikTok" },
	{ id: "yt", handle: "@yourclips", platform: "YouTube Shorts" },
	{ id: "ig", handle: "@yourclips.daily", platform: "Instagram Reels" },
];

const EXAMPLES = [
	"https://www.youtube.com/watch?v=dQw4w9WgXcQ",
	"https://youtu.be/jNQXAC9IVRw",
	"https://www.twitch.tv/videos/1234567890",
];

type Problem = {
	code: "invalid_link" | "invalid_preset" | "signed_out" | "no_membership" | "limit_reached" | "job_failed" | "backend_error" | "not_found" | "auth_failed";
	message: string;
};

type Phase =
	| { kind: "input" }
	| { kind: "processing"; handle: string; source: Source; preset: PresetId; job: JobStatus | null }
	| { kind: "results"; handle: string; source: Source; preset: PresetId; clips: Clip[] };

function clock(seconds: number): string {
	const m = Math.floor(seconds / 60);
	const s = seconds % 60;
	return `${m}:${String(s).padStart(2, "0")}`;
}

function downloadAllHref(handle: string): string {
	return `/api/jobs/${encodeURIComponent(handle)}/download`;
}

function AppPage() {
	const { plans, state: loadedState } = Route.useLoaderData();
	const ctaKey = brand.ctaPlan;
	const ctaPlan = isPlanKey(ctaKey) ? plans[ctaKey] : undefined;
	const cta =
		isPlanKey(ctaKey) && ctaPlan ? planAttrs(ctaKey, ctaPlan) : { href: "/#plans" };

	const [state, setState] = useState<AppState>(loadedState);
	const [phase, setPhase] = useState<Phase>({ kind: "input" });
	const [link, setLink] = useState("");
	const [linkError, setLinkError] = useState("");
	const [preset, setPreset] = useState<PresetId>("podcast-split");
	const [problem, setProblem] = useState<Problem | null>(null);
	const [starting, setStarting] = useState(false);
	const [toast, setToast] = useState("");
	const [posted, setPosted] = useState<Record<string, number>>({});
	const [posting, setPosting] = useState<string[] | null>(null);
	const [chosen, setChosen] = useState<string[]>(SAMPLE_ACCOUNTS.map((a) => a.id));
	const dialogRef = useRef<HTMLDialogElement>(null);
	const headingRef = useRef<HTMLHeadingElement>(null);
	const panelRef = useRef<HTMLDivElement>(null);

	useEffect(() => setState(loadedState), [loadedState]);

	useEffect(() => {
		import("../blueprint/page-script.js").catch((failure) => {
			console.warn("[app] the page script didn't load; the menu stays closed", failure);
		});
		if (new URLSearchParams(window.location.search).get("error") === "auth_failed") {
			setProblem({ code: "auth_failed", message: "Sign-in didn't finish. Try signing in again." });
		}
	}, []);

	// Poll the job every few seconds until it finishes, fails or can't be read.
	const handle = phase.kind === "processing" ? phase.handle : null;
	useEffect(() => {
		if (!handle) return;
		let stopped = false;
		let failures = 0;
		let timer: number | undefined;
		const poll = async () => {
			let answer: Awaited<ReturnType<typeof getJobStatus>> | null = null;
			try {
				answer = await getJobStatus({ data: { jobId: handle } });
			} catch (failure) {
				console.warn("[app] reading the job failed", failure);
			}
			if (stopped) return;
			if (answer?.ok) {
				failures = 0;
				const job = answer.job;
				if (job.status === "done") {
					setPhase((current) =>
						current.kind === "processing" && current.handle === handle
							? { kind: "results", handle, source: current.source, preset: current.preset, clips: job.clips }
							: current,
					);
					return;
				}
				if (job.status === "failed") {
					setProblem({ code: "job_failed", message: job.error || "This job failed before the clips were ready." });
					setPhase({ kind: "input" });
					return;
				}
				setPhase((current) =>
					current.kind === "processing" && current.handle === handle ? { ...current, job } : current,
				);
			} else if (answer && answer.code !== "backend_error") {
				setProblem({ code: answer.code, message: answer.message });
				setPhase({ kind: "input" });
				return;
			} else if (++failures >= POLL_FAILURES_ALLOWED) {
				setProblem({
					code: "backend_error",
					message: answer?.message ?? "Lost touch with the clipping service. Try the job again.",
				});
				setPhase({ kind: "input" });
				return;
			}
			timer = window.setTimeout(poll, POLL_MS);
		};
		void poll();
		return () => {
			stopped = true;
			window.clearTimeout(timer);
		};
	}, [handle]);

	useEffect(() => {
		if (phase.kind === "input") return;
		headingRef.current?.focus({ preventScroll: true });
		const top = panelRef.current?.getBoundingClientRect().top ?? 0;
		if (top < 0 || top > window.innerHeight * 0.6) {
			panelRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
		}
	}, [phase.kind]);

	useEffect(() => {
		if (!toast) return;
		const timer = window.setTimeout(() => setToast(""), 3800);
		return () => window.clearTimeout(timer);
	}, [toast]);

	useEffect(() => {
		const dialog = dialogRef.current;
		if (!dialog) return;
		if (posting && !dialog.open) dialog.showModal();
		if (!posting && dialog.open) dialog.close();
	}, [posting]);

	const activePreset =
		PRESETS.find((p) => p.id === (phase.kind === "input" ? preset : phase.preset)) ?? PRESETS[0];

	async function start(event: FormEvent) {
		event.preventDefault();
		if (starting) return;
		const parsed = parseSource(link);
		if ("error" in parsed) {
			setLinkError(parsed.error);
			return;
		}
		setLinkError("");
		setProblem(null);
		setStarting(true);
		try {
			const answer = await startJob({ data: { url: parsed.source.url, preset } });
			if (!answer.ok) {
				if (answer.code === "invalid_link") setLinkError(answer.message);
				else setProblem({ code: answer.code, message: answer.message });
				return;
			}
			setState((current) => ({ ...current, usage: answer.usage }));
			setPosted({});
			setPhase({ kind: "processing", handle: answer.jobId, source: parsed.source, preset, job: null });
		} catch (failure) {
			console.warn("[app] starting the job failed", failure);
			setProblem({ code: "backend_error", message: "Couldn't start the job. Check your connection and try again." });
		} finally {
			setStarting(false);
		}
	}

	function reset() {
		setPhase({ kind: "input" });
	}

	function confirmPost() {
		if (!posting) return;
		const count = chosen.length;
		setPosted((current) => {
			const next = { ...current };
			for (const id of posting) next[id] = count;
			return next;
		});
		setToast(
			`Demo: ${posting.length === 1 ? "this clip" : `${posting.length} clips`} would be posted to ${count} account${count === 1 ? "" : "s"}.`,
		);
		setPosting(null);
	}

	const job = phase.kind === "processing" ? phase.job : null;
	const stageIndex = job ? STAGES.findIndex((stage) => stage.id === job.stage) : 0;
	const pct = job ? Math.round(job.progress * 100) : 0;
	const stageHeading = !job
		? "Starting…"
		: job.status === "queued"
			? "Queued…"
			: stageIndex >= 0
				? `${STAGES[stageIndex].name}…`
				: job.stage
					? `${job.stage.replace(/[_-]+/g, " ")}…`
					: "Processing…";

	return (
		<>
			<a className="skip-link" href="#main">
				Skip to content
			</a>
			<SiteHeader variant="page" onHome={false} cta={cta} />
			<main id="main">
				<section className="section studio" aria-labelledby="studio-title">
					<div className="wrap">
						<div className="studio__head">
							<span className="chip">
								<span className="chip__dot" aria-hidden="true" />
								Bulk clipper
							</span>
							<h1 className="heading" id="studio-title">
								Turn one long video into 10 ready-to-post clips
							</h1>
							<p className="lead">
								Paste a YouTube or stream link, pick a style, and get vertical clips with face-tracked
								crops, animated captions and a unique hash on every file.
							</p>
							{state.mock ? (
								<p className="demo-note">
									Preview demo: processing is simulated and the clips are placeholders.
								</p>
							) : null}
						</div>

						<AccountBar state={state} pricing={cta} />

						<div className="panel" ref={panelRef}>
							{problem ? <ProblemNote problem={problem} pricing={cta} onDismiss={() => setProblem(null)} /> : null}

							{phase.kind === "input" ? (
								<form onSubmit={start} noValidate>
									<div className="panel__group">
										<span className="panel__step">Step 01</span>
										<label className="panel__label" htmlFor="source-url">
											YouTube or stream URL
										</label>
										<div className="url-row">
											<input
												id="source-url"
												className="url-input"
												type="url"
												inputMode="url"
												autoComplete="url"
												placeholder="https://www.youtube.com/watch?v=…"
												value={link}
												onChange={(e) => {
													setLink(e.target.value);
													if (linkError) setLinkError("");
												}}
												aria-invalid={linkError ? "true" : "false"}
												aria-describedby={linkError ? "source-error" : "source-hint"}
											/>
										</div>
										{linkError ? (
											<p className="field-error" id="source-error" role="alert">
												{linkError}
											</p>
										) : (
											<p className="field-hint" id="source-hint">
												YouTube videos, live replays and Twitch or Kick VODs.
											</p>
										)}
										<div className="examples">
											{EXAMPLES.map((example) => (
												<button
													key={example}
													type="button"
													className="example"
													onClick={() => {
														setLink(example);
														setLinkError("");
													}}
												>
													{example.replace(/^https:\/\/(www\.)?/, "")}
												</button>
											))}
										</div>
									</div>

									<div className="panel__group">
										<span className="panel__step">Step 02</span>
										<fieldset className="presets">
											<legend className="panel__label">Style preset</legend>
											{PRESETS.map((item) => (
												<label key={item.id} className="preset">
													<input
														type="radio"
														name="preset"
														value={item.id}
														checked={preset === item.id}
														onChange={() => setPreset(item.id)}
													/>
													<span className={`tile ${item.tile}`} aria-hidden="true">
														<span className="tile__cap">
															Wait, <em>what?</em>
														</span>
													</span>
													<span>
														<span className="preset__name">{item.name}</span>
														<span className="preset__desc">{item.desc}</span>
													</span>
													<span className="preset__check" aria-hidden="true">
														<svg className="icon" viewBox="0 0 24 24">
															<path d="M5 12.5l4.5 4.5L19 7.5" />
														</svg>
													</span>
												</label>
											))}
										</fieldset>
									</div>

									<div className="panel__actions">
										<button className="button button--primary" type="submit" disabled={starting}>
											{starting ? "Starting…" : "Find my clips"}
										</button>
										<span className="small muted">5 to 10 clips, 30 to 55 seconds each.</span>
									</div>
								</form>
							) : null}

							{phase.kind === "processing" ? (
								<div className="progress" aria-live="polite">
									<div className="progress__top">
										<div>
											<span className="panel__step">Processing · {activePreset.name}</span>
											<h2 className="title" ref={headingRef} tabIndex={-1}>
												{stageHeading}
											</h2>
											<p className="progress__source">
												{phase.source.platform} · {phase.source.url}
											</p>
										</div>
										<span className="progress__pct">{pct}%</span>
									</div>
									<div
										className="meter"
										role="progressbar"
										aria-label="Processing"
										aria-valuemin={0}
										aria-valuemax={100}
										aria-valuenow={pct}
									>
										<span style={{ width: `${pct}%` }} />
									</div>
									<ol className="stages">
										{STAGES.map((stage, index) => {
											const current = stageIndex < 0 ? -1 : stageIndex;
											const status =
												!job || job.status === "queued"
													? "todo"
													: index < current
														? "done"
														: index === current
															? "active"
															: "todo";
											return (
												<li key={stage.id} className={`stage is-${status}`}>
													<span className="stage__mark" aria-hidden="true">
														{status === "done" ? (
															<svg className="icon" viewBox="0 0 24 24">
																<path d="M5 12.5l4.5 4.5L19 7.5" />
															</svg>
														) : null}
													</span>
													<span className="stage__name">
														{stage.name}
														<span className="stage__detail">{stage.detail}</span>
													</span>
													<span className="stage__state">
														{status === "done" ? "Done" : status === "active" ? "Working" : "Queued"}
													</span>
												</li>
											);
										})}
									</ol>
									<div>
										<button className="button button--secondary button--sm" type="button" onClick={reset}>
											Stop watching
										</button>
									</div>
								</div>
							) : null}

							{phase.kind === "results" ? (
								<div>
									<div className="results__bar">
										<div>
											<span className="panel__step">Done · {activePreset.name}</span>
											<h2 className="heading" ref={headingRef} tabIndex={-1}>
												{phase.clips.length} clip{phase.clips.length === 1 ? "" : "s"} ready to post
											</h2>
											<p className="results__meta">
												9:16 MP4 · captions burned in · each file has its own hash
											</p>
										</div>
										<div className="results__actions">
											<button className="button button--secondary" type="button" onClick={reset}>
												New video
											</button>
											<button
												className="button button--secondary"
												type="button"
												onClick={() => setPosting(phase.clips.map((c) => c.id))}
											>
												Post all to accounts
											</button>
											<a className="button button--primary" href={downloadAllHref(phase.handle)}>
												Download All (Unique Hashes)
											</a>
										</div>
									</div>
									{phase.clips.length === 0 ? (
										<p className="field-hint">The job finished without any clips. Try another video.</p>
									) : null}
									<ul className="clips">
										{phase.clips.map((clip, index) => (
											<ClipCard
												key={clip.id}
												clip={clip}
												index={index}
												tile={activePreset.tile}
												postedTo={posted[clip.id]}
												onPost={() => setPosting([clip.id])}
												onDemoDownload={() =>
													setToast("Demo: clip files download here once the clipping backend is connected.")
												}
											/>
										))}
									</ul>
								</div>
							) : null}
						</div>
					</div>
				</section>

				<section className="section section--rule" aria-labelledby="notify-title">
					<div className="wrap">
						<LaunchList />
					</div>
				</section>
			</main>
			<SiteFooter variant="page" onHome={false} />

			<dialog
				ref={dialogRef}
				className="post-dialog"
				aria-labelledby="post-title"
				onClose={() => setPosting(null)}
			>
				<h2 id="post-title">
					{posting && posting.length > 1 ? `Post ${posting.length} clips` : "Post this clip"}
				</h2>
				<p>Choose the connected accounts to post to. Posting is a demo for now, with sample accounts.</p>
				<fieldset className="accounts">
					<legend className="sr-only">Accounts</legend>
					{SAMPLE_ACCOUNTS.map((account) => (
						<label key={account.id} className="account">
							<input
								type="checkbox"
								checked={chosen.includes(account.id)}
								onChange={(e) =>
									setChosen((current) =>
										e.target.checked
											? [...current, account.id]
											: current.filter((id) => id !== account.id),
									)
								}
							/>
							<span>{account.handle}</span>
							<span className="account__platform">{account.platform}</span>
						</label>
					))}
				</fieldset>
				<div className="post-dialog__actions">
					<button className="button button--secondary button--sm" type="button" onClick={() => setPosting(null)}>
						Cancel
					</button>
					<button
						className="button button--primary button--sm"
						type="button"
						disabled={chosen.length === 0}
						onClick={confirmPost}
					>
						Post
					</button>
				</div>
			</dialog>

			{toast ? (
				<div className="toast" role="status">
					{toast}
				</div>
			) : null}
		</>
	);
}

function AccountBar({ state, pricing }: { state: AppState; pricing: Record<string, string> }) {
	if (!state.visitor) {
		return (
			<div className="account-bar">
				<span>Sign in with your Whop account to run jobs on your plan.</span>
				<a className="button button--primary button--sm" href={SIGN_IN_HREF}>
					Sign in with Whop
				</a>
			</div>
		);
	}
	return (
		<div className="account-bar">
			<span>
				Signed in as <strong>{state.visitor.name}</strong>
				{state.usage ? (
					<>
						{" · "}
						{state.usage.planName}: {state.usage.used} of {state.usage.limit} source videos used this month
					</>
				) : (
					" · No active plan"
				)}
			</span>
			<span className="account-bar__links">
				{state.usage ? null : (
					<a className="button button--primary button--sm" {...pricing}>
						See plans
					</a>
				)}
				<a className="account-bar__link" href="/api/oauth/logout">
					Sign out
				</a>
			</span>
		</div>
	);
}

function ProblemNote({
	problem,
	pricing,
	onDismiss,
}: {
	problem: Problem;
	pricing: Record<string, string>;
	onDismiss: () => void;
}) {
	const action =
		problem.code === "signed_out" || problem.code === "auth_failed" ? (
			<a className="button button--primary button--sm" href={SIGN_IN_HREF}>
				Sign in with Whop
			</a>
		) : problem.code === "no_membership" ? (
			<a className="button button--primary button--sm" {...pricing}>
				Choose a plan
			</a>
		) : problem.code === "limit_reached" ? (
			<a className="button button--primary button--sm" href="/#plans">
				Upgrade your plan
			</a>
		) : null;
	return (
		<div className="problem" role="alert">
			<p>{problem.message}</p>
			<div className="problem__actions">
				{action}
				<button className="button button--secondary button--sm" type="button" onClick={onDismiss}>
					Dismiss
				</button>
			</div>
		</div>
	);
}

function ClipCard(props: {
	clip: Clip;
	index: number;
	tile: string;
	postedTo: number | undefined;
	onPost: () => void;
	onDemoDownload: () => void;
}) {
	const { clip, index } = props;
	const videoRef = useRef<HTMLVideoElement>(null);
	const [playing, setPlaying] = useState(false);
	const label = `Clip ${index + 1}`;

	function play() {
		const video = videoRef.current;
		if (!video) return;
		void video.play().then(
			() => setPlaying(true),
			() => setPlaying(false),
		);
	}

	function pause() {
		videoRef.current?.pause();
		setPlaying(false);
	}

	return (
		<li className="clip">
			{clip.url ? (
				<button
					type="button"
					className="tile clip__media"
					aria-label={`${playing ? "Pause" : "Play"} preview of ${label}`}
					onMouseEnter={play}
					onMouseLeave={pause}
					onFocus={play}
					onBlur={pause}
					onClick={() => (playing ? pause() : play())}
				>
					<video
						ref={videoRef}
						src={clip.url}
						poster={clip.thumbnailUrl ?? undefined}
						muted
						loop
						playsInline
						preload="none"
					/>
					<span className="clip__play">#{index + 1}</span>
					<span className="tile__tag tile__tag--len">{clock(clip.duration)}</span>
					<span className="tile__tag tile__tag--score">{clip.score}</span>
				</button>
			) : clip.thumbnailUrl ? (
				<div className="tile clip__media" aria-hidden="true">
					<img src={clip.thumbnailUrl} alt="" loading="lazy" />
					<span className="clip__play">#{index + 1}</span>
					<span className="tile__tag tile__tag--len">{clock(clip.duration)}</span>
					<span className="tile__tag tile__tag--score">{clip.score}</span>
				</div>
			) : (
				<div className={`tile ${props.tile}`} aria-hidden="true">
					<span className="clip__play">#{index + 1}</span>
					<p className="tile__cap">
						Clip <em>{index + 1}</em>
					</p>
					<span className="tile__tag tile__tag--len">{clock(clip.duration)}</span>
					<span className="tile__tag tile__tag--score">{clip.score}</span>
				</div>
			)}
			<div className="clip__body">
				<h3 className="clip__title">{label}</h3>
				<div className="clip__meta">
					<span>{clock(clip.duration)}</span>
					<span className="clip__score" title="Virality score">
						{clip.score}/100
					</span>
				</div>
				{clip.hash ? (
					<div className="clip__meta">
						<span>hash {clip.hash.slice(0, 12)}</span>
					</div>
				) : null}
			</div>
			<div className="clip__actions">
				{clip.url ? (
					<a
						className="button button--secondary"
						href={clip.url}
						download
						target="_blank"
						rel="noopener noreferrer"
						aria-label={`Download ${label}`}
					>
						Download
					</a>
				) : (
					<button
						className="button button--secondary"
						type="button"
						aria-label={`Download ${label}`}
						onClick={props.onDemoDownload}
					>
						Download
					</button>
				)}
				<button
					className="button button--primary"
					type="button"
					aria-label={`Post ${label}`}
					onClick={props.onPost}
				>
					Post
				</button>
			</div>
			{props.postedTo ? (
				<p className="clip__status">
					Queued to {props.postedTo} account{props.postedTo === 1 ? "" : "s"} (demo)
				</p>
			) : null}
		</li>
	);
}

function LaunchList() {
	const [email, setEmail] = useState("");
	const [done, setDone] = useState(false);

	function submit(event: FormEvent) {
		event.preventDefault();
		const value = email.trim();
		if (!value) return;
		trackPixel("subscribe", { email: value });
		setDone(true);
	}

	return (
		<div className="notify">
			<div>
				<h2 id="notify-title">Get product updates by email</h2>
				<p>New presets, more platforms and direct posting: we'll email you when they ship.</p>
			</div>
			{done ? (
				<p className="notify__done" role="status">
					You're on the list. We'll email {email.trim()} with updates.
				</p>
			) : (
				<form onSubmit={submit}>
					<label className="sr-only" htmlFor="notify-email">
						Email
					</label>
					<input
						id="notify-email"
						className="url-input"
						type="email"
						name="email"
						autoComplete="email"
						required
						placeholder="you@example.com"
						value={email}
						onChange={(e) => setEmail(e.target.value)}
					/>
					<button className="button button--primary" type="submit">
						Notify me
					</button>
				</form>
			)}
		</div>
	);
}
