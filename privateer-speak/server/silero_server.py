"""Local OpenAI-compatible TTS server around Silero v5_6_ru (female voices).
Spawned automatically by the privateer-speak extension; exits after idleMinutes
without requests. Config: ~/.explyt/silero-tts.json. Log: server/server.log.
"""
import io, json, os, re, select, socket, sys, textwrap, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from xml.sax.saxutils import escape
import numpy as np
from razdel import sentenize

HERE = Path(__file__).parent
CONFIG_FILE = Path.home() / ".explyt" / "silero-tts.json"
VOICES = ["baya", "kseniya", "xenia"]

def cfg():
    try:
        return json.loads(CONFIG_FILE.read_text(encoding="utf-8"))
    except Exception:
        return {}

C = cfg()
PORT = int(C.get("port", 8765))
THREADS = int(C.get("threads", 4))
MODEL = C.get("model", "v5_6_ru")
SPEAK_CONFIG = Path.home() / ".explyt" / "speak.json"

# volume fallback: any provider entry in speak.json (the engine id is user-chosen),
# cached by file mtime; the request body may carry an explicit "volume"
_vol_cache = {"mtime": None, "value": 1.0}
def _volume() -> float:
    try:
        mt = SPEAK_CONFIG.stat().st_mtime
        if mt != _vol_cache["mtime"]:
            c = json.loads(SPEAK_CONFIG.read_text(encoding="utf-8"))
            v = 1.0
            for p in c.get("providers", {}).values():
                if isinstance(p, dict) and "volume" in p:
                    v = float(p["volume"])
                    break
            _vol_cache["mtime"] = mt
            _vol_cache["value"] = max(0.0, min(1.0, v))
        return _vol_cache["value"]
    except Exception:
        return 1.0

from normalize import normalize, warmup

import torch, soundfile as sf
from silero import silero_tts

torch.set_num_threads(THREADS)
_t0 = time.time()
# The two model loads are independent and mostly native IO — run them concurrently
# instead of paying ~11s (silero) + ~25s (RUAccent) back to back.
_model_box = {}
def _load_model():
    _model_box["model"] = silero_tts(language="ru", speaker=MODEL)[0]
_loader = threading.Thread(target=_load_model)
_loader.start()
warmup()
_loader.join()
model = _model_box["model"]
# First apply_tts traces the JIT graph (~3s); pay it here, not on the first request.
try:
    model.apply_tts(text="Привет! Это прогрев.", speaker=VOICES[0], sample_rate=48000,
                    put_accent=True, put_yo=True)
except Exception as e:
    print(f"warmup synthesis failed: {e}", flush=True)
_startup_line = f"model {MODEL} + front-end loaded in {time.time()-_t0:.1f}s"
print(_startup_line, flush=True)
try:
    with open(HERE / "server.log", "a", encoding="utf-8") as f:
        f.write(time.strftime("%Y-%m-%d %H:%M:%S ") + _startup_line + "\n")
except OSError:
    pass

last_request = time.time()
# One model, many clients: synthesis is serialized, HTTP handling stays concurrent.
synth_lock = threading.Lock()
active = 0
active_lock = threading.Lock()

class ClientAbort(Exception):
    """The client disconnected while its request was being synthesized."""

# Silero refuses long inputs; pack sentences into synthesis-sized chunks.
CHUNK_LIMIT = 450

def _pack(pieces):
    out, buf = [], ""
    for p in pieces:
        if buf and len(buf) + len(p) + 1 > CHUNK_LIMIT:
            out.append(buf)
            buf = p
        else:
            buf = (buf + " " + p).strip()
    if buf:
        out.append(buf)
    return out

def _split_long(sentence):
    if len(sentence) <= CHUNK_LIMIT:
        return [sentence]
    clauses = re.split(r"(?<=[,;:])\s+", sentence)
    packed = _pack(clauses)
    out = []
    for c in packed:
        if len(c) > CHUNK_LIMIT:
            out.extend(textwrap.wrap(c, width=CHUNK_LIMIT, break_on_hyphens=False))
        else:
            out.append(c)
    return out

def chunks(text):
    sentences = [s.text for s in sentenize(text)]
    pieces = []
    for s in sentences:
        pieces.extend(_split_long(s))
    return _pack(pieces)

def synth(text: str, voice: str, speed: float = 1.0, volume=None, alive=None) -> bytes:
    if voice not in VOICES:
        raise ValueError(f"unknown voice {voice!r}; available: {VOICES}")
    rate = max(25, min(400, round(speed * 100)))
    parts = []
    with synth_lock:
        # ru-normalizr keeps a global fold cache — normalize under the same lock
        prepared = normalize(text)
        if not prepared:
            raise ValueError("nothing to speak after normalization")
        for chunk in chunks(prepared):
            # drop abandoned work between chunks instead of synthesizing for nobody
            if alive is not None and not alive():
                raise ClientAbort()
            if rate != 100:
                ssml = f'<speak><prosody rate="{rate}%">{escape(chunk)}</prosody></speak>'
                audio = model.apply_tts(ssml_text=ssml, speaker=voice, sample_rate=48000)
            else:
                audio = model.apply_tts(text=chunk, speaker=voice, sample_rate=48000,
                                        put_accent=True, put_yo=True)
            parts.append(audio.numpy())
    if not parts:
        raise ValueError("nothing to speak after normalization")
    joined = np.concatenate(parts) if len(parts) > 1 else parts[0]
    vol = _volume() if volume is None else max(0.0, min(1.0, float(volume)))
    if vol != 1.0:
        joined = joined * vol
    buf = io.BytesIO()
    sf.write(buf, joined, 48000, format="WAV", subtype="PCM_16")
    return buf.getvalue()

LOG_FILE = HERE / "server.log"
LOG_LIMIT = 1_000_000

class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        line = time.strftime("%Y-%m-%d %H:%M:%S ") + (fmt % args) + "\n"
        try:
            if LOG_FILE.exists() and LOG_FILE.stat().st_size > LOG_LIMIT:
                tail = LOG_FILE.read_text(encoding="utf-8", errors="replace")[-LOG_LIMIT // 2:]
                LOG_FILE.write_text(tail, encoding="utf-8")
            with open(LOG_FILE, "a", encoding="utf-8") as f:
                f.write(line)
        except OSError:
            pass

    def _json(self, code, obj):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _client_alive(self):
        try:
            r, _, _ = select.select([self.connection], [], [], 0)
            if not r:
                return True
            return bool(self.connection.recv(1, socket.MSG_PEEK))
        except OSError:
            return False

    def do_GET(self):
        global last_request
        last_request = time.time()
        if self.path == "/health":
            self._json(200, {"status": "ok", "model": MODEL, "voices": VOICES})
        elif self.path in ("/v1/audio/voices", "/audio/voices"):
            self._json(200, {"voices": VOICES})
        elif self.path in ("/v1/models", "/models"):
            self._json(200, {"data": [{"id": f"silero-{MODEL}"}]})
        else:
            self._json(404, {"error": "not found"})

    def do_POST(self):
        global last_request, active
        last_request = time.time()
        if self.path not in ("/v1/audio/speech", "/audio/speech"):
            return self._json(404, {"error": "not found"})
        try:
            length = int(self.headers.get("Content-Length", 0))
            req = json.loads(self.rfile.read(length) or b"{}")
            text = str(req.get("input", ""))
            voice = str(req.get("voice", VOICES[0]))
            speed = float(req.get("speed", 1.0))
            volume = req.get("volume")
            with active_lock:
                active += 1
            try:
                data = synth(text, voice, speed, volume, alive=self._client_alive)
            finally:
                with active_lock:
                    active -= 1
            self.send_response(200)
            self.send_header("Content-Type", "audio/wav")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        except ClientAbort:
            self.log_message("synthesis aborted: client disconnected")
            self.close_connection = True
            try:
                self.connection.close()
            except OSError:
                pass
        except (ConnectionAbortedError, ConnectionResetError, BrokenPipeError):
            pass  # client went away mid-response (e.g. speech toggled off)
        except ValueError as e:
            try:
                self._json(400, {"error": str(e)})
            except OSError:
                pass
        except Exception as e:
            try:
                self._json(500, {"error": str(e)})
            except OSError:
                pass

def idle_watchdog():
    while True:
        time.sleep(15)
        # re-read each tick: a settings change applies without a server restart
        idle_min = float(cfg().get("idleMinutes", 10))
        if time.time() - last_request > idle_min * 60:
            with active_lock:
                busy = active > 0
            if not busy:
                print(f"idle {idle_min} min — unloading", flush=True)
                os._exit(0)

class Server(ThreadingHTTPServer):
    # Windows SO_REUSEADDR would let a second instance bind the same port silently
    allow_reuse_address = False

if __name__ == "__main__":
    try:
        srv = Server(("127.0.0.1", PORT), Handler)
    except OSError:
        # already running — nothing to do
        print(f"port {PORT} busy, assuming another instance", flush=True)
        sys.exit(0)
    threading.Thread(target=idle_watchdog, daemon=True).start()
    print(f"listening on 127.0.0.1:{PORT}", flush=True)
    srv.serve_forever()
