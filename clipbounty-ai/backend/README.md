# ClipBounty clipping API

This service implements the exact contract consumed by the Whop app's `src/lib/clips/backend.server.ts`:

- `POST /jobs` with `{url,preset,customer_id}` and Bearer authentication
- `POST /jobs/upload` with multipart fields `video`, `preset`, `customer_id` and Bearer authentication (direct upload bypasses source-site download restrictions)
- `GET /jobs/{job_id}` with Bearer authentication
- `GET /jobs/{job_id}/download` with Bearer authentication
- public `GET /media/{job_id}/{filename}` for browser playback

## What it does

- Downloads supported YouTube, Twitch and Kick sources using yt-dlp; optional server-side Netscape cookies can be configured with `YOUTUBE_COOKIES_FILE`.
- Accepts direct MP4, MOV, M4V, WEBM and MKV uploads (500 MB default, configurable with `MAX_UPLOAD_BYTES`), so users can process their own video when YouTube blocks automated downloads.
- Transcribes speech with faster-whisper word timestamps.
- Scores transcript windows for hooks, emotional language and speech density, then selects up to ten non-overlapping segments.
- Produces real 1080x1920 H.264/AAC MP4s, word-timed karaoke-style burned-in captions, per-clip thumbnails and a ZIP archive.
- Attempts speaker face detection for horizontal crop positioning, with a safe center-crop fallback.
- Persists job state in SQLite on the Render persistent disk and re-queues interrupted jobs after restart.

## Render deployment

Deploy this directory as a Docker web service using `render.yaml`. Attach a persistent disk at `/data`. After Render assigns the service URL, set `PUBLIC_BASE_URL` to that exact HTTPS origin (for example `https://clipbounty-api.onrender.com`) and redeploy. Keep the generated `CLIP_API_KEY` secret.

For direct upload, send a `multipart/form-data` request to `/jobs/upload` with fields `video` (file), `preset` and `customer_id`, plus `Authorization: Bearer <CLIP_API_KEY>`. The existing `/jobs` URL endpoint remains supported.

In Whop set:

```env
CLIP_API_URL=https://YOUR-RENDER-SERVICE.onrender.com
CLIP_API_KEY=THE_RENDER_GENERATED_CLIP_API_KEY
```

Do not add `Bearer` to the key. The Whop frontend adds it automatically.

## Operational notes

The first job downloads the Whisper model, so cold start/first transcription can be slow. The `small` model is the default quality/CPU compromise; `base` reduces resource use and `medium` improves transcription at substantially higher CPU/RAM cost. The service is configured for one worker because SQLite and an in-process queue are intentionally used to keep the initial deployment to one Render service. A persistent disk is required. Do not run multiple service instances against this local queue/database design.

YouTube cookies are optional and must be stored as a private server-side file; never expose them to the browser or commit them to Git. Direct uploads do not require YouTube cookies.

Source platform access can change and private, age-restricted, DRM-protected or otherwise inaccessible sources may fail. The app must display the returned job error. The face detector is best-effort and is not a guarantee of continuous multi-person tracking. Social account publishing is not part of the Whop clipping API contract supplied for this build.

## YouTube extraction troubleshooting (v2.1.3)

- Deno is installed system-wide at `/usr/local/bin/deno` so the non-root `appuser` can run it. Verify with `GET /health` (`"deno": true`).
- yt-dlp is upgraded on every boot by `start.sh` (disable with `YTDLP_AUTO_UPDATE=0`). Restarting the service pulls the newest yt-dlp.
- Failed YouTube downloads are retried with alternate player clients before giving up, and the real yt-dlp error is included in the job error.
- If YouTube still returns a bot check from your host's datacenter IP, set `YOUTUBE_COOKIES_FILE` (Netscape cookies) or `YTDLP_PROXY` (e.g. a residential proxy), or use direct upload.
