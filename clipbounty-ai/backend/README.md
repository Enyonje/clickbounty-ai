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

## Reliability and performance (v2.2)

**Sizing.** `starter` (512 MB / 0.5 CPU) is too small for the Whisper `small` model; if the server has under ~1.4 GB RAM it automatically uses `base` instead (set `WHISPER_ALLOW_LOW_MEMORY=1` to force). Use `standard` (2 GB) or larger for `small`.

**Persistent disk.** `DATA_DIR` must be a mounted disk (Render: the `/data` disk in `render.yaml`). If it points at `/tmp` or an unmounted folder, every restart/deploy wipes jobs and clips, and the app now warns about this in the logs and at `/health` (`persistent_storage`).

| Variable | Default | Purpose |
|---|---|---|
| `WHISPER_BEAM_SIZE` | `1` | 1 = greedy decoding (fast). Raise to 5 for slightly higher accuracy at ~2-3x the time. |
| `WHISPER_LANGUAGE` | auto | Set e.g. `en` to skip language detection. |
| `AUDIO_CHUNK_SECONDS` | `600` | Transcription chunk size; bounds RAM use on long videos. |
| `PRELOAD_WHISPER` | `1` | Load the model at boot so the first job doesn't wait on a download. |
| `CLIP_OUTPUT_WIDTH` | `1080` | Set `720` for ~2x faster rendering on small CPUs. |
| `FFMPEG_PRESET` / `FFMPEG_CRF` | `veryfast` / `22` | Encoder speed/quality. |
| `RENDER_CONCURRENCY` | auto | Parallel clip renders (2 when 4+ CPUs). |
| `WORKER_NICE` | `10` | Job threads run at lower CPU priority so the API stays responsive. |
| `JOB_TTL_HOURS` | `168` | Finished jobs and files are deleted after this long (`0` = keep). |
| `JOB_MAX_RESUMES` | `2` | A job interrupted by restarts more than this many times is failed instead of looping. |
| `KEEP_SOURCE` | `0` | Keep the downloaded source video after processing. |
| `HF_TOKEN` | unset | Optional. Removes the Hugging Face "unauthenticated" warning and raises rate limits. |

## Crash safety (v2.3)

- **Transcription runs in a separate process** (`app/asr.py`). Its memory is returned to the OS when it exits, and if the kernel kills it for running out of memory only that process dies: the job fails with a clear message and the API stays up. Set `TRANSCRIBE_IN_SUBPROCESS=0` to run it in-process (only sensible on large servers).
- **Face-tracking frames come from ffmpeg**, not in-process OpenCV video decoding, so a bad stream cannot crash the API.
- **Work survives restarts.** The transcript and each finished clip are saved as they complete; after a restart the job resumes where it stopped instead of re-transcribing. `JOB_MAX_RESUMES` (default 3) stops a job that keeps killing the server from looping forever, and its failure message names the stage it died in.
- ffmpeg decoder/filter threads are capped to the available CPUs (it otherwise sizes them from the host machine's core count).
