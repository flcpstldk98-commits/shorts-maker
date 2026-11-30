#!/usr/bin/env python3
"""
쇼츠 스튜디오 로컬 서버
=========================

정적 페이지만으로는 안 되는 일을 대신 해 줍니다.

  · 틱톡 / 유튜브 / 인스타 링크 → yt-dlp 다운로드
  · 오디오 에너지 분석으로 하이라이트 구간 추천 (ffmpeg + numpy)
  · edge-tts 한국어 내레이션 생성
  · 캔버스 없이 FFmpeg 로 1080×1920 MP4 최종 렌더 (Pillow 로 한글 오버레이)

실행
  pip install -r requirements.txt
  python server.py
  → http://127.0.0.1:8000  (index.html 도 여기서 함께 열립니다)

ffmpeg 가 PATH 에 있어야 하며, 한글 폰트가 필요합니다(아래 find_font 참고).
"""
from __future__ import annotations

import base64
import io
import json
import math
import os
import re
import shutil
import subprocess
import sys
import threading
import uuid
from pathlib import Path
from typing import Any, Optional

from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

ROOT = Path(__file__).resolve().parent
WORK = ROOT / "work"
DOWNLOADS = WORK / "downloads"
UPLOADS = WORK / "uploads"
OUTPUTS = WORK / "outputs"
for d in (DOWNLOADS, UPLOADS, OUTPUTS):
    d.mkdir(parents=True, exist_ok=True)

W, H = 1080, 1920
FPS = 30

app = FastAPI(title="쇼츠 스튜디오 로컬 서버", version="1.0.0")


def _cors_supports_private_network() -> bool:
    """starlette 0.51+ 에만 allow_private_network 가 있다. 없으면 그냥 빼고 띄운다."""
    try:
        import inspect

        return "allow_private_network" in inspect.signature(CORSMiddleware.__init__).parameters
    except Exception:  # noqa: BLE001
        return False


CORS_HAS_PNA = _cors_supports_private_network()
_cors_options: dict[str, Any] = {
    "allow_origins": ["*"],
    "allow_credentials": False,
    "allow_methods": ["*"],
    "allow_headers": ["*"],
    "expose_headers": ["*"],
}
if CORS_HAS_PNA:
    _cors_options["allow_private_network"] = True
app.add_middleware(CORSMiddleware, **_cors_options)


# ─────────────────────────── 도구 확인 ───────────────────────────
def has_ffmpeg() -> bool:
    return shutil.which("ffmpeg") is not None and shutil.which("ffprobe") is not None


def has_module(name: str) -> bool:
    try:
        __import__(name)
        return True
    except Exception:
        return False


@app.get("/api/health")
def health() -> dict:
    return {
        "ok": True,
        "ffmpeg": has_ffmpeg(),
        "ytdlp": has_module("yt_dlp"),
        "edge_tts": has_module("edge_tts"),
        "pillow": has_module("PIL"),
        "numpy": has_module("numpy"),
        "pna": CORS_HAS_PNA,
        "work_dir": str(WORK),
    }


# ─────────────────────────── 유틸 ───────────────────────────
def run(cmd: list[str], timeout: int = 900) -> subprocess.CompletedProcess:
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    if proc.returncode != 0:
        raise RuntimeError((proc.stderr or proc.stdout or "명령 실패")[-1200:])
    return proc


def probe(path: Path) -> dict:
    out = run([
        "ffprobe", "-v", "error", "-print_format", "json",
        "-show_format", "-show_streams", str(path),
    ]).stdout
    data = json.loads(out)
    video = next((s for s in data["streams"] if s.get("codec_type") == "video"), None)
    audio = next((s for s in data["streams"] if s.get("codec_type") == "audio"), None)
    duration = float(data.get("format", {}).get("duration") or 0)
    return {
        "duration": duration,
        "width": int(video["width"]) if video else 0,
        "height": int(video["height"]) if video else 0,
        "has_audio": audio is not None,
        "has_video": video is not None,
    }


def safe_name(name: str) -> str:
    name = re.sub(r"[^\w.\-가-힣]+", "_", name).strip("._")
    return (name or "file")[:80]


# ─────────────────────────── 다운로드 ───────────────────────────
@app.post("/api/download")
def download(payload: dict) -> dict:
    url = (payload or {}).get("url", "").strip()
    if not url:
        raise HTTPException(400, "url 이 비었습니다.")
    if not has_module("yt_dlp"):
        raise HTTPException(500, "yt-dlp 가 설치되어 있지 않습니다. pip install -r requirements.txt")
    if not has_ffmpeg():
        raise HTTPException(500, "ffmpeg 가 필요합니다(병합용).")

    import yt_dlp  # 지연 임포트

    job = uuid.uuid4().hex[:10]
    tpl = str(DOWNLOADS / f"{job}.%(ext)s")
    opts = {
        "outtmpl": tpl,
        "format": "bv*[height<=1080][ext=mp4]+ba[ext=m4a]/b[height<=1080]/b",
        "merge_output_format": "mp4",
        "noplaylist": True,
        "quiet": True,
        "no_warnings": True,
        "restrictfilenames": True,
        "socket_timeout": 30,
    }
    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=True)
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(400, f"다운로드 실패: {exc}") from exc

    if info.get("_type") == "playlist":
        info = (info.get("entries") or [{}])[0]

    candidates = sorted(DOWNLOADS.glob(f"{job}.*"), key=lambda p: p.stat().st_size, reverse=True)
    if not candidates:
        raise HTTPException(500, "다운로드된 파일을 찾지 못했습니다.")
    path = candidates[0]
    meta = probe(path)
    return {
        "ok": True,
        "id": job,
        "file": path.name,
        "title": info.get("title") or path.stem,
        "uploader": info.get("uploader") or "",
        "duration": meta["duration"],
        "width": meta["width"],
        "height": meta["height"],
        "size": path.stat().st_size,
        "video_url": f"/files/downloads/{path.name}",
    }


def resolve_source(file: Optional[UploadFile], file_id: str) -> Path:
    if file is not None and file.filename:
        suffix = Path(file.filename).suffix or ".mp4"
        dest = UPLOADS / f"{uuid.uuid4().hex[:10]}{suffix}"
        with dest.open("wb") as fh:
            shutil.copyfileobj(file.file, fh)
        return dest
    if file_id:
        for p in DOWNLOADS.glob(f"{safe_name(file_id)}.*"):
            return p
    raise HTTPException(400, "영상이 없습니다. 파일을 올리거나 링크로 먼저 받아 주세요.")


# ─────────────────────────── 하이라이트 분석 ───────────────────────────
def analyze_energy(path: Path) -> tuple[list[float], float, float]:
    """오디오 RMS 에너지(0~1)를 window 초 단위로 돌려줍니다."""
    import numpy as np

    wav = path.with_suffix(".analysis.wav")
    run([
        "ffmpeg", "-y", "-i", str(path), "-vn", "-ac", "1", "-ar", "16000",
        "-f", "wav", str(wav),
    ])
    import wave

    with wave.open(str(wav), "rb") as wf:
        sr = wf.getframerate()
        raw = wf.readframes(wf.getnframes())
    wav.unlink(missing_ok=True)
    data = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    win = 0.4
    step = max(1, int(sr * win))
    n = len(data) // step
    if n == 0:
        return [], win, 0.0
    trimmed = data[: n * step].reshape(n, step)
    rms = np.sqrt((trimmed ** 2).mean(axis=1))
    peak = float(rms.max()) or 1.0
    return (rms / peak).tolist(), win, len(data) / sr


def pick_highlights(energy: list[float], win: float, duration: float, want: int = 3) -> list[dict]:
    if not energy:
        return []
    import numpy as np

    e = np.array(energy, dtype=np.float32)
    k = np.ones(5) / 5
    smooth = np.convolve(e, k, mode="same")
    p90 = float(np.percentile(smooth, 90)) or 0.5

    candidates = []
    for i in range(2, len(smooth) - 2):
        v = float(smooth[i])
        if v < 0.3 or v < p90 * 0.55:
            continue
        if v >= smooth[i - 1] and v >= smooth[i + 1] and v >= smooth[i - 2] and v >= smooth[i + 2]:
            candidates.append((v, i))
    candidates.sort(reverse=True)

    picked: list[dict] = []
    target = 10.0
    for score, i in candidates:
        if len(picked) >= want:
            break
        center = i * win + win / 2
        start = max(0.0, min(center - target * 0.42, max(0.0, duration - 3)))
        end = min(duration, start + target)
        if end - start < 4:
            start = max(0.0, end - 4)
        if any(min(p["end"], end) - max(p["start"], start) > 1.2 for p in picked):
            continue
        picked.append({"start": round(start, 1), "end": round(end, 1), "score": round(score, 3)})

    if not picked:
        n = max(1, min(want, int(duration // 12)))
        seg = duration / n
        for i in range(n):
            picked.append({"start": round(seg * i, 1), "end": round(min(duration, seg * (i + 1)), 1)})

    picked.sort(key=lambda p: p["start"])
    return picked


@app.post("/api/analyze")
def analyze(file: Optional[UploadFile] = File(None), id: str = Form("")) -> dict:
    if not has_ffmpeg():
        raise HTTPException(500, "ffmpeg 가 필요합니다.")
    path = resolve_source(file, id)
    meta = probe(path)
    energy, win, dur = analyze_energy(path)
    return {"ok": True, "duration": dur or meta["duration"], "segments": pick_highlights(energy, win, dur or meta["duration"])}


# ─────────────────────────── TTS ───────────────────────────
# 쇼츠 톤별 목소리·속도·음높이 (재미있는 나레이션 톤)
TONE_TTS = {
    "funny": ("ko-KR-InJoonNeural", "+12%", "+16Hz"),
    "shock": ("ko-KR-InJoonNeural", "+18%", "+26Hz"),
    "story": ("ko-KR-SunHiNeural", "-4%", "+0Hz"),
}
RATE_RE = re.compile(r"^[+-]\d+%$")
PITCH_RE = re.compile(r"^[+-]\d+Hz$")


@app.post("/api/tts")
def tts(payload: dict) -> FileResponse:
    text = (payload or {}).get("text", "").strip()
    tone = (payload or {}).get("tone")
    voice = (payload or {}).get("voice")
    rate = (payload or {}).get("rate")
    pitch = (payload or {}).get("pitch")
    if tone in TONE_TTS:
        v0, r0, p0 = TONE_TTS[tone]
        voice = voice or v0
        rate = rate or r0
        pitch = pitch or p0
    voice = voice or "ko-KR-SunHiNeural"
    if not text:
        raise HTTPException(400, "text 가 비었습니다.")
    if not has_module("edge_tts"):
        raise HTTPException(500, "edge-tts 가 설치되어 있지 않습니다. pip install edge-tts")
    if not voice.startswith("ko-"):
        voice = "ko-KR-SunHiNeural"
    rate = rate if isinstance(rate, str) and RATE_RE.match(rate) else "+0%"
    pitch = pitch if isinstance(pitch, str) and PITCH_RE.match(pitch) else "+0Hz"

    import asyncio

    out = OUTPUTS / f"tts_{uuid.uuid4().hex[:10]}.mp3"

    async def _run() -> None:
        import edge_tts

        await edge_tts.Communicate(text[:4000], voice, rate=rate, pitch=pitch).save(str(out))

    try:
        asyncio.run(_run())
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(500, f"TTS 생성 실패: {exc}") from exc
    return FileResponse(out, media_type="audio/mpeg", filename=out.name)


# ─────────────────────── 자동 쇼츠 대본 (분석 + 한국어 톤 생성) ───────────────────────
# 브라우저가 보낸 장면 사진(frames)과 오디오 에너지(peaks)를 분석해,
# 톤에 맞는 한국어 제목·자막·나레이션 대본을 만듭니다. API 키 없이 무료입니다.
TONE_BANKS: dict[str, dict[str, list[str]]] = {
    "funny": {
        "titles": [
            "이거 보고\n안 웃기면 반칙",
            "보자마자\n빵 터진 장면",
            "웃기려고 만든 건\n아닐 텐데",
            "이건 봐도 봐도\n웃기다",
        ],
        "subs": [
            "첫 장면부터\n뭔가 수상하다",
            "표정이\n다 말해 준다",
            "이건\n두 번 봐야 함",
            "결말은\n보고 나서 웃자",
            "웃음 참기\n실패 구간",
        ],
        "narration": [
            "자, 지금부터 집중해 보세요. 첫 장면부터 뭔가 이상합니다. 표정 하나하나가 다 웃음 포인트인데요, 마지막 장면은 꼭 보고 가셔야 합니다.",
            "이거 웃으려고 만든 영상이 아닐 텐데요. 보면 볼수록 이상합니다. 잠깐만 시간 내서 끝까지 봐 주세요. 마지막이 진짜입니다.",
            "오늘 웃음 하나 가져가세요. 처음엔 평범해 보이는데, 조금만 지나면 표정이 바뀝니다. 이 장면은 저장해 두고 다시 보셔도 됩니다.",
        ],
    },
    "shock": {
        "titles": [
            "아무도 몰랐던\n한 장면",
            "이게 진짜라고?\n반전 주의",
            "마지막 3초가\n전부다",
            "알고 보면\n소름 돋는 장면",
        ],
        "subs": [
            "초반엔\n평범해 보인다",
            "그런데\n뭔가 다르다",
            "여기서\n한 번 멈춰라",
            "마지막 3초\n집중",
            "알고 보면\n더 무섭다",
        ],
        "narration": [
            "처음엔 평범한 장면입니다. 그런데 자세히 보면 뭔가 이상하죠. 마지막 3초에 반전이 기다리고 있습니다. 끝까지 보세요.",
            "이 장면, 그냥 넘기면 후회합니다. 두 번째로 보면 완전히 다르게 보입니다. 특히 마지막 부분을 놓치지 마세요.",
            "보는 순간 이해가 안 되실 수도 있습니다. 하지만 한 번 더 보면 소름이 돋습니다. 지금부터 천천히 보여드립니다.",
        ],
    },
    "story": {
        "titles": [
            "매일 같은 자리\n매일 같은 손길",
            "그 사람의\n하루",
            "조용히 쌓인\n시간",
            "말 없이\n이어온 일",
        ],
        "subs": [
            "같은 자리\n같은 시간",
            "손끝에 남은\n시간",
            "그리고\n다음 날",
            "말보다\n먼저 보인다",
            "오늘도\n그 자리",
        ],
        "narration": [
            "매일 같은 자리, 매일 같은 손길. 시간이 쌓여 만들어진 장면들입니다. 오늘도 그 사람은 조용히 자기 자리를 지킵니다.",
            "큰일이 아닙니다. 하지만 매일 하기는 어려운 일입니다. 그 하루가 모여 지금의 모습이 됩니다. 천천히 보세요.",
            "말은 없습니다. 그런데 화면이 다 이야기합니다. 같은 시간, 같은 자리에서 이어진 기록을 보여드립니다.",
        ],
    },
}
MOOD_WORDS = {
    "bright": "밝고 화사한",
    "dark": "차분하고 어두운",
    "neutral": "담백한",
}


def frame_stats(frames: list[str]) -> dict:
    """장면 사진들의 밝기·따뜻한 색 비율을 재서 분위기 단어를 고릅니다."""
    if not frames or not has_module("PIL"):
        return {}
    import base64
    import io

    from PIL import Image

    brights, warms = [], []
    for data in frames[:6]:
        try:
            raw = base64.b64decode(str(data).split(",", 1)[-1])
            im = Image.open(io.BytesIO(raw)).convert("RGB").resize((32, 18))
            px = list(im.getdata())
            brights.append(sum(sum(p) for p in px) / (len(px) * 3) / 255)
            warms.append(sum(1 for (r, _g, b) in px if r > b + 12) / max(1, len(px)))
        except Exception:  # noqa: BLE001
            continue
    if not brights:
        return {}
    b = sum(brights) / len(brights)
    w = sum(warms) / len(warms)
    mood = "bright" if b >= 0.62 else "dark" if b <= 0.38 else "neutral"
    return {"brightness": round(b, 2), "warmth": round(w, 2), "mood": mood}


def build_auto_content(tone: str, duration: float, clips: list[dict], stats: dict, keywords: str = "") -> dict:
    bank = TONE_BANKS.get(tone, TONE_BANKS["funny"])
    seed = int(round(duration * 10)) + len(clips) * 7 + (0 if tone == "funny" else 3 if tone == "shock" else 6)
    mood = MOOD_WORDS.get(stats.get("mood", "neutral"), "담백한")

    title = bank["titles"][seed % len(bank["titles"])]
    subs = [{"text": bank["subs"][(seed + i) % len(bank["subs"])]} for i in range(max(1, len(clips)))]
    narration = bank["narration"][seed % len(bank["narration"])]
    if keywords:
        narration = f"{keywords.strip()} 이야기입니다. " + narration
    if stats.get("mood") and tone == "story":
        narration = f"{mood} 장면으로 시작합니다. " + narration

    return {
        "ok": True,
        "mode": "server",
        "tone": tone,
        "clips": clips,
        "title": title,
        "subtitles": subs,
        "narration": narration,
        "mood": stats.get("mood", "neutral"),
        "duration": round(duration, 2),
    }


@app.post("/api/auto-script")
def auto_script(payload: dict) -> dict:
    payload = payload or {}
    tone = payload.get("tone") or "funny"
    duration = float(payload.get("duration") or 0)
    peaks = payload.get("peaks") or []
    frames = payload.get("frames") or []
    keywords = str(payload.get("keywords") or "")
    want = int(payload.get("clip_count") or 3)
    want = max(1, min(4, want))

    if duration <= 0:
        raise HTTPException(400, "duration 이 필요합니다.")

    energy = [float(x) for x in peaks if isinstance(x, (int, float))][:4000]
    win = float(payload.get("peak_win") or 0.4)
    win = win if 0.05 <= win <= 2 else 0.4
    if energy:
        clips = pick_highlights(energy, win, duration, want=want)
    else:
        n = max(1, min(want, int(duration // 6) or 1))
        seg = duration / n
        clips = [{"start": round(seg * i, 1), "end": round(seg * (i + 1), 1)} for i in range(n)]

    stats = frame_stats(frames)
    return build_auto_content(tone, duration, clips, stats, keywords)


# ─────────────────────────── 한글 오버레이 (Pillow) ───────────────────────────
FONT_CANDIDATES = [
    os.environ.get("SHORTS_FONT", ""),
    "/usr/share/fonts/truetype/nanum/NanumGothicBold.ttf",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
    "/usr/share/fonts/truetype/noto/NotoSansCJK-Bold.ttc",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/System/Library/Fonts/AppleSDGothicNeo.ttc",
    "C:/Windows/Fonts/malgunbd.ttf",
    "C:/Windows/Fonts/malgun.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
]
SERIF_CANDIDATES = [
    os.environ.get("SHORTS_SERIF_FONT", ""),
    "/usr/share/fonts/opentype/noto/NotoSerifCJK-Bold.ttc",
    "/usr/share/fonts/truetype/nanum/NanumMyeongjoBold.ttf",
    "/System/Library/Fonts/AppleMyungjo.ttc",
    "C:/Windows/Fonts/batang.ttc",
]


def find_font(candidates: list[str]) -> Optional[str]:
    for c in candidates:
        if c and Path(c).exists():
            return c
    # 시스템 폰트 글롭 검색
    for pattern in ("/usr/share/fonts/**/*CJK*Bold*", "/usr/share/fonts/**/*NanumGothic*Bold*"):
        hits = sorted(Path("/").glob(pattern.lstrip("/")))
        if hits:
            return str(hits[0])
    return None


def load_font(size: int, serif: bool = False):
    from PIL import ImageFont

    path = find_font(SERIF_CANDIDATES if serif else FONT_CANDIDATES)
    if not path:
        raise HTTPException(
            500,
            "한글 폰트를 찾지 못했습니다. NanumGothic 또는 Noto Sans CJK 를 설치하거나 "
            "SHORTS_FONT 환경변수에 .ttf 경로를 지정하세요.",
        )
    try:
        return ImageFont.truetype(path, size)
    except Exception:  # .ttc 인덱스 문제
        return ImageFont.truetype(path, size, index=0)


def wrap_text(draw, text: str, font, max_w: int) -> list[str]:
    lines: list[str] = []
    for para in str(text or "").split("\n"):
        para = para.strip()
        if not para:
            if lines:
                lines.append("")
            continue
        cur = ""
        for word in para.split():
            cand = f"{cur} {word}" if cur else word
            if draw.textlength(cand, font=font) <= max_w:
                cur = cand
                continue
            if cur:
                lines.append(cur)
            if draw.textlength(word, font=font) > max_w:
                chunk = ""
                for ch in word:
                    if draw.textlength(chunk + ch, font=font) > max_w:
                        lines.append(chunk)
                        chunk = ch
                    else:
                        chunk += ch
                cur = chunk
            else:
                cur = word
        if cur:
            lines.append(cur)
    while lines and lines[0] == "":
        lines.pop(0)
    while lines and lines[-1] == "":
        lines.pop()
    return lines


def make_overlays(proj: dict) -> list[tuple[str, Optional[tuple[float, float]]]]:
    """(png 경로, enable 구간) 목록. 구간이 None 이면 전체 재생 동안 표시."""
    from PIL import Image, ImageDraw

    style = proj.get("style") or {}
    font_kind = style.get("font", "black")
    serif = font_kind == "serif"
    title_size = int(style.get("titleSize", 88))
    sub_size = int(style.get("subSize", 74))
    top_h = int(style.get("topH", 560))
    vid_h = int(style.get("vidH", 880))
    sub_show = bool(style.get("subShow", True))

    f_title = load_font(title_size, serif)
    f_sub = load_font(sub_size, serif)
    f_channel = load_font(42, serif)
    f_handle = load_font(34, serif)
    f_source = load_font(30, serif)
    f_initial = load_font(int(104 * 0.42), serif)

    out: list[tuple[str, Optional[tuple[float, float]]]] = []

    # ── 상단(프로필 + 제목) ──
    top = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(top)
    title = str(proj.get("title") or "").strip()
    lines = wrap_text(d, title, f_title, W - 168) if title else []
    line_h = int(title_size * 1.16)
    title_top = top_h - 62 - line_h * len(lines)

    if proj.get("channel_show", True):
        pad_x, logo_d, row_h = 84, 104, 108
        cy = title_top - 32 - row_h + row_h // 2
        cx = pad_x + logo_d // 2
        d.ellipse([cx - logo_d // 2, cy - logo_d // 2, cx + logo_d // 2, cy + logo_d // 2], fill=(27, 36, 64, 255))
        logo = proj.get("logo_dataurl")
        if logo and isinstance(logo, str) and logo.startswith("data:image"):
            try:
                raw = base64.b64decode(logo.split(",", 1)[1])
                img = Image.open(io.BytesIO(raw)).convert("RGB")
                side = min(img.size)
                img = img.crop(((img.width - side) // 2, (img.height - side) // 2,
                                (img.width + side) // 2, (img.height + side) // 2)).resize((logo_d, logo_d))
                mask = Image.new("L", (logo_d, logo_d), 0)
                ImageDraw.Draw(mask).ellipse([0, 0, logo_d, logo_d], fill=255)
                top.paste(img, (cx - logo_d // 2, cy - logo_d // 2), mask)
            except Exception:
                pass
        else:
            initial = (proj.get("channel") or "쇼").strip()[:1]
            d.text((cx, cy), initial, font=f_initial, fill=(255, 255, 255, 255), anchor="mm")

        tx = pad_x + logo_d + 30
        if proj.get("channel"):
            d.text((tx, cy - 4), str(proj["channel"])[:22], font=f_channel, fill=(22, 24, 29, 255), anchor="ls")
        if proj.get("handle"):
            d.text((tx, cy + 42), str(proj["handle"])[:26], font=f_handle, fill=(22, 24, 29, 255), anchor="ls")

    if proj.get("title_show", True):
        for i, line in enumerate(lines):
            d.text((W // 2, title_top + line_h * (i + 0.84)), line, font=f_title, fill=(17, 18, 20, 255), anchor="ms")

    p = WORK / f"overlay_top_{uuid.uuid4().hex[:8]}.png"
    top.save(p)
    out.append((str(p), None))

    # ── 하단 자막 ──
    if sub_show:
        for idx, sub in enumerate(proj.get("subtitles") or []):
            text = str(sub.get("text") or "").strip()
            if not text:
                continue
            img = Image.new("RGBA", (W, H), (0, 0, 0, 0))
            dd = ImageDraw.Draw(img)
            cursor = top_h + vid_h + 88
            sub_lines = wrap_text(dd, text, f_sub, W - 120)[:3]
            lh = int(sub_size * 1.24)
            for i, line in enumerate(sub_lines):
                dd.text((W // 2, cursor + lh * (i + 0.85)), line, font=f_sub, fill=(17, 18, 20, 255), anchor="ms")
            p = WORK / f"overlay_sub_{idx}_{uuid.uuid4().hex[:6]}.png"
            img.save(p)
            out.append((str(p), (float(sub.get("start", 0)), float(sub.get("end", 0)))))

    # ── 출처 ──
    if proj.get("source_show", True) and proj.get("source_text"):
        subs = [s for s in (proj.get("subtitles") or []) if str(s.get("text") or "").strip()]
        img = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        dd = ImageDraw.Draw(img)
        cursor = top_h + vid_h + 88
        if subs and sub_show:
            max_lines = 0
            for s in subs:
                max_lines = max(max_lines, len(wrap_text(dd, str(s["text"]), f_sub, W - 120)))
            cursor += max(1, min(3, max_lines)) * int(sub_size * 1.24) + 30
        dtext = dd.textlength(str(proj["source_text"]), font=f_source)
        if dtext > W - 200:
            for i, line in enumerate(wrap_text(dd, str(proj["source_text"]), f_source, W - 200)[:2]):
                dd.text((W // 2, cursor + 26 + i * 38), line, font=f_source, fill=(154, 160, 168, 255), anchor="ms")
        else:
            dd.text((W // 2, cursor + 26), str(proj["source_text"]), font=f_source, fill=(154, 160, 168, 255), anchor="ms")
        p = WORK / f"overlay_src_{uuid.uuid4().hex[:8]}.png"
        img.save(p)
        out.append((str(p), None))

    return out


# ─────────────────────────── FFmpeg 렌더 ───────────────────────────
def render_video(source: Path, proj: dict, dub: Optional[Path] = None) -> Path:
    if not has_ffmpeg():
        raise HTTPException(500, "ffmpeg 가 필요합니다.")
    meta = probe(source)
    duration = meta["duration"]
    style = proj.get("style") or {}
    top_h = int(style.get("topH", 560))
    vid_h = min(int(style.get("vidH", 880)), H - top_h - 170)
    zoom = float(style.get("zoom", 1))
    off_y = float(style.get("offY", 0))
    orig_vol = float((proj.get("audio") or {}).get("orig", 1))
    dub_vol = float((proj.get("audio") or {}).get("dub", 1))

    clips = proj.get("clips") or [{"start": 0, "end": duration}]
    clips = [c for c in clips if float(c["end"]) - float(c["start"]) > 0.1] or [{"start": 0, "end": duration}]

    overlays = make_overlays(proj)

    inputs = ["-i", str(source)]
    for png, _ in overlays:
        inputs += ["-loop", "1", "-framerate", str(FPS), "-i", png]
    if dub:
        inputs += ["-i", str(dub)]

    fc: list[str] = []
    for i, c in enumerate(clips):
        s, e = float(c["start"]), min(float(c["end"]), duration)
        off_px = int(off_y / 100 * (vid_h * (zoom - 1)) / 2)
        fc.append(
            f"[0:v]trim=start={s:.3f}:end={e:.3f},setpts=PTS-STARTPTS,"
            f"scale={int(W * zoom)}:{int(vid_h * zoom)}:force_original_aspect_ratio=increase,"
            f"crop={W}:{vid_h}:(iw-{W})/2:(ih-{vid_h})/2+{off_px},"
            f"pad={W}:{H}:0:{top_h}:color=white,fps={FPS},setsar=1,format=yuv420p[v{i}]"
        )
    concat_in = "".join(f"[v{i}]" for i in range(len(clips)))
    fc.append(f"{concat_in}concat=n={len(clips)}:v=1:a=0[vc]")

    cur = "vc"
    for j, (_, span) in enumerate(overlays):
        idx = j + 1
        label = f"ov{j}"
        if span is None:
            fc.append(f"[{cur}][{idx}:v]overlay=0:0[{label}]")
        else:
            a, b = span
            fc.append(f"[{cur}][{idx}:v]overlay=0:0:enable='between(t,{a:.2f},{b:.2f})'[{label}]")
        cur = label

    # 오디오
    audio_parts = []
    for i, c in enumerate(clips):
        s, e = float(c["start"]), min(float(c["end"]), duration)
        if meta["has_audio"]:
            fc.append(f"[0:a]atrim=start={s:.3f}:end={e:.3f},asetpts=PTS-STARTPTS,aformat=fltp:44100:stereo[a{i}]")
            audio_parts.append(f"[a{i}]")
    if audio_parts:
        fc.append(f"{''.join(audio_parts)}concat=n={len(clips)}:v=0:a=1[acat]")
        fc.append(f"[acat]volume={orig_vol:.2f}[aorig]")
        if dub:
            fc.append(f"[{len(overlays) + 1}:a]volume={dub_vol:.2f},apad[adub]")
            fc.append("[aorig][adub]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[aout]")
        else:
            fc.append("[aorig]anull[aout]")
    elif dub:
        fc.append(f"[{len(overlays) + 1}:a]volume={dub_vol:.2f}[aout]")
    else:
        fc.append("anullsrc=r=44100:cl=stereo,atrim=duration=1[aout]")

    out_path = OUTPUTS / f"shorts_{uuid.uuid4().hex[:10]}.mp4"
    cmd = [
        "ffmpeg", "-y", *inputs,
        "-filter_complex", ";".join(fc),
        "-map", f"[{cur}]", "-map", "[aout]",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "192k", "-shortest", "-movflags", "+faststart",
        str(out_path),
    ]
    run(cmd, timeout=1800)
    for png, _ in overlays:
        Path(png).unlink(missing_ok=True)
    return out_path


@app.post("/api/render")
def render(
    project: str = Form(...),
    file: Optional[UploadFile] = File(None),
    id: str = Form(""),
    dub: Optional[UploadFile] = File(None),
):
    try:
        proj = json.loads(project)
    except json.JSONDecodeError as exc:
        raise HTTPException(400, f"project JSON 오류: {exc}") from exc

    source = resolve_source(file, id)
    dub_path = None
    if dub is not None and dub.filename:
        dub_path = UPLOADS / f"dub_{uuid.uuid4().hex[:8]}{Path(dub.filename).suffix or '.mp3'}"
        with dub_path.open("wb") as fh:
            shutil.copyfileobj(dub.file, fh)

    try:
        out = render_video(source, proj, dub_path)
    except RuntimeError as exc:
        raise HTTPException(500, str(exc)) from exc
    return {"ok": True, "output_url": f"/files/outputs/{out.name}", "size": out.stat().st_size}


# ─────────────────────────── 정적 파일 ───────────────────────────
app.mount("/files", StaticFiles(directory=str(WORK)), name="files")


@app.get("/")
def index():
    return FileResponse(ROOT / "index.html")


@app.get("/{path:path}")
def static_file(path: str):
    target = (ROOT / path).resolve()
    if not str(target).startswith(str(ROOT)) or not target.is_file():
        raise HTTPException(404, "not found")
    return FileResponse(target)


def _warmup() -> None:
    """첫 요청 지연을 줄이기 위해 백그라운드로 도구 상태를 확인합니다."""
    threading.Thread(target=lambda: (has_ffmpeg(), has_module("yt_dlp"), has_module("edge_tts")), daemon=True).start()
    if not CORS_HAS_PNA:
        print(
            "[안내] starlette 가 낮아 Private Network Access 프리플라이트가 꺼졌습니다.\n"
            "       GitHub Pages 같은 https 페이지에서 이 서버로 요청이 막히면:\n"
            "       pip install -U fastapi starlette  (starlette 0.51 이상 필요)"
        )


if __name__ == "__main__":
    import uvicorn

    port = int(os.environ.get("PORT", "8000"))
    _warmup()
    print(f"\n  쇼츠 스튜디오 서버 → http://127.0.0.1:{port}\n")
    print(f"  ffmpeg: {'OK' if has_ffmpeg() else '없음 (설치 필요)'}")
    print(f"  yt-dlp: {'OK' if has_module('yt_dlp') else '없음'}")
    print(f"  edge-tts: {'OK' if has_module('edge_tts') else '없음'}")
    if not find_font(FONT_CANDIDATES):
        print("  ⚠ 한글 폰트를 찾지 못했습니다. NanumGothic 설치 또는 SHORTS_FONT 지정 필요\n")
    uvicorn.run(app, host="127.0.0.1", port=port)
