FROM python:3.11-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg libgomp1 libglib2.0-0 libgl1 ca-certificates curl unzip && rm -rf /var/lib/apt/lists/*
# yt-dlp needs a JavaScript runtime for current YouTube player extraction.
# Install Deno system-wide (/usr/local/bin) so the non-root runtime user can execute it.
# (Installing under /root/.deno made it unreachable for appuser.)
RUN curl -fsSL https://deno.land/install.sh | DENO_INSTALL=/usr/local sh -s -- -y \
    && chmod 755 /usr/local/bin/deno \
    && deno --version
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY app ./app
COPY start.sh ./start.sh
RUN chmod +x /app/start.sh \
    && useradd --create-home --uid 10001 appuser \
    && mkdir -p /data \
    && chown -R appuser:appuser /app /data
USER appuser
ENV PATH="/home/appuser/.local/bin:${PATH}"
ENV BUILD_MARKER=dockerfile-2.1.3
EXPOSE 10000
CMD ["/app/start.sh"]
