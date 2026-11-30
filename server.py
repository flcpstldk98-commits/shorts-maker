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
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_private_network=True,
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["*"],
)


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
@app.post("/api/tts")
def tts(payload: dict) -> FileResponse:
    text = (payload or {}).get("text", "").strip()
    voice = (payload or {}).get("voice") or "ko-KR-SunHiNeural"
    if not text:
        raise HTTPException(400, "text 가 비었습니다.")
    if not has_module("edge_tts"):
        raise HTTPException(500, "edge-tts 가 설치되어 있지 않습니다. pip install edge-tts")
    if not voice.startswith("ko-"):
        voice = "ko-KR-SunHiNeural"

    import asyncio

    out = OUTPUTS / f"tts_{uuid.uuid4().hex[:10]}.mp3"

    async def _run() -> None:
        import edge_tts

        await edge_tts.Communicate(text[:4000], voice).save(str(out))

    try:
        asyncio.run(_run())
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(500, f"TTS 생성 실패: {exc}") from exc
    return FileResponse(out, media_type="audio/mpeg", filename=out.name)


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
