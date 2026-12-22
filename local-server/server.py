"""
quickmt-en-fa local translation server
======================================

سرور محلی ترجمه انگلیسی → فارسی برای اکستنشن «زیرنویس فارسی یوتیوب».

مدل: quickmt/quickmt-en-fa  (CTranslate2, int8, ~385 MiB)
  • CPU-only — نیازی به GPU نیست
  • حدود ۱۰ میلی‌ثانیه برای هر خط زیرنویس
  • بدون سهمیه، بدون کلید API، بدون ارسال داده به بیرون

علاوه بر ترجمه، برای هر خط یک امتیاز اطمینان (confidence) برمی‌گرداند:
لگاریتم احتمال نرمال‌شده بر تعداد توکن. خطوطی که امتیازشان از آستانه
بدتر است معمولاً ترجمهٔ تحت‌اللفظیِ اصطلاحات‌اند و باید به مدل بزرگ‌تر
(Gemini) برای بازبینی فرستاده شوند.

اجرا:
    python server.py                      # 127.0.0.1:8765
    python server.py --port 9000
    python server.py --beam-size 4        # سریع‌تر، کمی افت کیفیت
"""

from __future__ import annotations

import argparse
import base64
from collections import OrderedDict
import json
import importlib.util
import ipaddress
import logging
import os
import re
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import parse_qs, urlsplit

# گفتار فارسی اختیاری است: اگر piper-tts نصب نباشد سرور فقط ترجمه می‌کند
# و افزونه دکمهٔ دوبله را غیرفعال نشان می‌دهد.
try:
    if importlib.util.find_spec('piper') is None:
        raise ImportError('piper-tts is not installed')
    from tts import ENGINE as TTS

    TTS_AVAILABLE = True
    TTS_IMPORT_ERROR = ""
except Exception as _exc:  # pragma: no cover - بستگی به محیط دارد
    TTS = None  # type: ignore[assignment]
    TTS_AVAILABLE = False
    TTS_IMPORT_ERROR = (
        f"موتور گفتار در دسترس نیست ({_exc}). "
        "برای فعال شدن دوبله: pip install piper-tts"
    )

MODEL_ID = "quickmt/quickmt-en-fa"
# پوشهٔ eole-model حدود ۸۲۳ مگابایت است و فقط برای بازآموزی مدل لازم است.
# برای inference صرفاً به model.bin و فایل‌های sentencepiece نیاز داریم.
IGNORE_PATTERNS = ["eole-model/*", ".ipynb_checkpoints/*"]

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8765
DEFAULT_BEAM = 5
# حداکثر خطی که در یک درخواست پذیرفته می‌شود (محافظت از حافظه)
MAX_LINES_PER_REQUEST = 2000
MAX_CHARS_PER_LINE = 4000
TRANSLATION_CACHE_SIZE = 2048
# تولید صدا از ترجمه کندتر است (~۶۰ms در برابر ~۱۰ms)؛ دستهٔ کوچک‌تر یعنی
# افزونه زودتر اولین کلیپ را می‌گیرد و پخش عقب نمی‌افتد.
MAX_SPEAK_LINES = 64

log = logging.getLogger("quickmt")


# ---------------------------------------------------------------- normalizer

# نویسه‌های عربی که باید به معادل فارسی تبدیل شوند
_CHAR_MAP = {
    "\u064a": "\u06cc",  # ي → ی
    "\u0649": "\u06cc",  # ى → ی
    "\u0643": "\u06a9",  # ك → ک
    "\u06c0": "\u0647\u0654",
    "\u0660": "\u06f0", "\u0661": "\u06f1", "\u0662": "\u06f2",
    "\u0663": "\u06f3", "\u0664": "\u06f4", "\u0665": "\u06f5",
    "\u0666": "\u06f6", "\u0667": "\u06f7", "\u0668": "\u06f8",
    "\u0669": "\u06f9",
}
_TRANSLATION_TABLE = str.maketrans(_CHAR_MAP)
_ASCII_TO_PERSIAN_DIGITS = str.maketrans("0123456789", "۰۱۲۳۴۵۶۷۸۹")
# URL، شناسه، نام بسته و token فنی نباید با فارسی‌شدن رقم خراب شود.
_RE_PROTECTED_TOKEN = re.compile(
    r"(?:https?://|www\.)\S+|"
    r"\b[A-Za-z][A-Za-z0-9.+#-]*\s+\d+(?:\.\d+)+\b|"
    r"\b[A-Za-z_][A-Za-z0-9_.:/#@+-]*\d[A-Za-z0-9_.:/#@+-]*\b"
)
_RE_ASCII_NUMBER = re.compile(r"\d+(?:[.,]\d+)*")

# نیم‌فاصله: «می» و «نمی» چسبیده به فعل
_RE_MI_PREFIX = re.compile(r"(?<![\u0600-\u06FF])(ن?می)\s+(?=[\u0600-\u06FF])")
# پسوندهای جمع و ضمیر که با نیم‌فاصله می‌آیند
_RE_HA_SUFFIX = re.compile(r"(?<=[\u0600-\u06FF])\s+(ها|های|هایی|تر|ترین)(?![\u0600-\u06FF])")
# فاصلهٔ اضافی قبل از نشانه‌گذاری
_RE_SPACE_BEFORE_PUNCT = re.compile(r"\s+([،؛؟!.:»])")
# نبود فاصله بعد از نشانه‌گذاری
_RE_SPACE_AFTER_PUNCT = re.compile(r"([،؛؟!:])(?=[^\s\d])")
_RE_MULTI_SPACE = re.compile(r"[ \t]{2,}")

ZWNJ = "\u200c"


def normalize_persian(text: str) -> str:
    """پاک‌سازی قطعی خروجی فارسی — بدون هزینهٔ مدل."""
    if not text:
        return text
    protected: list[str] = []

    def protect(match: re.Match[str]) -> str:
        protected.append(match.group(0))
        return "\ue000" + chr(0xE100 + len(protected) - 1) + "\ue001"

    out = _RE_PROTECTED_TOKEN.sub(protect, text)
    out = out.translate(_TRANSLATION_TABLE)
    out = _RE_ASCII_NUMBER.sub(
        lambda match: match.group(0).translate(_ASCII_TO_PERSIAN_DIGITS), out)
    # نشانه‌گذاری لاتین → فارسی
    out = out.replace("?", "؟").replace(";", "؛")
    out = re.sub(r",(?=\s|$)", "،", out)
    out = _RE_MI_PREFIX.sub(r"\1" + ZWNJ, out)
    out = _RE_HA_SUFFIX.sub(ZWNJ + r"\1", out)
    out = _RE_SPACE_BEFORE_PUNCT.sub(r"\1", out)
    out = _RE_SPACE_AFTER_PUNCT.sub(r"\1 ", out)
    out = _RE_MULTI_SPACE.sub(" ", out)
    for index, token in enumerate(protected):
        out = out.replace("\ue000" + chr(0xE100 + index) + "\ue001", token)
    return out.strip()


# -------------------------------------------------------------------- engine


class Translator:
    """پوشش نازک روی CTranslate2 با بارگذاری تنبل و قفل رشته‌ای."""

    def __init__(self, beam_size: int = DEFAULT_BEAM, threads: int | None = None,
                 device: str = "cpu", compute_type: str = "int8"):
        self.beam_size = beam_size
        self.threads = threads
        self.device = device
        self.compute_type = compute_type
        self._lock = threading.Lock()
        self._startup_lock = threading.Lock()
        self._loading = False
        self.load_error: str | None = None
        self._cache: OrderedDict = OrderedDict()
        self._ready = False
        self.model_dir: str | None = None
        self.load_seconds: float | None = None
        self._translator = None
        self._src_sp = None
        self._tgt_sp = None

    def load(self) -> None:
        if self._ready:
            return
        with self._lock:
            if self._ready:
                return
            started = time.time()

            import ctranslate2
            import sentencepiece as spm
            from huggingface_hub import snapshot_download
            from huggingface_hub.errors import LocalEntryNotFoundError

            log.info("دانلود/بارگذاری مدل %s ...", MODEL_ID)
            # A cached model must work without a network metadata round trip.
            required = ("model.bin", "config.json", "src.spm.model", "tgt.spm.model", "source_vocabulary.json", "target_vocabulary.json")
            try:
                path = snapshot_download(MODEL_ID, local_files_only=True, ignore_patterns=IGNORE_PATTERNS)
                if not all(os.path.isfile(os.path.join(path, name)) for name in required):
                    raise LocalEntryNotFoundError("Incomplete model cache")
            except LocalEntryNotFoundError:
                path = snapshot_download(MODEL_ID, ignore_patterns=IGNORE_PATTERNS)

            cpu_count = os.cpu_count() or 4
            # Requests are serialized below. Extra replicas waste memory and CPU.
            inter = 1
            intra = self.threads or max(1, min(8, cpu_count // 2))

            self._src_sp = spm.SentencePieceProcessor(
                model_file=os.path.join(path, "src.spm.model"))
            self._tgt_sp = spm.SentencePieceProcessor(
                model_file=os.path.join(path, "tgt.spm.model"))
            self._translator = ctranslate2.Translator(
                path, device=self.device, compute_type=self.compute_type,
                inter_threads=inter, intra_threads=intra,
            )

            self.model_dir = path
            self.load_seconds = round(time.time() - started, 2)
            self._ready = True
            log.info("مدل آماده شد در %.2f ثانیه (inter=%d intra=%d)",
                     self.load_seconds, inter, intra)

    @property
    def ready(self) -> bool:
        return self._ready

    @property
    def loading(self) -> bool:
        return self._loading

    def start_loading(self) -> None:
        """Keep HTTP responsive during the first download/import/model load."""
        with self._startup_lock:
            if self._ready or self._loading:
                return
            self._loading = True
            self.load_error = None
        def run():
            try:
                self.load()
            except Exception as exc:
                self.load_error = str(exc)
                log.exception("model loading failed")
            finally:
                self._loading = False
        threading.Thread(target=run, daemon=True, name="model-loader").start()

    def translate(self, lines: list[str], beam_size: int | None = None,
                  normalize: bool = True) -> list[dict[str, Any]]:
        self.load()
        beam = beam_size or self.beam_size

        if any(len(line) > MAX_CHARS_PER_LINE for line in lines):
            raise ValueError(f"Each line must be at most {MAX_CHARS_PER_LINE} characters")
        keys = [(line.strip(), beam, normalize) for line in lines]
        # Lookup and inference share the lock: concurrent identical requests reuse work.
        with self._lock:
            found = {}
            for key in keys:
                if key in self._cache:
                    found[key] = self._cache[key]
                    self._cache.move_to_end(key)
            missing = list(dict.fromkeys(key for key in keys if key[0] and key not in found))
            if missing:
                tokenized = [self._src_sp.encode(key[0], out_type=str) for key in missing]
                raw = self._translator.translate_batch(
                    tokenized, beam_size=beam, max_batch_size=32,
                    max_input_length=0, max_decoding_length=512,
                    length_penalty=1, return_scores=True, replace_unknowns=True,
                )
                if len(raw) != len(missing):
                    raise RuntimeError("Model returned an incomplete batch")
                for key, item in zip(missing, raw):
                    hypothesis = item.hypotheses[0]
                    text = self._tgt_sp.decode(hypothesis)
                    if normalize:
                        text = normalize_persian(text)
                    # CT2 already applies length_penalty=1. Do NOT divide by length again.
                    score = item.scores[0] if item.scores else None
                    result = {"text": text, "confidence": round(score, 5) if score is not None else None,
                              "tokens": len(hypothesis), "empty": False,
                              "truncated": len(hypothesis) >= 512}
                    found[key] = result
                    if text and not result["truncated"]:
                        self._cache[key] = result
                        while len(self._cache) > TRANSLATION_CACHE_SIZE:
                            self._cache.popitem(last=False)
            return [dict(found[key]) if key[0] else
                    {"text": "", "confidence": 0.0, "empty": True} for key in keys]


ENGINE = Translator()


# ---------------------------------------------------------------- http layer


TEST_ORIGINS = {
    "http://127.0.0.1", "http://localhost",
    "http://127.0.0.1:8766", "http://localhost:8766",
}


def origin_allowed(origin: str) -> bool:
    """فقط خود افزونه و صفحهٔ آزمون localhost."""
    return origin.startswith("chrome-extension://") or origin in TEST_ORIGINS


def host_allowed(host: str) -> bool:
    """localhost یا نشانی IP. نام دامنه یعنی DNS rebinding: سایتی که دامنه‌اش را
    به 127.0.0.1 برگردانده تا مرورگر سرور محلی را هم‌مبدأ آن بداند."""
    try:
        name = urlsplit("//" + host).hostname or ""
        if name == "localhost":
            return True
        ipaddress.ip_address(name)
        return True
    except ValueError:
        return False


class Handler(BaseHTTPRequestHandler):
    server_version = "quickmt-en-fa/1.0"
    protocol_version = "HTTP/1.1"

    # لاگ پیش‌فرض BaseHTTPRequestHandler پرحرف است
    def log_message(self, fmt: str, *args: Any) -> None:
        log.debug("%s - %s", self.address_string(), fmt % args)

    # --- helpers

    def _cors(self) -> None:
        origin = self.headers.get("Origin", "")
        if origin_allowed(origin):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Methods", "POST, GET, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Max-Age", "86400")

    def _refused(self) -> bool:
        """درخواست سایت‌های دیگر را پیش از هر کاری رد می‌کند.

        CORS فقط نمی‌گذارد سایت پاسخ را بخواند؛ خود درخواست اجرا می‌شد و هر صفحهٔ
        باز می‌توانست CPU/GPU و موتور گفتار کاربر را به کار بگیرد. درخواستِ بدون
        Origin (curl، نوار نشانی) مجاز است، مگر مرورگر آن را بین‌سایتی اعلام کند؛
        مثل <audio src="http://127.0.0.1:8765/speak.wav?...">.
        """
        origin = self.headers.get("Origin")
        if origin is None:
            site = self.headers.get("Sec-Fetch-Site", "")
            allowed = site not in ("cross-site", "same-site")
        else:
            allowed = origin_allowed(origin)
        if allowed and host_allowed(self.headers.get("Host", "")):
            return False
        # بدنه را دور بریز؛ بستن اتصال با بدنهٔ خوانده‌نشده روی ویندوز گاهی خودِ
        # پاسخ ۴۰۳ را هم از بین می‌برد. بدنهٔ خیلی بزرگ ارزش خواندن ندارد.
        self.close_connection = True
        length = self.headers.get("Content-Length", "")
        if length.isdigit():
            self.rfile.read(min(int(length), 64 * 1024))
        self._send(403, {"ok": False, "error": "this origin is not allowed"})
        return True

    def _send(self, code: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self._cors()
        self.end_headers()
        self.wfile.write(body)

    def _send_bytes(self, code: int, body: bytes, content_type: str,
                    extra: dict[str, str] | None = None) -> None:
        self.send_response(code)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        for key, value in (extra or {}).items():
            self.send_header(key, value)
        self._cors()
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            return {}
        if length > 8 * 1024 * 1024:
            raise ValueError("payload too large")
        payload = json.loads(self.rfile.read(length).decode("utf-8"))
        if not isinstance(payload, dict):
            raise ValueError("JSON body must be an object")
        return payload

    # --- routes

    def do_OPTIONS(self) -> None:  # noqa: N802
        if self._refused():
            return
        self.send_response(204)
        self._cors()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self) -> None:  # noqa: N802
        if self._refused():
            return
        path, _, query = self.path.partition("?")
        path = path.rstrip("/")

        if path in ("/health", ""):
            self._send(200, {
                "ok": True,
                "service": "quickmt-en-fa",
                "model": MODEL_ID,
                "ready": ENGINE.ready,
                "loading": ENGINE.loading,
                "error": ENGINE.load_error,
                "confidenceScale": "ct2-length-normalized-v1",
                "model_dir": ENGINE.model_dir,
                "load_seconds": ENGINE.load_seconds,
                "pairs": ["en->fa"],
                "beam_size": ENGINE.beam_size,
                "device": ENGINE.device,
                "compute_type": ENGINE.compute_type,
                # قابلیت گفتار ممکن است در دسترس نباشد (piper-tts نصب نشده)؛
                # افزونه با همین پرچم تصمیم می‌گیرد دکمهٔ دوبله را نشان دهد.
                "tts": TTS_AVAILABLE,
                "ttsReady": TTS.ready if TTS_AVAILABLE else False,
                "voices": TTS.available() if TTS_AVAILABLE else [],
            })
            return

        if path == "/voices":
            if not TTS_AVAILABLE:
                self._send(503, {"ok": False, "error": TTS_IMPORT_ERROR})
                return
            self._send(200, {
                "ok": True,
                "default": TTS.default_voice,
                "voices": TTS.catalog(),
            })
            return

        # کمکِ عیب‌یابی: باز کردن این آدرس در مرورگر صدا را پخش می‌کند.
        #   http://127.0.0.1:8765/speak.wav?text=سلام
        if path == "/speak.wav":
            if not TTS_AVAILABLE:
                self._send(503, {"ok": False, "error": TTS_IMPORT_ERROR})
                return
            params = parse_qs(query)
            text = (params.get("text") or [""])[0]
            voice = (params.get("voice") or [None])[0]
            try:
                scale = float((params.get("lengthScale") or ["1"])[0])
            except ValueError:
                scale = 1.0
            try:
                audio, _ = TTS.synthesize(text, voice=voice, length_scale=scale)
            except Exception as exc:
                log.exception("speak failed")
                self._send(500, {"ok": False, "error": str(exc)})
                return
            self._send_bytes(200, audio, "audio/wav")
            return

        self._send(404, {"ok": False, "error": "not found"})

    def do_POST(self) -> None:  # noqa: N802
        if self._refused():
            return
        path = self.path.partition("?")[0].rstrip("/")
        if path == "/speak":
            self._handle_speak()
            return
        if path != "/translate":
            self._send(404, {"ok": False, "error": "not found"})
            return

        try:
            payload = self._read_json()
        except Exception as exc:
            self._send(400, {"ok": False, "error": f"bad json: {exc}"})
            return

        lines = payload.get("lines")
        if not isinstance(lines, list) or not all(isinstance(x, str) for x in lines):
            self._send(400, {"ok": False, "error": "`lines` must be a string array"})
            return
        if len(lines) > MAX_LINES_PER_REQUEST:
            self._send(413, {
                "ok": False,
                "error": f"too many lines ({len(lines)} > {MAX_LINES_PER_REQUEST})",
            })
            return

        if any(len(line) > MAX_CHARS_PER_LINE for line in lines):
            self._send(413, {"ok": False, "error": f"Each line must be at most {MAX_CHARS_PER_LINE} characters"})
            return

        if not ENGINE.ready:
            ENGINE.start_loading()
            self._send(202, {"ok": True, "ready": False, "loading": True})
            return

        beam = payload.get("beamSize")
        beam = int(beam) if isinstance(beam, (int, float)) and 1 <= beam <= 10 else None
        normalize = payload.get("normalize", True) is not False

        started = time.time()
        try:
            results = ENGINE.translate(lines, beam_size=beam, normalize=normalize)
        except Exception as exc:  # pragma: no cover - defensive
            log.exception("translate failed")
            self._send(500, {"ok": False, "error": str(exc)})
            return

        elapsed = time.time() - started
        self._send(200, {
            "ok": True,
            "model": MODEL_ID,
            "count": len(results),
            "elapsedMs": round(elapsed * 1000, 1),
            "confidenceScale": "ct2-length-normalized-v1",
            "translations": results,
        })

    def _handle_speak(self) -> None:
        """متن فارسی → کلیپ‌های صوتی base64 برای دوبلهٔ ویدیو.

        درخواست:  {"lines": ["سلام", "..."], "voice": "...", "lengthScale": 1.0}
                  یا {"text": "سلام"} برای یک خط.
        پاسخ:     {"ok": true, "clips": [{"audio": "<base64 wav>",
                                          "duration": 0.75, "empty": false}]}
        """
        if not TTS_AVAILABLE:
            self._send(503, {"ok": False, "error": TTS_IMPORT_ERROR})
            return

        try:
            payload = self._read_json()
        except Exception as exc:
            self._send(400, {"ok": False, "error": f"bad json: {exc}"})
            return

        lines = payload.get("lines")
        if lines is None:
            text = payload.get("text")
            if not isinstance(text, str):
                self._send(400, {
                    "ok": False,
                    "error": "`lines` (string array) or `text` (string) required",
                })
                return
            lines = [text]
        if not isinstance(lines, list) or not all(isinstance(x, str) for x in lines):
            self._send(400, {"ok": False, "error": "`lines` must be a string array"})
            return
        if len(lines) > MAX_SPEAK_LINES:
            self._send(413, {
                "ok": False,
                "error": f"too many lines ({len(lines)} > {MAX_SPEAK_LINES})",
            })
            return

        voice = payload.get("voice")
        voice = voice if isinstance(voice, str) and voice else None
        try:
            scale = float(payload.get("lengthScale", 1.0))
        except (TypeError, ValueError):
            scale = 1.0

        started = time.time()
        clips: list[dict[str, Any]] = []
        try:
            for line in lines:
                audio, duration = TTS.synthesize(line, voice=voice,
                                                 length_scale=scale)
                if not audio:
                    clips.append({"audio": "", "duration": 0.0, "empty": True})
                    continue
                clips.append({
                    "audio": base64.b64encode(audio).decode("ascii"),
                    "duration": round(duration, 3),
                    "empty": False,
                })
        except Exception as exc:
            log.exception("speak failed")
            self._send(500, {"ok": False, "error": str(exc)})
            return

        self._send(200, {
            "ok": True,
            "voice": voice or TTS.default_voice,
            "mime": "audio/wav",
            "count": len(clips),
            "elapsedMs": round((time.time() - started) * 1000, 1),
            "clips": clips,
        })


# --------------------------------------------------------------------- entry


def main() -> int:
    parser = argparse.ArgumentParser(description="quickmt en→fa local server")
    parser.add_argument("--host", default=DEFAULT_HOST)
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--beam-size", type=int, default=DEFAULT_BEAM)
    parser.add_argument("--threads", type=int, default=None)
    parser.add_argument("--device", choices=("cpu", "cuda", "auto"), default="cpu",
                        help="محل اجرای مدل؛ برای کارت NVIDIA از cuda استفاده کنید")
    parser.add_argument("--compute-type", default="int8",
                        help="نوع محاسبهٔ CTranslate2، مانند int8، float16 یا auto")
    parser.add_argument("--preload", action="store_true",
                        help="بارگذاری مدل هنگام شروع به‌جای اولین درخواست")
    parser.add_argument("--voice", default=None,
                        help="صدای پیش‌فرض دوبله (مثلاً fa_IR-amir-medium)")
    parser.add_argument("--no-tts", action="store_true",
                        help="غیرفعال کردن گفتار حتی اگر piper-tts نصب باشد")
    parser.add_argument("--verbose", action="store_true")
    args = parser.parse_args()

    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.INFO,
        format="%(asctime)s  %(levelname)-7s %(message)s",
        datefmt="%H:%M:%S",
    )

    ENGINE.beam_size = args.beam_size
    ENGINE.threads = args.threads
    ENGINE.device = args.device
    ENGINE.compute_type = args.compute_type

    global TTS_AVAILABLE, TTS_IMPORT_ERROR
    if args.no_tts:
        TTS_AVAILABLE = False
        TTS_IMPORT_ERROR = "گفتار با ‎--no-tts‎ غیرفعال شده است"
    elif TTS_AVAILABLE and args.voice:
        TTS.default_voice = args.voice

    httpd = ThreadingHTTPServer((args.host, args.port), Handler)
    httpd.daemon_threads = True
    if args.preload:
        ENGINE.start_loading()
    log.info("سرور روی http://%s:%d آماده است  (health: /health)",
             args.host, args.port)
    if TTS_AVAILABLE:
        log.info("دوبلهٔ فارسی فعال — صدای پیش‌فرض: %s", TTS.default_voice)
    else:
        log.info("دوبلهٔ فارسی غیرفعال — %s", TTS_IMPORT_ERROR)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        log.info("خاموش شد.")
    finally:
        httpd.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
