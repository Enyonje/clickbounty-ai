"""ClipBounty production clipping API. API contract matches Whop's backend.server.ts.

v2.2 highlights
  * Memory-bounded transcription (audio is extracted once and transcribed in chunks).
  * The API stays responsive while a job runs (worker threads run at lower priority,
    nothing blocking runs on the event loop, /health is O(1)).
  * Crash-loop protection: a job that keeps killing the server is failed, not retried forever.
  * Faster: greedy decoding, bisect-based clip scoring, parallel rendering when CPUs allow,
    no pointless re-compression of MP4s, background model preload.
"""
from __future__ import annotations
import os, sys, gc, re, io, uuid, json, wave, zipfile, secrets, subprocess, sqlite3, threading, time, logging, hashlib, math, shutil, bisect, asyncio, contextlib
from pathlib import Path
from datetime import datetime, timezone, timedelta
from urllib.parse import urlparse
from concurrent.futures import ThreadPoolExecutor, as_completed
from fastapi import FastAPI, Header, HTTPException, UploadFile, File, Form, Response
from fastapi.responses import FileResponse
from pydantic import BaseModel, HttpUrl, field_validator

VERSION = '2.3.0'
logging.basicConfig(level=os.getenv('LOG_LEVEL', 'INFO'), format='%(levelname)s:%(name)s:%(message)s')
log = logging.getLogger('clipbounty')
# Hugging Face / httpx log a line per file on every model load; keep real problems, drop the noise.
for _noisy in ('httpx', 'httpx2', 'httpcore', 'huggingface_hub', 'urllib3', 'filelock'):
    logging.getLogger(_noisy).setLevel(logging.WARNING)


# --------------------------------------------------------------------------- config
def env_int(name, default, lo=None, hi=None):
    try:
        v = int(float(os.getenv(name, '') or default))
    except ValueError:
        v = int(default)
    if lo is not None: v = max(lo, v)
    if hi is not None: v = min(hi, v)
    return v


def env_flag(name, default=False):
    v = os.getenv(name)
    return default if v is None or v == '' else v.strip().lower() in ('1', 'true', 'yes', 'on')


def _prepare_data_dir():
    wanted = Path(os.getenv('DATA_DIR', '/data'))
    try:
        (wanted / 'jobs').mkdir(parents=True, exist_ok=True)
        return wanted
    except OSError as exc:
        fallback = Path('/tmp/clipbounty-data')
        (fallback / 'jobs').mkdir(parents=True, exist_ok=True)
        print(f'WARNING: cannot use DATA_DIR={wanted} ({exc}); falling back to {fallback} (NOT persistent)', flush=True)
        return fallback


DATA = _prepare_data_dir()
JOBS = DATA / 'jobs'
DB = DATA / 'clipbounty.sqlite3'
# Keep the Whisper model cache next to the data so it survives restarts when a disk is attached.
os.environ.setdefault('HF_HOME', str(DATA / 'hf'))
os.environ.setdefault('HF_HUB_DISABLE_TELEMETRY', '1')
os.environ.setdefault('HF_HUB_DISABLE_PROGRESS_BARS', '1')

API_KEY = os.getenv('CLIP_API_KEY', '')
PUBLIC_BASE_URL = os.getenv('PUBLIC_BASE_URL', '').rstrip('/')
MAX_SOURCE_SECONDS = env_int('MAX_SOURCE_SECONDS', 7200, 60)
MAX_SOURCE_BYTES = env_int('MAX_SOURCE_BYTES', 3 * 1024 ** 3, 1024 ** 2)
MAX_UPLOAD_BYTES = env_int('MAX_UPLOAD_BYTES', 500 * 1024 ** 2, 1024 ** 2)
CLIP_COUNT = env_int('CLIP_COUNT', 10, 5, 10)
MIN_CLIP = env_int('MIN_CLIP_SECONDS', 30, 5)
MAX_CLIP = max(MIN_CLIP, env_int('MAX_CLIP_SECONDS', 55, 5))
WHISPER_MODEL = os.getenv('WHISPER_MODEL', 'small')
WHISPER_DEVICE = os.getenv('WHISPER_DEVICE', 'cpu')
WHISPER_COMPUTE = os.getenv('WHISPER_COMPUTE_TYPE', 'int8')
WHISPER_BEAM = env_int('WHISPER_BEAM_SIZE', 1, 1, 10)          # 1 = greedy: ~2-3x faster than beam 5, near-identical for clipping
WHISPER_LANGUAGE = os.getenv('WHISPER_LANGUAGE', '').strip() or None
AUDIO_OVERLAP_SECONDS = 3
JOB_TTL_HOURS = env_int('JOB_TTL_HOURS', 168, 0)               # 0 = keep forever
JOB_MAX_RESUMES = env_int('JOB_MAX_RESUMES', 3, 0)
TRANSCRIBE_IN_SUBPROCESS = env_flag('TRANSCRIBE_IN_SUBPROCESS', True)  # isolates model memory + OOM kills from the API
APP_ROOT = Path(__file__).resolve().parent.parent
KEEP_SOURCE = env_flag('KEEP_SOURCE', False)
FFMPEG_PRESET = os.getenv('FFMPEG_PRESET', 'veryfast')
FFMPEG_CRF = str(env_int('FFMPEG_CRF', 22, 14, 35))
WORKER_NICE = env_int('WORKER_NICE', 10, 0, 19)
PRESETS = {'podcast-split', 'bold-captions', 'clean-reaction'}
HEAVY_MODEL_MIN_MB = 1400


def available_cpus():
    try:
        n = len(os.sched_getaffinity(0))
    except Exception:
        n = os.cpu_count() or 1
    try:  # cgroup v2 CPU quota (e.g. "50000 100000" = half a CPU)
        quota, period = Path('/sys/fs/cgroup/cpu.max').read_text().split()
        if quota != 'max': n = min(n, max(1, math.ceil(int(quota) / int(period))))
    except Exception:
        try:  # cgroup v1
            q = int(Path('/sys/fs/cgroup/cpu/cpu.cfs_quota_us').read_text())
            p = int(Path('/sys/fs/cgroup/cpu/cpu.cfs_period_us').read_text())
            if q > 0: n = min(n, max(1, math.ceil(q / p)))
        except Exception:
            pass
    return max(1, n)


def memory_info():
    """(limit in MB, source). 'cgroup' = the container's real limit; 'meminfo' = whole-machine RAM (the
    container limit could not be read, so the real limit may be much lower)."""
    forced = os.getenv('MEMORY_LIMIT_MB', '').strip()
    if forced.isdigit(): return int(forced), 'env'
    for p in ('/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes'):
        try:
            v = Path(p).read_text().strip()
            if v.isdigit() and int(v) < (1 << 50): return int(v) // (1024 * 1024), 'cgroup'
        except Exception:
            pass
    try:
        for line in Path('/proc/meminfo').read_text().splitlines():
            if line.startswith('MemTotal:'): return int(line.split()[1]) // 1024, 'meminfo'
    except Exception:
        pass
    return None, 'unknown'


def memory_limit_mb(): return memory_info()[0]


def rss_mb():
    try:
        return int(Path('/proc/self/statm').read_text().split()[1]) * os.sysconf('SC_PAGE_SIZE') // (1024 * 1024)
    except Exception:
        return -1


CPUS = available_cpus()
MEM_MB, MEM_SOURCE = memory_info()
# faster-whisper builds the whole mel spectrogram of each chunk in RAM: measured ~0.7 MB per second of audio
# (+424 MB for 10 min, +100 MB for 2 min), on top of the model. Chunk size therefore follows available RAM.
LOW_MEM = MEM_MB is not None and MEM_SOURCE != 'meminfo' and MEM_MB < HEAVY_MODEL_MIN_MB
def _default_chunk():
    if MEM_SOURCE in ('meminfo', 'unknown') or MEM_MB is None: return 120   # real limit unknown: be conservative
    if MEM_MB < 800: return 60
    if MEM_MB < HEAVY_MODEL_MIN_MB: return 90
    if MEM_MB < 3000: return 240
    return 600
AUDIO_CHUNK_SECONDS = env_int('AUDIO_CHUNK_SECONDS', _default_chunk(), 30)
# On small servers keep the model out of RAM while ffmpeg renders, and don't hold it idle.
PRELOAD_WHISPER = env_flag('PRELOAD_WHISPER', not LOW_MEM)
FREE_MODEL_AFTER_USE = env_flag('FREE_MODEL_AFTER_USE', LOW_MEM)
# 1080x1920 x264 needs several hundred MB; 720x1280 is ~2x lighter and faster. Override with CLIP_OUTPUT_WIDTH.
OUT_W = max(360, env_int('CLIP_OUTPUT_WIDTH', 720 if LOW_MEM else 1080, 360, 1080)) // 2 * 2
OUT_H = int(OUT_W * 16 / 9) // 2 * 2
WHISPER_THREADS = env_int('WHISPER_CPU_THREADS', (CPUS - 1) if CPUS >= 4 else CPUS, 1)
RENDER_WORKERS = env_int('RENDER_CONCURRENCY', 2 if CPUS >= 4 else 1, 1, 4)
FFMPEG_THREADS = env_int('FFMPEG_THREADS', max(1, CPUS // RENDER_WORKERS), 1)
POOL = ThreadPoolExecutor(max_workers=env_int('WORKER_CONCURRENCY', 1, 1, 4))
PERSISTENT = os.path.ismount(str(DATA)) or env_flag('DATA_PERSISTENT', False)
JOB_LOCK = threading.RLock()
ACTIVE: set[str] = set()


class CreateJob(BaseModel):
    url: HttpUrl
    preset: str
    customer_id: str

    @field_validator('preset')
    @classmethod
    def valid_preset(cls, v):
        if v not in PRESETS: raise ValueError('Unsupported preset')
        return v

    @field_validator('customer_id')
    @classmethod
    def valid_customer(cls, v):
        if not v or len(v) > 200: raise ValueError('Invalid customer_id')
        return v


# --------------------------------------------------------------------------- helpers / db
def now(): return datetime.now(timezone.utc).isoformat()


@contextlib.contextmanager
def db():
    """Short-lived connection that is always committed/rolled back AND closed (the stdlib
    context manager only commits, which leaked a connection per request)."""
    c = sqlite3.connect(DB, timeout=30)
    c.row_factory = sqlite3.Row
    c.execute('PRAGMA busy_timeout=30000')
    c.execute('PRAGMA synchronous=NORMAL')
    try:
        yield c
        c.commit()
    except Exception:
        c.rollback()
        raise
    finally:
        c.close()


def init_db():
    with db() as c:
        c.execute('PRAGMA journal_mode=WAL')
        c.execute('CREATE TABLE IF NOT EXISTS jobs(job_id TEXT PRIMARY KEY, customer_id TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)')
        rows = c.execute("SELECT job_id,payload FROM jobs WHERE json_extract(payload,'$.status') IN ('queued','processing')").fetchall()
        resume = []
        for r in rows:
            p = json.loads(r['payload'])
            resumes = int(p.get('resumes', 0)); last_stage = p.get('stage')
            if resumes >= JOB_MAX_RESUMES:
                # Interrupted again and again => almost certainly crashing the server (out of memory). Stop the loop.
                p.update(status='failed', stage='failed', progress=1,
                         error=f'The server kept restarting while processing this video (last stage: {last_stage or "unknown"}). This almost always means it ran out of memory: use a smaller WHISPER_MODEL, a shorter video, or a larger server plan.')
                log.error('Job %s abandoned after %d interrupted runs (last stage: %s)', r['job_id'], resumes, last_stage)
            else:
                p.update(status='queued', stage='queued', progress=0, error=None, resumes=resumes + 1)
                resume.append(r['job_id'])
            c.execute('UPDATE jobs SET payload=?,updated_at=? WHERE job_id=?', (json.dumps(p), now(), r['job_id']))
    for jid in resume:
        POOL.submit(process_job, jid)
    if resume: log.warning('Resuming %d interrupted job(s)', len(resume))


def purge_old_jobs():
    if not JOB_TTL_HOURS: return
    cutoff = (datetime.now(timezone.utc) - timedelta(hours=JOB_TTL_HOURS)).isoformat()
    try:
        with db() as c:
            rows = c.execute("SELECT job_id FROM jobs WHERE updated_at<? AND json_extract(payload,'$.status') IN ('done','failed')", (cutoff,)).fetchall()
            for r in rows:
                shutil.rmtree(JOBS / r['job_id'], ignore_errors=True)
                c.execute('DELETE FROM jobs WHERE job_id=?', (r['job_id'],))
        if rows: log.info('Purged %d expired job(s)', len(rows))
    except Exception:
        log.exception('Job purge failed')


def auth(value):
    if not API_KEY: raise HTTPException(503, 'CLIP_API_KEY is not configured')
    scheme, _, token = (value or '').partition(' ')
    if scheme.lower() != 'bearer' or not secrets.compare_digest(token, API_KEY): raise HTTPException(401, 'Invalid bearer token')


ALLOWED_HOSTS = ('youtube.com', 'youtu.be', 'twitch.tv', 'kick.com')


def safe_source(url):
    host = (urlparse(str(url)).hostname or '').lower()
    if not any(host == d or host.endswith('.' + d) for d in ALLOWED_HOSTS):
        raise HTTPException(400, 'Only YouTube, Twitch and Kick links are supported')


def get_job(jid):
    if not re.fullmatch(r'[a-f0-9]{32}', jid): raise HTTPException(404, 'Job not found')
    with db() as c: row = c.execute('SELECT payload FROM jobs WHERE job_id=?', (jid,)).fetchone()
    if not row: raise HTTPException(404, 'Job not found')
    return json.loads(row['payload'])


def update(job, **fields):
    """Thread-safe: render workers share the job dict."""
    with JOB_LOCK:
        job.update(fields)
        job['updated_at'] = now()
        with db() as c:
            c.execute('UPDATE jobs SET payload=?,updated_at=? WHERE job_id=?', (json.dumps(job), job['updated_at'], job['job_id']))
    if 'stage' in fields: log.info('job %s stage=%s progress=%.2f rss=%sMB', job['job_id'][:8], fields['stage'], job.get('progress', 0), rss_mb())


def insert_job(job):
    with db() as c:
        c.execute('INSERT INTO jobs VALUES(?,?,?,?,?)', (job['job_id'], job['customer_id'], json.dumps(job), job['created_at'], job['created_at']))


def absolute(path): return f'{PUBLIC_BASE_URL}{path}' if PUBLIC_BASE_URL else path


def cmd(args, timeout=None):
    try:
        p = subprocess.run(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, errors='replace', timeout=timeout)
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError(f'{Path(str(args[0])).name} timed out after {int(timeout or 0)}s') from exc
    if p.returncode < 0:
        raise RuntimeError(f'{Path(str(args[0])).name} was killed by signal {-p.returncode} - the server most likely ran out of memory. ' + (p.stderr or '')[-300:])
    if p.returncode: raise RuntimeError((p.stderr or p.stdout)[-2200:] or 'Media processing failed')
    return p.stdout


def lower_priority():
    """Run this thread (and any threads/processes it spawns) at lower CPU priority so the web
    thread keeps answering status polls and health checks while a job saturates the CPU."""
    if not WORKER_NICE: return
    try:
        os.setpriority(os.PRIO_PROCESS, threading.get_native_id(), WORKER_NICE)
    except Exception:
        pass


# --------------------------------------------------------------------------- whisper
MODEL = None
MODEL_NAME = None
MODEL_LOCK = threading.Lock()


def pick_model():
    name = WHISPER_MODEL
    mem = MEM_MB if LOW_MEM else None
    if mem and not env_flag('WHISPER_ALLOW_LOW_MEMORY') and '/' not in name and not re.fullmatch(r'(tiny|base)(\.en)?', name):
        log.warning('WHISPER_MODEL=%s needs more than the %d MB available; using "base" instead (set WHISPER_ALLOW_LOW_MEMORY=1 to force)', name, mem)
        return 'base'
    return name


def whisper():
    global MODEL, MODEL_NAME
    with MODEL_LOCK:
        if MODEL is None:
            from faster_whisper import WhisperModel
            lower_priority()
            name = pick_model(); t = time.time()
            MODEL = WhisperModel(name, device=WHISPER_DEVICE, compute_type=WHISPER_COMPUTE, cpu_threads=WHISPER_THREADS, num_workers=1)
            MODEL_NAME = name
            log.info('Whisper model "%s" ready in %.1fs (threads=%d, rss=%sMB)', name, time.time() - t, WHISPER_THREADS, rss_mb())
    return MODEL


def release_model():
    global MODEL, MODEL_NAME
    with MODEL_LOCK:
        if MODEL is not None:
            MODEL = None; MODEL_NAME = None; gc.collect()
            log.info('Whisper model released to free RAM for rendering (rss=%sMB)', rss_mb())


def wav_duration(path):
    with wave.open(str(path), 'rb') as wf: return wf.getnframes() / float(wf.getframerate())


def extract_audio(source, wav):
    """16 kHz mono PCM: tiny, decodes instantly, and lets us transcribe in bounded-memory chunks."""
    try:
        cmd(['ffmpeg', '-y', '-nostdin', '-v', 'error', '-threads', '1', '-i', str(source), '-map', '0:a:0', '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', str(wav)], timeout=3600)
    except RuntimeError as exc:
        low = str(exc).lower()
        if 'matches no streams' in low or 'does not contain any stream' in low or 'stream map' in low:
            raise RuntimeError('This video has no audio track, so there is nothing to transcribe.') from exc
        raise


_MODEL_PATH = None
_MODEL_PATH_LOCK = threading.Lock()


def resolve_model_path():
    """Make sure the model files are on DISK (no RAM used) and return their folder. The transcription child loads from there."""
    global _MODEL_PATH
    with _MODEL_PATH_LOCK:
        if _MODEL_PATH is None:
            from faster_whisper.utils import download_model
            t = time.time(); _MODEL_PATH = download_model(pick_model())
            log.info('Whisper model files ready at %s (%.1fs)', _MODEL_PATH, time.time() - t)
    return _MODEL_PATH


def transcribe_in_child(wav, on_progress=None):
    folder = Path(wav).parent; out = Path(str(wav) + '.words.json'); out.unlink(missing_ok=True)
    env = dict(os.environ, ASR_MODEL_PATH=str(resolve_model_path()), AUDIO_CHUNK_SECONDS=str(AUDIO_CHUNK_SECONDS), WHISPER_BEAM_SIZE=str(WHISPER_BEAM),
               WHISPER_LANGUAGE=WHISPER_LANGUAGE or '', WHISPER_CPU_THREADS=str(WHISPER_THREADS), WORKER_NICE=str(WORKER_NICE))
    errlog = folder / 'asr.log'
    with open(errlog, 'wb') as err:
        proc = subprocess.Popen([sys.executable, '-m', 'app.asr', str(wav), str(out)], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=err,
                                text=True, env=env, cwd=str(APP_ROOT))
        watchdog = threading.Timer(env_int('TRANSCRIBE_TIMEOUT_SECONDS', 6 * 3600, 600), proc.kill); watchdog.daemon = True; watchdog.start()
        try:
            for line in proc.stdout:
                if line.startswith('PROGRESS ') and on_progress:
                    try: on_progress(float(line.split()[1]))
                    except ValueError: pass
            rc = proc.wait()
        finally:
            watchdog.cancel()
            if proc.poll() is None: proc.kill()
    tail = ' '.join(errlog.read_text(errors='replace').split())[-300:] if errlog.exists() else ''
    if rc < 0:
        raise RuntimeError(f'Speech recognition was killed (signal {-rc}) - the server ran out of memory. Use WHISPER_MODEL=base or tiny, a shorter video, or a larger server plan. {tail}')
    if rc != 0: raise RuntimeError(f'Speech recognition failed: {tail}')
    words = json.loads(out.read_text())['words']
    out.unlink(missing_ok=True)
    return words


def transcribe(wav, on_progress=None):
    if TRANSCRIBE_IN_SUBPROCESS:
        words = transcribe_in_child(wav, on_progress)
    else:
        from . import asr
        words = asr.transcribe_wav(wav, whisper(), AUDIO_CHUNK_SECONDS, AUDIO_OVERLAP_SECONDS, WHISPER_BEAM, WHISPER_LANGUAGE, on_progress, log=log.info)
    if not words: raise RuntimeError('No clear speech was detected. Try a video with spoken audio.')
    return words


# --------------------------------------------------------------------------- clip selection
HOOKS = {'why', 'how', 'secret', 'mistake', 'never', 'always', 'because', 'truth', 'best', 'worst', 'insane', 'imagine', 'actually', 'problem', 'money', 'fail', 'success', 'learn', 'important', 'stop', 'first'}
EMOTION = {'love', 'hate', 'crazy', 'shocking', 'amazing', 'terrible', 'incredible', 'beautiful', 'wrong', 'right', 'dangerous', 'powerful', 'free'}
OPENERS = re.compile(r'\b(you|i|we|they|this|here|there|what|why|how)\b')


def words_between(words, starts, a, b):
    return words[bisect.bisect_left(starts, a):bisect.bisect_left(starts, b)]


def choose_segments(words, duration, count):
    """Score transcript windows for hooks, specificity, emotional language and speech density.
    Uses bisect instead of rescanning every word per window (was O(windows x words))."""
    starts_t = [w['start'] for w in words]
    length = min(MAX_CLIP, max(MIN_CLIP, int(duration / max(count, 1))))
    length = max(MIN_CLIP, min(MAX_CLIP, length))
    window_starts = []; step = max(5.0, length / 5); t = 0.0
    while t + length <= duration and len(window_starts) < 1200:
        window_starts.append(t); t += step
    candidates = []
    for start in window_starts:
        end = start + length; ws = words_between(words, starts_t, start, end)
        if len(ws) < 12: continue
        tokens = re.findall(r"[a-z']+", ' '.join(w['text'].lower().strip('.,!?;:"()') for w in ws))
        density = len(tokens) / length
        hook = sum(x in HOOKS for x in tokens); feeling = sum(x in EMOTION for x in tokens)
        numeric = sum(any(ch.isdigit() for ch in w['text']) for w in ws)
        score = hook * 2.8 + feeling * 2.2 + numeric * 1.2 + min(density, 3.2) * 4
        if OPENERS.search(' '.join(tokens[:18])): score += 2
        candidates.append((score, start, end))
    chosen = []
    for score, start, end in sorted(candidates, reverse=True):
        if all(abs(start - s) >= length * .78 for _, s, _ in chosen): chosen.append((score, start, end))
        if len(chosen) >= count: break
    if len(chosen) < min(5, count):
        for i in range(count):
            s = max(0, (duration - length) * (i / max(count - 1, 1)))
            if all(abs(s - x[1]) >= length * .7 for x in chosen): chosen.append((0, s, s + length))
            if len(chosen) >= count: break
    return sorted(chosen[:count], key=lambda x: x[1])


# --------------------------------------------------------------------------- face tracking
_CASCADE = None
_CASCADE_LOCK = threading.Lock()


def grab_frame(source, t, dest):
    """One downscaled frame via ffmpeg. Decoding happens in a child process, so a bad stream or a memory spike can
    never take the API down (OpenCV's in-process video decoder could)."""
    cmd(['ffmpeg', '-y', '-nostdin', '-nostats', '-v', 'error', '-threads', '1', '-ss', f'{max(0.0, t):.3f}', '-i', str(source),
         '-frames:v', '1', '-vf', 'scale=640:-2', '-q:v', '3', str(dest)], timeout=120)


def face_center(source, start, duration, workdir=None):
    """Median horizontal face position over 3 sampled frames (0..1), or None -> centre crop."""
    global _CASCADE
    try:
        import cv2
        with _CASCADE_LOCK:
            if _CASCADE is None:
                cv2.setNumThreads(1)
                xml = Path(cv2.data.haarcascades) / 'haarcascade_frontalface_default.xml'
                cascade = cv2.CascadeClassifier(str(xml)) if xml.is_file() else None
                # An empty classifier makes detectMultiScale abort the whole process (not catchable), so verify it loaded.
                if cascade is None or cascade.empty():
                    log.warning('Face model not available (%s); using centre crop for all clips', xml)
                    _CASCADE = False
                else:
                    _CASCADE = cascade
        if _CASCADE is False: return None
        xs = []; workdir = Path(workdir or DATA)
        tmp = workdir / f'face-{os.getpid()}-{threading.get_ident()}.jpg'
        try:
            for frac in (.2, .5, .8):
                tmp.unlink(missing_ok=True)
                try: grab_frame(source, start + duration * frac, tmp)
                except Exception: continue
                frame = cv2.imread(str(tmp))
                if frame is None: continue
                gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
                with _CASCADE_LOCK:
                    faces, _, weights = _CASCADE.detectMultiScale3(gray, scaleFactor=1.1, minNeighbors=5, minSize=(24, 24), outputRejectLevels=True)
                if len(faces):
                    # Pick the most CONFIDENT detection, not the biggest box: large boxes are often false positives.
                    best = max(range(len(faces)), key=lambda i: float(weights[i]))
                    x, y, w, h = faces[best]; xs.append((x + w / 2) / gray.shape[1])
        finally:
            tmp.unlink(missing_ok=True)
        if xs:
            xs.sort(); return max(0.0, min(1.0, xs[len(xs) // 2]))
    except Exception as e:
        log.warning('Face detection fallback: %s', e)
    return None


# --------------------------------------------------------------------------- captions
def ass_time(seconds):
    cs = max(0, int(round(seconds * 100))); return f'{cs // 360000}:{(cs // 6000) % 60:02d}:{(cs // 100) % 60:02d}.{cs % 100:02d}'


def esc_ass(s): return s.replace('\\', '\\\\').replace('{', '\\{').replace('}', '\\}').replace('\n', ' ')


def make_ass(words, starts, start, end, path, preset):
    selected = [w for w in words_between(words, starts, start, end) if w['end'] <= end]
    groups = [selected[i:i + 5] for i in range(0, len(selected), 5)]  # short groups read well on mobile
    bold = preset == 'bold-captions'
    size = 68 if bold else 54
    header = '\n'.join([
        '[Script Info]', 'ScriptType: v4.00+', 'PlayResX: 1080', 'PlayResY: 1920', 'WrapStyle: 2', 'ScaledBorderAndShadow: yes',
        '[V4+ Styles]',
        'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
        f'Style: Default,Arial,{size},&H00FFFFFF,&H0000D7FF,&H00000000,&H99000000,1,0,1,5,2,2,65,65,250,1',
        '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text', ''])
    lines = []
    for group in groups:
        if not group: continue
        st = max(0, group[0]['start'] - start); en = max(st + .2, group[-1]['end'] - start)
        text = ' '.join('{\\k%d}%s' % (max(1, int((w['end'] - w['start']) * 100)), esc_ass(w['text'])) for w in group)
        lines.append(f'Dialogue: 0,{ass_time(st)},{ass_time(en)},Default,,0,0,0,,{text}')
    path.write_text(header + '\n'.join(lines), encoding='utf-8')


# --------------------------------------------------------------------------- deno / yt-dlp
DENO_LOCK = threading.Lock()
DENO_EXTRA_DIRS = [DATA / 'bin', '/usr/local/bin', '/usr/bin', str(Path.home() / '.deno' / 'bin'), str(Path.home() / '.local' / 'bin')]


def deno_path():
    found = shutil.which('deno')
    if found: return found
    for d in DENO_EXTRA_DIRS:
        f = Path(d) / 'deno'
        try:
            if f.is_file() and os.access(f, os.X_OK):
                os.environ['PATH'] = f"{d}{os.pathsep}{os.environ.get('PATH', '')}"  # let yt-dlp subprocesses find it
                return str(f)
        except OSError:
            pass
    return None


def ensure_deno():
    """Make sure a Deno binary is usable. If the image lacks it (stale Docker build, or Deno
    installed in an unreadable /root), download it once into the data dir."""
    with DENO_LOCK:
        if deno_path(): return True
        import platform, urllib.request
        arch = {'x86_64': 'x86_64', 'amd64': 'x86_64', 'aarch64': 'aarch64', 'arm64': 'aarch64'}.get(platform.machine().lower())
        if not arch:
            log.error('Unsupported CPU for Deno auto-install: %s', platform.machine()); return False
        url = f'https://github.com/denoland/deno/releases/latest/download/deno-{arch}-unknown-linux-gnu.zip'
        try:
            log.warning('Deno not found; downloading %s', url)
            bindir = DATA / 'bin'; bindir.mkdir(parents=True, exist_ok=True)
            with urllib.request.urlopen(url, timeout=120) as r: blob = r.read()
            with zipfile.ZipFile(io.BytesIO(blob)) as z: z.extract('deno', bindir)
            (bindir / 'deno').chmod(0o755)
            ok = deno_path() is not None
            log.info('Deno installed to %s: %s', bindir, ok); return ok
        except Exception:
            log.exception('Deno auto-install failed'); return False


def ytdlp_base_args():
    args = ['yt-dlp', '--no-playlist', '--no-warnings', '--no-progress', '--max-filesize', str(MAX_SOURCE_BYTES),
            # Prefer H.264: far cheaper for ffmpeg to decode than AV1/VP9 on a small CPU. Height capped at 1080.
            '-f', 'bv*[height<=1080]+ba/b[height<=1080]/b', '-S', 'vcodec:h264,res,acodec:m4a',
            '--merge-output-format', 'mp4', '--retries', '3', '--fragment-retries', '3', '--extractor-retries', '3',
            '--socket-timeout', '30', '--concurrent-fragments', '4']
    # Tell yt-dlp explicitly which JS runtime to use (needed to solve YouTube's player challenges).
    if deno_path(): args.extend(['--js-runtimes', 'deno'])
    args.extend(['--remote-components', 'ejs:github'])
    cookie_file = os.getenv('YOUTUBE_COOKIES_FILE', '').strip()
    if cookie_file and Path(cookie_file).is_file():
        # Secret files are read-only but yt-dlp rewrites its cookie jar, so use a writable copy.
        working = DATA / 'yt-cookies.work.txt'
        try:
            shutil.copyfile(cookie_file, working); working.chmod(0o600); cookie_file = str(working)
        except OSError:
            log.exception('Could not copy cookies file; using original')
        args.extend(['--cookies', cookie_file])
    elif cookie_file:
        log.warning('YOUTUBE_COOKIES_FILE is set but %s does not exist', cookie_file)
    proxy = os.getenv('YTDLP_PROXY', '').strip()
    if proxy: args.extend(['--proxy', proxy])
    return args


# Tried in order; different YouTube player clients succeed when others are blocked/changed.
YT_CLIENT_ATTEMPTS = [None, 'default,mweb', 'tv,web_safari', 'android_vr,web_embedded']
PERMANENT_ERRORS = ('sign in to confirm', 'not a bot', 'private video', 'video unavailable', 'members-only', 'age-restricted', '--max-filesize', 'larger than max')


def download_source(url, source):
    ensure_deno()
    last = None
    attempts = YT_CLIENT_ATTEMPTS if 'youtu' in url.lower() else [None]
    for clients in attempts:
        args = ytdlp_base_args()
        if clients: args.extend(['--extractor-args', f'youtube:player_client={clients}'])
        args.extend(['-o', str(source), url])
        try:
            cmd(args, timeout=3600); return
        except Exception as e:
            last = e
            if any(k in str(e).lower() for k in PERMANENT_ERRORS): break  # switching clients won't fix these
            log.warning('yt-dlp attempt failed (clients=%s): %s', clients, str(e)[-300:])
    raise last


def friendly_download_error(err):
    detail = str(err); low = detail.lower()
    tail = ' | '.join([l.strip() for l in detail.strip().splitlines() if l.strip()][-2:])[:300]
    if 'sign in to confirm' in low or 'not a bot' in low:
        return RuntimeError('YouTube is blocking automated downloads from this server (bot check). Upload the video file directly, or configure a valid server-side YOUTUBE_COOKIES_FILE. Detail: ' + tail)
    if 'private video' in low or 'video unavailable' in low or 'members-only' in low:
        return RuntimeError('This video is private, removed or members-only and cannot be downloaded. Detail: ' + tail)
    if 'larger than max' in low or 'max-filesize' in low:
        return RuntimeError('The source video exceeds the configured file-size limit.')
    if not deno_path():
        return RuntimeError('YouTube extraction failed because no JavaScript runtime (Deno) is available on the server. Redeploy with the updated Dockerfile. Detail: ' + tail)
    if any(k in low for k in ('player response', 'latest version', 'n challenge', 'requested format is not available', 'signature')):
        return RuntimeError('YouTube extraction failed even after retrying alternate clients. The server updates yt-dlp on every boot, so try restarting the service; if it persists YouTube is likely restricting this server IP (set YOUTUBE_COOKIES_FILE or YTDLP_PROXY) - or upload the video directly. Detail: ' + tail)
    return RuntimeError('Download failed: ' + tail)


# --------------------------------------------------------------------------- the pipeline
def probe_media(path):
    out = json.loads(cmd(['ffprobe', '-v', 'error', '-show_entries', 'format=duration,size:stream=codec_type', '-of', 'json', str(path)], timeout=120))
    fmt = out.get('format', {})

    def num(x):
        try:
            v = float(x); return v if math.isfinite(v) and v > 0 else 0.0
        except (TypeError, ValueError):
            return 0.0
    kinds = {s.get('codec_type') for s in out.get('streams', [])}
    return num(fmt.get('duration')), int(num(fmt.get('size'))), 'audio' in kinds, 'video' in kinds


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for block in iter(lambda: f.read(1024 * 1024), b''): h.update(block)
    return h.hexdigest()


def render_clip(job, jid, folder, source, words, starts, index, score, start, end):
    length = end - start; name = f'{jid[:8]}-{index + 1:02d}'
    output = folder / f'{name}.mp4'; thumb = folder / f'{name}.jpg'; ass = folder / f'{name}.ass'
    center = face_center(source, start, length, folder)
    # 9:16 crop follows the detected speaker's horizontal position where possible.
    if center is None: crop = "crop='min(iw,ih*9/16)':ih:(iw-ow)/2:0"
    else: crop = f"crop='min(iw,ih*9/16)':ih:'max(0,min(iw-ow,{center:.5f}*iw-ow/2))':0"
    make_ass(words, starts, start, end, ass, job['preset'])
    vf = f"{crop},scale={OUT_W}:{OUT_H},setsar=1,subtitles={str(ass).replace(chr(92), chr(92) * 2).replace(':', chr(92) + ':')}"
    cmd(['ffmpeg', '-y', '-nostdin', '-nostats', '-v', 'error', '-threads', str(FFMPEG_THREADS), '-ss', f'{start:.3f}', '-i', str(source), '-t', f'{length:.3f}',
         '-filter_threads', str(FFMPEG_THREADS), '-map', '0:v:0', '-map', '0:a:0?', '-vf', vf,
         '-c:v', 'libx264', '-preset', FFMPEG_PRESET, '-crf', FFMPEG_CRF, '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-threads', str(FFMPEG_THREADS),
         '-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-movflags', '+faststart', '-metadata', f'comment=ClipBounty {uuid.uuid4().hex}', str(output)], timeout=1800)
    cmd(['ffmpeg', '-y', '-nostdin', '-nostats', '-v', 'error', '-ss', '1', '-i', str(output), '-frames:v', '1', '-vf', 'scale=540:-2', '-q:v', '4', str(thumb)], timeout=120)
    ass.unlink(missing_ok=True)
    return {'id': name, 'url': absolute(f'/media/{jid}/{output.name}'), 'thumbnail_url': absolute(f'/media/{jid}/{thumb.name}'), 'duration': round(length),
            'score': max(50, min(99, round(60 + score * 1.1))), 'hash': sha256_file(output)[:16]}


def cleanup_heavy_files(folder):
    """Sources (up to GBs) and the audio extract are only needed while processing."""
    for pattern in ('audio.wav', '*.ass', 'transcript.json', '*.clip.json', 'asr.log', '*.words.json', 'face-*.jpg'):
        for p in folder.glob(pattern): p.unlink(missing_ok=True)
    if not KEEP_SOURCE:
        for pattern in ('source.*', 'uploaded-source.*'):
            for p in folder.glob(pattern): p.unlink(missing_ok=True)


def short_error(e):
    msg = ' '.join(str(e).split()) or e.__class__.__name__
    return msg if len(msg) <= 500 else '…' + msg[-480:]


def write_json_atomic(path, data):
    tmp = Path(str(path) + '.tmp'); tmp.write_text(json.dumps(data)); os.replace(tmp, path)


def process_job(jid):
    try:
        job = get_job(jid)
    except HTTPException:
        log.error('process_job: job %s not found', jid); return
    folder = JOBS / jid; folder.mkdir(parents=True, exist_ok=True)
    lower_priority(); ACTIVE.add(jid); t0 = time.time()
    try:
        update(job, status='processing', stage='downloading' if job.get('source_type') == 'url' else 'validating_upload', progress=.03, error=None)
        if job.get('source_type') == 'upload':
            source = folder / job['source_filename']
            if not source.is_file(): raise RuntimeError('Uploaded source file is missing. Please upload the video again.')
        else:
            existing = [p for p in folder.glob('source.*') if p.suffix not in ('.part', '.ytdl')]
            if existing:
                source = existing[0]; log.info('Job %s: reusing already-downloaded source', jid[:8])  # resumed after a restart
            else:
                source = folder / 'source.mp4'
                try:
                    download_source(job['url'], source)
                except Exception as download_error:
                    raise friendly_download_error(download_error) from download_error
                if not source.exists():
                    found = [p for p in folder.glob('source.*') if p.suffix not in ('.part', '.ytdl')]
                    if not found: raise RuntimeError('The source video could not be downloaded.')
                    source = found[0]
        duration, size, has_audio, has_video = probe_media(source)
        if not has_video: raise RuntimeError('This file does not contain a video stream.')
        if not has_audio: raise RuntimeError('This video has no audio track, so there is nothing to transcribe.')
        if size > MAX_SOURCE_BYTES: raise RuntimeError('Source video exceeds the configured file-size limit.')
        if duration > MAX_SOURCE_SECONDS: raise RuntimeError(f'Source video exceeds the {MAX_SOURCE_SECONDS // 60}-minute limit.')

        # Checkpoint: if the server restarted after transcription finished, don't transcribe again.
        words = None; transcript = folder / 'transcript.json'
        if transcript.is_file():
            try:
                saved = json.loads(transcript.read_text()); words = saved['words']; duration = saved.get('duration') or duration
                log.info('Job %s: resuming from saved transcript (%d words)', jid[:8], len(words))
            except Exception:
                transcript.unlink(missing_ok=True); words = None
        if words is None:
            update(job, stage='extracting_audio', progress=.10)
            wav = folder / 'audio.wav'; extract_audio(source, wav)
            duration = duration or wav_duration(wav)
            if duration < MIN_CLIP + 5: raise RuntimeError(f'Source video must be at least {MIN_CLIP + 5} seconds long.')
            if duration > MAX_SOURCE_SECONDS: raise RuntimeError(f'Source video exceeds the {MAX_SOURCE_SECONDS // 60}-minute limit.')
            update(job, stage='transcribing', progress=.12)
            last = {'p': 0.12}

            def on_progress(frac):  # real progress through the (slowest) transcription step, throttled to cut DB writes
                p = round(.12 + .16 * frac, 3)
                if p - last['p'] >= .01: last['p'] = p; update(job, progress=p)
            words = transcribe(wav, on_progress)
            write_json_atomic(transcript, {'words': words, 'duration': duration})
            wav.unlink(missing_ok=True)
            if FREE_MODEL_AFTER_USE and not TRANSCRIBE_IN_SUBPROCESS: release_model()
        elif duration < MIN_CLIP + 5:
            raise RuntimeError(f'Source video must be at least {MIN_CLIP + 5} seconds long.')

        update(job, stage='finding_moments', progress=.28)
        starts = [w['start'] for w in words]
        segments = choose_segments(words, duration, CLIP_COUNT)
        if len(segments) < 5: raise RuntimeError('Not enough speech was detected to create five usable clips.')

        done = {}; failures = []; total = len(segments); todo = []
        for i, (sc, st, en) in enumerate(segments):  # clips finished before a restart are reused
            name = f'{jid[:8]}-{i + 1:02d}'; side = folder / f'{name}.clip.json'
            if side.is_file() and (folder / f'{name}.mp4').is_file() and (folder / f'{name}.jpg').is_file():
                try: done[i] = json.loads(side.read_text()); continue
                except Exception: pass
            todo.append((i, sc, st, en))
        if done: log.info('Job %s: %d/%d clips already rendered, resuming', jid[:8], len(done), total)
        update(job, stage='cropping', progress=.32 + .58 * len(done) / total, clips=[done[k] for k in sorted(done)])
        with ThreadPoolExecutor(max_workers=RENDER_WORKERS) as ex:
            futures = {ex.submit(render_clip, job, jid, folder, source, words, starts, i, sc, st, en): i for i, sc, st, en in todo}
            for fut in as_completed(futures):
                i = futures[fut]
                try:
                    done[i] = fut.result()
                    write_json_atomic(folder / f"{done[i]['id']}.clip.json", done[i])
                except Exception as exc:
                    log.error('Clip %d of job %s failed: %s', i + 1, jid, short_error(exc)); failures.append(exc)
                    continue
                n = len(done)
                update(job, stage='captions' if n >= total // 2 else 'cropping', progress=.32 + .58 * n / total, clips=[done[k] for k in sorted(done)])
        clips = [done[k] for k in sorted(done)]
        if len(clips) < min(5, total):
            raise RuntimeError('Rendering failed: ' + short_error(failures[-1] if failures else 'no clips produced'))

        update(job, stage='variations', progress=.93)
        with zipfile.ZipFile(folder / 'clips.zip', 'w', zipfile.ZIP_STORED) as z:  # MP4 is already compressed; deflate only burned CPU
            for c in clips: z.write(folder / f"{c['id']}.mp4", arcname=f"{c['id']}.mp4")
        cleanup_heavy_files(folder)
        update(job, status='done', stage='done', progress=1, clips=clips, download_url=f'/jobs/{jid}/download')
        log.info('Completed job %s (%d clips) in %.0fs', jid, len(clips), time.time() - t0)
    except Exception as e:
        log.exception('Job %s failed', jid)
        try:
            update(job, status='failed', stage='failed', progress=1, error=short_error(e))
        except Exception:
            log.exception('Could not record failure for job %s', jid)
        cleanup_heavy_files(folder)
    finally:
        ACTIVE.discard(jid)


# --------------------------------------------------------------------------- health + lifecycle
HEALTH_INFO = {'yt_dlp': None, 'av': None, 'deno_version': None}


def refresh_versions():
    """Computed in the background (never inside /health) so health checks stay instant."""
    try:
        HEALTH_INFO['yt_dlp'] = cmd(['yt-dlp', '--version'], timeout=60).strip()
    except Exception:
        HEALTH_INFO['yt_dlp'] = None
    try:
        import av
        HEALTH_INFO['av'] = av.__version__
    except Exception:
        pass
    try:
        HEALTH_INFO['deno_version'] = cmd(['deno', '--version'], timeout=20).splitlines()[0]
    except Exception:
        HEALTH_INFO['deno_version'] = None


def background_boot():
    lower_priority()
    try:
        ensure_deno()
    except Exception:
        log.exception('ensure_deno failed')
    refresh_versions()
    try:
        resolve_model_path()  # download model FILES now (disk only, no RAM), not in the middle of the first customer's job
        if PRELOAD_WHISPER and not TRANSCRIBE_IN_SUBPROCESS: whisper()
    except Exception:
        log.exception('Whisper preload failed (it will be retried when the first job runs)')
    while True:
        purge_old_jobs()
        time.sleep(3600)


@contextlib.asynccontextmanager
async def lifespan(app):
    if not API_KEY: log.error('CLIP_API_KEY is missing; authenticated endpoints disabled')
    log.info('ClipBounty %s | cpus=%d mem=%sMB(%s) low_mem=%s model=%s chunk=%ds render_workers=%d out=%dx%d data=%s persistent=%s',
             VERSION, CPUS, MEM_MB, MEM_SOURCE, LOW_MEM, WHISPER_MODEL, AUDIO_CHUNK_SECONDS, RENDER_WORKERS, OUT_W, OUT_H, DATA, PERSISTENT)
    if not PERSISTENT:
        log.warning('DATA_DIR=%s is not a mounted persistent disk: jobs, clips and the model cache are LOST on every restart/deploy', DATA)
    init_db()
    threading.Thread(target=background_boot, daemon=True, name='boot').start()
    yield


APP = FastAPI(title='ClipBounty Clipping API', version=VERSION, lifespan=lifespan)


@APP.get('/health')
def health():
    mem = memory_limit_mb()
    return {'ok': True, 'service': 'clipbounty-api', 'version': VERSION, 'yt_dlp': HEALTH_INFO['yt_dlp'], 'av': HEALTH_INFO['av'],
            'deno': deno_path() is not None, 'deno_path': deno_path(), 'deno_version': HEALTH_INFO['deno_version'],
            'build': os.getenv('BUILD_MARKER'), 'user': os.getenv('USER') or str(os.getuid()),
            'ffmpeg': shutil.which('ffmpeg') is not None, 'ffprobe': shutil.which('ffprobe') is not None, 'configured': bool(API_KEY),
            'whisper_model': WHISPER_MODEL, 'whisper_model_effective': pick_model(), 'whisper_files_ready': _MODEL_PATH is not None, 'transcribe_in_subprocess': TRANSCRIBE_IN_SUBPROCESS,
            'cpus': CPUS, 'memory_limit_mb': mem, 'memory_source': MEM_SOURCE, 'low_memory_mode': LOW_MEM, 'audio_chunk_seconds': AUDIO_CHUNK_SECONDS, 'output': f'{OUT_W}x{OUT_H}', 'rss_mb': rss_mb(), 'active_jobs': len(ACTIVE),
            'persistent_storage': PERSISTENT, 'data_dir': str(DATA)}


@APP.post('/jobs', status_code=202)
def create_job(body: CreateJob, authorization: str | None = Header(default=None)):
    auth(authorization); safe_source(body.url); jid = uuid.uuid4().hex
    job = {'job_id': jid, 'customer_id': body.customer_id, 'url': str(body.url), 'source_type': 'url', 'preset': body.preset, 'status': 'queued',
           'stage': 'queued', 'progress': 0, 'error': None, 'clips': [], 'created_at': now()}
    insert_job(job)
    POOL.submit(process_job, jid)
    return {'job_id': jid}


UPLOAD_TYPES = {'video/mp4': '.mp4', 'video/quicktime': '.mov', 'video/x-m4v': '.m4v', 'video/x-matroska': '.mkv', 'video/webm': '.webm',
                'video/x-msvideo': '.avi', 'video/mpeg': '.mpg', 'video/x-flv': '.flv', 'video/x-ms-wmv': '.wmv', 'video/3gpp': '.3gp', 'video/mp2t': '.ts'}
UPLOAD_EXTS = {'.mp4', '.mov', '.m4v', '.mkv', '.webm', '.avi', '.mpeg', '.mpg', '.flv', '.wmv', '.3gp', '.ts', '.mts'}


@APP.post('/jobs/upload', status_code=202)
async def create_upload_job(video: UploadFile = File(...), preset: str = Form(...), customer_id: str = Form(...), authorization: str | None = Header(default=None)):
    """Create a clipping job from a customer-supplied video file (no source-site downloader)."""
    auth(authorization)
    if preset not in PRESETS: raise HTTPException(400, 'Unsupported preset')
    if not customer_id or len(customer_id) > 200: raise HTTPException(400, 'Invalid customer_id')
    # Don't trust (or require) the filename: browsers/proxies often send "blob" or no extension.
    # The real check is the ffprobe content validation below.
    suffix = Path(video.filename or '').suffix.lower()
    if suffix not in UPLOAD_EXTS: suffix = UPLOAD_TYPES.get((video.content_type or '').split(';')[0].strip().lower(), '.mp4')
    log.info('Upload request: filename=%r content_type=%r -> stored as %s', video.filename, video.content_type, suffix)
    jid = uuid.uuid4().hex; folder = JOBS / jid; folder.mkdir(parents=True, exist_ok=True)
    filename = 'uploaded-source' + suffix; target = folder / filename; total = 0
    try:
        with target.open('wb') as out:
            while True:
                chunk = await video.read(1024 * 1024)
                if not chunk: break
                total += len(chunk)
                if total > MAX_UPLOAD_BYTES: raise HTTPException(413, f'Video exceeds the {MAX_UPLOAD_BYTES // (1024 * 1024)} MB upload limit')
                await asyncio.to_thread(out.write, chunk)  # never block the event loop on disk I/O
        if total == 0: raise HTTPException(400, 'The uploaded video is empty')
        log.info('Upload received: name=%r content_type=%r bytes=%d', video.filename, video.content_type, total)
        try:  # ffprobe in a worker thread: it used to run ON the event loop and froze every other request (incl. progress polls)
            _, _, _, has_video = await asyncio.to_thread(probe_media, target)
        except FileNotFoundError as exc:
            log.error('ffprobe is not installed on the server')
            raise HTTPException(500, 'Server error: ffprobe is not installed.') from exc
        except Exception as exc:
            reason = ' '.join(str(exc).split())[-200:]
            log.error('ffprobe rejected upload %r (%d bytes): %s', video.filename, total, reason)
            raise HTTPException(415, f'The server received {total:,} bytes but could not read them as a video (it may be incomplete or corrupted during upload). Reason: {reason}') from exc
        if not has_video: raise HTTPException(415, 'The uploaded file does not contain a video stream.')
    except Exception:
        target.unlink(missing_ok=True); shutil.rmtree(folder, ignore_errors=True); raise
    finally:
        await video.close()
    job = {'job_id': jid, 'customer_id': customer_id, 'source_type': 'upload', 'source_filename': filename, 'original_filename': Path(video.filename or filename).name,
           'preset': preset, 'status': 'queued', 'stage': 'queued', 'progress': 0, 'error': None, 'clips': [], 'created_at': now()}
    insert_job(job)
    POOL.submit(process_job, jid)
    return {'job_id': jid, 'status': 'queued'}


@APP.get('/jobs/{job_id}')
def job_status(job_id: str, response: Response, authorization: str | None = Header(default=None)):
    auth(authorization); job = get_job(job_id)
    response.headers['Cache-Control'] = 'no-store'
    return {k: job.get(k) for k in ('job_id', 'status', 'stage', 'progress', 'error', 'clips', 'download_url')}


@APP.get('/jobs/{job_id}/download')
def download(job_id: str, authorization: str | None = Header(default=None)):
    auth(authorization); job = get_job(job_id)
    if job.get('status') != 'done': raise HTTPException(404, 'Download is not ready')
    archive = JOBS / job_id / 'clips.zip'
    if not archive.is_file(): raise HTTPException(404, 'Archive not found')
    return FileResponse(archive, media_type='application/zip', filename=f'clipbounty-{job_id[:8]}.zip')


@APP.get('/media/{job_id}/{filename}')
def media(job_id: str, filename: str):
    if not re.fullmatch(r'[a-f0-9]{32}', job_id) or not re.fullmatch(r'[a-zA-Z0-9._-]+\.(mp4|jpg)', filename): raise HTTPException(404)
    p = JOBS / job_id / filename
    if not p.is_file(): raise HTTPException(404)
    return FileResponse(p, media_type='video/mp4' if p.suffix == '.mp4' else 'image/jpeg', headers={'Cache-Control': 'public, max-age=3600'})
