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
// A time we can show: a real, non-negative number below 100 hours.
const okTime = (t) => typeof t === 'number' && isFinite(t) && t >= 0 && t < 360000;
function splitTime(t) {
  if (!okTime(t)) return null;
  const h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, s = Math.floor(t) % 60;
  const cs = Math.floor((t - Math.floor(t)) * 100);
  return { h, m, s, cs };
}
const clock = (t) => { const x = splitTime(t); return x ? `${pad(x.h)}:${pad(x.m)}:${pad(x.s)}` : '--:--'; };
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
  rot: 0,              // picture rotation in degrees clockwise: 0, 90, 180, 270
};
const caps = [];       // { id, vid, blob, fmt, w, h, frame, time, base, el, busy }
let capSeq = Date.now(); // ids start from the clock, so they never clash with captures kept from earlier visits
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
  const d = S.dur;
  if (d > 0) t = Math.min(t, Math.max(0, d - 0.001));
  return isFinite(t) ? Math.max(0, t) : 0;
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
        if (Math.abs(fps - S.fps) > 0.01 && S.dur > 0) { S.fps = fps; S.frames = Math.max(1, Math.floor(S.dur * fps)); showMeta(); renderTicks(); }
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
  let t = S.ready ? frameStart(f) : 0;
  if (S.dur > 0 && t > S.dur) t = NaN; // never show a time past the end
  const x = splitTime(t);
  const key = f + '|' + S.frames + '|' + S.ready;
  if (key === lastRender) return;
  lastRender = key;
  $('tc').firstChild.nodeValue = x ? `${pad(x.h)}:${pad(x.m)}:${pad(x.s)}` : '--:--';
  $('tc').lastChild.textContent = x ? '.' + pad(x.cs) : '';
  $('frameNo').textContent = 'F ' + fmtInt(f);
  $('frameTot').textContent = ' / ' + fmtInt(lastFrame());
  const pct = S.frames > 1 ? clamp((f / lastFrame()) * 100, 0, 100) : 0;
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
  for (const id of ['playBtn', 'prevBtn', 'nextBtn', 'shutterBtn', 'rotBtn']) $(id).disabled = !on;
  updateSharpUI();
  $('empty').hidden = on || !!S.url;
}

async function openFile(file) {
  const session = ++S.session;
  stopHold();
  stopScan();
  resetSharp();
  S.scrubbing = false;
  try { video.pause(); } catch (e) { /* ignore */ }
  setReady(false);
  if (S.url) URL.revokeObjectURL(S.url);
  Object.assign(S, {
    // Same file = same id, even after a reload, so kept captures still link to it.
    vid: [file.name, file.size, file.lastModified].join('|'), name: file.name.replace(/\.[^.]+$/, '') || 'video',
    times: null, info: null, fps: 30, fpsGuess: true, frames: 0, dur: 0, cur: 0, shown: 0,
    inFlight: false, pendingT: null, playing: false, lastMediaTime: null, lastPresented: null,
  });
  setRot(0);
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
    S.dur = await realDuration(info);
    if (session !== S.session) return;
    applyTiming(info);
    S.info = S.times ? info : null; // the decoder needs the frame index, and only when it matched the video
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

// The real length in seconds. Some files first report Infinity/NaN: then wait a moment
// for durationchange, then try the file's own frame index, then the "seek far" trick.
async function realDuration(info) {
  const ok = () => isFinite(video.duration) && video.duration > 0;
  if (ok()) return video.duration;
  const waitFor = (ms) => new Promise((res) => {
    const done = () => { clearTimeout(tm); video.removeEventListener('durationchange', done); video.removeEventListener('timeupdate', done); res(); };
    const tm = setTimeout(done, ms);
    video.addEventListener('durationchange', done);
    video.addEventListener('timeupdate', done);
  });
  await waitFor(800);
  if (ok()) return video.duration;
  if (info && info.times.length) {
    const a = info.times, end = a[a.length - 1] + (a.length > 1 ? a[a.length - 1] - a[a.length - 2] : 1 / info.fps);
    if (okTime(end) && end > 0) return end;
  }
  try { video.currentTime = 1e7; } catch (e) { /* ignore */ }
  await waitFor(3000);
  const d = ok() ? video.duration : 0;
  try { video.currentTime = 0; } catch (e) { /* ignore */ }
  return d;
}

// Frame list from the file's index, kept only where it agrees with the real length.
function applyTiming(info) {
  const d = S.dur;
  if (info && d > 0) {
    const tol = Math.max(0.5, 2 / info.fps);
    const keep = Array.from(info.times).filter((t) => isFinite(t) && t > -tol && t < d + tol / 4);
    // Most frames must fit; if not, the index is not trustworthy.
    if (keep.length >= 2 && keep.length >= info.frames * 0.9) {
      S.times = Float64Array.from(keep, (t) => Math.max(0, t));
      S.frames = S.times.length;
      S.fps = (info.frames === S.frames) ? info.fps : S.frames / d;
      S.fpsGuess = false;
      return;
    }
    console.warn('mp4info: frame times do not match the video length, using an estimate');
    S.fps = info.fps > 0 && info.fps < 1000 ? info.fps : 30;
  } else if (info && !(d > 0)) {
    S.times = info.times; S.fps = info.fps; S.frames = info.frames; S.fpsGuess = false;
    return;
  }
  S.times = null;
  S.frames = d > 0 ? Math.max(1, Math.floor(d * S.fps)) : 1;
}

// A file that first said Infinity may report its real length later.
video.addEventListener('durationchange', () => {
  const d = video.duration;
  if (!S.ready || !(isFinite(d) && d > 0) || Math.abs(d - S.dur) < 0.01) return;
  S.dur = d;
  if (!S.times) { S.frames = Math.max(1, Math.floor(d * S.fps)); S.cur = Math.min(S.cur, lastFrame()); S.shown = Math.min(S.shown, lastFrame()); }
  showMeta(); renderTicks(); render();
});

function showMeta() {
  if (!S.file) return;
  const w = video.videoWidth, h = video.videoHeight;
  const parts = [];
  if (w && h) parts.push(`${w}×${h}`);
  parts.push((S.fpsGuess ? '~' : '') + fmtFps(S.fps));
  if (S.dur > 0 && matchMedia('(min-width:900px)').matches) parts.push(clock(S.dur));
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
  if (SH.job) { stopScan(); return; } // first press only stops a running scan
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
  stopScan();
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
const PRESETS = [1, 2, 4, 8, 15, 30, 60, 100];
function setStep(n, save = true) {
  n = clamp(Math.round(Number(n)) || 1, 1, 100000);
  S.step = n;
  const custom = !PRESETS.includes(n);
  document.querySelectorAll('#stepSeg button').forEach((b) => {
    b.classList.toggle('on', custom ? b.dataset.step === 'custom' : Number(b.dataset.step) === n);
  });
  $('customStep').textContent = custom ? '#' + n : '#';
  $('stepVal').textContent = $('stepPopVal').textContent = fmtInt(n);
  $('stepSlider').value = String(nearestSlide(n));
  if (save) store('fw.step', String(n));
  updateHint();
}
// phone: "Step" button opens a slider
const SLIDE = [1, 2, 3, 4, 5, 6, 8, 10, 12, 15, 20, 24, 30, 45, 60, 75, 100];
function nearestSlide(n) {
  let k = 0;
  SLIDE.forEach((v, i) => { if (Math.abs(v - n) < Math.abs(SLIDE[k] - n)) k = i; });
  return k;
}
$('stepSlider').addEventListener('input', (e) => setStep(SLIDE[Number(e.target.value)] || 1));
function togglePanel(btn, el, cls) {
  const open = !el.classList.contains(cls);
  el.classList.toggle(cls, open);
  btn.setAttribute('aria-expanded', String(open));
}
// pop-up menus (Step on PC, Keep best/few/some/many): one open at a time, closes on a click outside
function closePops(except) {
  document.querySelectorAll('.pop.open').forEach((p) => {
    if (p === except) return;
    p.classList.remove('open');
    p.querySelector(':scope > button').setAttribute('aria-expanded', 'false');
  });
}
document.querySelectorAll('.pop > button').forEach((btn) => btn.addEventListener('click', () => {
  const pop = btn.parentElement;
  closePops(pop);
  togglePanel(btn, pop, 'open');
  // centre the menu over its button on a whole pixel (a -50% transform can land on half a pixel and blur the text)
  const menu = pop.querySelector('.popmenu');
  if (menu && pop.classList.contains('open')) {
    let left = Math.round((btn.offsetWidth - menu.offsetWidth) / 2);
    // keep the whole menu on screen (on a phone it can run past the right edge)
    const x = pop.getBoundingClientRect().left, edge = 8;
    left = Math.min(left, Math.floor(innerWidth - edge - x - menu.offsetWidth));
    left = Math.max(left, Math.ceil(edge - x));
    menu.style.left = left + 'px';
  }
}));
document.addEventListener('pointerdown', (e) => { if (!e.target.closest('.pop')) closePops(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closePops(); });
// phone: More opens the step slider (how many frames ← → jump) together with the sharpness tools
$('moreBtn').addEventListener('click', () => {
  togglePanel($('moreBtn'), $('sharpBox'), 'more');
  $('stepBox').classList.toggle('open', $('sharpBox').classList.contains('more'));
});
// PC: the panel folds into a thin strip on the right (remembered); phone: it opens and closes below the video
const isPC = () => matchMedia('(min-width:900px)').matches;
function setFolded(f) {
  $('caps').classList.toggle('folded', f);
  if (isPC()) $('capsToggle').setAttribute('aria-expanded', String(!f));
  $('capsToggle').title = f ? 'Show captures' : 'Hide captures';
}
setFolded(load('capsFolded') === '1');
$('capsToggle').addEventListener('click', () => {
  if (!isPC()) return togglePanel($('capsToggle'), $('caps'), 'open');
  const f = !$('caps').classList.contains('folded');
  setFolded(f);
  store('capsFolded', f ? '1' : '0');
});
function updateHint() {
  $('hint').textContent = `Tap ← → to step ${fmtInt(S.step)} frame${S.step === 1 ? '' : 's'} · hold to keep stepping`;
}
$('stepSeg').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  closePops();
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
  if (save) reencodeAll();
}
// Switching PNG/JPEG converts the captures you already have, one at a time, in the background.
// Saving waits for this, so it never has to convert everything at the moment you tap Save
// (on iPhone that took too long and the share sheet was refused).
let reencoding = false;
async function reencodeAll() {
  if (reencoding) return;
  reencoding = true;
  try {
    for (;;) {
      const c = caps.find((x) => !x.gone && x.blob && !x.busy && x.fmt !== S.fmt);
      if (!c) break;
      const fmt = S.fmt;
      c.busy = true;
      if (c.el) c.el.classList.add('busy');
      try {
        c.blob = await convert(c.blob, fmt);
        c.fmt = fmt;
        keepCap(c);
      } catch (e) { console.error('convert', e); }
      c.busy = false;
      if (c.el) c.el.classList.remove('busy');
      updateSummary();
      flushWaiters();
    }
  } finally { reencoding = false; flushWaiters(); }
}
$('fmtSeg').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setFmt(b.dataset.fmt); });

// ---------- timeline scrubbing ----------
const tl = $('tl');
function scrubTo(e) {
  const r = tl.getBoundingClientRect();
  const ratio = clamp((e.clientX - r.left) / r.width, 0, 1);
  let f = ratio * lastFrame();
  const p = nearestMark(f);
  if (p != null && (Math.abs(p - f) / Math.max(1, lastFrame())) * r.width <= SNAP_PX) f = p; // snap to a sharp mark or a capture
  seekFrame(f);
}
tl.addEventListener('pointerdown', (e) => {
  if (!S.ready || e.button !== 0) return;
  e.preventDefault();
  stopHold();
  stopScan();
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
  renderSharp();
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

// auto = true when "Capture sharp" grabs frames in a batch: no flash, no duplicate warning.
function capture(auto = false) {
  if (!S.ready) return false;
  const w = video.videoWidth, h = video.videoHeight;
  if (!w || !h || video.readyState < 2) { toast('Frame not ready yet'); return false; }
  if (encoding > 0 && encoding + w * h > MAX_ENCODING) { toast('Still saving the last captures…', 1200); return false; }

  const frame = S.shown; // exactly what is on screen right now
  const dupe = caps.find((c) => c.vid === S.vid && c.frame === frame);
  if (dupe) { if (!auto) warnDupe(dupe); return false; }
  const time = frameStart(frame);
  const side = S.rot % 180 !== 0;
  const W = side ? h : w, H = side ? w : h; // size of the saved image after rotation
  const full = document.createElement('canvas');
  full.width = W; full.height = H;
  try {
    const g = ctx2d(full);
    if (S.rot) { g.translate(W / 2, H / 2); g.rotate(S.rot * Math.PI / 180); g.translate(-w / 2, -h / 2); }
    g.drawImage(video, 0, 0, w, h);
  } catch (e) {
    toast('Could not capture this frame');
    return false;
  }

  // thumbnail drawn straight away from the big canvas
  const th = document.createElement('canvas');
  const scale = 160 / Math.max(W, H);
  th.width = Math.max(1, Math.round(W * scale)); th.height = Math.max(1, Math.round(H * scale));
  th.getContext('2d').drawImage(full, 0, 0, th.width, th.height);

  const c = { id: ++capSeq, vid: S.vid, base: S.name, blob: null, fmt: S.fmt, w: W, h: H, frame, time, el: null, busy: true, saved: false };
  caps.push(c);
  addThumb(c, th);
  if (!auto) flash();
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
    keepCap(c);
    updateSummary();
    flushWaiters();
  };
  try { full.toBlob(done, type, 0.95); } catch (e) { done(null); }
  return true;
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
$('shutterBtn').addEventListener('click', () => { stopScan(); capture(); });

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
  el.addEventListener('click', () => { if (c.vid === S.vid && S.ready) { stopScan(); if (!video.paused) video.pause(); seekFrame(c.frame); } });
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
  c.gone = true;
  Keep.del(c.id).catch(() => {});
  markNewest(); renderTicks(); updateCount(); updateSummary();
}
function undoLast() {
  if (!caps.length) return;
  let newest = caps[0];
  for (const c of caps) if (c.id > newest.id) newest = c;
  removeCap(newest.id);
}
$('undoBtn').addEventListener('click', undoLast);

// ---------- keeping captures on this device (survives reloads and iPhone closing the app) ----------
let keepWarned = false;
function keepCap(c) {
  if (c.gone || !c.blob) return;
  const rec = { id: c.id, vid: c.vid, base: c.base, blob: c.blob, fmt: c.fmt, w: c.w, h: c.h, frame: c.frame, time: c.time, saved: c.saved };
  Keep.put(rec).then(() => {
    if (c.gone) Keep.del(c.id).catch(() => {}); // deleted while it was being written
  }).catch(() => {
    if (keepWarned) return;
    keepWarned = true;
    toast('Couldn’t keep captures on this device. Save them soon.', 4500);
  });
}
function markSaved(ids) {
  const set = new Set(ids);
  for (const c of caps) if (set.has(c.id) && !c.saved) { c.saved = true; keepCap(c); }
}
// Warn before closing the tab while some captures are not saved yet (PC browsers show this).
window.addEventListener('beforeunload', (e) => {
  if (!caps.some((c) => !c.saved)) return;
  e.preventDefault();
  e.returnValue = '';
});

async function thumbFrom(blob, w, h) {
  const th = document.createElement('canvas');
  const scale = 160 / Math.max(w, h);
  th.width = Math.max(1, Math.round(w * scale)); th.height = Math.max(1, Math.round(h * scale));
  try {
    const bmp = await createImageBitmap(blob, { resizeWidth: th.width, resizeHeight: th.height, resizeQuality: 'medium' });
    th.getContext('2d').drawImage(bmp, 0, 0, th.width, th.height);
    bmp.close && bmp.close();
  } catch (e) { /* keep a blank thumbnail; the file itself is fine */ }
  return th;
}

let keptRecs = [];
async function checkKept() {
  try { keptRecs = (await Keep.all()).filter((r) => r && r.blob && !caps.some((c) => c.id === r.id)); }
  catch (e) { return; }
  if (!keptRecs.length) return;
  const n = keptRecs.length, unsaved = keptRecs.filter((r) => !r.saved).length;
  const names = new Set(keptRecs.map((r) => r.base));
  $('keptText').textContent = `${fmtInt(n)} capture${n === 1 ? '' : 's'} kept from last time`
    + (names.size === 1 ? ` (${[...names][0]})` : '')
    + (unsaved ? ` · ${fmtInt(unsaved)} not saved yet` : '');
  $('keptBar').hidden = false;
}
$('keptRestore').addEventListener('click', async () => {
  const recs = keptRecs.sort((a, b) => a.id - b.id);
  keptRecs = [];
  $('keptBar').hidden = true;
  for (const r of recs) {
    if (caps.some((c) => c.id === r.id)) continue;
    const c = Object.assign({}, r, { el: null, busy: false });
    caps.push(c);
    addThumb(c, await thumbFrom(r.blob, r.w, r.h));
    c.el.classList.remove('busy', 'drop');
  }
  renderTicks(); updateCount();
  toast(`Restored ${recs.length} capture${recs.length === 1 ? '' : 's'}`);
});
$('keptDiscard').addEventListener('click', async () => {
  const unsaved = keptRecs.filter((r) => !r.saved).length;
  if (unsaved && !confirm(`${unsaved} of these were never saved. Delete them for good?`)) return;
  const recs = keptRecs;
  keptRecs = [];
  $('keptBar').hidden = true;
  for (const r of recs) await Keep.del(r.id).catch(() => {});
});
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
  updateSharpUI();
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

async function decodeImg(blob) {
  if (window.createImageBitmap) { try { return await createImageBitmap(blob); } catch (e) { /* fall back below */ } }
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return img;
  } finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
}
async function convert(blob, fmt) {
  const bmp = await decodeImg(blob);
  const cv = document.createElement('canvas');
  cv.width = bmp.naturalWidth || bmp.width; cv.height = bmp.naturalHeight || bmp.height;
  const g = ctx2d(cv);
  if (fmt === 'jpeg') { g.fillStyle = '#000'; g.fillRect(0, 0, cv.width, cv.height); }
  g.drawImage(bmp, 0, 0);
  bmp.close && bmp.close();
  const out = await new Promise((r) => cv.toBlob(r, fmt === 'jpeg' ? 'image/jpeg' : 'image/png', 0.95));
  cv.width = cv.height = 0;
  if (!out) throw new Error('convert failed');
  return out;
}
function fileName(c, fmt, used) {
  const x = splitTime(c.time) || { h: 0, m: 0, s: 0 };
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
    out.push({ name: fileName(c, fmt, used), blob, id: c.id });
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
  markSaved(files.map((f) => f.id));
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
  markSaved(files.map((f) => f.id));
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
  if (prepared && prepared.key === key) { shareFiles(prepared.files, prepared.ids); return; }
  guarded(async () => {
    const t0 = performance.now();
    const built = await buildFiles(S.fmt, prog('Preparing'));
    const files = built.map((f) => new File([f.blob], f.name, { type: f.blob.type }));
    const ids = built.map((f) => f.id);
    if (!(navigator.canShare && navigator.canShare({ files }))) {
      const zip = await Zip.build(built);
      download(zip, zipName());
      markSaved(ids);
      return;
    }
    if (performance.now() - t0 > 900) {
      prepared = { key, files, ids };
      toast('Ready. Tap Save all again.', 4000);
      return;
    }
    await shareFiles(files, ids);
  });
});
async function shareFiles(files, ids) {
  try {
    await navigator.share({ files });
    prepared = null;
    markSaved(ids);
  } catch (e) {
    if (e && e.name === 'AbortError') return; // closed the share sheet
    if (e && e.name === 'NotAllowedError') {
      prepared = { key: caps.map((c) => c.id).join(',') + '|' + S.fmt, files, ids };
      toast('Ready. Tap Save all again.', 4000);
      return;
    }
    toast('Sharing failed: ' + (e && e.message ? e.message : 'unknown error'), 4000);
  }
}

// ---------- sharpness: "Sharpest nearby", range, sharp marks, capture sharp ----------
// How sharpness is measured: shrink the frame to 320 px wide, make it grey, and compare every pixel
// with its 4 neighbours (a "Laplacian"). Crisp edges give big differences, blur gives small ones.
// The score is how much those differences vary. Scores only mean something next to nearby frames
// of the same shot, so every decision below compares a frame with its neighbours, never across the video.
const SH = {
  vid: null,
  scores: null,               // Float32Array, one score per frame, NaN = not scored yet
  range: { a: null, b: null },// range start / end frame (null = video start / end)
  picking: false,             // Select range was clicked once: the next click sets the end
  marks: false,               // show sharp marks on the timeline and snap to them
  pick: 'some',               // few | some | many
  peaks: [],                  // [{ f, r }] sharp frames in the range, sorted by frame (r = how much sharper than its neighbours)
  near: null,                 // last "Sharpest nearby" window { vid, a, b, best, center }
  job: null,                  // running scan or batch capture { kind, stop, muted, rate }
};
const PICK = { best: 1.0, few: 1.3, some: 1.12, many: 1.0 }; // how much sharper than the neighbourhood a mark must be
const TOP_RATIO = 1.3;        // marks at least this much sharper are drawn brighter
const SNAP_PX = 12;           // scrubbing this close to a mark snaps onto it
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isNum = (v) => v === v; // false for NaN
const setMsg = (t) => { $('sharpMsg').textContent = t; };
const curFrame = () => (S.playing ? S.shown : S.cur);

function resetSharp() {
  SH.vid = null; SH.scores = null; SH.range = { a: null, b: null }; SH.picking = false;
  SH.peaks = []; SH.near = null; SH.marks = false; SH.swept = null;
  setMsg(''); renderSharp(); updateSharpUI();
}
function sharpScores() {
  if (SH.vid !== S.vid || !SH.scores || SH.scores.length !== S.frames) {
    SH.vid = S.vid; SH.scores = new Float32Array(S.frames).fill(NaN);
  }
  return SH.scores;
}
function curRange() {
  let a = SH.range.a == null ? 0 : SH.range.a;
  let b = SH.range.b == null ? lastFrame() : SH.range.b;
  a = clamp(a, 0, lastFrame()); b = clamp(b, 0, lastFrame());
  return a <= b ? { a, b } : { a: b, b: a };
}

// --- scoring the frame that is on screen ---
let scoreCv = null, scoreCtx = null, scoreY = null;
function scoreNow() {
  if (video.readyState < 2) return NaN;
  return scoreImage(video, video.videoWidth, video.videoHeight);
}
// Score any picture: the video element or a decoded VideoFrame.
function scoreImage(src, w, h) {
  if (!w || !h) return NaN;
  const cw = Math.min(w, 320), ch = Math.max(3, Math.round((cw * h) / w));
  if (!scoreCv) scoreCv = document.createElement('canvas');
  if (scoreCv.width !== cw || scoreCv.height !== ch || !scoreCtx) {
    scoreCv.width = cw; scoreCv.height = ch;
    scoreCtx = scoreCv.getContext('2d', { willReadFrequently: true });
    scoreY = new Float32Array(cw * ch);
  }
  let d;
  try { scoreCtx.drawImage(src, 0, 0, cw, ch); d = scoreCtx.getImageData(0, 0, cw, ch).data; } catch (e) { return NaN; }
  const y = scoreY, n = cw * ch;
  for (let i = 0, j = 0; i < n; i++, j += 4) y[i] = 0.299 * d[j] + 0.587 * d[j + 1] + 0.114 * d[j + 2];
  let sum = 0, sq = 0, cnt = 0;
  for (let r = 1; r < ch - 1; r++) {
    const o = r * cw;
    for (let c = 1; c < cw - 1; c++) {
      const i = o + c;
      const l = 4 * y[i] - y[i - 1] - y[i + 1] - y[i - cw] - y[i + cw];
      sum += l; sq += l * l; cnt++;
    }
  }
  const m = sum / cnt;
  return sq / cnt - m * m;
}

// --- moving the video around while a job runs ---
// Resolves true when the frame loaded, false when it took longer than ms.
function seekWait(t, ms = 4000) {
  return new Promise((res) => {
    let done = false;
    const fin = (ok) => { if (done) return; done = true; clearTimeout(to); video.removeEventListener('seeked', onSeeked); res(ok); };
    const onSeeked = () => fin(true);
    const to = setTimeout(() => fin(false), ms);
    video.addEventListener('seeked', onSeeked);
    try { video.currentTime = t; } catch (e) { fin(false); }
  });
}
// Jump to time t and wait until that frame is loaded and painted. Resolves false when it took
// longer than ms (the caller skips that frame). The paint callback is set up before the jump,
// because the browser often paints the new frame before it reports "seeked".
function loadFrame(t, ms) {
  return new Promise((res) => {
    let done = false, seeked = false, shown = false, grace = null;
    const fin = (ok) => {
      if (done) return; done = true; clearTimeout(to); clearTimeout(grace);
      video.removeEventListener('seeked', onSeeked); res(ok);
    };
    const onSeeked = () => {
      seeked = true;
      if (shown || !hasRVFC) return fin(true);
      grace = setTimeout(() => fin(true), 60); // painted but no callback (some phones): go on
    };
    const to = setTimeout(() => fin(false), ms);
    if (hasRVFC) video.requestVideoFrameCallback(() => { shown = true; if (seeked) fin(true); });
    video.addEventListener('seeked', onSeeked);
    try { video.currentTime = t; } catch (e) { fin(false); }
  });
}
// Wait until the new frame is really painted (needed on iPhone), but never long.
function painted() {
  return new Promise((res) => {
    let done = false;
    const fin = () => { if (!done) { done = true; res(); } };
    if (hasRVFC) video.requestVideoFrameCallback(fin);
    setTimeout(fin, hasRVFC ? 150 : 40);
  });
}
function startJob(kind) {
  stopHold();
  S.pendingT = null;
  if (!video.paused) video.pause();
  const job = { kind, stop: false, muted: video.muted, rate: video.playbackRate, from: curFrame() };
  SH.job = job;
  updateSharpUI();
  return job;
}
function endJob(job) {
  if (SH.job === job) {
    SH.job = null;
    if (!video.paused) video.pause();
    video.playbackRate = job.rate; video.muted = job.muted;
  }
  updateSharpUI();
  lastRender = ''; render();
}
// Any user action (step, scrub, play, capture, open) stops a running job straight away.
// back = true (the Stop button) also returns to the frame you were on before the scan.
function stopScan(back = false) {
  const job = SH.job;
  if (!job) return;
  job.stop = true;
  SH.job = null;
  try { video.pause(); } catch (e) { /* ignore */ }
  video.playbackRate = job.rate; video.muted = job.muted;
  // the scan moved the video on its own: hand control back to the normal seek queue
  S.playing = false; S.inFlight = false; S.pendingT = null;
  S.shown = frameAt(video.currentTime);
  S.cur = S.shown;
  if (back) seekFrame(job.from);
  setMsg('Stopped');
  updateSharpUI();
  lastRender = ''; render();
}

// Fast way (MP4 / MOV with a frame index): read each frame's data straight from the file and
// decode it with the browser's video decoder (WebCodecs), in order, without touching the video
// on screen. Every frame in the range gets scored, each decoded once.
// Returns true = done, false = stopped, null = not possible here (the caller jumps to frames instead).
const DEC_STALL = 4000;       // ms without a new frame: the decoder is stuck, give up on it
async function decodeScan(job, a, b, label) {
  const info = S.info;
  if (!('VideoDecoder' in window)) { job.why = 'no decoder'; return null; }
  if (!info || !info.samples || !info.codec || !S.file) { job.why = 'no frame index'; return null; }
  const sm = info.samples, n = sm.sizes.length;
  const config = { codec: info.codec.codec, codedWidth: info.codec.width, codedHeight: info.codec.height, description: info.codec.description };
  try { if (!(await VideoDecoder.isConfigSupported(config)).supported) { job.why = info.codec.codec.slice(0, 4) + ' not supported'; return null; } }
  catch (e) { job.why = 'decoder check failed'; return null; }
  if (job.stop) return false;

  // which samples to decode: every frame shown in [a, b], starting from the keyframe before them
  const eps = 0.25 / S.fps;
  const tA = frameStart(a) - eps, tB = frameStart(b) + eps;
  let lo = Infinity, hi = -1, want = 0;
  for (let i = 0; i < n; i++) { const t = sm.cts[i]; if (t >= tA && t <= tB) { if (i < lo) lo = i; hi = i; want++; } }
  if (hi < 0) { job.why = 'no frames in range'; return null; }
  while (lo > 0 && !sm.sync[lo]) lo--;

  const scores = sharpScores();
  let got = 0, failed = null, lastOut = performance.now();
  const dec = new VideoDecoder({
    output: (fr) => {
      lastOut = performance.now();
      try {
        const t = fr.timestamp / 1e6;
        if (!job.stop && t >= tA && t <= tB) {
          const f = frameAt(t);
          const v = scoreImage(fr, fr.displayWidth, fr.displayHeight);
          if (f >= a && f <= b && isNum(v)) scores[f] = v;
          got++;
          showProgress(job, (got / want) * 100, label);
        }
      } finally { fr.close(); }
    },
    error: (e) => { failed = failed || e || 'decoder error'; },
  });
  const stalled = () => performance.now() - lastOut > DEC_STALL;
  const waitQueue = () => new Promise((r) => { const tm = setTimeout(r, 50); dec.ondequeue = () => { clearTimeout(tm); r(); }; });
  try {
    dec.configure(config);
    let i = lo;
    while (i <= hi && !job.stop && !failed) {
      // read a block of neighbouring frames in one go (at most 8 MB)
      let j = i, start = sm.offsets[i], end = start + sm.sizes[i];
      while (j + 1 <= hi) {
        const o = sm.offsets[j + 1], e = o + sm.sizes[j + 1];
        if (o < end || o - end > (1 << 20) || e - start > (8 << 20)) break;
        j++; end = e;
      }
      const buf = new Uint8Array(await S.file.slice(start, end).arrayBuffer());
      if (buf.length < end - start) { failed = 'short read'; break; }
      for (let k = i; k <= j && !job.stop && !failed; k++) {
        while (dec.decodeQueueSize > 12 && !job.stop && !failed) {
          await waitQueue();
          if (stalled()) failed = 'stalled';
        }
        if (job.stop || failed) break;
        const o = sm.offsets[k] - start;
        dec.decode(new EncodedVideoChunk({
          type: sm.sync[k] ? 'key' : 'delta', timestamp: Math.round(sm.cts[k] * 1e6), data: buf.subarray(o, o + sm.sizes[k]),
        }));
        lastOut = Math.max(lastOut, performance.now() - DEC_STALL / 2); // feeding counts as alive for a moment
      }
      i = j + 1;
    }
    if (!job.stop && !failed) {
      let flushed = false;
      dec.flush().then(() => { flushed = true; }, (e) => { failed = failed || e; });
      while (!flushed && !failed && !job.stop) { await sleep(50); if (stalled()) failed = 'stalled'; }
    }
  } catch (e) { failed = failed || e; }
  try { dec.close(); } catch (e) { /* already closed */ }
  if (job.stop) return false;
  // Decoded and seeked frames can score a little differently (colour conversion), so never mix
  // them: when the decoder gives up, clear the range and let the caller score it all by seeking.
  if (failed || got < want * 0.9) {
    console.warn('Find sharp: decoder gave up, jumping to frames instead:', failed || `${got}/${want} frames`);
    for (let f = a; f <= b; f++) scores[f] = NaN;
    job.why = failed ? 'decoder ' + String(failed && failed.message || failed).slice(0, 24) : `decoded ${got}/${want}`;
    return null;
  }
  // frames the decoder never gave back (rare): score 0 so they never count as sharp
  for (let f = a; f <= b; f++) if (!isNum(scores[f])) scores[f] = 0;
  return true;
}

// Score frames from a to b, without playing the video: jump straight to frames and score each one.
// Pass 1 ("coarse") jumps to every Nth frame. Pass 2 ("refine") jumps to the frames right next to
// each likely sharp spot, so the real sharpest frame is found. Frames far from any sharp spot are
// never visited. A frame that does not load within FRAME_WAIT ms is skipped, never waited on.
// full = true scores every frame (used by "Sharpest nearby", which only looks at ~1 second).
const FRAME_WAIT = 1200;      // ms to wait for one frame before skipping it
const MAX_SKIPS = 12;         // this many skipped frames in a row: the video stopped answering, give up
const COARSE_MAX = 1200;      // most frames pass 1 may visit (longer videos use a bigger step)
const FILL_ALL_MAX = 120;     // if this few frames are left unscored, check every one of them
function sweptArr() {
  if (!SH.swept || SH.swept.length !== S.frames || SH.sweptVid !== S.vid) { SH.swept = new Uint8Array(S.frames); SH.sweptVid = S.vid; }
  return SH.swept;
}
async function scanFrames(job, a, b, label, full = false) {
  const scores = sharpScores();
  b = Math.min(b, lastFrame()); // never past the real end
  if (b < a) return true;
  const span = b - a + 1;
  let skippedInRow = 0;

  // Score frame i. Returns false when the job should end (stopped, or the video stopped answering).
  const visit = async (i) => {
    if (isNum(scores[i])) return true;
    const t = seekTimeFor(i);
    if (S.dur > 0 && t > S.dur) { scores[i] = 0; return true; }
    const ok = await loadFrame(t, FRAME_WAIT);
    if (job.stop) return false;
    if (!ok) {
      scores[i] = 0; // could not load in time: skip it (0 = never a sharp mark)
      if (++skippedInRow >= MAX_SKIPS) { job.note = 'Video stopped answering · press Find sharp to try again'; return false; }
      return true;
    }
    skippedInRow = 0;
    const v = scoreNow();
    const f = frameAt(video.currentTime);
    if (f >= a && f <= b && isNum(v) && !isNum(scores[f])) scores[f] = v;
    if (!isNum(scores[i])) scores[i] = isNum(v) ? v : 0; // landed one off (iPhone): close enough
    return true;
  };
  const runList = async (list, from, to) => {
    for (let k = 0; k < list.length; k++) {
      if (!(await visit(list[k]))) return false;
      showProgress(job, from + ((k + 1) / list.length) * (to - from), label);
    }
    return true;
  };

  showProgress(job, 0, label);
  if (!full) {
    const r = await decodeScan(job, a, b, label);
    if (r === true) { showProgress(job, 100, label); const sw = sweptArr(); for (let j = a; j <= b; j++) sw[j] = 1; }
    if (r !== null) return r;
    job.pct = -1; showProgress(job, 0, label); // decoder not possible: jump to frames instead
  }
  if (full) {
    // a window only partly scored (e.g. at the edge of a decoded range): rescore all of it the same way
    let some = false, all = true;
    for (let i = a; i <= b; i++) { if (isNum(scores[i])) some = true; else all = false; }
    if (some && !all) for (let i = a; i <= b; i++) scores[i] = NaN;
    const list = [];
    for (let i = a; i <= b; i++) if (!isNum(scores[i])) list.push(i);
    const ok = await runList(list, 0, 100);
    if (ok) { const sw = sweptArr(); for (let j = a; j <= b; j++) sw[j] = 1; }
    return ok;
  }

  // --- pass 1: about 5 frames a second (each jump is slow on a phone, so keep them few) ---
  const N = Math.max(Math.round(S.fps / 5), 2, Math.ceil(span / COARSE_MAX)); // step between frames in pass 1
  const coarse = [];
  for (let i = a; i <= b; i += N) if (!isNum(scores[i])) coarse.push(i);
  if (coarse[coarse.length - 1] !== b && !isNum(scores[b])) coarse.push(b);
  if (!(await runList(coarse, 0, 60))) return false;

  // --- pass 2: around the best spots only, first every few frames, then every frame next to the best ---
  const want = [];
  const gaps = [];
  for (let j = a; j <= b && gaps.length <= FILL_ALL_MAX; j++) if (!isNum(scores[j])) gaps.push(j);
  if (gaps.length <= FILL_ALL_MAX) {
    want.push(...gaps); // only a few left: just check all of them
  } else {
    const spots = [];
    for (let k = 0; k < coarse.length; k++) {
      const i = coarse[k], v = scores[i];
      const l = scores[coarse[k - 1]], r = scores[coarse[k + 1]];
      if (v > 1 && !(l > v) && !(r > v)) spots.push(i);
    }
    spots.sort((x, y) => scores[y] - scores[x]);
    spots.length = Math.min(spots.length, Math.max(4, Math.ceil(coarse.length / 6))); // about one close look per second
    const S2 = Math.max(1, Math.round(N / 3));
    for (const c of spots) {
      if (job.stop) return false;
      const mid = [];
      for (let j = Math.max(a, c - N + S2); j <= Math.min(b, c + N - S2); j += S2) if (!isNum(scores[j])) mid.push(j);
      for (const j of mid) if (!(await visit(j))) return false;
      let best = c;
      for (let j = Math.max(a, c - N); j <= Math.min(b, c + N); j++) if (scores[j] > scores[best]) best = j;
      for (let j = Math.max(a, best - S2); j <= Math.min(b, best + S2); j++) if (!isNum(scores[j])) want.push(j);
      showProgress(job, 60 + ((spots.indexOf(c) + 1) / spots.length) * 30, label);
    }
  }
  want.sort((x, y) => x - y);
  const ok = await runList(want, 90, 100);
  if (ok) { showProgress(job, 100, label); const sw = sweptArr(); for (let j = a; j <= b; j++) sw[j] = 1; }
  return ok;
}
// Progress: "Scanning 45%" in the message, "Stop 45%" and a filling bar on the running button.
function showProgress(job, pct, txt) {
  pct = clamp(Math.floor(pct), 0, 100);
  if (job.pct === pct) return;
  job.pct = pct;
  setMsg(`${txt} ${pct}%`);
  if (job.kind === 'find' || job.kind === 'cap') {
    const el = job.kind === 'cap' ? $('capSharpBtn') : $('findBtn');
    el.textContent = `Stop ${pct}%`;
    el.style.setProperty('--p', pct + '%');
  }
}

// --- 1. Sharpest nearby ---
async function sharpestNearby() {
  if (!S.ready) return;
  if (SH.job) { stopScan(); return; }
  const center = curFrame();
  const R = Math.max(3, Math.round(S.fps / 2)); // half a second each side
  const a = clamp(center - R, 0, lastFrame()), b = clamp(center + R, 0, lastFrame());
  const job = startJob('near');
  const ok = await scanFrames(job, a, b, 'Checking', true);
  endJob(job);
  if (!ok) return;
  const s = SH.scores;
  let best = center;
  for (let i = a; i <= b; i++) if (s[i] > s[best] || !isNum(s[best])) best = i;
  const vals = [];
  for (let i = a; i <= b; i++) if (isNum(s[i])) vals.push(s[i]);
  vals.sort((x, y) => x - y);
  const med = vals[vals.length >> 1] || 0;
  SH.near = { vid: S.vid, a, b, best, center };
  if (!(s[best] > 1) || s[best] < med * 1.05) {
    seekFrame(center);
    setMsg('Nearby frames are about equally sharp');
    return;
  }
  seekFrame(best);
  const d = best - center;
  setMsg(d === 0 ? 'This frame is the sharpest nearby' : `Sharpest: F ${fmtInt(best)} (${d > 0 ? '+' : ''}${d})`);
}

$('sharpBtn').addEventListener('click', sharpestNearby);

// --- 2. Range ---
function setRange(which) {
  if (!S.ready) return;
  stopScan();
  if (which === 'sel') {
    // first click sets the start, second click sets the end
    if (!SH.picking) { SH.range = { a: curFrame(), b: null }; SH.picking = true; }
    else { SH.picking = false; which = 'b'; }
  }
  if (which === 'x') { SH.range = { a: null, b: null }; SH.picking = false; }
  else if (which !== 'sel') {
    if (which === 'a') SH.picking = false;
    SH.range[which] = curFrame();
    const { a, b } = SH.range;
    if (a != null && b != null && b < a) SH.range = { a: b, b: a };
  }
  computePeaks(); renderSharp(); updateSharpUI();
  const { a, b } = SH.range;
  if (SH.picking) setMsg(`Start F ${fmtInt(a)}. Go to the end and tap Select range again`);
  else if (a == null && b == null) setMsg('Range cleared: whole video');
  else setMsg(`Range F ${fmtInt(a == null ? 0 : a)} – ${fmtInt(b == null ? lastFrame() : b)}`);
}
$('rangeSeg').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setRange(b.dataset.r); });

// --- 3. Find sharp frames in the range, and the marks ---
// A frame is a sharp mark when it is the sharpest within about 1/8 s either side
// and clearly sharper than the typical frame within 1/2 s either side.
function computePeaks() {
  SH.peaks = [];
  const s = SH.scores;
  if (!s || SH.vid !== S.vid) return;
  const { a, b } = curRange();
  const W = Math.max(2, Math.round(S.fps / 8)), M = Math.max(6, Math.round(S.fps / 2));
  const T = PICK[SH.pick] || PICK.some;
  const buf = [];
  for (let i = a; i <= b; i++) {
    const v = s[i];
    if (!(v > 1)) continue; // not scored, or a flat/black frame
    let ok = true;
    for (let j = Math.max(0, i - W); j <= Math.min(s.length - 1, i + W); j++) {
      if (j !== i && (s[j] > v || (s[j] === v && j < i))) { ok = false; break; }
    }
    if (!ok) continue;
    buf.length = 0;
    for (let j = Math.max(0, i - M); j <= Math.min(s.length - 1, i + M); j++) if (isNum(s[j])) buf.push(s[j]);
    buf.sort((x, y) => x - y);
    const r = v / buf[buf.length >> 1];
    if (r >= T) SH.peaks.push({ f: i, r, v });
  }
  if (SH.pick === 'best' && SH.peaks.length > 1) {
    // only the single sharpest frame in the range
    SH.peaks = [SH.peaks.reduce((m, p) => (p.v > m.v ? p : m))];
  }
}
// true when the whole range has been scanned
function rangeScanned() {
  if (!SH.swept || SH.sweptVid !== S.vid || SH.swept.length !== S.frames) return false;
  const { a, b } = curRange();
  for (let i = a; i <= b; i++) if (!SH.swept[i]) return false;
  return true;
}
function renderSharp() {
  const band = $('tlRange');
  const { a: ra, b: rb } = SH.range;
  const last = Math.max(1, lastFrame());
  if (S.ready && (ra != null || rb != null)) {
    const { a, b } = curRange();
    band.hidden = false;
    band.style.left = (a / last) * 100 + '%';
    band.style.width = ((b - a) / last) * 100 + '%';
    band.classList.toggle('open', rb == null);
  } else band.hidden = true;
  const box = $('sharpMarks');
  box.textContent = '';
  if (!S.ready || !SH.marks || SH.vid !== S.vid) return;
  const frag = document.createDocumentFragment();
  for (const p of SH.peaks) {
    const m = document.createElement('div');
    m.className = 'smark' + (p.r >= TOP_RATIO ? ' top' : '');
    m.style.left = (p.f / last) * 100 + '%';
    frag.appendChild(m);
  }
  box.appendChild(frag);
}
function nearestPeak(f) {
  if (!SH.marks || SH.vid !== S.vid || !SH.peaks.length) return null;
  const P = SH.peaks;
  let lo = 0, hi = P.length - 1;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (P[mid].f < f) lo = mid + 1; else hi = mid; }
  let best = P[lo].f;
  if (lo > 0 && Math.abs(P[lo - 1].f - f) < Math.abs(best - f)) best = P[lo - 1].f;
  return best;
}
// nearest mark of either kind: a sharp frame found by Find sharp, or a captured frame
function nearestMark(f) {
  let best = nearestPeak(f);
  for (const c of caps) if (c.vid === S.vid && (best == null || Math.abs(c.frame - f) < Math.abs(best - f))) best = c.frame;
  return best;
}
function jumpPeak(dir) {
  if (!S.ready || !SH.marks || !SH.peaks.length) { toast('Turn on sharp marks first (Find sharp)'); return; }
  stopScan(); stopHold();
  if (!video.paused) video.pause();
  const c = curFrame();
  const P = SH.peaks;
  const p = dir > 0 ? P.find((x) => x.f > c) : [...P].reverse().find((x) => x.f < c);
  if (p) seekFrame(p.f); else toast(dir > 0 ? 'No more sharp marks after this' : 'No sharp marks before this');
}
function uncapturedPeaks() {
  return SH.peaks.filter((p) => !caps.some((c) => c.vid === S.vid && c.frame === p.f));
}
function peakMsg() {
  const n = SH.peaks.length;
  const top = SH.peaks.filter((p) => p.r >= TOP_RATIO).length;
  return n ? `${fmtInt(n)} sharp frame${n === 1 ? '' : 's'}${top ? ` · ${fmtInt(top)} standout` : ''}` : 'No frames stand out here';
}
async function findSharp() {
  if (!S.ready) return;
  if (SH.job) { stopScan(true); computePeaks(); renderSharp(); return; }
  const { a, b } = curRange();
  SH.marks = true;
  const job = startJob('find');
  const ok = await scanFrames(job, a, b, 'Scanning');
  if (ok) seekFrame(job.from); // go back to where you were
  endJob(job);
  computePeaks();
  renderSharp(); updateSharpUI();
  setMsg((ok ? peakMsg() : (job.note || 'Stopped') + (SH.peaks.length ? ' · ' + peakMsg() : '')) + (job.why ? ` · slow scan: ${job.why}` : ''));
}
$('findBtn').addEventListener('click', findSharp);


function setPick(p, save = true) {
  SH.pick = PICK[p] ? p : 'some';
  if (save) store('fw.pick', SH.pick);
  computePeaks(); renderSharp(); updateSharpUI();
  if (save && SH.scores) setMsg(peakMsg());
}
$('pickSeg').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) { setPick(b.dataset.pick); closePops(); } });

// --- 4. Capture every sharp frame in the range ---
async function captureSharp() {
  if (SH.job) { stopScan(true); return; }
  if (!S.ready) return;
  if (!rangeScanned()) {
    // not scanned yet: scan the range first, then capture what it found
    await findSharp();
    if (!rangeScanned()) return; // stopped
  }
  const list = uncapturedPeaks();
  if (!list.length) { setMsg(SH.peaks.length ? 'All sharp frames here are captured' : 'No frames stand out here'); return; }
  if (list.length > 40 && !confirm(`Capture ${list.length} frames? They stay in memory until you save them.`)) return;
  const job = startJob('cap');
  let n = 0;
  for (const p of list) {
    if (job.stop) break;
    const px = video.videoWidth * video.videoHeight;
    while (!job.stop && encoding > 0 && encoding + px > MAX_ENCODING) await sleep(50); // let earlier captures finish saving
    if (job.stop) break;
    await seekWait(seekTimeFor(p.f)); await painted();
    if (job.stop) break;
    S.cur = S.shown; lastRender = ''; render();
    if (capture(true)) n++;
    setMsg(`Capturing ${n} / ${list.length}`);
  }
  endJob(job);
  if (n) flash();
  setMsg(`Captured ${fmtInt(n)} sharp frame${n === 1 ? '' : 's'}`);
}
$('capSharpBtn').addEventListener('click', captureSharp);

function updateSharpUI() {
  const on = S.ready;
  const job = SH.job;
  $('sharpBtn').disabled = !on || (job && job.kind !== 'near');
  $('sharpBtn').classList.toggle('run', !!job && job.kind === 'near');
  document.querySelectorAll('#rangeSeg button').forEach((b) => {
    b.disabled = !on;
    const r = b.dataset.r;
    if (r !== 'sel') return;
    const { a: ra, b: rb } = SH.range;
    b.classList.toggle('on', ra != null || rb != null);
    b.classList.toggle('picking', SH.picking);
    b.textContent = SH.picking ? `F ${fmtInt(ra)} → set end`
      : ra != null || rb != null ? `F ${fmtInt(ra == null ? 0 : ra)} – ${fmtInt(rb == null ? lastFrame() : rb)}`
      : 'Select range';
  });
  const fb = $('findBtn');
  fb.disabled = !on || (job && job.kind !== 'find' && job.kind !== 'cap');
  fb.classList.toggle('run', !!job && job.kind === 'find');
  // once this range is scanned, the button offers a fresh scan instead
  if (!(job && job.kind === 'find')) { fb.textContent = on && rangeScanned() ? 'Refind sharp' : 'Find sharp'; fb.style.removeProperty('--p'); }
  else if (!/^Stop/.test(fb.textContent)) fb.textContent = 'Stop';
  document.querySelectorAll('#pickSeg button').forEach((b) => { b.disabled = !on; b.classList.toggle('on', b.dataset.pick === SH.pick); });
  $('pickPopVal').textContent = SH.pick[0].toUpperCase() + SH.pick.slice(1);
  $('pickPopBtn').disabled = !on;
  const cb = $('capSharpBtn');
  cb.classList.toggle('run', !!job && job.kind === 'cap');
  if (job && job.kind === 'cap') { cb.hidden = false; if (!/^Stop/.test(cb.textContent)) cb.textContent = 'Stop'; cb.disabled = false; }
  else {
    cb.style.removeProperty('--p');
    const scanned = on && rangeScanned();
    const n = scanned && SH.vid === S.vid ? uncapturedPeaks().length : 0;
    const inRange = SH.range.a != null || SH.range.b != null;
    cb.hidden = !scanned; // only offered after Find sharp has scanned this range
    cb.textContent = !scanned ? (inRange ? 'Capture sharp in range' : 'Capture sharp')
      : SH.pick === 'best' ? (n ? 'Capture sharpest' : 'Sharpest captured')
      : n ? `Capture ${fmtInt(n)} sharp`
      : SH.peaks.length ? 'All sharp captured' : 'No sharp frames here';
    cb.disabled = !on || !!job || (scanned && !n);
  }
}

// ---------- rotate ----------
// Turns the picture inside the frame (the frame itself stays put). Captures come out turned too.
function setRot(deg) {
  S.rot = ((deg % 360) + 360) % 360;
  $('rotDeg').textContent = S.rot + '°';
  $('rotBtn').classList.toggle('on', S.rot !== 0);
  layoutRot();
}
function layoutRot() {
  const st = video.style;
  if (!S.rot) {
    video.classList.remove('rot');
    st.width = st.height = st.transform = '';
    return;
  }
  const wrap = $('videoWrap');
  const side = S.rot % 180 !== 0;
  // Sideways: give the video the frame's size swapped, so after turning it fills the frame.
  const bw = side ? wrap.clientHeight : wrap.clientWidth;
  const bh = side ? wrap.clientWidth : wrap.clientHeight;
  video.classList.add('rot');
  st.width = bw + 'px'; st.height = bh + 'px';
  st.transform = `translate(-50%, -50%) rotate(${S.rot}deg)`;
}
function rotate(dir) {
  if (!S.ready) return;
  setRot(S.rot + dir * 90);
  toast(S.rot ? `Rotated ${S.rot}° · captures are saved turned` : 'Rotation off');
}
$('rotBtn').addEventListener('click', (e) => rotate(e.shiftKey ? -1 : 1));
if ('ResizeObserver' in window) new ResizeObserver(layoutRot).observe($('videoWrap'));
else window.addEventListener('resize', layoutRot);

// ---------- keyboard (PC) ----------
function typing(e) {
  const t = e.target;
  return $('stepDialog').open || (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable));
}
window.addEventListener('keydown', (e) => {
  if (typing(e) || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.shiftKey && (e.code === 'ArrowLeft' || e.code === 'ArrowRight')) {
    e.preventDefault();
    jumpPeak(e.code === 'ArrowLeft' ? -1 : 1); // Shift + arrow: previous / next sharp mark
    return;
  }
  if (e.code === 'ArrowLeft' || e.code === 'ArrowRight') {
    e.preventDefault();
    if (e.repeat) return; // we run our own hold timer
    const dir = e.code === 'ArrowLeft' ? -1 : 1;
    startHold(dir, $(dir < 0 ? 'prevBtn' : 'nextBtn'));
  } else if (e.code === 'Space') {
    e.preventDefault();
    if (!e.repeat) { stopScan(); capture(); }
  } else if (e.code === 'KeyK') {
    e.preventDefault();
    if (!e.repeat) togglePlay();
  } else if (!e.repeat && e.code === 'KeyS') {
    e.preventDefault(); sharpestNearby();
  } else if (!e.repeat && e.code === 'BracketLeft') {
    e.preventDefault(); setRange('a');
  } else if (!e.repeat && e.code === 'BracketRight') {
    e.preventDefault(); setRange('b');
  } else if (!e.repeat && e.code === 'KeyR') {
    e.preventDefault(); rotate(e.shiftKey ? -1 : 1);
  }
});
window.addEventListener('keyup', (e) => {
  if (e.code === 'ArrowLeft' || e.code === 'ArrowRight') {
    const btn = $(e.code === 'ArrowLeft' ? 'prevBtn' : 'nextBtn');
    if (S.hold && S.hold.btn === btn) stopHold();
  }
  if (e.code === 'Space' && !typing(e)) e.preventDefault();
});

// ---------- never stay broken ----------
window.addEventListener('error', (e) => {
  console.error(e.error || e.message);
  stopHold();
  S.scrubbing = false;
  if (S.inFlight && !video.seeking) S.inFlight = false;
});
window.addEventListener('unhandledrejection', (e) => { console.error(e.reason); });
window.addEventListener('pagehide', stopHold);

// ---------- Sound mode lives on its own page (sound.html) ----------
// It is the only page allowed online (lyrics search). Leaving this page means this page
// is gone; coming back loads it fresh, still with no network at all.
$('weaverBtn').addEventListener('click', () => {
  stopHold(); stopScan();
  location.href = 'sound.html';
});

// ---------- start ----------
setStep(Number(load('fw.step')) || 1, false);
setFmt(load('fw.fmt') || 'png', false);
setPick(load('fw.pick') || 'some', false);
setReady(false);
updateCount();
render();
checkKept();
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('sw.js').catch((e) => console.warn('offline mode unavailable', e));
  // a new version took over: reload once so it shows now, not on the next open
  if (navigator.serviceWorker.controller) {
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => { if (!reloaded) { reloaded = true; location.reload(); } });
  }
}
