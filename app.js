/* 쇼츠 스튜디오 — 편집기 로직
   캔버스 1080×1920 렌더러 하나로 미리보기와 실제 영상 출력을 함께 처리합니다. */
(() => {
'use strict';

const W = 1080, H = 1920;
const PREVIEW_SCALE = 0.5;

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));

/* ───────────────────────── 상태 ───────────────────────── */
const state = {
  video: { ready: false, name: '', duration: 0, w: 0, h: 0, size: 0, peaks: null, peakWin: 0.4, file: null, url: null, serverId: null },
  clips: [],
  subs: [{ id: 'demo', start: 0, end: 8, text: '하단 자막은 구간마다 바뀝니다' }],
  head: { logo: null, logoSmall: null, name: '쇼츠 스튜디오', handle: '@shorts.studio', show: true, title: '원본 영상을\n한국식 쇼츠로', titleShow: true },
  source: { text: '출처 : 원본 영상 · TikTok', show: true },
  style: { font: 'black', titleSize: 88, subSize: 74, topH: 560, vidH: 880, zoom: 1, offY: 0, subShow: true },
  audio: { orig: 1, dub: 1, dubName: '', dubFile: null },
  server: { base: 'http://127.0.0.1:8000', ok: false, caps: {} },
  auto: { tone: 'funny' },
  export: { running: false, cancel: false },
};

// 첫 화면에서 하단 자막 영역을 보여주기 위한 예시 자막 (영상을 불러오면 초기화됨)

const player = { playing: false, t: 0, runToken: 0 };
let actx = null, srcNode = null, origGain = null, dubNode = null, dubGain = null, recDest = null;

const videoEl = $('#sourceVideo');
const dubEl = $('#dubAudio');
const previewCanvas = $('#preview');
const previewCtx = previewCanvas.getContext('2d');
const waveCanvas = $('#waveCanvas');

/* ───────────────────────── 유틸 ───────────────────────── */
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const num = (v, d = 0) => (Number.isFinite(+v) ? +v : d);

function tc(t, withDecimals = true) {
  if (!Number.isFinite(t) || t < 0) t = 0;
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60);
  const d = Math.floor((t % 1) * 10);
  return withDecimals
    ? `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${d}`
    : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

let toastTimer = 0;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

function uid() { return Math.random().toString(36).slice(2, 9); }

/* ───────────────────────── 폰트 ───────────────────────── */
const STACK = {
  black: '"Pretendard","Noto Sans KR","Noto Sans CJK KR","Apple SD Gothic Neo","Malgun Gothic",sans-serif',
  regular: '"Pretendard","Noto Sans KR","Noto Sans CJK KR","Apple SD Gothic Neo","Malgun Gothic",sans-serif',
  serif: '"Noto Serif KR","Noto Serif CJK KR","Nanum Myeongjo","Malgun Gothic",serif',
};
function fontStr(role, size) {
  const f = state.style.font;
  let weight = 900;
  if (role === 'channel') weight = f === 'regular' ? 600 : 800;
  else if (role === 'handle') weight = f === 'regular' ? 400 : 600;
  else if (role === 'source') weight = 500;
  else if (role === 'title') weight = f === 'regular' ? 500 : 900;
  else if (role === 'sub') weight = f === 'regular' ? 500 : 900;
  if (f === 'serif') weight = role === 'handle' || role === 'source' ? 400 : 700;
  return `${weight} ${size}px ${STACK[f]}`;
}

/* 한국어 줄바꿈: 수동 줄바꿈 우선, 어절 단위로 접고 긴 어절은 글자 단위로.
   한 줄만 짧게 남는 경우(고아 줄) 폭을 다시 계산해 균형을 맞춘다. */
function greedyWrap(ctx, text, maxWidth) {
  const out = [];
  const words = text.split(/\s+/);
  let line = '';
  for (const word of words) {
    const cand = line ? line + ' ' + word : word;
    if (ctx.measureText(cand).width <= maxWidth) { line = cand; continue; }
    if (line) out.push(line);
    if (ctx.measureText(word).width > maxWidth) {
      let chunk = '';
      for (const ch of word) {
        if (ctx.measureText(chunk + ch).width > maxWidth) { out.push(chunk); chunk = ch; }
        else chunk += ch;
      }
      line = chunk;
    } else {
      line = word;
    }
  }
  if (line) out.push(line);
  return out;
}

function wrapLines(ctx, text, maxWidth) {
  const out = [];
  const paragraphs = String(text || '').split('\n');
  for (const para of paragraphs) {
    const p = para.trim();
    if (!p) { out.push(''); continue; }
    let lines = greedyWrap(ctx, p, maxWidth);
    if (lines.length > 1) {
      const widths = lines.map(l => ctx.measureText(l).width);
      const maxW = Math.max(...widths);
      const minW = Math.min(...widths.slice(0, -1));
      if (minW < maxW * 0.6) {
        const total = widths.reduce((a, b) => a + b, 0);
        const target = Math.min(maxWidth, Math.max((total / lines.length) * 1.06, maxW * 0.8));
        const balanced = greedyWrap(ctx, p, target);
        if (balanced.length <= lines.length) lines = balanced;
      }
    }
    out.push(...lines);
  }
  return out.filter((l, i, a) => !(l === '' && (i === 0 || i === a.length - 1) && a.length > 1));
}

/* ───────────────────────── 렌더러 ───────────────────────── */
function layout() {
  const topH = clamp(state.style.topH, 120, 1100);
  const vidH = clamp(state.style.vidH, 240, H - topH - 170);
  return { topH, vidH };
}

function segments() {
  if (!state.video.ready) return [{ start: 0, end: 12, placeholder: true }];
  const dur = state.video.duration || 0;
  const list = state.clips
    .map(c => ({ start: clamp(num(c.start), 0, dur), end: clamp(num(c.end), 0, dur) }))
    .filter(c => c.end - c.start > 0.12);
  if (!list.length) return [{ start: 0, end: dur }];
  return list;
}
function compDuration() {
  if (!state.video.ready) return 0;
  return segments().reduce((s, c) => s + Math.max(0, c.end - c.start), 0);
}
function compToSource(t) {
  const segs = segments();
  let acc = 0;
  for (const s of segs) {
    const d = s.end - s.start;
    if (t <= acc + d) return { source: s.start + (t - acc), seg: s };
    acc += d;
  }
  const last = segs[segs.length - 1];
  return { source: last.end, seg: last };
}
function subtitleAt(t) {
  const hit = state.subs.find(s => t >= num(s.start) && t < num(s.end) && String(s.text).trim());
  return hit || null;
}

function drawFrame(ctx, scale, compTime) {
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, W, H);

  const { topH, vidH } = layout();
  drawVideoArea(ctx, topH, vidH);
  drawHeader(ctx, topH);
  drawFooter(ctx, topH + vidH, compTime);
}

function drawVideoArea(ctx, y, h) {
  if (!state.video.ready || videoEl.readyState < 2 || !videoEl.videoWidth) {
    ctx.fillStyle = '#F1F2F4';
    ctx.fillRect(0, y, W, h);
    // 아이콘
    ctx.strokeStyle = '#C2C7CF';
    ctx.lineWidth = 6;
    const cx = W / 2, cy = y + h / 2 - 26, s = 46;
    ctx.beginPath();
    if (typeof ctx.roundRect === 'function') ctx.roundRect(cx - s, cy - s * 0.66, s * 2, s * 1.32, 12);
    else ctx.rect(cx - s, cy - s * 0.66, s * 2, s * 1.32);
    ctx.stroke();
    ctx.fillStyle = '#C2C7CF';
    ctx.beginPath();
    ctx.moveTo(cx - 12, cy - 15); ctx.lineTo(cx + 20, cy); ctx.lineTo(cx - 12, cy + 15);
    ctx.closePath(); ctx.fill();
    ctx.fillStyle = '#9298A1';
    ctx.font = fontStr('source', 34);
    ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic';
    ctx.fillText('영상 파일을 불러오면 이 자리에 원본이 표시됩니다', W / 2, cy + 108);
    return;
  }
  const vw = videoEl.videoWidth || 16, vh = videoEl.videoHeight || 9;
  const zoom = state.style.zoom;
  const s = Math.max(W / vw, h / vh) * zoom;
  const dw = vw * s, dh = vh * s;
  const dx = (W - dw) / 2;
  let dy = y + (h - dh) / 2;
  dy += (state.style.offY / 100) * Math.max(0, (dh - h) / 2);
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, y, W, h);
  ctx.clip();
  try { ctx.drawImage(videoEl, dx, dy, dw, dh); } catch (e) { /* 프레임 준비 전 */ }
  ctx.restore();
}

function drawHeader(ctx, topH) {
  const padX = 84;
  const titleSize = state.style.titleSize;
  const lineH = Math.round(titleSize * 1.16);
  const titleText = String(state.head.title || '').trim();

  ctx.save();
  if ('letterSpacing' in ctx) ctx.letterSpacing = `${(-titleSize * 0.018).toFixed(1)}px`;
  ctx.font = fontStr('title', titleSize);
  const lines = titleText ? wrapLines(ctx, titleText, W - padX * 2) : [];
  ctx.restore();

  const titleH = lines.length ? lines.length * lineH : 0;
  const gapTitle = 62;
  const gapProfile = 32;
  const logoD = 104, rowH = 108;

  let titleTop = topH - gapTitle - titleH;
  let profileTop = titleTop - gapProfile - rowH;
  // 상단 여백이 좁아도 프로필·제목이 화면 밖으로 나가지 않게 아래로 밀어준다
  const overflow = state.head.show ? Math.max(0, 40 - profileTop) : Math.max(0, 40 - titleTop);
  if (overflow > 0) {
    titleTop += overflow;
    profileTop += overflow;
  }

  // 프로필
  if (state.head.show) {
    const cy = profileTop + rowH / 2;
    const cx = padX + logoD / 2;

    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, logoD / 2, 0, Math.PI * 2);
    ctx.closePath();
    ctx.fillStyle = '#1B2440';
    ctx.fill();
    if (state.head.logo) {
      const img = state.head.logo;
      ctx.save();
      ctx.clip();
      const side = Math.min(img.width, img.height);
      const sx = (img.width - side) / 2, sy = (img.height - side) / 2;
      ctx.drawImage(img, sx, sy, side, side, cx - logoD / 2, cy - logoD / 2, logoD, logoD);
      ctx.restore();
    } else {
      const ch = (state.head.name || '쇼').trim().slice(0, 1);
      ctx.fillStyle = '#FFFFFF';
      ctx.font = `900 ${Math.round(logoD * 0.42)}px ${STACK[state.style.font === 'serif' ? 'serif' : 'black']}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(ch, cx, cy + 2);
    }
    ctx.restore();

    const tx = padX + logoD + 30;
    ctx.save();
    ctx.textAlign = 'left';
    if ('letterSpacing' in ctx) ctx.letterSpacing = '-0.4px';
    ctx.fillStyle = '#16181D';
    ctx.font = fontStr('channel', 42);
    ctx.textBaseline = 'alphabetic';
    ctx.fillText(String(state.head.name || '').slice(0, 22), tx, cy - 4);
    ctx.font = fontStr('handle', 34);
    ctx.fillStyle = '#16181D';
    ctx.fillText(String(state.head.handle || '').slice(0, 26), tx, cy + 42);
    ctx.restore();
  }

  // 제목
  if (state.head.titleShow && lines.length) {
    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = '#111214';
    ctx.font = fontStr('title', titleSize);
    if ('letterSpacing' in ctx) ctx.letterSpacing = `${(-titleSize * 0.018).toFixed(1)}px`;
    lines.forEach((line, i) => {
      ctx.fillText(line, W / 2, titleTop + lineH * (i + 0.84));
    });
    ctx.restore();
  }
}

function drawFooter(ctx, y, compTime) {
  const sub = subtitleAt(compTime);
  let cursor = y + 88;

  if (state.style.subShow && sub) {
    const size = state.style.subSize;
    const lineH = Math.round(size * 1.24);
    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = '#111214';
    ctx.font = fontStr('sub', size);
    if ('letterSpacing' in ctx) ctx.letterSpacing = '-0.6px';
    const lines = wrapLines(ctx, sub.text, W - 120);
    lines.slice(0, 3).forEach((line, i) => {
      ctx.fillText(line, W / 2, cursor + lineH * (i + 0.85));
    });
    ctx.restore();
    cursor += Math.max(1, Math.min(3, lines.length)) * lineH + 30;
  }

  if (state.source.show && String(state.source.text).trim()) {
    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = '#9AA0A8';
    ctx.font = fontStr('source', 30);
    const lines = wrapLines(ctx, state.source.text, W - 200).slice(0, 2);
    lines.forEach((line, i) => ctx.fillText(line, W / 2, cursor + 26 + i * 38));
    ctx.restore();
  }
}

/* ───────────────────────── 렌더 헬퍼 ───────────────────────── */
let exportCtx = null;      // 내보내기용 2D 컨텍스트
let exportCanvas = null;   // 내보내기용 캔버스 (captureStream 대상)

function renderAll(t = player.t) {
  drawFrame(previewCtx, PREVIEW_SCALE, t);
  if (exportCtx) drawFrame(exportCtx, 1, t);
}

/* ───────────────────────── 오디오 그래프 ───────────────────────── */
function initAudio() {
  if (actx) return actx;
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  actx = new AC();
  recDest = actx.createMediaStreamDestination();
  try {
    srcNode = actx.createMediaElementSource(videoEl);
    origGain = actx.createGain();
    srcNode.connect(origGain);
    origGain.connect(actx.destination);
    origGain.connect(recDest);
  } catch (e) { console.warn('video audio graph', e); }
  try {
    dubNode = actx.createMediaElementSource(dubEl);
    dubGain = actx.createGain();
    dubNode.connect(dubGain);
    dubGain.connect(actx.destination);
    dubGain.connect(recDest);
  } catch (e) { console.warn('dub audio graph', e); }
  applyVolumes();
  return actx;
}
function applyVolumes() {
  if (origGain) origGain.gain.value = state.audio.orig;
  if (dubGain) dubGain.gain.value = state.audio.dub;
}
function syncDub(compT) {
  if (!state.audio.dubName || !dubEl.src) return;
  if (dubEl.readyState < 1) return;
  const target = compT;
  if (target >= 0 && target < (dubEl.duration || 0) - 0.05) {
    try { dubEl.currentTime = target; } catch (e) { /* noop */ }
    dubEl.play().catch(() => {});
  } else {
    dubEl.pause();
  }
}

/* ───────────────────────── 재생 ───────────────────────── */
function seekVideo(t) {
  return new Promise(resolve => {
    if (!state.video.ready) return resolve();
    // 0초 정각은 디코딩된 프레임이 없을 수 있어 아주 살짝 뒤로 둔다
    t = Math.max(0.04, t);
    if (Math.abs(videoEl.currentTime - t) < 0.015 && videoEl.readyState >= 2) return resolve();
    let done = false;
    const finish = () => { if (done) return; done = true; videoEl.removeEventListener('seeked', finish); resolve(); };
    videoEl.addEventListener('seeked', finish);
    try { videoEl.currentTime = Math.max(0, t); } catch (e) { finish(); }
    setTimeout(finish, 1600);
  });
}

async function play(fromT) {
  if (!state.video.ready) { toast('먼저 영상 파일을 불러와 주세요.'); return; }
  const total = compDuration();
  if (total <= 0) return;
  initAudio();
  if (actx && actx.state === 'suspended') await actx.resume();
  player.playing = true;
  const token = ++player.runToken;
  updatePlayIcon();
  let start = clamp(fromT == null ? player.t : fromT, 0, Math.max(0, total - 0.05));
  if (total - start < 0.05) start = 0;

  try {
    await runFrom(start, token);
  } catch (e) {
    console.warn(e);
  }
  if (token === player.runToken) {
    player.playing = false;
    videoEl.pause();
    if (state.audio.dubName) dubEl.pause();
    updatePlayIcon();
    renderAll(player.t);
  }
}

async function runFrom(startT, token) {
  const segs = segments();
  let acc = 0;
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    const dur = seg.end - seg.start;
    if (dur <= 0) continue;
    if (startT >= acc + dur - 0.02) { acc += dur; continue; }
    const within = Math.max(0, startT - acc);
    await playSegment(seg, within, acc, token);
    if (token !== player.runToken || !player.playing) return;
    acc += dur;
  }
}

function playSegment(seg, within, compBase, token) {
  return new Promise(async resolve => {
    await seekVideo(seg.start + within);
    if (token !== player.runToken || !player.playing) return resolve();
    syncDub(compBase + within);
    try { await videoEl.play(); } catch (e) { /* 사용자 제스처 필요 */ }

    let lastSt = -1, stall = 0;
    // rAF 가 멈추는 환경(백그라운드 탭·헤드리스)에서도 프레임 루프가 이어지도록 타이머를 함께 건다
    let waiting = false;
    const schedule = () => {
      if (waiting) return;
      waiting = true;
      let done = false;
      const go = () => { if (done) return; done = true; waiting = false; tick(); };
      requestAnimationFrame(go);
      setTimeout(go, 40);
    };
    const tick = () => {
      if (token !== player.runToken || !player.playing) return resolve();
      try {
        const st = videoEl.currentTime;
        const t = clamp(compBase + Math.max(0, st - seg.start), 0, compDuration());
        player.t = t;
        renderAll(t);
        updateTransport();
        if (state.export.running) updateExportProgress(t);
        if (Math.abs(st - lastSt) < 1e-4) stall++; else { stall = 0; lastSt = st; }
        if (stall > 100) { videoEl.pause(); return resolve(); }
        if (st >= seg.end - 0.035 || videoEl.ended) { videoEl.pause(); return resolve(); }
      } catch (err) {
        console.error('frame loop', err);
        window.__shortsMaker.lastError = String((err && err.stack) || err);
        videoEl.pause();
        return resolve();
      }
      schedule();
    };
    tick();
  });
}

function pause() {
  if (!player.playing) return;
  player.playing = false;
  player.runToken++;
  videoEl.pause();
  if (state.audio.dubName) dubEl.pause();
  updatePlayIcon();
  renderAll(player.t);
}

function togglePlay() {
  if (player.playing) pause(); else play(player.t);
}

function seekTo(t) {
  if (!state.video.ready) return;
  const total = compDuration();
  t = clamp(t, 0, total);
  player.t = t;
  const segs = segments();
  let acc = 0;
  for (const s of segs) {
    const d = s.end - s.start;
    if (t <= acc + d + 0.001) {
      const within = clamp(t - acc, 0, d);
      videoEl.currentTime = Math.max(0.04, s.start + within);
      break;
    }
    acc += d;
  }
  renderAll(t);
  updateTransport();
  drawWave();
}

/* ───────────────────────── UI 동기화 ───────────────────────── */
function updatePlayIcon() {
  $('#iconPlay').hidden = player.playing;
  $('#iconPause').hidden = !player.playing;
  $('#btnPlayPause').setAttribute('aria-label', player.playing ? '일시정지' : '재생');
}

function updateTransport() {
  const total = compDuration();
  $('#timeNow').textContent = tc(player.t);
  $('#timeTotal').textContent = tc(total);
  $('#nowPos').textContent = tc(compToSource(player.t).source);
  const pct = total > 0 ? (player.t / total) * 1000 : 0;
  const seek = $('#seek');
  if (document.activeElement !== seek) seek.value = String(Math.round(pct));

  // 클립/자막 활성 표시
  const segs = segments();
  let acc = 0, activeClip = -1;
  for (let i = 0; i < segs.length; i++) {
    const d = segs[i].end - segs[i].start;
    if (player.t <= acc + d) { activeClip = state.clips.length ? i : -1; break; }
    acc += d;
  }
  $$('#clipsList .clip').forEach((el, i) => el.classList.toggle('active', i === activeClip));
  $$('#subsList .sub').forEach(el => {
    const id = el.dataset.id;
    const s = state.subs.find(x => x.id === id);
    el.classList.toggle('active', !!s && player.t >= num(s.start) && player.t < num(s.end));
  });
}

function updateExportProgress(t) {
  const total = compDuration() || 1;
  const pct = clamp((t / total) * 100, 0, 100);
  $('#expFill').style.width = `${pct.toFixed(1)}%`;
  $('#expPct').textContent = `${Math.round(pct)}%`;
  $('#expStatus').textContent = `렌더링 중… ${tc(t)} / ${tc(total)}`;
}

function updateSummary() {
  const total = compDuration();
  $('#expDuration').textContent = tc(total);
  $('#chipDuration').textContent = tc(total, false);
  const clipCount = state.clips.length;
  $('#expCounts').textContent = `${clipCount} / ${state.subs.length}`;
  $('#chipClips').textContent = clipCount ? `클립 ${clipCount}개` : '전체 영상';
  $('#chipClips').classList.toggle('warn', total > 60);
  $('#chipDuration').classList.toggle('warn', total > 60);
  $('#clipState').textContent = clipCount ? `${clipCount}개` : '전체';
  $('#subState').textContent = `${state.subs.length}개`;
  const lines = String(state.head.title || '').trim().split('\n').length;
  $('#headState').textContent = lines > 1 ? `${lines}줄` : '1줄';
  $('#srcTagState').textContent = state.source.show ? '표시' : '숨김';

  // seek 경계 표시
  const marks = $('#seekMarks');
  marks.innerHTML = '';
  if (clipCount && total > 0) {
    let acc = 0;
    for (const s of segments()) {
      acc += s.end - s.start;
      if (acc < total - 0.01) {
        const el = document.createElement('i');
        el.style.left = `${(acc / total) * 100}%`;
        marks.appendChild(el);
      }
    }
  }
}

/* ───────────────────────── 파형 ───────────────────────── */
async function analyzeWaveform(file) {
  try {
    const buf = await file.arrayBuffer();
    const AC = window.AudioContext || window.webkitAudioContext;
    const ac = new AC();
    const audio = await ac.decodeAudioData(buf);
    const ch = audio.getChannelData(0);
    const winSec = 0.2;
    const step = Math.max(1, Math.floor(audio.sampleRate * winSec));
    const peaks = [];
    for (let i = 0; i + step <= ch.length; i += step) {
      let sum = 0;
      for (let j = 0; j < step; j += 8) sum += ch[i + j] * ch[i + j];
      peaks.push(Math.sqrt(sum / (step / 8)));
    }
    let max = 0;
    for (const p of peaks) if (p > max) max = p;
    state.video.peaks = peaks.map(p => (max ? Math.min(1, p / max) : 0));
    state.video.peakWin = winSec;
    const wrap = $('.wave-wrap');
    if (wrap) wrap.classList.add('has-audio');
    const we = $('#waveEmpty');
    if (we) we.textContent = '영상을 불러오면 오디오 파형이 표시됩니다';
    drawWave();
    if (ac.close) ac.close();
    return true;
  } catch (e) {
    console.warn('waveform', e);
    return false;
  }
}

function drawWave() {
  const c = waveCanvas;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = Math.max(120, c.clientWidth || 400);
  const h = 72;
  c.width = Math.round(w * dpr);
  c.height = Math.round(h * dpr);
  const x = c.getContext('2d');
  x.setTransform(dpr, 0, 0, dpr, 0, 0);
  x.clearRect(0, 0, w, h);

  const peaks = state.video.peaks;
  if (!peaks || !peaks.length) return;

  const dur = state.video.duration || 1;
  const segs = segments();
  const inSeg = new Array(w).fill(false);
  segs.forEach(s => {
    const a = Math.max(0, Math.min(w, (s.start / dur) * w));
    const b = Math.max(0, Math.min(w, (s.end / dur) * w));
    for (let i = Math.floor(a); i < Math.ceil(b); i++) inSeg[i] = true;
  });

  const mid = h / 2;
  for (let i = 0; i < w; i++) {
    const idx = Math.min(peaks.length - 1, Math.floor((i / w) * peaks.length));
    const v = peaks[idx] || 0;
    const bh = Math.max(1.4, v * (h - 16));
    x.fillStyle = inSeg[i] ? '#2348E0' : '#C7CDD6';
    x.fillRect(i, mid - bh / 2, 1, bh);
  }

  // 재생 위치 (원본 시간 기준)
  const src = compToSource(player.t).source;
  const px = clamp((src / dur) * w, 0, w - 1);
  x.fillStyle = '#111214';
  x.fillRect(px, 0, 1.5, h);
}

/* ───────────────────────── 클립 UI ───────────────────────── */
function renderClips() {
  const list = $('#clipsList');
  list.innerHTML = '';
  const dur = state.video.duration || 0;

  state.clips.forEach((c, i) => {
    const el = document.createElement('div');
    el.className = 'clip';
    el.dataset.id = c.id;
    el.innerHTML = `
      <div class="clip-top">
        <span class="clip-idx">${i + 1}</span>
        <span class="clip-dur" data-dur>${(num(c.end) - num(c.start)).toFixed(1)}초</span>
        <div class="icon-group">
          <button class="icon-btn" data-act="up" title="위로" ${i === 0 ? 'disabled' : ''}>
            <svg viewBox="0 0 24 24"><path d="M12 19V5m0 0l-6 6m6-6l6 6"/></svg>
          </button>
          <button class="icon-btn" data-act="down" title="아래로" ${i === state.clips.length - 1 ? 'disabled' : ''}>
            <svg viewBox="0 0 24 24"><path d="M12 5v14m0 0l6-6m-6 6l-6-6"/></svg>
          </button>
          <button class="icon-btn danger" data-act="del" title="삭제">
            <svg viewBox="0 0 24 24"><path d="M5 7h14M10 7V5h4v2m-7 0l1 12h8l1-12"/></svg>
          </button>
        </div>
      </div>
      <div class="clip-fields">
        <label class="tsec"><span>시작</span><input class="input" type="number" data-k="start" step="0.1" min="0" max="${dur.toFixed(1)}" value="${num(c.start).toFixed(1)}"></label>
        <label class="tsec"><span>끝</span><input class="input" type="number" data-k="end" step="0.1" min="0" max="${dur.toFixed(1)}" value="${num(c.end).toFixed(1)}"></label>
      </div>
      <div class="clip-quick">
        <button class="link" data-act="s-start">현재 → 시작</button>
        <button class="link" data-act="s-end">현재 → 끝</button>
      </div>`;
    list.appendChild(el);
  });

  $('#clipEmpty').hidden = state.clips.length > 0;
  updateSummary();
  drawWave();
  updateTransport();
}

function clipsChange() {
  renderClips();
  renderSubs();
  updateSummary();
  if (player.t > compDuration()) { player.t = compDuration(); renderAll(player.t); }
}

$('#clipsList').addEventListener('click', e => {
  const btn = e.target.closest('button');
  if (!btn) return;
  const row = e.target.closest('.clip');
  const idx = state.clips.findIndex(c => c.id === row.dataset.id);
  if (idx < 0) return;
  const act = btn.dataset.act;
  if (act === 'del') state.clips.splice(idx, 1);
  else if (act === 'up' && idx > 0) state.clips.splice(idx - 1, 0, state.clips.splice(idx, 1)[0]);
  else if (act === 'down' && idx < state.clips.length - 1) state.clips.splice(idx + 1, 0, state.clips.splice(idx, 1)[0]);
  else if (act === 's-start') { state.clips[idx].start = +compToSource(player.t).source.toFixed(1); }
  else if (act === 's-end') { state.clips[idx].end = +compToSource(player.t).source.toFixed(1); }
  else return;
  clipsChange();
});

$('#clipsList').addEventListener('input', e => {
  const input = e.target.closest('input[data-k]');
  if (!input) return;
  const row = e.target.closest('.clip');
  const clip = state.clips.find(c => c.id === row.dataset.id);
  if (!clip) return;
  clip[input.dataset.k] = num(input.value);
  const durEl = row.querySelector('[data-dur]');
  if (durEl) durEl.textContent = `${(num(clip.end) - num(clip.start)).toFixed(1)}초`;
  updateSummary();
  drawWave();
  if (!player.playing) renderAll(player.t);
});

$('#btnAddClip').addEventListener('click', () => {
  const dur = state.video.duration || 12;
  const src = state.video.ready ? compToSource(player.t).source : 0;
  const start = clamp(+src.toFixed(1), 0, Math.max(0, dur - 0.5));
  state.clips.push({ id: uid(), start, end: clamp(start + 8, 0, dur) });
  clipsChange();
  toast('클립을 추가했습니다.');
});

$('#btnClipFromNow').addEventListener('click', () => {
  if (!state.video.ready) return toast('먼저 영상 파일을 불러와 주세요.');
  const src = compToSource(player.t).source;
  const start = clamp(+src.toFixed(1), 0, Math.max(0, state.video.duration - 0.5));
  state.clips.push({ id: uid(), start, end: clamp(start + 8, 0, state.video.duration) });
  clipsChange();
  toast('현재 지점부터 8초 클립을 추가했습니다.');
});

$('#btnClearClips').addEventListener('click', () => {
  state.clips = [];
  clipsChange();
});

/* ───────────────────────── 자동 추천 ───────────────────────── */
$('#btnAutoRec').addEventListener('click', async () => {
  if (!state.video.ready) return toast('먼저 영상 파일을 불러와 주세요.');
  if (!state.video.peaks && state.video.file) {
    toast('오디오를 분석하는 중…');
    await analyzeWaveform(state.video.file);
  }
  const peaks = state.video.peaks;
  const win = state.video.peakWin || 0.2;

  if (!peaks) {
    // 오디오가 없거나 분석이 안 되는 원본은 균등 분할로 제안
    const dur = state.video.duration || 0;
    const n = Math.min(3, Math.max(1, Math.floor(dur / 12) || 1));
    const segLen = Math.min(10, dur / n);
    state.clips = Array.from({ length: n }, (_, i) => ({
      id: uid(),
      start: +(segLen * i).toFixed(1),
      end: +(segLen * (i + 1)).toFixed(1),
    }));
    clipsChange();
    if (!state.subs.length) buildSubsFromClips();
    return toast('오디오가 없어 같은 길이로 나눠 추천했습니다. 구간은 직접 조정하세요.');
  }

  const scores = peaks.slice();
  // 스무딩
  const smooth = scores.map((v, i) => {
    let s = 0, n = 0;
    for (let k = -2; k <= 2; k++) { const j = i + k; if (scores[j] != null) { s += scores[j]; n++; } }
    return s / Math.max(1, n);
  });
  const sorted = smooth.slice().sort((a, b) => a - b);
  const p90 = sorted[Math.floor(sorted.length * 0.9)] || 0.5;

  // 피크 후보
  const cands = [];
  for (let i = 2; i < smooth.length - 2; i++) {
    const v = smooth[i];
    if (v < 0.32) continue;
    if (v >= smooth[i - 1] && v >= smooth[i + 1] && v >= smooth[i - 2] && v >= smooth[i + 2]) {
      cands.push({ i, score: v });
    }
  }
  cands.sort((a, b) => b.score - a.score);

  const dur = state.video.duration;
  const picked = [];
  const targetLen = 10;
  for (const c of cands) {
    if (picked.length >= 3) break;
    const center = c.i * win + win / 2;
    let start = clamp(center - targetLen * 0.42, 0, Math.max(0, dur - 3));
    let end = clamp(start + targetLen, 0, dur);
    if (end - start < 4) { start = clamp(end - 4, 0, dur); }
    const overlaps = picked.some(p => Math.min(p.end, end) - Math.max(p.start, start) > 1.2);
    if (overlaps) continue;
    if (c.score < p90 * 0.62) continue;
    picked.push({ start: +start.toFixed(1), end: +end.toFixed(1), score: c.score });
  }

  if (!picked.length) {
    // 전체에서 가장 조용한 지점을 피해 균등 분할
    const n = Math.min(3, Math.max(1, Math.floor(dur / 12)));
    for (let i = 0; i < n; i++) {
      const st = (dur / n) * i;
      picked.push({ start: +st.toFixed(1), end: +(st + Math.min(10, dur / n)).toFixed(1) });
    }
  }

  picked.sort((a, b) => a.start - b.start);
  state.clips = picked.map(p => ({ id: uid(), start: p.start, end: p.end }));
  clipsChange();
  // 자막도 클립에 맞춰 비어 있으면 만들어 둔다
  if (!state.subs.length) buildSubsFromClips();
  toast(`${picked.length}개 구간을 추천했습니다. 필요하면 조정하세요.`);
});

/* ───────────────────────── 자막 UI ───────────────────────── */
function renderSubs() {
  const list = $('#subsList');
  list.innerHTML = '';
  const total = Math.max(compDuration(), 1);
  state.subs.forEach((s, i) => {
    const el = document.createElement('div');
    el.className = 'sub';
    el.dataset.id = s.id;
    el.innerHTML = `
      <div class="sub-top">
        <label class="tsec" style="flex:1"><span>시작</span><input class="input" type="number" data-k="start" step="0.1" min="0" max="${total.toFixed(1)}" value="${num(s.start).toFixed(1)}"></label>
        <label class="tsec" style="flex:1"><span>끝</span><input class="input" type="number" data-k="end" step="0.1" min="0" max="${total.toFixed(1)}" value="${num(s.end).toFixed(1)}"></label>
        <button class="icon-btn" data-act="set" title="현재 재생 위치를 시작으로"><svg viewBox="0 0 24 24"><path d="M12 21a9 9 0 1 1 0-18 9 9 0 0 1 0 18z"/><path d="M12 8v4l3 2"/></svg></button>
        <button class="icon-btn danger" data-act="del" title="삭제"><svg viewBox="0 0 24 24"><path d="M5 7h14M10 7V5h4v2m-7 0l1 12h8l1-12"/></svg></button>
      </div>
      <textarea placeholder="내용 포인트 (1~2줄)">${escapeHtml(s.text || '')}</textarea>`;
    list.appendChild(el);
  });
  $('#subEmpty').hidden = state.subs.length > 0;
  updateSummary();
  updateTransport();
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

$('#subsList').addEventListener('click', e => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const row = e.target.closest('.sub');
  const idx = state.subs.findIndex(s => s.id === row.dataset.id);
  if (idx < 0) return;
  if (btn.dataset.act === 'del') state.subs.splice(idx, 1);
  else if (btn.dataset.act === 'set') {
    const t = +player.t.toFixed(1);
    state.subs[idx].start = t;
    if (num(state.subs[idx].end) <= t) state.subs[idx].end = +(t + 4).toFixed(1);
  }
  renderSubs();
  if (!player.playing) renderAll(player.t);
});

$('#subsList').addEventListener('input', e => {
  const row = e.target.closest('.sub');
  if (!row) return;
  const s = state.subs.find(x => x.id === row.dataset.id);
  if (!s) return;
  if (e.target.matches('input[data-k]')) s[e.target.dataset.k] = num(e.target.value);
  else if (e.target.matches('textarea')) s.text = e.target.value;
  if (!player.playing) renderAll(player.t);
});

function buildSubsFromClips() {
  const segs = segments();
  const next = [];
  let acc = 0;
  segs.forEach((s, i) => {
    const d = s.end - s.start;
    const prev = state.subs[i];
    next.push({
      id: prev ? prev.id : uid(),
      start: +acc.toFixed(1),
      end: +(acc + d - 0.1).toFixed(1),
      text: prev ? prev.text : '',
    });
    acc += d;
  });
  state.subs = next;
  renderSubs();
  if (!player.playing) renderAll(player.t);
}

$('#btnSubsFromClips').addEventListener('click', () => {
  if (!state.video.ready) return toast('먼저 영상 파일을 불러와 주세요.');
  buildSubsFromClips();
  toast('클립 구간마다 자막 칸을 만들었습니다.');
});

$('#btnAddSub').addEventListener('click', () => {
  const t = +player.t.toFixed(1);
  state.subs.push({ id: uid(), start: t, end: +(t + 4).toFixed(1), text: '' });
  state.subs.sort((a, b) => a.start - b.start);
  renderSubs();
});

/* ───────────────────────── 소스 ───────────────────────── */
const fileInput = $('#fileInput');
const dropZone = $('#dropZone');

function setVideoFile(file) {
  if (!file) return;
  if (!/^video\//.test(file.type) && !/\.(mp4|mov|webm|m4v|mkv)$/i.test(file.name)) {
    return toast('영상 파일만 올릴 수 있습니다.');
  }
  if (state.video.url) URL.revokeObjectURL(state.video.url);
  const url = URL.createObjectURL(file);
  // 새로고침 전에 쓰던 그 영상 파일을 다시 고르면 복원한 구간·자막을 그대로 이어 쓴다
  const reattach = !!(restoredSnap && sameVideoFile(file, restoredSnap.video));
  state.video = { ready: false, name: file.name, duration: 0, w: 0, h: 0, size: file.size, peaks: null, peakWin: 0.2, file, url, serverId: null };
  if (!reattach) {
    state.clips = [];
    state.subs = [];
    restoredSnap = null;
    hideRestoreNote();
  }
  keepRestoredOnLoad = reattach;
  renderClips();
  renderSubs();
  videoEl.src = url;
  videoEl.load();
  $('.wave-wrap').classList.remove('has-audio');
  $('#srcMeta').hidden = false;
  $('#srcName').textContent = file.name;
  $('#srcSpec').textContent = '읽는 중…';
  $('#srcState').textContent = '불러오는 중';
  $('#waveEmpty').textContent = '오디오를 분석하는 중…';
  analyzeWaveform(file).then(ok => {
    if (!ok) $('#waveEmpty').textContent = '이 영상에는 오디오 트랙이 없어 파형을 그릴 수 없습니다';
  });
}

videoEl.addEventListener('loadedmetadata', () => {
  state.video.ready = true;
  state.video.duration = videoEl.duration || 0;
  state.video.w = videoEl.videoWidth;
  state.video.h = videoEl.videoHeight;
  $('#srcSpec').textContent = `${videoEl.videoWidth}×${videoEl.videoHeight} · ${tc(videoEl.duration, false)} · ${(state.video.size / 1048576).toFixed(1)}MB`;
  $('#srcState').textContent = '준비됨';
  if (keepRestoredOnLoad) {
    // 복원한 작업을 그대로 쓰는 경우: 자동 배치·구간 초기화 없이 이어서 편집
    keepRestoredOnLoad = false;
    clampWorkToVideo();
    restoredSnap = null;
    hideRestoreNote();
    toast('이전에 편집하던 구간·자막을 그대로 불러왔습니다.');
  } else {
    autoFit();
  }
  renderClips();
  player.t = 0;
  try { videoEl.currentTime = Math.max(0.04, Math.min(0.6, (videoEl.duration || 1) / 10)); } catch (e) { /* noop */ }
  renderAll(0);
  updateSummary();
  drawWave();
  updateTransport();
  scheduleSave();
  // 썸네일
  setTimeout(() => {
    try {
      const c = document.createElement('canvas');
      c.width = 160; c.height = 90;
      c.getContext('2d').drawImage(videoEl, 0, 0, 160, 90);
      $('#srcThumb').style.backgroundImage = `url(${c.toDataURL('image/jpeg', 0.7)})`;
    } catch (e) { /* noop */ }
  }, 400);
});

videoEl.addEventListener('seeked', () => { if (!player.playing) renderAll(player.t); });
['loadeddata', 'canplay', 'playing'].forEach(evt => {
  videoEl.addEventListener(evt, () => { if (!player.playing) renderAll(player.t); });
});
videoEl.addEventListener('ended', () => { if (!state.export.running) pause(); });

dropZone.addEventListener('click', () => fileInput.click());
dropZone.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); } });
fileInput.addEventListener('change', () => { if (fileInput.files[0]) setVideoFile(fileInput.files[0]); fileInput.value = ''; });
$('#btnChangeFile').addEventListener('click', () => fileInput.click());

['dragenter', 'dragover'].forEach(t => document.addEventListener(t, e => {
  if (e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files')) {
    e.preventDefault();
    dropZone.classList.add('hot');
  }
}));
['dragleave', 'drop'].forEach(t => document.addEventListener(t, e => {
  if (t === 'drop' && e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]) {
    e.preventDefault();
    setVideoFile(e.dataTransfer.files[0]);
  }
  dropZone.classList.remove('hot');
}));

function autoFit() {
  const vw = state.video.w || 16, vh = state.video.h || 9;
  const full = Math.round((W * vh) / vw);
  const vidH = clamp(full, 420, 880);
  state.style.vidH = vidH;
  state.style.topH = clamp(Math.round((H - vidH) * 0.45), 520, 700);
  $('#vidH').value = String(state.style.vidH);
  $('#topH').value = String(state.style.topH);
  $('#outVidH').textContent = String(state.style.vidH);
  $('#outTopH').textContent = String(state.style.topH);
  renderAll();
  drawWave();
}

/* ───────────────────────── 텍스트 필드 ───────────────────────── */
function bindText(id, getter, setter) {
  const el = $('#' + id);
  el.value = getter();
  el.addEventListener('input', () => { setter(el.value); updateSummary(); if (!player.playing) renderAll(player.t); });
}
bindText('chName', () => state.head.name, v => { state.head.name = v; });
bindText('chHandle', () => state.head.handle, v => { state.head.handle = v; });
bindText('titleInput', () => state.head.title, v => { state.head.title = v; });
bindText('sourceInput', () => state.source.text, v => { state.source.text = v; });

$('#chShow').addEventListener('change', e => { state.head.show = e.target.checked; renderAll(player.t); });
$('#titleShow').addEventListener('change', e => { state.head.titleShow = e.target.checked; renderAll(player.t); });
$('#sourceShow').addEventListener('change', e => {
  state.source.show = e.target.checked;
  updateSummary();
  renderAll(player.t);
});
$('#subShow').addEventListener('change', e => { state.style.subShow = e.target.checked; renderAll(player.t); });

/* 로고 */
$('#btnLogoPick').addEventListener('click', () => $('#logoInput').click());
$('#logoInput').addEventListener('change', e => {
  const f = e.target.files[0];
  if (!f) return;
  const reader = new FileReader();
  reader.onload = () => {
    const img = new Image();
    img.onload = () => {
      state.head.logo = img; // src 는 data URL — 캔버스·서버 렌더 모두 사용
      state.head.logoSmall = compactDataUrl(img); // 자동 저장용 축소본
      scheduleSave();
      const prev = $('#logoPreview');
      prev.style.backgroundImage = `url(${img.src})`;
      prev.textContent = '';
      renderAll(player.t);
    };
    img.src = String(reader.result);
  };
  reader.readAsDataURL(f);
  e.target.value = '';
});
$('#btnLogoClear').addEventListener('click', () => {
  state.head.logo = null;
  state.head.logoSmall = null;
  scheduleSave();
  const prev = $('#logoPreview');
  prev.style.backgroundImage = '';
  prev.textContent = (state.head.name || '쇼').slice(0, 1);
  renderAll(player.t);
});

/* 폰트 세그먼트 */
$('#fontSeg').addEventListener('click', e => {
  const b = e.target.closest('button[data-font]');
  if (!b) return;
  state.style.font = b.dataset.font;
  $$('#fontSeg button').forEach(x => x.classList.toggle('on', x === b));
  $('#styleState').textContent = b.textContent;
  renderAll(player.t);
});

/* 레인지 */
function bindRange(id, outId, apply, format) {
  const el = $('#' + id), out = $('#' + outId);
  const sync = () => {
    apply(+el.value);
    out.textContent = format ? format(+el.value) : String(el.value);
    renderAll(player.t);
  };
  el.addEventListener('input', sync);
  sync();
}
bindRange('titleSize', 'outTitleSize', v => { state.style.titleSize = v; }, v => String(v));
bindRange('subSize', 'outSubSize', v => { state.style.subSize = v; }, v => String(v));
bindRange('topH', 'outTopH', v => { state.style.topH = v; }, v => String(v));
bindRange('vidH', 'outVidH', v => { state.style.vidH = v; }, v => String(v));
bindRange('zoom', 'outZoom', v => { state.style.zoom = v / 100; }, v => (v / 100).toFixed(2) + '×');
bindRange('offY', 'outOffY', v => { state.style.offY = v; }, v => String(v));
bindRange('origVol', 'outOrigVol', v => { state.audio.orig = v / 100; applyVolumes(); }, v => v + '%');
bindRange('dubVol', 'outDubVol', v => { state.audio.dub = v / 100; applyVolumes(); }, v => v + '%');

$('#btnFitVideo').addEventListener('click', () => {
  if (!state.video.ready) return toast('먼저 영상 파일을 불러와 주세요.');
  autoFit();
  toast('영상 비율에 맞춰 배치했습니다.');
});

/* ───────────────────────── 재생 컨트롤 ───────────────────────── */
$('#btnPlayPause').addEventListener('click', () => togglePlay());
$('#seek').addEventListener('input', e => {
  if (player.playing) pause();
  seekTo((+e.target.value / 1000) * compDuration());
});
document.addEventListener('keydown', e => {
  const tag = (e.target.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.target.isContentEditable) return;
  if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
});

/* ───────────────────────── 더빙 ───────────────────────── */
const dubScript = $('#dubScript');
const dubVoice = $('#dubVoice');
let preferredVoice = ''; // 자동 복원한 목소리 (음성 목록이 늦게 준비되면 다시 맞춤)

function loadVoices() {
  if (!('speechSynthesis' in window)) {
    dubVoice.innerHTML = '<option>브라우저 음성 없음</option>';
    return;
  }
  const all = speechSynthesis.getVoices();
  const ko = all.filter(v => (v.lang || '').toLowerCase().startsWith('ko'));
  const list = ko.length ? ko : all;
  const prev = dubVoice.value;
  dubVoice.innerHTML = '';
  list.forEach(v => {
    const o = document.createElement('option');
    o.value = v.name;
    o.textContent = `${v.name} (${v.lang})`;
    dubVoice.appendChild(o);
  });
  if (!list.length) {
    const o = document.createElement('option');
    o.textContent = '사용 가능한 음성 없음';
    dubVoice.appendChild(o);
  }
  if (prev) dubVoice.value = prev;
  if (preferredVoice) {
    const hit = Array.from(dubVoice.options).some(o => o.value === preferredVoice);
    if (hit) dubVoice.value = preferredVoice;
  }
  // 음성 목록이 바뀌며 선택값이 사라지면 빈칸으로 보이므로 첫 음성을 골라 둔다
  if (!dubVoice.value && dubVoice.options.length) dubVoice.selectedIndex = 0;
}
loadVoices();
if ('speechSynthesis' in window) speechSynthesis.onvoiceschanged = loadVoices;

$('#btnTtsPreview').addEventListener('click', () => {
  const text = dubScript.value.trim();
  if (!text) return toast('대본을 입력해 주세요.');
  if (!('speechSynthesis' in window)) return toast('이 브라우저는 음성 합성을 지원하지 않습니다.');
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = 'ko-KR';
  u.rate = 1.0;
  u.pitch = 1.0;
  const v = speechSynthesis.getVoices().find(x => x.name === dubVoice.value);
  if (v) u.voice = v;
  speechSynthesis.speak(u);
});
$('#btnTtsStop').addEventListener('click', () => speechSynthesis.cancel());

$('#btnDubPick').addEventListener('click', () => $('#dubFile').click());
$('#dubFile').addEventListener('change', e => {
  const f = e.target.files[0];
  if (!f) return;
  setDubAudio(URL.createObjectURL(f), f.name);
  e.target.value = '';
});
function setDubAudio(url, name) {
  state.audio.dubName = name;
  state.audio.dubFile = url;
  dubEl.src = url;
  dubEl.load();
  $('#dubInfo').hidden = false;
  $('#dubName').textContent = name;
  $('#dubState').textContent = '있음';
  initAudio();
}
$('#btnDubClear').addEventListener('click', () => {
  state.audio.dubName = '';
  state.audio.dubFile = null;
  dubEl.pause();
  dubEl.removeAttribute('src');
  dubEl.load();
  $('#dubInfo').hidden = true;
  $('#dubState').textContent = '없음';
});

/* ───────────────────────── 서버 연동 ───────────────────────── */
const serverBaseInput = $('#serverBase');
serverBaseInput.value = defaultServerBase();

function defaultServerBase() {
  if (location.protocol === 'file:') return 'http://127.0.0.1:8000';
  if (location.hostname === 'localhost' || location.hostname === '127.0.0.1') {
    return `${location.protocol}//${location.hostname}:8000`;
  }
  return 'http://127.0.0.1:8000';
}

function api(path) {
  return state.server.base.replace(/\/+$/, '') + path;
}

async function checkServer(silent) {
  const base = serverBaseInput.value.trim();
  if (base) state.server.base = base;
  $('#serverText').textContent = '확인 중…';
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 3000);
    const r = await fetch(api('/api/health'), { signal: ctrl.signal });
    clearTimeout(timer);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    state.server.ok = true;
    state.server.caps = j;
    $('#serverBadge').classList.add('ok');
    $('#serverText').textContent = '서버 연결됨';
    $('#serverNotice').hidden = true;
    const box = $('#serverConnected');
    box.hidden = false;
    $('#serverInfo').textContent =
      `로컬 서버 연결됨 · ffmpeg ${j.ffmpeg ? 'O' : 'X'} · yt-dlp ${j.ytdlp ? 'O' : 'X'} · edge-tts ${j.edge_tts ? 'O' : 'X'}`;
    $('#btnServerTts').disabled = !j.edge_tts;
    $('#btnServerRec').hidden = false;
    $('#btnServerRender').hidden = false;
    if (!silent) toast('로컬 서버에 연결되었습니다.');
    refreshAutoPath();
    return true;
  } catch (e) {
    state.server.ok = false;
    $('#serverBadge').classList.remove('ok');
    $('#serverText').textContent = '서버 미연결';
    $('#serverNotice').hidden = false;
    $('#serverConnected').hidden = true;
    $('#btnServerTts').disabled = true;
    $('#btnServerRec').hidden = true;
    $('#btnServerRender').hidden = true;
    if (!silent) toast('서버에 연결하지 못했습니다. server.py가 실행 중인지 확인해 주세요.');
    refreshAutoPath();
    return false;
  }
}

$('#btnServerCheck').addEventListener('click', () => checkServer(false));
$('#copyServerCmd').addEventListener('click', async () => {
  const text = $('#cmdSample').textContent;
  try { await navigator.clipboard.writeText(text); toast('명령어를 복사했습니다.'); }
  catch (e) { toast('복사하지 못했습니다. 직접 선택해 주세요.'); }
});

$('#btnFetchUrl').addEventListener('click', async () => {
  const url = $('#urlInput').value.trim();
  if (!url) return toast('링크를 입력해 주세요.');
  if (!state.server.ok && !(await checkServer(true))) {
    return toast('로컬 서버가 필요합니다. server.py를 실행한 뒤 연결 확인을 눌러 주세요.');
  }
  const btn = $('#btnFetchUrl');
  btn.disabled = true;
  btn.textContent = '가져오는 중…';
  try {
    const r = await fetch(api('/api/download'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
    });
    const j = await r.json();
    if (!r.ok || !j.ok) throw new Error(j.detail || j.error || '다운로드 실패');
    state.video.serverId = j.id;
    const src = j.video_url.startsWith('http') ? j.video_url : api(j.video_url);
    videoEl.src = src;
    videoEl.load();
    state.video.name = j.title || 'downloaded.mp4';
    state.video.size = j.size || 0;
    $('#srcMeta').hidden = false;
    $('#srcName').textContent = state.video.name;
    $('#srcSpec').textContent = '서버에서 내려받는 중…';
    $('#srcState').textContent = '서버 영상';
    state.clips = [];
    state.subs = [];
    toast('서버에서 영상을 가져왔습니다.');
    // 서버가 파형 분석까지 제공하면 바로 사용
    if (j.duration) state.video.duration = j.duration;
  } catch (e) {
    toast('가져오지 못했습니다: ' + (e.message || '알 수 없는 오류'));
  } finally {
    btn.disabled = false;
    btn.textContent = '가져오기';
  }
});

$('#btnServerTts').addEventListener('click', async () => {
  const text = dubScript.value.trim();
  if (!text) return toast('대본을 입력해 주세요.');
  if (!state.server.ok) return toast('먼저 로컬 서버에 연결해 주세요.');
  const btn = $('#btnServerTts');
  btn.disabled = true;
  btn.textContent = '생성 중…';
  try {
    const r = await fetch(api('/api/tts'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, voice: dubVoice.value.split(' ')[0] || 'ko-KR-SunHiNeural' }),
    });
    if (!r.ok) throw new Error('TTS 실패');
    const blob = await r.blob();
    setDubAudio(URL.createObjectURL(blob), 'server-tts.mp3');
    toast('서버 TTS 오디오를 넣었습니다.');
  } catch (e) {
    toast('서버 TTS에 실패했습니다.');
  } finally {
    btn.disabled = false;
    btn.textContent = '서버 TTS';
  }
});

/* ───────────────────────── 내보내기 ───────────────────────── */
$('#btnServerRec').addEventListener('click', async () => {
  if (!state.server.ok) return toast('먼저 로컬 서버에 연결해 주세요.');
  if (!state.video.ready) return toast('먼저 영상을 불러와 주세요.');
  const btn = $('#btnServerRec');
  btn.disabled = true;
  btn.textContent = '분석 중…';
  try {
    const fd = new FormData();
    if (state.video.file) fd.append('file', state.video.file);
    else fd.append('id', state.video.serverId || '');
    const r = await fetch(api('/api/analyze'), { method: 'POST', body: fd });
    const j = await r.json();
    if (!r.ok || !j.ok) throw new Error(j.detail || 'analyze failed');
    state.clips = (j.segments || []).slice(0, 4).map(s => ({ id: uid(), start: +num(s.start).toFixed(1), end: +num(s.end).toFixed(1) }));
    clipsChange();
    if (!state.subs.length) buildSubsFromClips();
    toast(`${state.clips.length}개 구간을 서버에서 추천했습니다.`);
  } catch (e) {
    toast('서버 분석 실패: ' + (e.message || ''));
  } finally {
    btn.disabled = false;
    btn.textContent = '서버 분석';
  }
});

const MIME_CANDIDATES = [
  'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
  'video/mp4;codecs=avc1,mp4a',
  'video/mp4',
  'video/webm;codecs=vp9,opus',
  'video/webm;codecs=vp8,opus',
  'video/webm',
];

function supportsMime(m) {
  try { return !!(window.MediaRecorder && MediaRecorder.isTypeSupported(m)); } catch (e) { return false; }
}

function pickMime() {
  for (const m of MIME_CANDIDATES) if (supportsMime(m)) return m;
  return 'video/webm';
}

function wait(ms) { return new Promise(r => setTimeout(r, ms)); }

function setExportUI(running) {
  state.export.running = running;
  $('#btnExport').disabled = running;
  $('#btnExportTop').disabled = running;
  $('#expActions').hidden = !running;
  $('#previewWrap').classList.toggle('rendering', running);
  $('#previewTag').textContent = running ? '렌더링 중' : '미리보기';
  $('#expState').textContent = running ? '진행 중' : '대기';
}

async function startExport(opts = {}) {
  if (state.export.running) return;
  if (!state.video.ready) return toast('먼저 영상 파일을 불러와 주세요.');
  if (!window.MediaRecorder) return toast('이 브라우저는 영상 녹화(MediaRecorder)를 지원하지 않습니다.');
  const total = compDuration();
  if (total < 0.5) return toast('내보낼 구간이 너무 짧습니다.');

  state.export.cancel = false;
  exportCanvas = document.createElement('canvas');
  exportCanvas.width = W;
  exportCanvas.height = H;
  exportCtx = exportCanvas.getContext('2d');
  drawFrame(exportCtx, 1, 0);

  setExportUI(true);
  $('#resultBox').hidden = true;
  $('#expFill').style.width = '0%';
  $('#expPct').textContent = '0%';
  $('#expStatus').textContent = `렌더링 준비 중… (총 ${tc(total)})`;

  initAudio();
  if (actx && actx.state === 'suspended') await actx.resume();

  const mime = opts.forceMime || pickMime();

  let rec = null, chunks = [], healthTimer = 0, earlyFail = false;
  try {
    const vStream = exportCanvas.captureStream(30);
    const tracks = [...vStream.getVideoTracks()];
    if (recDest) tracks.push(...recDest.stream.getAudioTracks());
    const mix = new MediaStream(tracks);
    rec = new MediaRecorder(mix, {
      mimeType: mime,
      videoBitsPerSecond: 9_000_000,
      audioBitsPerSecond: 192_000,
    });
    rec.ondataavailable = e => { if (e.data && e.data.size) chunks.push(e.data); };
    rec.start(200);
    // 첫 시도(주로 MP4)에서 인코더가 조용히 실패하면 2.5초 안에 데이터가 거의 쌓이지 않는다
    // → 전체를 다 렌더하지 않고 바로 형식 전환 (WebM 재시도에는 검사를 걸지 않는다)
    if (!opts.retry) {
      healthTimer = setTimeout(() => {
        const bytes = chunks.reduce((a, b) => a + (b.size || 0), 0);
        if (rec.state === 'recording' && bytes < 50000) {
          earlyFail = true;
          player.playing = false;
          player.runToken++;
          try { videoEl.pause(); } catch (err) { /* noop */ }
        }
      }, 2500);
    }
  } catch (e) {
    console.error(e);
    setExportUI(false);
    exportCtx = null;
    exportCanvas = null;
    return toast('녹화를 시작하지 못했습니다. 다른 브라우저(Chrome)에서 시도해 주세요.');
  }

  const finished = new Promise(res => { rec.onstop = res; });
  player.playing = true;
  const token = ++player.runToken;
  updatePlayIcon();
  await wait(120);

  const t0 = performance.now();
  try {
    // 재생이 멈춰도 렌더가 영원히 걸리지 않도록 감시 타이머를 함께 건다
    await Promise.race([runFrom(0, token), wait(total * 1000 + 20000)]);
  } catch (e) {
    console.warn(e);
  }
  clearTimeout(healthTimer);
  videoEl.pause();
  if (state.audio.dubName) dubEl.pause();
  await wait(450);

  try { if (rec.state !== 'inactive') rec.stop(); } catch (e) { /* noop */ }
  await finished;

  player.playing = false;
  updatePlayIcon();
  setExportUI(false);
  exportCtx = null;
  exportCanvas = null;

  if (state.export.cancel && !earlyFail) {
    $('#expStatus').textContent = '렌더링을 중단했습니다.';
    renderAll(player.t);
    return;
  }

  const type = mime.split(';')[0];
  const ext = type.includes('mp4') ? 'mp4' : 'webm';
  const blob = new Blob(chunks, { type });
  window.__shortsMaker.lastExport = {
    mime, chunkCount: chunks.length, bytes: blob.size, earlyFail, retry: !!opts.retry,
  };
  if (!blob.size || earlyFail) {
    if (!opts.retry && !String(mime).includes('webm')) {
      toast('MP4 인코더가 동작하지 않아 WebM으로 다시 시도합니다.');
      return startExport({ forceMime: 'video/webm;codecs=vp8,opus', retry: true });
    }
    $('#expStatus').textContent = '결과 파일이 비었습니다. Chrome 최신 버전에서 다시 시도해 주세요.';
    $('#expState').textContent = '실패';
    return;
  }
  const elapsed = ((performance.now() - t0) / 1000).toFixed(1);
  const name = `shorts_${new Date().toISOString().slice(0, 16).replace(/[:T-]/g, '')}.${ext}`;
  const url = URL.createObjectURL(blob);

  $('#resultBox').hidden = false;
  $('#resultVideo').src = url;
  $('#resultName').textContent = name;
  $('#resultSize').textContent = `${(blob.size / 1048576).toFixed(1)}MB · ${tc(total)} · ${elapsed}초 소요`;
  const dl = $('#resultDownload');
  dl.href = url;
  dl.download = name;
  $('#expFill').style.width = '100%';
  $('#expPct').textContent = '100%';
  $('#expStatus').textContent = `완료 · ${ext.toUpperCase()} 파일이 저장되었습니다.`;
  $('#expState').textContent = '완료';

  // 자동 저장
  try { dl.click(); } catch (e) { /* noop */ }
  toast('쇼츠 영상이 완성됐습니다.');
}

$('#btnExport').addEventListener('click', startExport);
$('#btnExportTop').addEventListener('click', startExport);
$('#btnCancelExport').addEventListener('click', () => {
  state.export.cancel = true;
  player.playing = false;
  player.runToken++;
  videoEl.pause();
});

/* 서버 렌더 */
$('#btnServerRender').addEventListener('click', async () => {
  if (!state.server.ok) return toast('먼저 로컬 서버에 연결해 주세요.');
  if (!state.video.ready) return toast('먼저 영상을 불러와 주세요.');
  const btn = $('#btnServerRender');
  btn.disabled = true;
  btn.textContent = '서버 렌더 중…';
  try {
    const fd = new FormData();
    fd.append('project', JSON.stringify(exportProject()));
    if (state.video.file) fd.append('file', state.video.file);
    else fd.append('id', state.video.serverId || '');
    const r = await fetch(api('/api/render'), { method: 'POST', body: fd });
    const j = await r.json();
    if (!r.ok || !j.ok) throw new Error(j.detail || 'render failed');
    const link = document.createElement('a');
    link.href = api(j.output_url);
    link.download = '';
    document.body.appendChild(link);
    link.click();
    link.remove();
    toast('서버에서 MP4 렌더를 완료했습니다.');
  } catch (e) {
    toast('서버 렌더 실패: ' + (e.message || ''));
  } finally {
    btn.disabled = false;
    btn.textContent = '서버에서 MP4 렌더';
  }
});

function exportProject() {
  return {
    clips: segments().map(s => ({ start: s.start, end: s.end })),
    title: state.head.title,
    title_show: state.head.titleShow,
    channel: state.head.name,
    handle: state.head.handle,
    channel_show: state.head.show,
    logo_dataurl: state.head.logo ? state.head.logo.src : null,
    source_text: state.source.text,
    source_show: state.source.show,
    subtitles: state.subs.map(s => ({ start: num(s.start), end: num(s.end), text: s.text })),
    style: { ...state.style },
    audio: { orig: state.audio.orig, dub: state.audio.dub },
  };
}

/* ───────────────────────── AI 자동 생성 (한국어 제목·자막·나레이션) ───────────────────────── */
/* 경로 A: OpenAI API 키 — 프레임 사진으로 대본 + TTS(mp3)
   경로 B: 로컬 서버(server.py) — 무료 분석 + edge-tts mp3
   경로 C: 키·서버 없이 템플릿 대본 + speechSynthesis 미리듣기(파일에 안 들어감) */
const OPENAI_KEY_STORE = 'shorts-maker.openai.key.v1';
const TONES = {
  funny: { label: '유쾌한 썰·드립톤', voice: 'nova', rate: 1.03, pitch: 1.10 },
  shock: { label: '충격·반전 후킹톤', voice: 'onyx', rate: 1.08, pitch: 1.16 },
  story: { label: '다큐·감동 스토리톤', voice: 'shimmer', rate: 0.96, pitch: 1.0 },
};
const LOCAL_BANKS = {
  funny: {
    titles: ['이거 보고\n안 웃기면 반칙', '보자마자\n빵 터진 장면', '웃기려고 만든 건\n아닐 텐데', '이건 봐도 봐도\n웃기다'],
    subs: ['첫 장면부터\n뭔가 수상하다', '표정이\n다 말해 준다', '이건\n두 번 봐야 함', '결말은\n보고 나서 웃자', '웃음 참기\n실패 구간'],
    narr: [
      '자, 지금부터 집중해 보세요. 첫 장면부터 뭔가 이상합니다. 표정 하나하나가 다 웃음 포인트인데요, 마지막 장면은 꼭 보고 가셔야 합니다.',
      '이거 웃으려고 만든 영상이 아닐 텐데요. 보면 볼수록 이상합니다. 잠깐만 시간 내서 끝까지 봐 주세요. 마지막이 진짜입니다.',
      '오늘 웃음 하나 가져가세요. 처음엔 평범해 보이는데, 조금만 지나면 표정이 바뀝니다. 이 장면은 저장해 두고 다시 보셔도 됩니다.',
    ],
  },
  shock: {
    titles: ['아무도 몰랐던\n한 장면', '이게 진짜라고?\n반전 주의', '마지막 3초가\n전부다', '알고 보면\n소름 돋는 장면'],
    subs: ['초반엔\n평범해 보인다', '그런데\n뭔가 다르다', '여기서\n한 번 멈춰라', '마지막 3초\n집중', '알고 보면\n더 무섭다'],
    narr: [
      '처음엔 평범한 장면입니다. 그런데 자세히 보면 뭔가 이상하죠. 마지막 3초에 반전이 기다리고 있습니다. 끝까지 보세요.',
      '이 장면, 그냥 넘기면 후회합니다. 두 번째로 보면 완전히 다르게 보입니다. 특히 마지막 부분을 놓치지 마세요.',
      '보는 순간 이해가 안 되실 수도 있습니다. 하지만 한 번 더 보면 소름이 돋습니다. 지금부터 천천히 보여드립니다.',
    ],
  },
  story: {
    titles: ['매일 같은 자리\n매일 같은 손길', '그 사람의\n하루', '조용히 쌓인\n시간', '말 없이\n이어온 일'],
    subs: ['같은 자리\n같은 시간', '손끝에 남은\n시간', '그리고\n다음 날', '말보다\n먼저 보인다', '오늘도\n그 자리'],
    narr: [
      '매일 같은 자리, 매일 같은 손길. 시간이 쌓여 만들어진 장면들입니다. 오늘도 그 사람은 조용히 자기 자리를 지킵니다.',
      '큰일이 아닙니다. 하지만 매일 하기는 어려운 일입니다. 그 하루가 모여 지금의 모습이 됩니다. 천천히 보세요.',
      '말은 없습니다. 그런데 화면이 다 이야기합니다. 같은 시간, 같은 자리에서 이어진 기록을 보여드립니다.',
    ],
  },
};

let openaiKey = '';
let autoBusy = false;
let lastNarration = '';

function setAutoStatus(msg, kind) {
  const el = $('#autoStatus');
  if (!el) return;
  el.textContent = msg;
  el.className = 'auto-status' + (kind ? ' ' + kind : '');
}

function refreshAutoPath() {
  const el = $('#autoPath');
  if (!el) return;
  if (openaiKey) {
    el.textContent = 'A · OpenAI API 키 연결됨 — 프레임을 AI가 보고 대본을 쓰고, 나레이션 MP3까지 영상에 들어갑니다.';
  } else if (state.server.ok) {
    el.textContent = 'B · 로컬 서버 연결됨 — 무료 분석으로 대본을 쓰고, edge-tts 한국어 나레이션이 영상에 들어갑니다.';
  } else {
    el.textContent = 'C · 키·서버 없음 — 대본과 미리듣기는 바로 됩니다. 파일에 목소리까지 넣으려면 위 OpenAI 키 또는 PC에서 server.py를 켜세요.';
  }
}

function setAutoTone(tone) {
  const next = TONES[tone] ? tone : 'funny';
  state.auto.tone = next;
  $$('#autoTone .tone-btn').forEach(b => b.classList.toggle('on', b.dataset.tone === next));
  refreshAutoPath();
}

function loadOpenaiKey() {
  try { openaiKey = localStorage.getItem(OPENAI_KEY_STORE) || ''; } catch (e) { openaiKey = ''; }
  const inp = $('#openaiKey');
  if (inp) inp.value = openaiKey;
  const st = $('#keyState');
  if (st) {
    st.textContent = openaiKey
      ? '키 저장됨 · 이 브라우저에만 보관됩니다. (자동 저장 대상 아님)'
      : '저장된 키 없음 · 키를 넣으면 영상 프레임을 AI가 보고 대본을 씁니다. 키는 이 브라우저에만 저장됩니다.';
  }
  refreshAutoPath();
}

/* 프레임 4~6장을 캔버스로 뽑는다 — File 은 저장할 수 없어도 화면은 읽을 수 있다 */
async function captureKeyframes(n = 5) {
  const dur = state.video.duration || 0;
  if (!state.video.ready || !dur) return [];
  const back = videoEl.currentTime || 0;
  const frames = [];
  for (let i = 0; i < n; i++) {
    await seekVideo(dur * ((i + 0.5) / n));
    try {
      const vw = videoEl.videoWidth || 16;
      const vh = videoEl.videoHeight || 9;
      const w = 480;
      const h = Math.max(1, Math.round((w * vh) / vw));
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      c.getContext('2d').drawImage(videoEl, 0, 0, w, h);
      frames.push(c.toDataURL('image/jpeg', 0.6));
    } catch (e) { /* 프레임 준비 전 */ }
  }
  try { await seekVideo(Math.max(0.05, back)); } catch (e) { /* noop */ }
  renderAll(player.t);
  return frames;
}

function speakNarration(text) {
  if (!text || !('speechSynthesis' in window)) return false;
  try {
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'ko-KR';
    const t = TONES[state.auto.tone] || TONES.funny;
    u.rate = t.rate;
    u.pitch = t.pitch;
    const ko = speechSynthesis.getVoices().find(v => (v.lang || '').toLowerCase().startsWith('ko'));
    if (ko) u.voice = ko;
    speechSynthesis.speak(u);
    return true;
  } catch (e) {
    return false;
  }
}

/* 진짜 mp3 를 타임라인(더빙)에 장착 — 쇼츠 영상 만들기에서 녹음·합성된다 */
function attachNarrationAudio(blob, name) {
  if (!blob || !blob.size) return false;
  const url = URL.createObjectURL(blob);
  setDubAudio(url, name || '자동 나레이션.mp3');
  state.audio.dub = 1;
  $('#dubVol').value = '100';
  $('#outDubVol').textContent = '100%';
  if (state.audio.orig > 0.4) {
    state.audio.orig = 0.35;
    $('#origVol').value = '35';
    $('#outOrigVol').textContent = '35%';
  }
  applyVolumes();
  scheduleSave();
  return true;
}

async function openaiScript(frames) {
  const dur = +(state.video.duration || 0).toFixed(1);
  const tone = (TONES[state.auto.tone] || TONES.funny).label;
  const instruction = [
    `영상 길이: ${dur}초. 말투: ${tone}.`, 
    '반드시 JSON 객체 하나만 출력한다.',
    'clips: 재미있는 구간 2~3개. 각 5~12초, start/end 는 초 단위 숫자, 서로 겹치지 않는다.',
    'title: 상단 후킹 제목. 정확히 2줄, 줄바꿈은 \\n, 각 줄 12자 이내, 이모지 없음.',
    'subtitles: clips 와 같은 개수. 각 항목은 2줄 이하 26자 이내의 재미있는 한국어 문장.',
    'narration: 구어체 한국어 나레이션. 2~4문장 220자 이내, 실제 사람이 말하듯이.',
    '형식: {"clips":[{"start":0,"end":8}],"title":"1줄\\n2줄","subtitles":[{"text":"..."}],"narration":"..."}',
  ].join('\n');
  const body = {
    model: 'gpt-4o-mini',
    temperature: 0.9,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: '너는 한국 유튜브 쇼츠 편집자다. 첨부한 프레임 사진들(시간 순서)을 보고 한국어 쇼츠 대본을 만든다. 설명 없이 JSON 만 출력한다.' },
      { role: 'user', content: [{ type: 'text', text: instruction }, ...frames.map(f => ({ type: 'image_url', image_url: { url: f, detail: 'low' } }))] },
    ],
  };
  const r = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + openaiKey },
    body: JSON.stringify(body),
  });
  if (!r.ok) {
    let msg = 'HTTP ' + r.status;
    try { const j = await r.json(); msg = (j.error && j.error.message) || msg; } catch (e) { /* noop */ }
    throw new Error(msg);
  }
  const j = await r.json();
  const raw = ((j.choices || [])[0] || {}).message ? j.choices[0].message.content : '';
  const text = String(raw || '').replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const data = JSON.parse(text || '{}');
  return {
    source: 'openai',
    clips: Array.isArray(data.clips) ? data.clips : [],
    title: data.title || '',
    subtitles: Array.isArray(data.subtitles) ? data.subtitles : [],
    narration: data.narration || '',
  };
}

async function openaiSpeech(text) {
  const t = TONES[state.auto.tone] || TONES.funny;
  const r = await fetch('https://api.openai.com/v1/audio/speech', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + openaiKey },
    body: JSON.stringify({ model: 'tts-1', voice: t.voice, input: text.slice(0, 3800), response_format: 'mp3', speed: t.rate }),
  });
  if (!r.ok) {
    let msg = 'HTTP ' + r.status;
    try { const j = await r.json(); msg = (j.error && j.error.message) || msg; } catch (e) { /* noop */ }
    throw new Error(msg);
  }
  return r.blob();
}

async function serverScript(frames) {
  const payload = {
    tone: state.auto.tone,
    duration: +(state.video.duration || 0).toFixed(2),
    peak_win: state.video.peakWin || 0.2,
    peaks: (state.video.peaks || []).map(v => +(+v).toFixed(3)),
    frames: frames.slice(0, 4),
    clip_count: 3,
  };
  const r = await fetch(api('/api/auto-script'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const j = await r.json();
  if (!j.ok) throw new Error(j.detail || 'script failed');
  return {
    source: 'server',
    clips: j.clips || [],
    title: j.title || '',
    subtitles: j.subtitles || [],
    narration: j.narration || '',
  };
}

async function serverSpeech(text) {
  const r = await fetch(api('/api/tts'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, tone: state.auto.tone }),
  });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.blob();
}

function localWindows(n = 3) {
  const dur = state.video.duration || 0;
  const peaks = state.video.peaks;
  const win = state.video.peakWin || 0.2;
  const span = 8;
  if (!peaks || !peaks.length) {
    const k = Math.max(1, Math.min(n, Math.floor(dur / 6) || 1));
    const seg = dur / k;
    return Array.from({ length: k }, (_, i) => ({ start: +(seg * i).toFixed(1), end: +(seg * (i + 1)).toFixed(1) }));
  }
  const per = Math.max(1, Math.round(span / win));
  const scores = [];
  for (let i = 0; i + per <= peaks.length; i += Math.max(1, Math.round(per / 2))) {
    let s = 0;
    for (let j = i; j < i + per; j++) s += peaks[j];
    scores.push({ i, s: s / per });
  }
  scores.sort((a, b) => b.s - a.s);
  const picked = [];
  for (const { i } of scores) {
    const start = +(i * win).toFixed(1);
    const end = +Math.min(dur, start + span).toFixed(1);
    if (end - start < 2) continue;
    if (picked.some(p => Math.min(p.end, end) - Math.max(p.start, start) > 1)) continue;
    picked.push({ start, end });
    if (picked.length >= n) break;
  }
  picked.sort((a, b) => a.start - b.start);
  return picked.length ? picked : [{ start: 0, end: +Math.min(dur, span).toFixed(1) }];
}

function localScript() {
  const dur = state.video.duration || 0;
  const clips = localWindows(3);
  const bank = LOCAL_BANKS[state.auto.tone] || LOCAL_BANKS.funny;
  const seed = Math.round(dur * 10) + clips.length * 7;
  return {
    source: 'template',
    clips,
    title: bank.titles[seed % bank.titles.length],
    subtitles: clips.map((_, i) => ({ text: bank.subs[(seed + i) % bank.subs.length] })),
    narration: bank.narr[seed % bank.narr.length],
  };
}

function applyAutoContent(res) {
  const dur = state.video.duration || 0;
  const clips = (res.clips || [])
    .map(c => ({ id: uid(), start: clamp(num(c.start), 0, dur || 9999), end: clamp(num(c.end), 0, dur || 9999) }))
    .filter(c => c.end - c.start > 0.5)
    .sort((a, b) => a.start - b.start);
  if (clips.length) state.clips = clips;

  if (res.title) {
    state.head.title = String(res.title).replace(/\\n/g, '\n').slice(0, 160);
    $('#titleInput').value = state.head.title;
  }

  const texts = (res.subtitles || [])
    .map(s => String((s && s.text) || s || '').replace(/\\n/g, '\n').trim())
    .filter(Boolean);
  const segs = segments();
  let acc = 0;
  const comps = segs.map(s => { const d = Math.max(0, s.end - s.start); const o = { start: acc, end: acc + d }; acc += d; return o; });
  if (texts.length) {
    if (comps.length === texts.length) {
      state.subs = texts.map((text, i) => {
        const s = comps[i];
        return { id: uid(), start: +s.start.toFixed(1), end: +Math.max(s.start + 0.6, s.end - 0.1).toFixed(1), text };
      });
    } else {
      const total = Math.max(0.8, comps.length ? comps[comps.length - 1].end : dur || 8);
      const each = total / texts.length;
      state.subs = texts.map((text, i) => ({
        id: uid(),
        start: +(each * i).toFixed(1),
        end: +(Math.max(each * i + 0.6, each * (i + 1) - 0.1)).toFixed(1),
        text,
      }));
    }
  }

  if (res.narration) {
    lastNarration = String(res.narration).trim();
    dubScript.value = lastNarration;
  }

  clipsChange();
  updateSummary();
  renderAll(player.t);
  scheduleSave();
  return { clips: state.clips.length, subs: state.subs.length };
}

async function runAutoGenerate() {
  if (autoBusy) return;
  if (!state.video.ready) return toast('먼저 영상 파일을 올려 주세요.');
  const btn = $('#btnAutoGenerate');
  autoBusy = true;
  btn.disabled = true;
  const toneLabel = (TONES[state.auto.tone] || TONES.funny).label;

  try {
    // C: 키도 서버도 없으면 템플릿 대본 + 바로 미리듣기 (사용자 클릭 안에서 동기 실행해야 재생이 허용됨)
    if (!openaiKey && !state.server.ok) {
      const res = localScript();
      const info = applyAutoContent(res);
      const spoke = speakNarration(res.narration);
      setAutoStatus(
        `템플릿(${toneLabel})으로 제목·자막 ${info.subs}개·나레이션 대본을 채웠습니다` + (spoke ? ' · 한국어 미리듣기 재생 중' : '') +
        ' — 파일에 목소리까지 넣으려면 OpenAI 키 또는 로컬 서버를 연결하세요.',
        'ok',
      );
      toast('자동 대본을 채웠습니다. 나레이션 미리듣기를 확인하세요.');
      return;
    }

    setAutoStatus('영상에서 장면을 뽑는 중…', 'busy');
    let frames = [];
    try { frames = await captureKeyframes(5); } catch (e) { frames = []; }
    if (!state.video.peaks && state.video.file) {
      try { await analyzeWaveform(state.video.file); } catch (e) { /* noop */ }
    }

    let res = null;
    if (openaiKey) {
      setAutoStatus(`AI가 프레임 ${frames.length}장을 보고 ${toneLabel} 대본을 쓰는 중…`, 'busy');
      try {
        res = await openaiScript(frames);
      } catch (e) {
        setAutoStatus('OpenAI 호출 실패: ' + e.message + ' — 다음 경로로 만듭니다.', 'err');
      }
    }
    if (!res && state.server.ok) {
      setAutoStatus('로컬 서버가 장면·소리를 분석해 대본을 쓰는 중…', 'busy');
      try {
        res = await serverScript(frames);
      } catch (e) {
        setAutoStatus('서버 생성 실패: ' + e.message + ' — 템플릿으로 만듭니다.', 'err');
      }
    }
    if (!res) res = localScript();

    const info = applyAutoContent(res);

    let voiceNote = '';
    if (res.narration) {
      setAutoStatus('나레이션 목소리를 합성하는 중…', 'busy');
      try {
        const blob = res.source === 'openai' ? await openaiSpeech(res.narration) : res.source === 'server' ? await serverSpeech(res.narration) : null;
        if (blob && attachNarrationAudio(blob, res.source === 'openai' ? '나레이션(OpenAI TTS).mp3' : '나레이션(edge-tts).mp3')) {
          voiceNote = '나레이션 mp3 장착 완료 — 쇼츠 영상 만들기에 그대로 들어갑니다';
        }
      } catch (e) {
        voiceNote = '목소리 합성 실패(' + (e.message || '') + ') — 미리듣기로 확인하세요';
        speakNarration(res.narration);
      }
    }
    const srcLabel = res.source === 'openai' ? 'OpenAI AI' : res.source === 'server' ? '로컬 서버' : '템플릿';
    const fellBack = openaiKey && res.source !== 'openai' ? ` (OpenAI 키 호출 실패 → ${srcLabel} 대체)` : '';
    const lines = [`✨ ${srcLabel}(${toneLabel}) · 제목·자막 ${info.subs}개·대본 생성${fellBack}`];
    if (voiceNote) lines.push(voiceNote);
    else lines.push('목소리는 미리듣기만 됩니다 — 파일에 넣으려면 위 OpenAI 키 또는 무료 로컬 서버를 연결하세요');
    setAutoStatus(lines.join(' · '), voiceNote && !voiceNote.includes('실패') ? 'ok' : '');
    toast('자동 생성 완료 — 미리보기를 확인하세요.');
  } catch (e) {
    setAutoStatus('자동 생성 실패: ' + (e.message || '알 수 없는 오류'), 'err');
  } finally {
    autoBusy = false;
    btn.disabled = false;
  }
}

/* 자동 생성 UI 연결 */
$('#autoTone').addEventListener('click', e => {
  const b = e.target.closest('.tone-btn');
  if (!b) return;
  setAutoTone(b.dataset.tone);
  scheduleSave();
});
$('#btnAutoGenerate').addEventListener('click', runAutoGenerate);
$('#btnSaveKey').addEventListener('click', () => {
  const v = ($('#openaiKey').value || '').trim();
  if (!v) return toast('API 키를 입력해 주세요.');
  openaiKey = v;
  try { localStorage.setItem(OPENAI_KEY_STORE, v); } catch (e) { toast('키를 저장하지 못했습니다.'); }
  loadOpenaiKey();
  setAutoStatus('OpenAI API 키를 저장했습니다. 이제 자동 생성이 프레임을 AI에 보냅니다.', 'ok');
});
$('#btnClearKey').addEventListener('click', () => {
  openaiKey = '';
  try { localStorage.removeItem(OPENAI_KEY_STORE); } catch (e) { /* noop */ }
  loadOpenaiKey();
  setAutoStatus('저장된 키를 지웠습니다.', '');
});

/* ───────────────────────── 작업 내용 자동 저장 ───────────────────────── */
/* 입력·편집 상태를 localStorage 에 자동 저장(debounce)하고, 새로고침·재방문 시 복원합니다.
   브라우저 보안상 File 객체(올린 영상·오디오 원본)는 저장할 수 없어 텍스트·구간 정보만 되살리고,
   같은 영상 파일을 다시 고르면 구간·자막을 그대로 이어서 씁니다. */
const STORE_KEY = 'shorts-maker.work.v1';
const SAVE_DELAY = 600;
let saveTimer = 0;
let saveMuted = false;
let dirty = false;            // 마지막 저장 이후 바뀐 내용이 있는지 (바뀐 게 없으면 저장하지 않음)
let storageWarned = false;
let restoredSnap = null;       // 복원한 작업 스냅숏(같은 영상 재선택 판별용)
let keepRestoredOnLoad = false;
let savedVideoMeta = null;     // 이번 세션에 영상이 없어도 기억해 두는 직전 영상 정보

function compactDataUrl(img, max = 256) {
  try {
    const w = img.naturalWidth || img.width || 0;
    const h = img.naturalHeight || img.height || 0;
    if (!w || !h) return img.src || null;
    const scale = Math.min(1, max / Math.max(w, h));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * scale));
    c.height = Math.max(1, Math.round(h * scale));
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    return c.toDataURL('image/png');
  } catch (e) {
    return img.src || null;
  }
}

function snapshotWork() {
  return {
    v: 1,
    savedAt: Date.now(),
    head: {
      name: state.head.name,
      handle: state.head.handle,
      show: !!state.head.show,
      title: state.head.title,
      titleShow: !!state.head.titleShow,
      logo: state.head.logoSmall || null,
    },
    source: { text: state.source.text, show: !!state.source.show },
    style: { ...state.style },
    clips: state.clips.map(c => ({ start: num(c.start), end: num(c.end) })),
    subs: state.subs.map(s => ({ start: num(s.start), end: num(s.end), text: String(s.text || '') })),
    audio: {
      orig: state.audio.orig,
      dub: state.audio.dub,
      script: dubScript ? dubScript.value : '',
      voice: (dubVoice && dubVoice.value) || '',
    },
    server: { base: (serverBaseInput.value || '').trim() || state.server.base },
    auto: { tone: state.auto.tone },
    video: state.video.name
      ? { name: state.video.name, size: state.video.size, duration: state.video.duration, w: state.video.w, h: state.video.h }
      : savedVideoMeta,
  };
}

function saveWork() {
  if (saveMuted || !dirty) return false;
  const snap = snapshotWork();
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(snap));
    dirty = false;
    return true;
  } catch (e) {
    // 로고 이미지 때문에 저장 공간이 모자라면 로고만 빼고 한 번 더
    if (snap.head.logo) {
      try {
        localStorage.setItem(STORE_KEY, JSON.stringify({ ...snap, head: { ...snap.head, logo: null } }));
        dirty = false;
        return true;
      } catch (e2) { /* 아래 공통 처리 */ }
    }
    if (!storageWarned) {
      storageWarned = true;
      toast('브라우저 저장 공간이 부족해 작업 내용을 저장하지 못했습니다.');
    }
    return false;
  }
}

function scheduleSave() {
  if (saveMuted) return;
  dirty = true;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveWork, SAVE_DELAY);
}

function clearSavedWork() {
  clearTimeout(saveTimer);
  try { localStorage.removeItem(STORE_KEY); } catch (e) { /* noop */ }
  restoredSnap = null;
  keepRestoredOnLoad = false;
  savedVideoMeta = null;
  dirty = false;
  hideRestoreNote();
}

function hideRestoreNote() {
  const note = $('#restoreNote');
  if (note) note.hidden = true;
}

function showRestoreNote(snap) {
  const note = $('#restoreNote');
  if (!note) return;
  const name = snap && snap.video ? snap.video.name : '';
  $('#restoreText').textContent = '이전에 편집하던 텍스트·자막·구간 설정을 복원했습니다.';
  $('#restoreMeta').textContent = name
    ? `영상 파일(${name})만 다시 선택해 주세요.`
    : '영상 파일은 저장되지 않습니다. 이어서 편집하려면 원본 영상을 다시 선택해 주세요.';
  note.hidden = false;
}

function setInputValue(id, value) {
  const el = $('#' + id);
  if (!el) return;
  el.value = String(value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

function applyWork(snap) {
  if (!snap || snap.v !== 1) return false;
  saveMuted = true;
  try {
    const head = snap.head || {};
    if (typeof head.name === 'string') state.head.name = head.name;
    if (typeof head.handle === 'string') state.head.handle = head.handle;
    if (typeof head.title === 'string') state.head.title = head.title;
    state.head.show = head.show !== false;
    state.head.titleShow = head.titleShow !== false;

    if (snap.source) {
      if (typeof snap.source.text === 'string') state.source.text = snap.source.text;
      state.source.show = snap.source.show !== false;
    }
    if (snap.style && typeof snap.style === 'object') state.style = { ...state.style, ...snap.style };

    const audio = snap.audio || {};
    if (Number.isFinite(+audio.orig)) state.audio.orig = clamp(+audio.orig, 0, 1.5);
    if (Number.isFinite(+audio.dub)) state.audio.dub = clamp(+audio.dub, 0, 1.5);

    state.clips = (Array.isArray(snap.clips) ? snap.clips : [])
      .map(c => ({ id: uid(), start: num(c.start), end: num(c.end) }))
      .filter(c => c.end - c.start > 0.05);
    state.subs = (Array.isArray(snap.subs) ? snap.subs : [])
      .map(s => ({ id: uid(), start: num(s.start), end: num(s.end), text: String(s.text == null ? '' : s.text) }));

    // 화면 입력칸 반영 — 각 칸의 input 이벤트가 상태·미리보기를 다시 맞춥니다
    $('#chName').value = state.head.name;
    $('#chHandle').value = state.head.handle;
    $('#titleInput').value = state.head.title;
    $('#sourceInput').value = state.source.text;
    $('#chShow').checked = state.head.show;
    $('#titleShow').checked = state.head.titleShow;
    $('#sourceShow').checked = state.source.show;
    $('#subShow').checked = state.style.subShow !== false;

    setInputValue('titleSize', Math.round(num(state.style.titleSize, 88)));
    setInputValue('subSize', Math.round(num(state.style.subSize, 74)));
    setInputValue('topH', Math.round(num(state.style.topH, 560)));
    setInputValue('vidH', Math.round(num(state.style.vidH, 880)));
    setInputValue('zoom', Math.round(num(state.style.zoom, 1) * 100));
    setInputValue('offY', Math.round(num(state.style.offY, 0)));
    setInputValue('origVol', Math.round(num(state.audio.orig, 1) * 100));
    setInputValue('dubVol', Math.round(num(state.audio.dub, 1) * 100));

    const font = STACK[state.style.font] ? state.style.font : 'black';
    state.style.font = font;
    const fontBtn = $(`#fontSeg button[data-font="${font}"]`);
    $$('#fontSeg button').forEach(b => b.classList.toggle('on', b === fontBtn));
    if (fontBtn) $('#styleState').textContent = fontBtn.textContent;

    // 로고 (축소본 data URL 로 저장되어 있었음)
    state.head.logoSmall = head.logo || null;
    if (head.logo) {
      const img = new Image();
      img.onload = () => {
        state.head.logo = img;
        const prev = $('#logoPreview');
        prev.style.backgroundImage = `url(${img.src})`;
        prev.textContent = '';
        renderAll(player.t);
      };
      img.src = head.logo;
    }

    if (audio.script) dubScript.value = audio.script;
    if (audio.voice) {
      preferredVoice = audio.voice;
      if (Array.from(dubVoice.options).some(o => o.value === audio.voice)) dubVoice.value = audio.voice;
    }

    if (snap.server && snap.server.base) {
      serverBaseInput.value = snap.server.base;
      state.server.base = snap.server.base;
    }
    if (snap.auto && TONES[snap.auto.tone]) setAutoTone(snap.auto.tone);
  } finally {
    saveMuted = false;
  }

  renderClips();
  renderSubs();
  updateSummary();
  renderAll(player.t);
  return true;
}

function restoreWork() {
  let snap = null;
  try { snap = JSON.parse(localStorage.getItem(STORE_KEY) || 'null'); } catch (e) { snap = null; }
  if (!snap || snap.v !== 1) return false;
  if (!applyWork(snap)) return false;
  restoredSnap = snap;
  savedVideoMeta = snap.video || null;
  showRestoreNote(snap);
  if (snap.video) $('#srcState').textContent = '영상 다시 선택';
  toast('이전 작업 내용을 복원했습니다.');
  return true;
}

function sameVideoFile(file, meta) {
  if (!meta) return false;
  if (meta.name && file.name === meta.name) return true;
  return !!meta.size && Math.abs(file.size - meta.size) < 2048;
}

function clampWorkToVideo() {
  const dur = state.video.duration || 0;
  if (!dur) return;
  state.clips = state.clips
    .map(c => ({ ...c, start: clamp(num(c.start), 0, dur), end: clamp(num(c.end), 0, dur) }))
    .filter(c => c.end - c.start > 0.12);
  state.subs.forEach(s => {
    s.start = clamp(num(s.start), 0, dur);
    s.end = clamp(num(s.end), s.start, dur);
  });
}

// 모든 입력·변경을 한 곳에서 감시해 저장 예약 (구간 재생 슬라이더는 제외)
document.addEventListener('input', e => {
  const el = e.target;
  if (el && el.id === 'seek') return;
  scheduleSave();
}, true);
document.addEventListener('change', e => {
  const el = e.target;
  if (el && (el.id === 'fileInput' || el.id === 'dubFile')) return;
  scheduleSave();
}, true);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') { clearTimeout(saveTimer); saveWork(); }
});
window.addEventListener('pagehide', () => { clearTimeout(saveTimer); saveWork(); });
window.addEventListener('beforeunload', () => { clearTimeout(saveTimer); saveWork(); });

$('#btnRestoreVideo').addEventListener('click', () => fileInput.click());
$('#btnRestoreDismiss').addEventListener('click', hideRestoreNote);

/* ───────────────────────── 초기화 ───────────────────────── */
$('#btnReset').addEventListener('click', () => {
  if (!confirm('제목·자막·클립을 모두 지우고 처음 상태로 돌아갑니다. 계속할까요?')) return;
  saveMuted = true;
  clearSavedWork();          // 브라우저에 저장해 둔 작업 내용도 함께 삭제
  state.clips = [];
  state.subs = [];
  state.head = { logo: null, logoSmall: null, name: '쇼츠 스튜디오', handle: '@shorts.studio', show: true, title: '원본 영상을\n한국식 쇼츠로', titleShow: true };
  state.source = { text: '출처 : 원본 영상 · TikTok', show: true };
  state.style = { font: 'black', titleSize: 88, subSize: 74, topH: 560, vidH: 880, zoom: 1, offY: 0, subShow: true };
  player.t = 0;
  $('#chName').value = state.head.name;
  $('#chHandle').value = state.head.handle;
  $('#titleInput').value = state.head.title;
  $('#sourceInput').value = state.source.text;
  $('#titleSize').value = '88'; $('#subSize').value = '74';
  $('#topH').value = '560'; $('#vidH').value = '880';
  $('#zoom').value = '100'; $('#offY').value = '0';
  $('#outTitleSize').textContent = '88'; $('#outSubSize').textContent = '74';
  $('#outTopH').textContent = '560'; $('#outVidH').textContent = '880';
  $('#outZoom').textContent = '1.00×'; $('#outOffY').textContent = '0';
  $$('#fontSeg button').forEach(b => b.classList.toggle('on', b.dataset.font === 'black'));
  $('#styleState').textContent = '고딕 굵게';
  $('#srcState').textContent = state.video.ready ? '준비됨' : '없음';
  state.head.logo = null;
  state.head.logoSmall = null;
  const prev = $('#logoPreview');
  prev.style.backgroundImage = '';
  prev.textContent = '쇼';
  dubScript.value = '';
  state.audio.orig = 1;
  state.audio.dub = 1;
  $('#origVol').value = '100';
  $('#dubVol').value = '100';
  $('#outOrigVol').textContent = '100%';
  $('#outDubVol').textContent = '100%';
  applyVolumes();
  renderClips();
  renderSubs();
  renderAll(0);
  // 초기화 직후에는 저장하지 않는다 — 다음 입력이 있을 때부터 다시 저장
  saveMuted = true;
  const arm = () => {
    saveMuted = false;
    document.removeEventListener('input', arm, true);
    document.removeEventListener('change', arm, true);
    scheduleSave();
  };
  document.addEventListener('input', arm, true);
  document.addEventListener('change', arm, true);
  toast('작업 내용과 저장된 기록을 모두 지웠습니다.');
});

window.addEventListener('resize', () => { drawWave(); });
new ResizeObserver(() => drawWave()).observe(waveCanvas);

/* 시작 */
updatePlayIcon();
renderAll(0);
renderClips();
renderSubs();
updateSummary();
updateTransport();
setAutoTone(state.auto.tone);
loadOpenaiKey();
restoreWork();
checkServer(true);
setTimeout(() => { try { document.fonts.ready.then(() => renderAll(player.t)); } catch (e) { /* noop */ } }, 400);

// 외부에서 상태를 볼 수 있도록 (검증·디버깅용)
window.__shortsMaker = { state, segments, compDuration, renderAll, seekTo, play, startExport };
})();
