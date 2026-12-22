"""
موتور گفتار فارسی (Piper) برای اکستنشن «زیرنویس فارسی یوتیوب»
==============================================================

متن فارسیِ ترجمه‌شده را به صدا تبدیل می‌کند تا افزونه بتواند ویدیو را
«دوبله» کند.

مدل: صداهای fa_IR پروژهٔ Piper  (ONNX, ~۶۳ مگابایت برای هر صدا)
  • فقط CPU — بدون نیاز به GPU
  • حدود ۰٫۰۶ ثانیه برای هر خط زیرنویس (~۳۰ برابر بلادرنگ)
  • کاملاً آفلاین؛ هیچ متنی به بیرون فرستاده نمی‌شود

صداها در پوشهٔ voices/ کنار همین فایل نگهداری می‌شوند. اگر صدای خواسته‌شده
موجود نباشد، یک‌بار از مخزن رسمی Piper دانلود می‌شود.
"""

from __future__ import annotations

import io
import logging
import os
import re
import threading
import wave

DEFAULT_VOICE = "fa_IR-gyro-medium"

# صداهای فارسیِ موجود در مخزن رسمی Piper. اگر فایل محلی نبود از اینجا
# دانلود می‌شود.
KNOWN_FA_VOICES = [
    "fa_IR-amir-medium",
    "fa_IR-ganji-medium",
    "fa_IR-ganji_adabi-medium",
    "fa_IR-gyro-medium",
    "fa_IR-reza_ibrahim-medium",
]

VOICES_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "voices")

# محافظت از حافظه و زمان پاسخ
MAX_TEXT_CHARS = 1000
# length_scale در Piper: بزرگ‌تر = کندتر. مقدار مجاز را محدود می‌کنیم تا
# صدای نامفهوم تولید نشود.
MIN_LENGTH_SCALE = 0.5
MAX_LENGTH_SCALE = 2.0

log = logging.getLogger("quickmt.tts")

# نویسه‌هایی که espeak-ng نباید ببیند: نشانه‌های جهت‌دهی دوطرفه و
# اعرابِ عربی که در متن ترجمه‌شده معنایی ندارند ولی تلفظ را خراب می‌کنند.
_RE_BIDI = re.compile(r"[‎‏‪-‮⁦-⁩]")
_RE_TASHKIL = re.compile(r"[ً-ْٰ]")
# پرانتز و براکت در گفتار خوانده نمی‌شوند ولی مکث ناخواسته می‌سازند
_RE_BRACKETS = re.compile(r"[\[\]\(\)\{\}<>«»\"]")
_RE_MULTI_SPACE = re.compile(r"\s{2,}")


def clean_for_speech(text: str) -> str:
    """آماده‌سازی متن فارسی برای espeak-ng.

    نیم‌فاصله (ZWNJ) عمداً نگه داشته می‌شود: آزمایش نشان داد Piper آن را
    درست می‌خواند و حذفش تلفظ «می‌روند» را به «می روند» تکه‌تکه می‌کند.
    """
    if not text:
        return ""
    out = _RE_BIDI.sub("", text)
    out = _RE_TASHKIL.sub("", out)
    out = _RE_BRACKETS.sub(" ", out)
    out = _RE_MULTI_SPACE.sub(" ", out)
    return out.strip()[:MAX_TEXT_CHARS]


class Speaker:
    """پوشش نازک روی Piper با بارگذاری تنبل و قفل رشته‌ای.

    هر صدا فقط یک‌بار در حافظه بارگذاری می‌شود و بین درخواست‌ها به اشتراک
    گذاشته می‌شود؛ جلسه‌های ONNX خودشان thread-safe نیستند، پس تولید صدا
    داخل قفل انجام می‌شود.
    """

    def __init__(self, default_voice: str = DEFAULT_VOICE):
        self.default_voice = default_voice
        self._lock = threading.Lock()
        self._voices: dict[str, object] = {}
        self._load_errors: dict[str, str] = {}

    # ------------------------------------------------------------ فهرست

    def available(self) -> list[str]:
        """صداهایی که همین حالا روی دیسک هستند."""
        if not os.path.isdir(VOICES_DIR):
            return []
        names = [
            f[:-5] for f in os.listdir(VOICES_DIR)
            if f.endswith(".onnx") and os.path.isfile(
                os.path.join(VOICES_DIR, f + ".json"))
        ]
        return sorted(names)

    def catalog(self) -> list[dict[str, object]]:
        """همهٔ صداهای شناخته‌شده + وضعیت نصبشان (برای پاپ‌آپ افزونه)."""
        on_disk = set(self.available())
        names = sorted(on_disk | set(KNOWN_FA_VOICES))
        return [
            {"name": n, "installed": n in on_disk, "loaded": n in self._voices}
            for n in names
        ]

    @property
    def ready(self) -> bool:
        return bool(self._voices)

    # --------------------------------------------------------- بارگذاری

    def _voice_path(self, name: str) -> str:
        return os.path.join(VOICES_DIR, name + ".onnx")

    def _ensure_downloaded(self, name: str) -> str:
        path = self._voice_path(name)
        if os.path.isfile(path) and os.path.isfile(path + ".json"):
            return path
        if name not in KNOWN_FA_VOICES:
            raise FileNotFoundError(
                f"صدای «{name}» نه روی دیسک است و نه در فهرست رسمی Piper")
        os.makedirs(VOICES_DIR, exist_ok=True)
        log.info("دانلود صدای %s ...", name)
        from pathlib import Path

        from piper.download_voices import download_voice

        download_voice(name, Path(VOICES_DIR))
        return path

    def load(self, name: str | None = None):
        name = name or self.default_voice
        voice = self._voices.get(name)
        if voice is not None:
            return voice
        with self._lock:
            voice = self._voices.get(name)
            if voice is not None:
                return voice
            # اگر قبلاً شکست خورده، دوباره تلاش نکن — هر درخواست چند ثانیه
            # منتظر تایم‌اوت دانلود می‌ماند.
            if name in self._load_errors:
                raise RuntimeError(self._load_errors[name])
            try:
                from piper import PiperVoice

                path = self._ensure_downloaded(name)
                log.info("بارگذاری صدای %s ...", name)
                voice = PiperVoice.load(path)
            except Exception as exc:
                self._load_errors[name] = str(exc)
                raise
            self._voices[name] = voice
            log.info("صدای %s آماده شد", name)
            return voice

    # ------------------------------------------------------- تولید صدا

    def synthesize(self, text: str, voice: str | None = None,
                   length_scale: float = 1.0) -> tuple[bytes, float]:
        """متن فارسی → بایت‌های فایل WAV.

        خروجی: (بایت‌های wav، طول صدا بر حسب ثانیه)
        """
        cleaned = clean_for_speech(text)
        if not cleaned:
            return b"", 0.0

        piper_voice = self.load(voice)
        scale = min(MAX_LENGTH_SCALE, max(MIN_LENGTH_SCALE, float(length_scale)))

        from piper import SynthesisConfig

        cfg = SynthesisConfig(length_scale=scale, normalize_audio=True)

        buf = io.BytesIO()
        with self._lock:
            with wave.open(buf, "wb") as wav_file:
                piper_voice.synthesize_wav(cleaned, wav_file, syn_config=cfg)

        data = buf.getvalue()
        buf.seek(0)
        with wave.open(buf, "rb") as wav_file:
            frames = wav_file.getnframes()
            rate = wav_file.getframerate() or 1
        return data, frames / rate


ENGINE = Speaker()
