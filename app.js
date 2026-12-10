// Frameweave: grab still frames from videos. Everything happens on this device.
'use strict';

const $ = (id) => document.getElementById(id);
const video = $('video');

// ---------- small helpers ----------
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const pad = (n, w = 2) => String(n).padStart(w, '0');
const fmtInt = (n) => n.toLocaleString('en-US');
function fmtBytes(b) {
  if (b >= 1e9) return (b / 1e9).toFixed(1) + ' GB';
  if (b >= 1e6) return Math.round(b / 1e6) + ' MB';
  return Math.max(1, Math.round(b / 1e3)) + ' KB';
}
function splitTime(t) {
  t = Math.max(0, t);
  const h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, s = Math.floor(t) % 60;
  const cs = Math.floor((t - Math.floor(t)) * 100);
  return { h, m, s, cs };
}
const clock = (t) => { const x = splitTime(t); return `${pad(x.h)}:${pad(x.m)}:${pad(x.s)}`; };
function fmtFps(f) { return (Math.abs(f - Math.round(f)) < 0.01 ? String(Math.round(f)) : f.toFixed(2)) + ' fps'; }
function store(key, val) { try { localStorage.setItem(key, val); } catch (e) { /* private mode */ } }
function load(key) { try { return localStorage.getItem(key); } catch (e) { return null; } }

let toastTimer = 0;
function toast(msg, ms = 2200) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}

// ---------- state ----------
const S = {
  session: 0,          // bumps on every new video, so late events from an old video are ignored
  vid: null,           // id of the current video (marks its captures on the timeline)
  url: null,
  name: '',
  ready: false,
  fps: 30,
  fpsGuess: true,
  times: null,         // exact frame start times (MP4/MOV), or null
  frames: 0,
  cur: 0,              // the frame we want to be on
  shown: 0,            // the frame actually on screen
  inFlight: false,     // a seek is running
  pendingT: null,      // the next seek to run once the current one ends (latest wins)
  seekStart: 0,
  playing: false,
  step: 1,
  fmt: 'png',
  hold: null,          // { dir, delay, tick, btn }
  scrubbing: false,
  lastMediaTime: null,
  lastPresented: null,
};
const caps = [];       // { id, vid, blob, fmt, w, h, frame, time, base, el, busy }
let capSeq = 0;
let encoding = 0;      // pixels waiting to be encoded
const MAX_ENCODING = 3840 * 2160 * 6; // memory budget: about six 4K frames at once
const hasRVFC = 'requestVideoFrameCallback' in HTMLVideoElement.prototype;

// ---------- frame <-> time ----------
function frameStart(i) {
  if (S.times) return S.times[clamp(i, 0, S.times.length - 1)];
  return i / S.fps;
}
function seekTimeFor(i) {
  let t;
  if (S.times) {
    const n = S.times.length;
    t = i + 1 < n ? (S.times[i] + S.times[i + 1]) / 2 : S.times[i] + 0.5 / S.fps;
  } else {
    t = (i + 0.5) / S.fps;
  }
  const d = video.duration;
  if (isFinite(d) && d > 0) t = Math.min(t, Math.max(0, d - 0.001));
  return Math.max(0, t);
}
function frameAt(t) {
  const eps = 0.25 / S.fps;
  if (S.times) {
    const a = S.times;
    let lo = 0, hi = a.length - 1, ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (a[mid] <= t + eps) { ans = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return ans;
  }
  return clamp(Math.floor(t * S.fps + eps), 0, Math.max(0, S.frames - 1));
}
const lastFrame = () => Math.max(0, S.frames - 1);

// ---------- seeking (one at a time, latest request wins) ----------
function requestSeek(t) {
  S.pendingT = t;
  if (!S.inFlight) runSeek();
}
function runSeek() {
  if (S.pendingT == null) return;
  S.inFlight = true;
  S.seekStart = performance.now();
  const t = S.pendingT;
  S.pendingT = null;
  try { video.currentTime = t; } catch (e) { S.inFlight = false; }
}
function seekFrame(i) {
  if (!S.ready) return;
  S.cur = clamp(Math.round(i), 0, lastFrame());
  requestSeek(seekTimeFor(S.cur));
  render();
}
video.addEventListener('seeked', () => {
  S.inFlight = false;
  if (!S.playing) S.shown = frameAt(video.currentTime);
  if (S.pendingT != null) runSeek();
  render();
});
// Watchdog: if a seek never reports back, unstick it so the app never freezes.
setInterval(() => {
  if (!S.inFlight) return;
  const age = performance.now() - S.seekStart;
  if (!video.seeking && age > 300) { S.inFlight = false; if (S.pendingT != null) runSeek(); render(); }
  else if (age > 5000) { S.inFlight = false; S.pendingT = seekTimeFor(S.cur); runSeek(); }
}, 250);

// ---------- what is on screen ----------
function onVideoFrame(session) {
  return function cb(now, meta) {
    if (session !== S.session) return;
    S.shown = frameAt(meta.mediaTime);
    if (!S.playing && !S.inFlight && S.pendingT == null && !S.hold) S.cur = S.shown; // keep in sync after a pause
    // Estimate fps for files whose timing we could not read (e.g. WebM)
    if (S.fpsGuess && S.playing && S.lastPresented != null && meta.presentedFrames === S.lastPresented + 1) {
      const d = meta.mediaTime - S.lastMediaTime;
      if (d > 0.002 && d < 0.5) {
        const f = 1 / d;
        const known = [23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60, 120, 240];
        const near = known.reduce((a, b) => (Math.abs(b - f) < Math.abs(a - f) ? b : a));
        const fps = Math.abs(near - f) / f < 0.03 ? near : f;
        if (Math.abs(fps - S.fps) > 0.01) { S.fps = fps; S.frames = Math.max(1, Math.floor(video.duration * fps)); showMeta(); renderTicks(); }
      }
    }
    S.lastMediaTime = meta.mediaTime;
    S.lastPresented = meta.presentedFrames;
    render();
    video.requestVideoFrameCallback(cb);
  };
}
function rafLoop() {
  if (S.playing && !hasRVFC) { S.shown = frameAt(video.currentTime); render(); }
  if (S.playing) requestAnimationFrame(rafLoop);
}

let lastRender = '';
function render() {
  const busy = S.inFlight || S.pendingT != null || S.scrubbing;
  const f = S.playing ? S.shown : (busy ? S.cur : S.shown);
  const t = S.ready ? frameStart(f) : 0;
  const x = splitTime(t);
  const key = f + '|' + S.frames + '|' + S.ready;
  if (key === lastRender) return;
  lastRender = key;
  $('tc').firstChild.nodeValue = `${pad(x.h)}:${pad(x.m)}:${pad(x.s)}`;
  $('tc').lastChild.textContent = '.' + pad(x.cs);
  $('frameNo').textContent = 'F ' + fmtInt(f);
  $('frameTot').textContent = ' / ' + fmtInt(lastFrame());
  const pct = S.frames > 1 ? (f / lastFrame()) * 100 : 0;
  $('tlDone').style.width = pct + '%';
  $('tlHead').style.left = pct + '%';
}

// ---------- opening a video ----------
$('openBtn').addEventListener('click', () => $('fileInput').click());
$('empty').addEventListener('click', () => $('fileInput').click());
$('fileInput').addEventListener('change', (e) => {
  const file = e.target.files && e.target.files[0];
  e.target.value = '';
  if (file) openFile(file);
});
// PC: drop a video file onto the window
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (file) openFile(file);
});

function setReady(on) {
  S.ready = on;
  for (const id of ['playBtn', 'prevBtn', 'nextBtn', 'shutterBtn']) $(id).disabled = !on;
  $('empty').hidden = on || !!S.url;
}

async function openFile(file) {
  const session = ++S.session;
  stopHold();
  S.scrubbing = false;
  try { video.pause(); } catch (e) { /* ignore */ }
  setReady(false);
  if (S.url) URL.revokeObjectURL(S.url);
  Object.assign(S, {
    vid: 'v' + session, name: file.name.replace(/\.[^.]+$/, '') || 'video',
    times: null, fps: 30, fpsGuess: true, frames: 0, cur: 0, shown: 0,
    inFlight: false, pendingT: null, playing: false, lastMediaTime: null, lastPresented: null,
  });
  document.body.classList.remove('playing');
  S.file = file;
  $('fileName').textContent = file.name;
  $('fileMeta').textContent = 'Opening… · ' + fmtBytes(file.size);
  $('empty').hidden = true;
  lastRender = '';
  renderTicks();

  // Read frame timing from the file's index (small read) while the video loads.
  const infoP = Mp4Info.read(file);
  S.url = URL.createObjectURL(file); // streams from the device; the file is never read whole
  const metaP = new Promise((resolve, reject) => {
    const ok = () => { cleanup(); resolve(); };
    const bad = () => { cleanup(); reject(new Error('cannot play')); };
    const cleanup = () => { video.removeEventListener('loadedmetadata', ok); video.removeEventListener('error', bad); };
    video.addEventListener('loadedmetadata', ok);
    video.addEventListener('error', bad);
  });
  video.src = S.url;
  video.load();

  try {
    const [info] = await Promise.all([infoP, metaP]);
    if (session !== S.session) return;
    if (info) {
      S.times = info.times; S.fps = info.fps; S.frames = info.frames; S.fpsGuess = false;
    } else {
      S.frames = Math.max(1, Math.floor(video.duration * S.fps));
    }
    showMeta();
    setReady(true);
    if (hasRVFC) video.requestVideoFrameCallback(onVideoFrame(session));
    seekFrame(0);
    renderTicks();
    updateHint();
  } catch (e) {
    if (session !== S.session) return;
    $('fileMeta').textContent = 'This video can’t be played in this browser';
    toast('This video can’t be played here. Try an MP4 or MOV.', 4000);
    S.url && URL.revokeObjectURL(S.url);
    S.url = null;
    video.removeAttribute('src');
    video.load();
    setReady(false);
    $('empty').hidden = false;
  }
}

function showMeta() {
  if (!S.file) return;
  const w = video.videoWidth, h = video.videoHeight;
  const parts = [];
  if (w && h) parts.push(`${w}×${h}`);
  parts.push((S.fpsGuess ? '~' : '') + fmtFps(S.fps));
  if (isFinite(video.duration) && matchMedia('(min-width:900px)').matches) parts.push(clock(video.duration));
  parts.push(fmtBytes(S.file.size));
  $('fileMeta').textContent = parts.join(' · ');
}

video.addEventListener('error', () => {
  if (!S.ready) return; // handled while opening
  toast('The video stopped working. Open it again to continue.', 4000);
  S.playing = false; document.body.classList.remove('playing');
  S.inFlight = false; S.pendingT = null;
});

// ---------- play / pause ----------
function togglePlay() {
  if (!S.ready) return;
  if (S.hold) { stopHold(); return; } // play pressed while holding a step: just stop there
  if (S.playing || !video.paused) { video.pause(); return; }
  S.pendingT = null;
  if (S.cur >= lastFrame() || video.ended) { try { video.currentTime = 0; } catch (e) { /* ignore */ } }
  const p = video.play();
  if (p && p.catch) p.catch(() => { S.playing = false; document.body.classList.remove('playing'); });
}
video.addEventListener('play', () => {
  S.playing = true;
  if (!(S.hold && S.hold.play)) document.body.classList.add('playing');
  if (!hasRVFC) requestAnimationFrame(rafLoop);
});
video.addEventListener('pause', () => {
  S.playing = false; document.body.classList.remove('playing');
  if (!hasRVFC) S.shown = frameAt(video.currentTime);
  if (!S.inFlight && S.pendingT == null) S.cur = S.shown; // a step/scrub may already have set a target
  lastRender = ''; render();
});
video.addEventListener('ended', () => {
  stopHold();
  S.playing = false; document.body.classList.remove('playing');
  S.cur = S.shown = lastFrame(); lastRender = ''; render();
});
$('playBtn').addEventListener('click', togglePlay);

// ---------- stepping (tap = one step, hold = keep stepping) ----------
function step(dir) {
  if (!S.ready) return;
  let base = S.cur;
  if (S.playing || !video.paused) { video.pause(); base = S.shown; }
  const target = clamp(base + dir * S.step, 0, lastFrame());
  if (target === S.cur && !S.inFlight && S.pendingT == null && S.cur === S.shown) return;
  seekFrame(target);
}

const HOLD_DELAY = 300, HOLD_RATE = 100; // ms
function startHold(dir, btn) {
  stopHold();
  if (!S.ready) return;
  step(dir);
  const h = { dir, btn, delay: 0, tick: 0 };
  S.hold = h;
  h.delay = setTimeout(() => {
    if (S.hold !== h) return;
    if (btn) btn.classList.add('held');
    if (dir > 0 && S.cur < lastFrame()) {
      // Forward: play slowly (about 10 steps per second). Smoother than seeking frame by frame.
      h.play = true; h.base = S.cur; h.muted = video.muted;
      S.pendingT = null;
      video.muted = true;
      video.playbackRate = clamp((10 * S.step) / S.fps, 0.0625, 16);
      const p = video.play();
      if (p && p.catch) p.catch(() => { if (S.hold === h) stopHold(); });
      return;
    }
    h.tick = setInterval(() => {
      if (S.hold !== h) return;
      if (S.inFlight || S.pendingT != null) return; // wait for the screen to catch up
      const before = S.cur;
      step(dir);
      if (S.cur === before) stopHold(); // reached the start or end
    }, HOLD_RATE);
  }, HOLD_DELAY);
}
function stopHold() {
  const h = S.hold;
  if (!h) return;
  clearTimeout(h.delay); clearInterval(h.tick);
  if (h.btn) h.btn.classList.remove('held');
  S.hold = null;
  if (h.play) {
    // Release: stop, then land on the step grid (base + k × step) at or after the frame on screen.
    try { video.pause(); } catch (e) { /* ignore */ }
    video.playbackRate = 1;
    video.muted = h.muted;
    const k = Math.max(1, Math.ceil((S.shown - h.base) / S.step));
    seekFrame(Math.min(h.base + k * S.step, lastFrame()));
  }
}
for (const [id, dir] of [['prevBtn', -1], ['nextBtn', 1]]) {
  const b = $(id);
  b.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    try { b.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    startHold(dir, b);
  });
  for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) b.addEventListener(ev, () => { if (S.hold && S.hold.btn === b) stopHold(); });
  b.addEventListener('click', (e) => { if (e.detail === 0) step(dir); }); // keyboard Enter
  b.addEventListener('contextmenu', (e) => e.preventDefault());
}
window.addEventListener('blur', stopHold);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { stopHold(); if (S.playing) video.pause(); }
});

// ---------- step size ----------
const PRESETS = [1, 2, 4, 8, 15, 30];
function setStep(n, save = true) {
  n = clamp(Math.round(Number(n)) || 1, 1, 100000);
  S.step = n;
  const custom = !PRESETS.includes(n);
  document.querySelectorAll('#stepSeg button').forEach((b) => {
    b.classList.toggle('on', custom ? b.dataset.step === 'custom' : Number(b.dataset.step) === n);
  });
  $('customStep').textContent = custom ? '#' + n : '#';
  if (save) store('fw.step', String(n));
  updateHint();
}
function updateHint() {
  $('hint').textContent = `Tap ← → to step ${fmtInt(S.step)} frame${S.step === 1 ? '' : 's'} · hold to keep stepping`;
}
$('stepSeg').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.step === 'custom') openStepDialog();
  else setStep(b.dataset.step);
});
function openStepDialog() {
  const d = $('stepDialog');
  $('stepInput').value = S.step;
  stopHold();
  if (d.showModal) { d.showModal(); setTimeout(() => $('stepInput').select(), 30); }
  else { const v = prompt('Custom step (frames)', S.step); if (v) setStep(v); }
}
$('stepForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const v = Number($('stepInput').value);
  if (v >= 1) setStep(v);
  $('stepDialog').close();
});
$('stepCancel').addEventListener('click', () => $('stepDialog').close());

// ---------- format ----------
function setFmt(f, save = true) {
  S.fmt = f === 'jpeg' ? 'jpeg' : 'png';
  document.querySelectorAll('#fmtSeg button').forEach((b) => b.classList.toggle('on', b.dataset.fmt === S.fmt));
  if (save) store('fw.fmt', S.fmt);
  updateSummary();
}
$('fmtSeg').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setFmt(b.dataset.fmt); });

// ---------- timeline scrubbing ----------
const tl = $('tl');
function scrubTo(e) {
  const r = tl.getBoundingClientRect();
  const ratio = clamp((e.clientX - r.left) / r.width, 0, 1);
  seekFrame(ratio * lastFrame());
}
tl.addEventListener('pointerdown', (e) => {
  if (!S.ready || e.button !== 0) return;
  e.preventDefault();
  stopHold();
  if (!video.paused) video.pause();
  S.scrubbing = true;
  try { tl.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
  scrubTo(e);
});
tl.addEventListener('pointermove', (e) => { if (S.scrubbing) scrubTo(e); });
for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) {
  tl.addEventListener(ev, () => { if (S.scrubbing) { S.scrubbing = false; lastRender = ''; render(); } });
}

function renderTicks() {
  const box = $('ticks');
  box.textContent = '';
  if (!S.ready || S.frames < 2) return;
  const seen = new Set();
  for (const c of caps) {
    if (c.vid !== S.vid || seen.has(c.frame)) continue;
    seen.add(c.frame);
    const t = document.createElement('div');
    t.className = 'tick';
    t.style.left = (c.frame / lastFrame()) * 100 + '%';
    box.appendChild(t);
  }
}

// ---------- capture ----------
let canvasOpts = undefined;
function ctx2d(canvas) {
  if (canvasOpts === undefined) {
    // Keep wide colour (Display P3) where supported, so iPhone HDR/P3 videos look closer to the original.
    canvasOpts = null;
    try {
      if (matchMedia('(color-gamut: p3)').matches) {
        const test = document.createElement('canvas').getContext('2d', { colorSpace: 'display-p3' });
        if (test && test.getContextAttributes && test.getContextAttributes().colorSpace === 'display-p3') canvasOpts = { colorSpace: 'display-p3' };
      }
    } catch (e) { canvasOpts = null; }
  }
  return canvas.getContext('2d', canvasOpts || undefined);
}

function capture() {
  if (!S.ready) return;
  const w = video.videoWidth, h = video.videoHeight;
  if (!w || !h || video.readyState < 2) { toast('Frame not ready yet'); return; }
  if (encoding > 0 && encoding + w * h > MAX_ENCODING) { toast('Still saving the last captures…', 1200); return; }

  const frame = S.shown; // exactly what is on screen right now
  const dupe = caps.find((c) => c.vid === S.vid && c.frame === frame);
  if (dupe) { warnDupe(dupe); return; }
  const time = frameStart(frame);
  const full = document.createElement('canvas');
  full.width = w; full.height = h;
  try {
    ctx2d(full).drawImage(video, 0, 0, w, h);
  } catch (e) {
    toast('Could not capture this frame');
    return;
  }

  // thumbnail drawn straight away from the big canvas
  const th = document.createElement('canvas');
  const scale = 160 / Math.max(w, h);
  th.width = Math.max(1, Math.round(w * scale)); th.height = Math.max(1, Math.round(h * scale));
  th.getContext('2d').drawImage(full, 0, 0, th.width, th.height);

  const c = { id: ++capSeq, vid: S.vid, base: S.name, blob: null, fmt: S.fmt, w, h, frame, time, el: null, busy: true };
  caps.push(c);
  addThumb(c, th);
  flash();
  renderTicks();
  updateCount();

  encoding += w * h;
  const type = c.fmt === 'jpeg' ? 'image/jpeg' : 'image/png';
  const done = (blob) => {
    encoding -= w * h;
    full.width = full.height = 0; // free memory right away (important on iPhone)
    if (!blob) {
      toast('Capture failed (out of memory?). Try saving and clearing.', 3500);
      removeCap(c.id);
      return;
    }
    c.blob = blob; c.busy = false;
    if (c.el) c.el.classList.remove('busy');
    updateSummary();
    flushWaiters();
  };
  try { full.toBlob(done, type, 0.95); } catch (e) { done(null); }
}

// Same frame again: refuse, say so, and point at the existing thumbnail.
function warnDupe(c) {
  toast(`Frame ${fmtInt(c.frame)} is already captured`);
  if (!c.el) return;
  c.el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  c.el.classList.remove('dupe'); void c.el.offsetWidth; c.el.classList.add('dupe');
}

function flash() {
  const f = $('flash');
  f.classList.remove('go'); void f.offsetWidth; f.classList.add('go');
  const s = $('shutterBtn');
  s.classList.add('snap'); setTimeout(() => s.classList.remove('snap'), 90);
}
$('shutterBtn').addEventListener('click', capture);

// ---------- captures list ----------
function addThumb(c, canvas) {
  const el = document.createElement('div');
  el.className = 'thumb drop busy' + (c.w > c.h ? ' land' : ' port');
  el.dataset.id = c.id;
  el.appendChild(canvas);
  canvas.className = 'img';
  const lbl = document.createElement('div');
  lbl.className = 'lbl';
  const a = document.createElement('span'); a.className = 'pc'; a.textContent = clock(c.time);
  const b = document.createElement('span'); b.textContent = 'F ' + fmtInt(c.frame);
  lbl.append(a, b);
  const x = document.createElement('button');
  x.type = 'button'; x.className = 'x'; x.textContent = '×'; x.setAttribute('aria-label', 'Delete capture');
  x.addEventListener('click', (e) => { e.stopPropagation(); removeCap(c.id); });
  el.append(lbl, x);
  c.el = el;
  const list = $('capList');
  list.insertBefore(el, list.firstChild); // newest first
  list.scrollLeft = 0; list.scrollTop = 0;
  // jump back to that frame when a thumbnail is clicked (same video only)
  el.addEventListener('click', () => { if (c.vid === S.vid && S.ready) { if (!video.paused) video.pause(); seekFrame(c.frame); } });
  markNewest();
}
function markNewest() {
  let newest = null;
  for (const c of caps) if (!newest || c.id > newest.id) newest = c;
  for (const c of caps) if (c.el) c.el.classList.toggle('new', c === newest);
}
function removeCap(id) {
  const i = caps.findIndex((c) => c.id === id);
  if (i < 0) return;
  const [c] = caps.splice(i, 1);
  if (c.el) c.el.remove();
  c.blob = null;
  markNewest(); renderTicks(); updateCount(); updateSummary();
}
function undoLast() {
  if (!caps.length) return;
  let newest = caps[0];
  for (const c of caps) if (c.id > newest.id) newest = c;
  removeCap(newest.id);
}
$('undoBtn').addEventListener('click', undoLast);
$('clearBtn').addEventListener('click', () => {
  if (!caps.length) return;
  if (!confirm(`Delete all ${caps.length} captures?`)) return;
  for (const c of caps.slice()) removeCap(c.id);
});
function updateCount() {
  const n = $('capCount');
  n.textContent = fmtInt(caps.length);
  n.classList.remove('tick'); void n.offsetWidth; n.classList.add('tick');
  $('noneMsg').hidden = caps.length > 0;
  $('undoBtn').disabled = !caps.length;
  $('clearBtn').disabled = !caps.length;
  updateSummary();
}
function estSize(c, fmt) {
  if (c.blob && c.fmt === fmt) return c.blob.size;
  if (c.blob && fmt === 'jpeg') return c.blob.size * 0.25;
  if (c.blob) return c.blob.size * 4;
  return c.w * c.h * (fmt === 'png' ? 1.6 : 0.4);
}
function updateSummary() {
  const n = caps.length;
  $('saveFolderBtn').disabled = $('zipBtn').disabled = $('saveAllPhone').disabled = !n;
  if (!n) { $('sumLeft').textContent = '0 files'; $('sumRight').textContent = ''; return; }
  const sizes = new Set(caps.map((c) => c.w + '×' + c.h));
  const res = sizes.size === 1 ? ' · ' + [...sizes][0] : '';
  $('sumLeft').textContent = `${fmtInt(n)} × ${S.fmt === 'png' ? 'PNG' : 'JPEG'}${res}`;
  const exact = caps.every((c) => c.blob && c.fmt === S.fmt);
  $('sumRight').textContent = (exact ? '' : '≈ ') + fmtBytes(caps.reduce((a, c) => a + estSize(c, S.fmt), 0));
}

// ---------- building the output files ----------
let waiters = [];
function flushWaiters() { if (caps.every((c) => !c.busy)) { const w = waiters; waiters = []; w.forEach((f) => f()); } }
function allEncoded() { return caps.every((c) => !c.busy) ? Promise.resolve() : new Promise((r) => waiters.push(r)); }

async function convert(blob, fmt) {
  const bmp = await createImageBitmap(blob);
  const cv = document.createElement('canvas');
  cv.width = bmp.width; cv.height = bmp.height;
  ctx2d(cv).drawImage(bmp, 0, 0);
  bmp.close && bmp.close();
  const out = await new Promise((r) => cv.toBlob(r, fmt === 'jpeg' ? 'image/jpeg' : 'image/png', 0.95));
  cv.width = cv.height = 0;
  if (!out) throw new Error('convert failed');
  return out;
}
function fileName(c, fmt, used) {
  const x = splitTime(c.time);
  const stem = `${c.base}_${pad(x.h)}-${pad(x.m)}-${pad(x.s)}_f${c.frame}`;
  const ext = fmt === 'jpeg' ? '.jpg' : '.png';
  let name = stem + ext, k = 2;
  while (used.has(name.toLowerCase())) name = `${stem}_${k++}${ext}`;
  used.add(name.toLowerCase());
  return name;
}
// Oldest first, so files sort in capture order.
async function buildFiles(fmt, progress) {
  await allEncoded();
  const list = caps.slice().sort((a, b) => a.id - b.id);
  const used = new Set();
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    let blob = c.blob;
    if (c.fmt !== fmt) { blob = await convert(c.blob, fmt); }
    out.push({ name: fileName(c, fmt, used), blob });
    if (progress) progress(i + 1, list.length);
  }
  return out;
}
function zipName() {
  const bases = new Set(caps.map((c) => c.base));
  return (bases.size === 1 ? [...bases][0] : 'frameweave') + '_frames.zip';
}
function download(blob, name) {
  const a = document.createElement('a');
  const url = URL.createObjectURL(blob);
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

let saving = false;
async function guarded(fn) {
  if (saving || !caps.length) return;
  saving = true;
  try { await fn(); }
  catch (e) {
    if (e && e.name === 'AbortError') return;
    console.error(e);
    toast('Saving failed: ' + (e && e.message ? e.message : 'unknown error'), 4000);
  } finally { saving = false; }
}
const prog = (label) => (i, n) => toast(`${label} ${i} / ${n}`, 1500);

$('zipBtn').addEventListener('click', () => guarded(async () => {
  const files = await buildFiles(S.fmt, prog('Preparing'));
  const zip = await Zip.build(files, prog('Zipping'));
  download(zip, zipName());
  toast(`Downloaded ${files.length} file${files.length === 1 ? '' : 's'} as .zip`);
}));

$('saveFolderBtn').addEventListener('click', () => guarded(async () => {
  if (!window.showDirectoryPicker) { toast('This browser can’t save to a folder. Use Download as .zip.', 3500); return; }
  const dir = await window.showDirectoryPicker({ mode: 'readwrite', startIn: 'pictures' });
  const files = await buildFiles(S.fmt, prog('Preparing'));
  let i = 0;
  for (const f of files) {
    let name = f.name;
    for (let k = 2; await exists(dir, name); k++) name = f.name.replace(/(\.\w+)$/, `_${k}$1`); // never overwrite
    const fh = await dir.getFileHandle(name, { create: true });
    const w = await fh.createWritable();
    await w.write(f.blob);
    await w.close();
    toast(`Saved ${++i} / ${files.length}`, 1500);
  }
  toast(`Saved ${files.length} file${files.length === 1 ? '' : 's'} to “${dir.name}”`, 3000);
}));
async function exists(dir, name) {
  try { await dir.getFileHandle(name); return true; } catch (e) { return false; }
}

// iPhone: share sheet (Save Images / Save to Files). The share must start right from a tap,
// so if preparing took a while we keep the files ready and ask for one more tap.
let prepared = null;
$('saveAllPhone').addEventListener('click', () => {
  const key = caps.map((c) => c.id).join(',') + '|' + S.fmt;
  if (prepared && prepared.key === key) { shareFiles(prepared.files); return; }
  guarded(async () => {
    const t0 = performance.now();
    const built = await buildFiles(S.fmt, prog('Preparing'));
    const files = built.map((f) => new File([f.blob], f.name, { type: f.blob.type }));
    if (!(navigator.canShare && navigator.canShare({ files }))) {
      const zip = await Zip.build(built);
      download(zip, zipName());
      return;
    }
    if (performance.now() - t0 > 900) {
      prepared = { key, files };
      toast('Ready. Tap Save all again.', 4000);
      return;
    }
    await shareFiles(files);
  });
});
async function shareFiles(files) {
  try {
    await navigator.share({ files });
    prepared = null;
  } catch (e) {
    if (e && e.name === 'AbortError') return; // closed the share sheet
    if (e && e.name === 'NotAllowedError') {
      prepared = { key: caps.map((c) => c.id).join(',') + '|' + S.fmt, files };
      toast('Ready. Tap Save all again.', 4000);
      return;
    }
    toast('Sharing failed: ' + (e && e.message ? e.message : 'unknown error'), 4000);
  }
}

// ---------- keyboard (PC) ----------
function typing(e) {
  const t = e.target;
  return $('stepDialog').open || (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable));
}
window.addEventListener('keydown', (e) => {
  if (typing(e) || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.code === 'ArrowLeft' || e.code === 'ArrowRight') {
    e.preventDefault();
    if (e.repeat) return; // we run our own hold timer
    const dir = e.code === 'ArrowLeft' ? -1 : 1;
    startHold(dir, $(dir < 0 ? 'prevBtn' : 'nextBtn'));
  } else if (e.code === 'Space') {
    e.preventDefault();
    if (!e.repeat) capture();
  } else if (e.code === 'KeyK') {
    e.preventDefault();
    if (!e.repeat) togglePlay();
  }
});
window.addEventListener('keyup', (e) => {
  if (e.code === 'ArrowLeft' || e.code === 'ArrowRight') {
    const btn = $(e.code === 'ArrowLeft' ? 'prevBtn' : 'nextBtn');
    if (S.hold && S.hold.btn === btn) stopHold();
  }
  if (e.code === 'Space' && !typing(e)) e.preventDefault();
});

// ---------- privacy indicator ----------
function updateStatus() {
  const text = navigator.onLine ? 'On device · network blocked' : 'On device · offline';
  document.querySelectorAll('.statusText').forEach((el) => { el.textContent = text; });
}
window.addEventListener('online', updateStatus);
window.addEventListener('offline', updateStatus);

// ---------- never stay broken ----------
window.addEventListener('error', (e) => {
  console.error(e.error || e.message);
  stopHold();
  S.scrubbing = false;
  if (S.inFlight && !video.seeking) S.inFlight = false;
});
window.addEventListener('unhandledrejection', (e) => { console.error(e.reason); });
window.addEventListener('pagehide', stopHold);

// ---------- start ----------
setStep(Number(load('fw.step')) || 1, false);
setFmt(load('fw.fmt') || 'png', false);
setReady(false);
updateCount();
updateStatus();
render();
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('sw.js').catch((e) => console.warn('offline mode unavailable', e));
}
