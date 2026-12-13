FROM python:3.11-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1
# fonts-liberation (Arial-compatible) + fontconfig: burned-in captions need a real font on a slim image.
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg libgomp1 libglib2.0-0 libgl1 ca-certificates curl unzip fontconfig fonts-liberation fonts-dejavu-core \
    && rm -rf /var/lib/apt/lists/*
# yt-dlp needs a JavaScript runtime for current YouTube player extraction.
# Install Deno system-wide (/usr/local/bin) so the non-root runtime user can execute it.
RUN curl -fsSL https://deno.land/install.sh | DENO_INSTALL=/usr/local sh -s -- -y \
    && chmod 755 /usr/local/bin/deno \
    && deno --version
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
# Bake the Whisper model into the image so the first job never waits on a download.
# Render passes your WHISPER_MODEL service variable as this build arg automatically.
ARG WHISPER_MODEL=base
ENV HF_HOME=/opt/hf
RUN mkdir -p /opt/hf && (python -c "from faster_whisper import download_model; download_model('${WHISPER_MODEL}')" || echo "model pre-download skipped; it will download on first start")
COPY app ./app
COPY start.sh ./start.sh
RUN chmod +x /app/start.sh \
    && useradd --create-home --uid 10001 appuser \
    && mkdir -p /data \
    && chown -R appuser:appuser /app /data /opt/hf
USER appuser
ENV PATH="/home/appuser/.local/bin:${PATH}"
ENV BUILD_MARKER=dockerfile-2.2.0
EXPOSE 10000
CMD ["/app/start.sh"]
