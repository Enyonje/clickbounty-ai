"""ClipBounty production clipping API. API contract matches Whop's backend.server.ts."""
from __future__ import annotations
import os, re, uuid, json, zipfile, secrets, subprocess, sqlite3, threading, time, logging, hashlib, math, shutil
from pathlib import Path
from datetime import datetime, timezone
from urllib.parse import urlparse
from concurrent.futures import ThreadPoolExecutor
from fastapi import FastAPI, Header, HTTPException, UploadFile, File, Form
from fastapi.responses import FileResponse
from pydantic import BaseModel, HttpUrl, field_validator

logging.basicConfig(level=os.getenv('LOG_LEVEL','INFO'))
log=logging.getLogger('clipbounty')
APP=FastAPI(title='ClipBounty Clipping API',version='2.1.4')
DATA=Path(os.getenv('DATA_DIR','/data')); JOBS=DATA/'jobs'; JOBS.mkdir(parents=True,exist_ok=True)
DB=DATA/'clipbounty.sqlite3'; API_KEY=os.getenv('CLIP_API_KEY','')
PUBLIC_BASE_URL=os.getenv('PUBLIC_BASE_URL','').rstrip('/')
MAX_SOURCE_SECONDS=int(os.getenv('MAX_SOURCE_SECONDS','7200')); MAX_SOURCE_BYTES=int(os.getenv('MAX_SOURCE_BYTES',str(3*1024**3))); MAX_UPLOAD_BYTES=int(os.getenv('MAX_UPLOAD_BYTES',str(500*1024**2)))
CLIP_COUNT=max(5,min(10,int(os.getenv('CLIP_COUNT','10')))); MIN_CLIP=int(os.getenv('MIN_CLIP_SECONDS','30')); MAX_CLIP=int(os.getenv('MAX_CLIP_SECONDS','55'))
WHISPER_MODEL=os.getenv('WHISPER_MODEL','small'); WHISPER_DEVICE=os.getenv('WHISPER_DEVICE','cpu'); WHISPER_COMPUTE=os.getenv('WHISPER_COMPUTE_TYPE','int8')
POOL=ThreadPoolExecutor(max_workers=max(1,int(os.getenv('WORKER_CONCURRENCY','1')))); MODEL=None; MODEL_LOCK=threading.Lock()
PRESETS={'podcast-split','bold-captions','clean-reaction'}

class CreateJob(BaseModel):
    url: HttpUrl
    preset: str
    customer_id: str
    @field_validator('preset')
    @classmethod
    def valid_preset(cls,v):
        if v not in PRESETS: raise ValueError('Unsupported preset')
        return v
    @field_validator('customer_id')
    @classmethod
    def valid_customer(cls,v):
        if not v or len(v)>200: raise ValueError('Invalid customer_id')
        return v

def now(): return datetime.now(timezone.utc).isoformat()
def db():
    c=sqlite3.connect(DB,timeout=30); c.row_factory=sqlite3.Row; c.execute('PRAGMA journal_mode=WAL'); c.execute('PRAGMA busy_timeout=30000'); return c

def init_db():
    with db() as c:
        c.execute('CREATE TABLE IF NOT EXISTS jobs(job_id TEXT PRIMARY KEY, customer_id TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)')
        # Recover jobs interrupted by a deploy/restart; the worker will resume them.
        rows=c.execute("SELECT job_id,payload FROM jobs WHERE json_extract(payload,'$.status') IN ('queued','processing')").fetchall()
        for r in rows:
            p=json.loads(r['payload']); p.update(status='queued',stage='queued',progress=0,error=None); c.execute('UPDATE jobs SET payload=?,updated_at=? WHERE job_id=?',(json.dumps(p),now(),r['job_id']))
            POOL.submit(process_job,r['job_id'])

def auth(value):
    if not API_KEY: raise HTTPException(503,'CLIP_API_KEY is not configured')
    scheme,_,token=(value or '').partition(' ')
    if scheme.lower()!='bearer' or not secrets.compare_digest(token,API_KEY): raise HTTPException(401,'Invalid bearer token')

def safe_source(url):
    host=(urlparse(str(url)).hostname or '').lower().removeprefix('www.')
    if host not in {'youtube.com','youtu.be','m.youtube.com','twitch.tv','kick.com'}: raise HTTPException(400,'Only YouTube, Twitch and Kick links are supported')

def get_job(jid):
    if not re.fullmatch(r'[a-f0-9]{32}',jid): raise HTTPException(404,'Job not found')
    with db() as c: row=c.execute('SELECT payload FROM jobs WHERE job_id=?',(jid,)).fetchone()
    if not row: raise HTTPException(404,'Job not found')
    return json.loads(row['payload'])
def save(job):
    job['updated_at']=now()
    with db() as c: c.execute('UPDATE jobs SET payload=?,updated_at=? WHERE job_id=?',(json.dumps(job),job['updated_at'],job['job_id']))
def absolute(path): return f"{PUBLIC_BASE_URL}{path}" if PUBLIC_BASE_URL else path
def cmd(args,timeout=None):
    p=subprocess.run(args,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True,timeout=timeout)
    if p.returncode: raise RuntimeError((p.stderr or p.stdout)[-2200:] or 'Media processing failed')
    return p.stdout

def whisper():
    global MODEL
    with MODEL_LOCK:
        if MODEL is None:
            from faster_whisper import WhisperModel
            MODEL=WhisperModel(WHISPER_MODEL,device=WHISPER_DEVICE,compute_type=WHISPER_COMPUTE)
    return MODEL

def transcribe(source):
    model=whisper(); segments,info=model.transcribe(str(source),word_timestamps=True,vad_filter=True,beam_size=5)
    result=[]
    for seg in segments:
        words=[]
        for w in (seg.words or []):
            text=(w.word or '').strip()
            if text: words.append({'start':float(w.start),'end':float(w.end),'text':text})
        if words: result.extend(words)
    if not result: raise RuntimeError('No clear speech was detected. Try a video with spoken audio.')
    return result

def choose_segments(words,duration,count):
    # Score complete transcript windows for hooks, specificity, emotional language and speech density.
    candidates=[]; length=min(MAX_CLIP,max(MIN_CLIP,int(duration/max(count,1))))
    length=max(MIN_CLIP,min(MAX_CLIP,length))
    starts=[]; step=max(5.0,length/5); t=0.0
    while t+length<=duration and len(starts)<1200: starts.append(t); t+=step
    hooks={'why','how','secret','mistake','never','always','because','truth','best','worst','insane','imagine','actually','problem','money','fail','success','learn','important','stop','first'}
    emotion={'love','hate','crazy','shocking','amazing','terrible','incredible','beautiful','wrong','right','dangerous','powerful','free'}
    for start in starts:
        end=start+length; ws=[w for w in words if w['start']>=start and w['start']<end]
        if len(ws)<12: continue
        text=' '.join(w['text'].lower().strip('.,!?;:"()') for w in ws)
        tokens=re.findall(r"[a-z']+",text); density=len(tokens)/length
        hook=sum(x in hooks for x in tokens); feeling=sum(x in emotion for x in tokens)
        numeric=sum(bool(re.search(r'\d',x)) for x in tokens)
        # Prefer a self-contained opening and a useful density; avoid silent/empty windows.
        score=hook*2.8+feeling*2.2+numeric*1.2+min(density,3.2)*4
        first=' '.join(tokens[:18]);
        if re.search(r'\b(you|i|we|they|this|here|there|what|why|how)\b',first): score+=2
        candidates.append((score,start,end))
    chosen=[]
    for score,start,end in sorted(candidates,reverse=True):
        if all(abs(start-s)>=length*.78 for _,s,_ in chosen): chosen.append((score,start,end))
        if len(chosen)>=count: break
    if len(chosen)<min(5,count):
        for i in range(count):
            s=max(0,(duration-length)*(i/max(count-1,1)))
            if all(abs(s-x[1])>=length*.7 for x in chosen): chosen.append((0,s,s+length))
            if len(chosen)>=count: break
    return sorted(chosen[:count],key=lambda x:x[1])

def face_center(source,start,duration):
    # Best-effort frontal-face tracking using OpenCV Haar cascade; safely falls back to center crop.
    try:
        import cv2
        cap=cv2.VideoCapture(str(source)); cap.set(cv2.CAP_PROP_POS_MSEC,(start+duration*.35)*1000); ok,frame=cap.read(); cap.release()
        if not ok: return None
        gray=cv2.cvtColor(frame,cv2.COLOR_BGR2GRAY)
        cascade=cv2.CascadeClassifier(cv2.data.haarcascades+'haarcascade_frontalface_default.xml')
        faces=cascade.detectMultiScale(gray,scaleFactor=1.1,minNeighbors=5,minSize=(40,40))
        if len(faces):
            x,y,w,h=max(faces,key=lambda f:f[2]*f[3]); return max(0,min(1,(x+w/2)/frame.shape[1]))
    except Exception as e: log.warning('Face detection fallback: %s',e)
    return None

def ass_time(seconds):
    cs=max(0,int(round(seconds*100))); return f'{cs//360000}:{(cs//6000)%60:02d}:{(cs//100)%60:02d}.{cs%100:02d}'
def esc_ass(s): return s.replace('\\','\\\\').replace('{','\\{').replace('}','\\}').replace('\n',' ')
def make_ass(words,start,end,path,preset):
    selected=[w for w in words if w['start']>=start and w['end']<=end]
    # Short groups keep captions readable on mobile; karaoke tags animate each spoken word.
    groups=[selected[i:i+5] for i in range(0,len(selected),5)]
    style='Bold' if preset=='bold-captions' else 'Clean'
    font='Arial'; size=68 if style=='Bold' else 54
    header=f'''[Script Info]\nScriptType: v4.00+\nPlayResX: 1080\nPlayResY: 1920\nWrapStyle: 2\nScaledBorderAndShadow: yes\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\nStyle: Default,{font},{size},&H00FFFFFF,&H0000D7FF,&H00000000,&H99000000,1,0,1,5,2,2,65,65,250,1\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n'''
    lines=[]
    for group in groups:
        if not group: continue
        st=max(0,group[0]['start']-start); en=max(st+.2,group[-1]['end']-start)
        text=' '.join('{\\k%d}%s'%(max(1,int((w['end']-w['start'])*100)),esc_ass(w['text'])) for w in group)
        lines.append(f'Dialogue: 0,{ass_time(st)},{ass_time(en)},Default,,0,0,0,,{text}')
    path.write_text(header+'\n'.join(lines),encoding='utf-8')

DENO_LOCK=threading.Lock()
DENO_EXTRA_DIRS=[DATA/'bin','/usr/local/bin','/usr/bin',str(Path.home()/'.deno'/'bin'),str(Path.home()/'.local'/'bin')]

def deno_path():
    found=shutil.which('deno')
    if found: return found
    for d in DENO_EXTRA_DIRS:
        f=Path(d)/'deno'
        try:
            if f.is_file() and os.access(f,os.X_OK):
                os.environ['PATH']=f"{d}{os.pathsep}{os.environ.get('PATH','')}"  # let yt-dlp subprocesses find it
                return str(f)
        except OSError: pass
    return None

def ensure_deno():
    """Make sure a Deno binary is usable. If the image lacks it (stale/old Docker build, or Deno
    installed in an unreadable /root), download it once into the persistent data dir."""
    with DENO_LOCK:
        if deno_path(): return True
        import platform, urllib.request, io
        arch={'x86_64':'x86_64','amd64':'x86_64','aarch64':'aarch64','arm64':'aarch64'}.get(platform.machine().lower())
        if not arch: log.error('Unsupported CPU for Deno auto-install: %s',platform.machine()); return False
        url=f'https://github.com/denoland/deno/releases/latest/download/deno-{arch}-unknown-linux-gnu.zip'
        try:
            log.warning('Deno not found; downloading %s',url)
            bindir=DATA/'bin'; bindir.mkdir(parents=True,exist_ok=True)
            with urllib.request.urlopen(url,timeout=120) as r: blob=r.read()
            with zipfile.ZipFile(io.BytesIO(blob)) as z: z.extract('deno',bindir)
            (bindir/'deno').chmod(0o755)
            ok=deno_path() is not None
            log.info('Deno installed to %s: %s',bindir,ok); return ok
        except Exception:
            log.exception('Deno auto-install failed'); return False

def ytdlp_base_args():
    args=['yt-dlp','--no-playlist','--no-warnings','--max-filesize',str(MAX_SOURCE_BYTES),'-f','bv*[height<=1080]+ba/b[height<=1080]/b','--merge-output-format','mp4','--retries','3','--fragment-retries','3','--extractor-retries','3']
    # Tell yt-dlp explicitly which JS runtime to use (needed to solve YouTube's player challenges).
    # Allow it to fetch the EJS challenge solver if the bundled yt-dlp-ejs package is missing/outdated.
    if deno_path():
        args.extend(['--js-runtimes','deno'])
    args.extend(['--remote-components','ejs:github'])
    cookie_file=os.getenv('YOUTUBE_COOKIES_FILE','').strip()
    if cookie_file and Path(cookie_file).is_file():
        # Secret files are read-only but yt-dlp rewrites its cookie jar, so use a writable copy.
        working=DATA/'yt-cookies.work.txt'
        try: shutil.copyfile(cookie_file,working); working.chmod(0o600); cookie_file=str(working)
        except OSError: log.exception('Could not copy cookies file; using original')
        args.extend(['--cookies',cookie_file])
    elif cookie_file:
        log.warning('YOUTUBE_COOKIES_FILE is set but %s does not exist',cookie_file)
    proxy=os.getenv('YTDLP_PROXY','').strip()
    if proxy: args.extend(['--proxy',proxy])
    return args

# Tried in order; different YouTube player clients succeed when others are blocked/changed.
YT_CLIENT_ATTEMPTS=[None,'default,mweb','tv,web_safari','android_vr,web_embedded']

def download_source(url,source):
    ensure_deno()
    last=None; is_youtube='youtu' in url.lower()
    attempts=YT_CLIENT_ATTEMPTS if is_youtube else [None]
    for clients in attempts:
        args=ytdlp_base_args()
        if clients: args.extend(['--extractor-args',f'youtube:player_client={clients}'])
        args.extend(['-o',str(source),url])
        try:
            cmd(args,timeout=3600); return
        except Exception as e:
            last=e; low=str(e).lower()
            # Auth/bot walls and permanent errors will not be fixed by switching clients.
            if any(k in low for k in ('sign in to confirm','not a bot','private video','video unavailable','members-only','age-restricted','--max-filesize','larger than max')): break
            log.warning('yt-dlp attempt failed (clients=%s): %s',clients,str(e)[-300:])
    raise last

def friendly_download_error(err):
    detail=str(err); low=detail.lower()
    tail=' | '.join([l.strip() for l in detail.strip().splitlines() if l.strip()][-2:])[:300]
    if 'sign in to confirm' in low or 'not a bot' in low:
        return RuntimeError('YouTube is blocking automated downloads from this server (bot check). Upload the video file directly, or configure a valid server-side YOUTUBE_COOKIES_FILE. Detail: '+tail)
    if 'private video' in low or 'video unavailable' in low or 'members-only' in low:
        return RuntimeError('This video is private, removed or members-only and cannot be downloaded. Detail: '+tail)
    if 'larger than max' in low or 'max-filesize' in low:
        return RuntimeError('The source video exceeds the configured file-size limit.')
    if not deno_path():
        return RuntimeError('YouTube extraction failed because no JavaScript runtime (Deno) is available on the server. Redeploy with the updated Dockerfile. Detail: '+tail)
    if 'player response' in low or 'latest version' in low or 'n challenge' in low or 'requested format is not available' in low or 'signature' in low:
        return RuntimeError('YouTube extraction failed even after retrying alternate clients. The server updates yt-dlp on every boot, so try restarting the service; if it persists YouTube is likely restricting this server IP (set YOUTUBE_COOKIES_FILE or YTDLP_PROXY) - or upload the video directly. Detail: '+tail)
    return RuntimeError('Download failed: '+tail)

def process_job(jid):
    job=get_job(jid); folder=JOBS/jid; folder.mkdir(parents=True,exist_ok=True)
    try:
        job.update(status='processing',stage='downloading' if job.get('source_type')=='url' else 'validating_upload',progress=.03,error=None); save(job)
        if job.get('source_type') == 'upload':
            source=folder/job['source_filename']
            if not source.is_file(): raise RuntimeError('Uploaded source file is missing. Please upload the video again.')
        else:
            source=folder/'source.mp4'
            try:
                download_source(job['url'],source)
            except Exception as download_error:
                raise friendly_download_error(download_error) from download_error
            if not source.exists():
                found=list(folder.glob('source.*'))
                if not found: raise RuntimeError('The source video could not be downloaded.')
                source=found[0]
        probe=json.loads(cmd(['ffprobe','-v','error','-show_entries','format=duration,size','-of','json',str(source)]))
        duration=float(probe.get('format',{}).get('duration',0)); size=int(float(probe.get('format',{}).get('size',0)))
        if size>MAX_SOURCE_BYTES: raise RuntimeError('Source video exceeds the configured file-size limit.')
        if duration<MIN_CLIP+5: raise RuntimeError(f'Source video must be at least {MIN_CLIP+5} seconds long.')
        if duration>MAX_SOURCE_SECONDS: raise RuntimeError(f'Source video exceeds the {MAX_SOURCE_SECONDS//60}-minute limit.')
        job.update(stage='extracting_audio',progress=.10); save(job)
        job.update(stage='transcribing',progress=.12); save(job)
        words=transcribe(source); job.update(stage='finding_moments',progress=.28); save(job)
        segments=choose_segments(words,duration,CLIP_COUNT)
        if len(segments)<5: raise RuntimeError('Not enough speech was detected to create five usable clips.')
        clips=[]
        for i,(score,start,end) in enumerate(segments):
            length=end-start; name=f'{jid[:8]}-{i+1:02d}'; output=folder/f'{name}.mp4'; thumb=folder/f'{name}.jpg'; ass=folder/f'{name}.ass'
            job.update(stage='cropping',progress=.32+.55*i/len(segments)); save(job)
            center=face_center(source,start,length)
            # 9:16 crop follows detected speaker's horizontal position where possible.
            if center is None: crop="crop='min(iw,ih*9/16)':ih:(iw-ow)/2:0"
            else: crop=f"crop='min(iw,ih*9/16)':ih:'max(0,min(iw-ow,{center:.5f}*iw-ow/2))':0"
            make_ass(words,start,end,ass,job['preset'])
            vf=f"{crop},scale=1080:1920,setsar=1,subtitles={str(ass).replace(':','\\:')}"
            cmd(['ffmpeg','-y','-ss',f'{start:.3f}','-i',str(source),'-t',f'{length:.3f}','-vf',vf,'-c:v','libx264','-preset',os.getenv('FFMPEG_PRESET','veryfast'),'-crf','22','-c:a','aac','-b:a','128k','-movflags','+faststart','-metadata',f'comment=ClipBounty {uuid.uuid4().hex}',str(output)],timeout=1800)
            cmd(['ffmpeg','-y','-ss','1','-i',str(output),'-frames:v','1','-q:v','3',str(thumb)],timeout=120)
            digest=hashlib.sha256(output.read_bytes()).hexdigest()
            clips.append({'id':name,'url':absolute(f'/media/{jid}/{output.name}'),'thumbnail_url':absolute(f'/media/{jid}/{thumb.name}'),'duration':round(length),'score':max(50,min(99,round(60+score*1.1))),'hash':digest[:16]})
            job.update(stage='captions' if i>=len(segments)//2 else 'cropping',progress=.32+.55*(i+1)/len(segments),clips=clips); save(job)
        job.update(stage='variations',progress=.92); save(job)
        archive=folder/'clips.zip'
        with zipfile.ZipFile(archive,'w',zipfile.ZIP_DEFLATED) as z:
            for c in clips: z.write(folder/(Path(urlparse(c['url']).path).name),arcname=f"{c['id']}.mp4")
        job.update(status='done',stage='done',progress=1,clips=clips,download_url=f'/jobs/{jid}/download'); save(job)
        log.info('Completed job %s (%d clips)',jid,len(clips))
    except Exception as e:
        log.exception('Job %s failed',jid)
        job.update(status='failed',stage='failed',progress=1,error=str(e)[:500]); save(job)

@APP.on_event('startup')
def startup():
    if not API_KEY: log.error('CLIP_API_KEY is missing; authenticated endpoints disabled')
    init_db()
    threading.Thread(target=ensure_deno,daemon=True).start()

def deno_version():
    try: return cmd(['deno','--version'],timeout=10).splitlines()[0]
    except Exception: return None

@APP.get('/health')
def health():
    try:
        import yt_dlp
        ytdlp_version=yt_dlp.version.__version__
    except Exception:
        ytdlp_version=None
    try:
        import av
        av_version=av.__version__
    except Exception:
        av_version=None
    return {'ok':True,'service':'clipbounty-api','version':'2.1.4','yt_dlp':ytdlp_version,'av':av_version,'deno':deno_path() is not None,'deno_path':deno_path(),'build':os.getenv('BUILD_MARKER'),'user':os.getenv('USER') or str(os.getuid()),'deno_version':deno_version(),'ffmpeg':shutil.which('ffmpeg') is not None,'ffprobe':shutil.which('ffprobe') is not None,'configured':bool(API_KEY)}

@APP.post('/jobs',status_code=202)
def create_job(body:CreateJob,authorization:str|None=Header(default=None)):
    auth(authorization); safe_source(body.url); jid=uuid.uuid4().hex
    job={'job_id':jid,'customer_id':body.customer_id,'url':str(body.url),'source_type':'url','preset':body.preset,'status':'queued','stage':'queued','progress':0,'error':None,'clips':[],'created_at':now()}
    with db() as c: c.execute('INSERT INTO jobs VALUES(?,?,?,?,?)',(jid,body.customer_id,json.dumps(job),job['created_at'],job['created_at']))
    POOL.submit(process_job,jid)
    return {'job_id':jid}

@APP.post('/jobs/upload',status_code=202)
async def create_upload_job(
    video: UploadFile = File(...),
    preset: str = Form(...),
    customer_id: str = Form(...),
    authorization: str | None = Header(default=None),
):
    """Create a clipping job from a customer-supplied video file (no source-site downloader)."""
    auth(authorization)
    if preset not in PRESETS:
        raise HTTPException(400, 'Unsupported preset')
    if not customer_id or len(customer_id) > 200:
        raise HTTPException(400, 'Invalid customer_id')
    allowed = {'.mp4', '.mov', '.m4v', '.mkv', '.webm', '.avi', '.mpeg', '.mpg', '.flv', '.wmv', '.3gp', '.ts', '.mts'}
    by_type = {'video/mp4': '.mp4', 'video/quicktime': '.mov', 'video/x-m4v': '.m4v', 'video/x-matroska': '.mkv', 'video/webm': '.webm',
               'video/x-msvideo': '.avi', 'video/mpeg': '.mpg', 'video/x-flv': '.flv', 'video/x-ms-wmv': '.wmv', 'video/3gpp': '.3gp', 'video/mp2t': '.ts'}
    # Don't trust (or require) the filename: browsers/proxies often send "blob" or no extension.
    # The real check is the ffprobe content validation below.
    suffix = Path(video.filename or '').suffix.lower()
    if suffix not in allowed:
        suffix = by_type.get((video.content_type or '').split(';')[0].strip().lower(), '.mp4')
    log.info('Upload request: filename=%r content_type=%r -> stored as %s', video.filename, video.content_type, suffix)
    jid = uuid.uuid4().hex
    folder = JOBS / jid
    folder.mkdir(parents=True, exist_ok=True)
    filename = 'uploaded-source' + suffix
    target = folder / filename
    total = 0
    try:
        with target.open('wb') as out:
            while True:
                chunk = await video.read(1024 * 1024)
                if not chunk:
                    break
                total += len(chunk)
                if total > MAX_UPLOAD_BYTES:
                    raise HTTPException(413, f'Video exceeds the {MAX_UPLOAD_BYTES // (1024 * 1024)} MB upload limit')
                out.write(chunk)
        if total == 0:
            raise HTTPException(400, 'The uploaded video is empty')
        log.info('Upload received: name=%r content_type=%r bytes=%d',video.filename,video.content_type,total)
        # Validate the actual media container and require a video stream; do not trust the filename.
        try:
            media = json.loads(cmd(['ffprobe', '-v', 'error', '-probesize', '50M', '-analyzeduration', '50M', '-show_entries', 'stream=codec_type,codec_name:format=format_name,duration', '-of', 'json', str(target)], timeout=120))
        except FileNotFoundError as exc:
            log.error('ffprobe is not installed on the server')
            raise HTTPException(500, 'Server error: ffprobe is not installed.') from exc
        except Exception as exc:
            reason = ' '.join(str(exc).split())[-200:]
            log.error('ffprobe rejected upload %r (%d bytes): %s', video.filename, total, reason)
            raise HTTPException(415, f'The server received {total:,} bytes but could not read them as a video (it may be incomplete or corrupted during upload). Reason: {reason}') from exc
        if not any(stream.get('codec_type') == 'video' for stream in media.get('streams', [])):
            raise HTTPException(415, 'The uploaded file does not contain a video stream.')
    except Exception:
        target.unlink(missing_ok=True)
        shutil.rmtree(folder, ignore_errors=True)
        raise
    finally:
        await video.close()
    job = {'job_id': jid, 'customer_id': customer_id, 'source_type': 'upload',
           'source_filename': filename, 'original_filename': Path(video.filename or filename).name,
           'preset': preset, 'status': 'queued', 'stage': 'queued', 'progress': 0,
           'error': None, 'clips': [], 'created_at': now()}
    with db() as c:
        c.execute('INSERT INTO jobs VALUES(?,?,?,?,?)', (jid, customer_id, json.dumps(job), job['created_at'], job['created_at']))
    POOL.submit(process_job, jid)
    return {'job_id': jid, 'status': 'queued'}


@APP.get('/jobs/{job_id}')
def job_status(job_id:str,authorization:str|None=Header(default=None)):
    auth(authorization); job=get_job(job_id)
    return {k:job.get(k) for k in ('job_id','status','stage','progress','error','clips','download_url')}

@APP.get('/jobs/{job_id}/download')
def download(job_id:str,authorization:str|None=Header(default=None)):
    auth(authorization); job=get_job(job_id)
    if job.get('status')!='done': raise HTTPException(404,'Download is not ready')
    archive=JOBS/job_id/'clips.zip'
    if not archive.is_file(): raise HTTPException(404,'Archive not found')
    return FileResponse(archive,media_type='application/zip',filename=f'clipbounty-{job_id[:8]}.zip')

@APP.get('/media/{job_id}/{filename}')
def media(job_id:str,filename:str):
    if not re.fullmatch(r'[a-f0-9]{32}',job_id) or not re.fullmatch(r'[a-zA-Z0-9._-]+\.(mp4|jpg)',filename): raise HTTPException(404)
    p=JOBS/job_id/filename
    if not p.is_file(): raise HTTPException(404)
    return FileResponse(p,media_type='video/mp4' if p.suffix=='.mp4' else 'image/jpeg',headers={'Cache-Control':'public, max-age=3600'})
