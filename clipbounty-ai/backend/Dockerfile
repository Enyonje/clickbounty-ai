FROM python:3.11-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg libgomp1 libglib2.0-0 libgl1 ca-certificates curl unzip && rm -rf /var/lib/apt/lists/*
# yt-dlp needs a supported JavaScript runtime for current YouTube player extraction.
RUN curl -fsSL https://deno.land/install.sh | sh
ENV DENO_INSTALL=/root/.deno
ENV PATH="/root/.deno/bin:${PATH}"
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY app ./app
RUN useradd --create-home --uid 10001 appuser && mkdir -p /data && chown -R appuser:appuser /app /data
USER appuser
EXPOSE 10000
CMD ["sh","-c","uvicorn app.main:APP --host 0.0.0.0 --port ${PORT:-10000} --workers 1"]
