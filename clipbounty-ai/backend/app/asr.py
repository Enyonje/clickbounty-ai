"""Speech-to-text worker.

Runs as a CHILD PROCESS of the API (``python -m app.asr <audio.wav> <out.json>``) so that:
  * all model/spectrogram memory is returned to the OS when it exits (Python rarely gives it back in-process), and
  * if the kernel kills it for running out of memory, only this child dies - not the API server.

Configuration comes from environment variables set by the parent. Progress is reported on stdout as
``PROGRESS <0..1>`` lines; diagnostics go to stderr (the parent stores them in the job folder).
"""
from __future__ import annotations
import os, sys, json, wave, gc, time


def rss_mb():
    try:
        return int(open('/proc/self/statm').read().split()[1]) * os.sysconf('SC_PAGE_SIZE') // (1024 * 1024)
    except Exception:
        return -1


def transcribe_wav(wav, model, chunk, overlap, beam, language, on_progress=None, log=None):
    """Transcribe a 16 kHz mono PCM wav in bounded-memory chunks. Returns word dicts sorted by time.

    Each chunk is padded with `overlap` seconds of context on both sides; only words that START inside the
    chunk's own span are kept, so seams neither duplicate nor drop words."""
    import numpy as np
    words = []
    lang = language
    with wave.open(str(wav), 'rb') as wf:
        rate = wf.getframerate(); total = wf.getnframes() / float(rate)
        offset = 0.0
        while offset < total:
            lo = max(0.0, offset - overlap)
            hi = min(total, offset + chunk + overlap)
            keep_hi = offset + chunk if hi < total else float('inf')
            wf.setpos(int(lo * rate))
            audio = np.frombuffer(wf.readframes(int((hi - lo) * rate)), dtype=np.int16).astype(np.float32)
            audio *= 1.0 / 32768.0  # in place: no second float32 copy
            if log: log('transcribing %.0f-%.0fs of %.0fs (rss=%sMB)' % (lo, hi, total, rss_mb()))
            segments, info = model.transcribe(
                audio, language=lang, word_timestamps=True, vad_filter=True, vad_parameters={'min_silence_duration_ms': 500},
                beam_size=beam, best_of=1, temperature=[0.0, 0.4], condition_on_previous_text=False)
            if lang is None and getattr(info, 'language_probability', 0) >= 0.6: lang = info.language  # detect once, reuse
            for seg in segments:
                for w in (seg.words or []):
                    text = (w.word or '').strip(); start = lo + float(w.start)
                    if text and offset <= start < keep_hi:
                        words.append({'start': start, 'end': lo + float(w.end), 'text': text})
                if on_progress: on_progress(min(1.0, (lo + float(seg.end)) / total))
            del audio, segments
            gc.collect()
            offset += chunk
    words.sort(key=lambda w: w['start'])
    return words


def main(argv):
    wav, out = argv[1], argv[2]
    try:
        os.nice(int(os.getenv('WORKER_NICE', '10')))
    except Exception:
        pass
    from faster_whisper import WhisperModel
    t = time.time()
    model = WhisperModel(os.environ['ASR_MODEL_PATH'], device=os.getenv('WHISPER_DEVICE', 'cpu'), compute_type=os.getenv('WHISPER_COMPUTE_TYPE', 'int8'),
                         cpu_threads=int(os.getenv('WHISPER_CPU_THREADS', '1')), num_workers=1)
    print('model loaded in %.1fs (rss=%sMB)' % (time.time() - t, rss_mb()), file=sys.stderr, flush=True)
    last = [0.0]

    def on_progress(frac):
        if frac - last[0] >= 0.005:
            last[0] = frac; print('PROGRESS %.4f' % frac, flush=True)
    words = transcribe_wav(wav, model, chunk=int(os.getenv('AUDIO_CHUNK_SECONDS', '60')), overlap=3, beam=int(os.getenv('WHISPER_BEAM_SIZE', '1')),
                           language=os.getenv('WHISPER_LANGUAGE') or None, on_progress=on_progress,
                           log=lambda m: print(m, file=sys.stderr, flush=True))
    tmp = out + '.tmp'
    with open(tmp, 'w') as f: json.dump({'words': words}, f)
    os.replace(tmp, out)
    print('done: %d words (peak rss=%sMB)' % (len(words), rss_mb()), file=sys.stderr, flush=True)


if __name__ == '__main__':
    main(sys.argv)
