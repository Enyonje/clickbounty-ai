# Run ClipBounty API locally (Windows PowerShell)

This backend is Python/FastAPI, not Node.js. It intentionally has `requirements.txt`, not `package.json`.

1. Install Python 3.11 and FFmpeg. Ensure `python --version` reports 3.11.x and `ffmpeg -version` works.
2. Open PowerShell in this directory.
3. Create and activate a virtual environment:

   ```powershell
   py -3.11 -m venv .venv
   .\.venv\Scripts\Activate.ps1
   python -m pip install --upgrade pip
   pip install -r requirements.txt
   ```

4. Set local environment variables (no production secrets):

   ```powershell
   $env:CLIP_API_KEY = "local-clipbounty-test-key-change-me"
   $env:DATA_DIR = ".\data"
   $env:PUBLIC_BASE_URL = "http://127.0.0.1:8000"
   $env:WHISPER_MODEL = "base"
   $env:WHISPER_DEVICE = "cpu"
   $env:WHISPER_COMPUTE_TYPE = "int8"
   $env:CLIP_COUNT = "5"
   ```

5. Start the API:

   ```powershell
   python -m uvicorn app.main:APP --host 127.0.0.1 --port 8000 --workers 1 --reload
   ```

6. Open `http://127.0.0.1:8000/health` and `http://127.0.0.1:8000/docs`.

7. Test authenticated job creation (this starts a real download/transcription/render job):

   ```powershell
   $headers = @{ Authorization = "Bearer local-clipbounty-test-key-change-me" }
   $body = @{ url = "https://www.youtube.com/watch?v=YOUR_PUBLIC_VIDEO_ID"; preset = "bold-captions"; customer_id = "local-test" } | ConvertTo-Json
   $job = Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:8000/jobs" -Headers $headers -ContentType "application/json" -Body $body
   $job
   Invoke-RestMethod -Uri "http://127.0.0.1:8000/jobs/$($job.job_id)" -Headers $headers
   ```

   Poll the status endpoint until `status` is `done` or `failed`. A successful job returns clip URLs and a `download_url`. Download the ZIP with:

   ```powershell
   Invoke-WebRequest -Uri "http://127.0.0.1:8000/jobs/$($job.job_id)/download" -Headers $headers -OutFile ".\clips.zip"
   ```

Notes:
- The first run downloads the Whisper model; allow time and disk space.
- Use a public video you have permission to process. Private, DRM-protected, age-restricted, or unavailable videos can fail.
- Keep `--workers 1`; this implementation uses a local SQLite DB and in-process worker queue.
- `CLIP_API_KEY` must be identical to the value entered in Whop. Never commit a real key.
