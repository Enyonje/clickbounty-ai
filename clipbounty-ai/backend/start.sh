#!/bin/sh
# Best-effort: upgrade yt-dlp at boot so a stale image never causes YouTube extraction failures.
# Failure here is non-fatal; the version baked into the image is used instead.
if [ "${YTDLP_AUTO_UPDATE:-1}" = "1" ]; then
  timeout 120 pip install --user --no-cache-dir --upgrade "yt-dlp[default]" >/tmp/ytdlp-update.log 2>&1 \
    && echo "yt-dlp updated: $(python -c 'import yt_dlp;print(yt_dlp.version.__version__)')" \
    || echo "yt-dlp auto-update skipped (see /tmp/ytdlp-update.log)"
fi
echo "deno: $(deno --version 2>/dev/null | head -1 || echo MISSING)"
exec uvicorn app.main:APP --host 0.0.0.0 --port "${PORT:-10000}" --workers 1
