#!/bin/sh
# Refresh yt-dlp in the BACKGROUND so the server starts (and passes the platform health check) immediately.
# YouTube breaks old yt-dlp versions constantly; each download spawns a fresh `yt-dlp`, so it picks up the upgrade.
# Failure is non-fatal. Disable with YTDLP_AUTO_UPDATE=0.
if [ "${YTDLP_AUTO_UPDATE:-1}" = "1" ]; then
  (
    if timeout 180 pip install --user --no-cache-dir --upgrade "yt-dlp[default]" >/tmp/ytdlp-update.log 2>&1; then
      echo "yt-dlp updated: $(yt-dlp --version 2>/dev/null)"
    else
      echo "yt-dlp auto-update skipped (see /tmp/ytdlp-update.log)"
    fi
  ) &
fi
echo "deno: $(deno --version 2>/dev/null | head -1 || echo MISSING)"
exec uvicorn app.main:APP --host 0.0.0.0 --port "${PORT:-10000}" --proxy-headers --forwarded-allow-ips='*' --timeout-keep-alive 30
