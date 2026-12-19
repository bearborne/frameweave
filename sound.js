// Frameweave Sound mode: slow a video down (pitch drops with it), add reverb and bass,
// and show lyrics that follow the song. Can save the result as a new video.
// Effects come from Pitchcraft, the lyrics timing from Letroso. Everything stays on this device.
'use strict';
(() => {
  const $ = (id) => document.getElementById(id);
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  function fmtBytes(b) { return b < 1e6 ? Math.round(b / 1e3) + ' KB' : (b / 1e6).toFixed(1) + ' MB'; }
  function store(key, val) { try { localStorage.setItem(key, val); } catch (e) { /* private mode */ } }
  function load(key) { try { return localStorage.getItem(key); } catch (e) { return null; } }
  function download(blob, name) {
    const a = document.createElement('a');
    const url = URL.createObjectURL(blob);
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
  const sv = $('sVideo');
  const sound = $('sound');
  const body = document.body;
  const SND = { file: null, url: null, key: '', ready: false, dur: 0, rec: null, ready2share: null };
  const mm = (t) => { t = Math.max(0, t || 0); return Math.floor(t / 60) + ':' + pad(Math.floor(t % 60)); };

  let sToastTimer = 0;
  function stoast(msg, ms = 2400) {
    const el = $('sToast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(sToastTimer);
    sToastTimer = setTimeout(() => el.classList.remove('show'), ms);
  }

  // ---------- back to Frames: a fresh, fully offline page ----------
  $('weaverBtn').addEventListener('click', () => {
    if (SND.rec) { stoast('Recording. Press Stop first.'); return; }
    sv.pause();
    location.href = './';
  });

  // ---------- opening a video (or a song) ----------
  $('sOpenBtn').addEventListener('click', () => $('sFileInput').click());
  $('sEmpty').addEventListener('click', () => $('sFileInput').click());
  $('sFileInput').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (file) openSound(file, true);
  });

  // PC: drop a video or song onto the window
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (file) openSound(file, true);
  });

  function setReady(on) {
    SND.ready = on;
    for (const id of ['sPlay', 'sExport', 'lyrTap', 'songAdd']) $(id).disabled = !on;
    if (!lyr.lines.length) $('lyrTap').disabled = true;
    $('sEmpty').hidden = on || !!SND.url;
  }

  function openSound(file, picked) {
    if (SND.rec) { stoast('Recording. Press Stop first.'); return; }
    stopTap(false);
    sv.pause();
    if (SND.url) URL.revokeObjectURL(SND.url);
    SND.file = file;
    SND.key = [file.name, file.size, file.lastModified].join('|');
    SND.base = file.name.replace(/\.[^.]+$/, '') || 'video';
    SND.url = URL.createObjectURL(file);
    SND.ready2share = null;
    vbReset();
    setReady(false);
    $('sEmpty').hidden = true;
    $('sFileName').textContent = file.name;
    $('sFileMeta').textContent = 'Opening…';
    sv.src = SND.url;
    sv.load();
    loadLyrics();
  }
  sv.addEventListener('loadedmetadata', () => {
    SND.dur = isFinite(sv.duration) ? sv.duration : 0;
    $('sDur').textContent = mm(SND.dur);
    const size = sv.videoWidth ? `${sv.videoWidth}×${sv.videoHeight} · ` : 'audio · ';
    $('sFileMeta').textContent = size + mm(SND.dur) + ' · ' + fmtBytes(SND.file.size);
    applyFx();
    setReady(true);
    paintTime();
    paintWin();
    vbPrepare();
  });
  sv.addEventListener('durationchange', () => {
    if (isFinite(sv.duration) && sv.duration) { SND.dur = sv.duration; $('sDur').textContent = mm(SND.dur); }
  });
  sv.addEventListener('error', () => {
    if (!SND.url) return;
    $('sFileMeta').textContent = 'This file can’t be played in this browser';
    stoast('This file can’t be played here. Try an MP4, MOV or MP3.', 4000);
    setReady(false);
    $('sEmpty').hidden = false;
  });

  // ---------- a song on top of the video (like Reels) ----------
  // The video keeps playing as it is; the song starts at SG.start. Video second x plays
  // song second SG.start + x * speed. Drag the gold box on the waveform to pick the part.
  const song = $('sSong');
  const SG = { file: null, url: null, key: '', base: '', dur: 0, start: 0, peaks: null };
  const hasSong = () => !!SG.url && SG.dur > 0;
  const winLen = () => (SND.dur || 15) * fx.speed;          // song seconds the video covers
  const maxStart = () => Math.max(0, SG.dur - winLen());
  const wantSongT = () => SG.start + (sv.currentTime || 0) * fx.speed;
  function syncSong() {
    if (!hasSong()) return;
    const t = wantSongT();
    if (t >= SG.dur) { song.pause(); return; }
    song.currentTime = clamp(t, 0, SG.dur);
    if (!sv.paused && song.paused && !tap.on) song.play().catch(() => {});
  }
  function setStart(t, save = true) {
    SG.start = clamp(t, 0, maxStart());
    if (save) store('fw.songStart.' + SG.key, SG.start.toFixed(2));
    paintWin();
  }

  $('songAdd').addEventListener('click', () => $('songInput').click());
  $('songChange').addEventListener('click', () => $('songInput').click());
  $('songInput').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (file) openSong(file);
  });
  $('songX').addEventListener('click', () => {
    if (SND.rec) return;
    stopTap(false);
    song.pause();
    if (SG.url) URL.revokeObjectURL(SG.url);
    Object.assign(SG, { file: null, url: null, key: '', base: '', dur: 0, start: 0, peaks: null });
    song.removeAttribute('src'); song.load();
    $('songPick').hidden = true; $('songAdd').hidden = false;
    route(); applyFx(); loadLyrics();
  });

  function openSong(file) {
    if (SND.rec) { stoast('Recording. Press Stop first.'); return; }
    stopTap(false);
    sv.pause(); song.pause();
    if (SG.url) URL.revokeObjectURL(SG.url);
    Object.assign(SG, { file, key: [file.name, file.size, file.lastModified].join('|'),
      base: file.name.replace(/\.[^.]+$/, '') || 'song', url: URL.createObjectURL(file), dur: 0, peaks: null });
    $('songName').textContent = SG.base;
    $('songAt').textContent = '';
    $('songLyric').textContent = 'Opening…';
    $('songAdd').hidden = true; $('songPick').hidden = false;
    song.src = SG.url;
    song.load();
    drawWave();
    makePeaks(file, SG.key);
  }
  song.addEventListener('loadedmetadata', () => {
    if (!SG.url) return;
    SG.dur = isFinite(song.duration) ? song.duration : 0;
    SG.start = Number(load('fw.songStart.' + SG.key)) || 0;
    route(); applyFx();
    loadLyrics();
    setStart(SG.start, false);
    sv.currentTime = 0;
    paintTime();
    stoast('Drag the gold box to pick the part of the song', 3500);
  });
  song.addEventListener('error', () => {
    if (!SG.url) return;
    stoast('This song can’t be played here. Try an MP3 or M4A.', 4000);
    $('songX').click();
  });

  // Waveform: read the song once and keep 600 loudness bars. Only for drawing.
  async function makePeaks(file, key) {
    try {
      const buf = await file.arrayBuffer();
      const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
      const oc = new OAC(1, 1, 44100);
      const audio = await new Promise((res, rej) => { const p = oc.decodeAudioData(buf, res, rej); if (p && p.then) p.then(res, rej); });
      if (key !== SG.key) return;
      const d = audio.getChannelData(0), n = 600, step = Math.max(1, Math.floor(d.length / n)), peaks = new Float32Array(n);
      let top = 0;
      for (let i = 0; i < n; i++) {
        let m = 0;
        const a = i * step, b = Math.min(d.length, a + step);
        for (let k = a; k < b; k += 4) { const v = Math.abs(d[k]); if (v > m) m = v; }
        peaks[i] = m; if (m > top) top = m;
      }
      if (top > 0) for (let i = 0; i < n; i++) peaks[i] /= top;
      SG.peaks = peaks;
    } catch (e) { SG.peaks = null; /* no waveform: the box still works on a plain bar */ }
    drawWave();
  }
  function drawWave() {
    const cv = $('waveCv'), r = cv.getBoundingClientRect();
    if (!r.width) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    cv.width = Math.round(r.width * dpr); cv.height = Math.round(r.height * dpr);
    const c = cv.getContext('2d'), W = cv.width, H = cv.height;
    c.clearRect(0, 0, W, H);
    const bars = Math.floor(W / (3 * dpr));
    const a = SG.dur ? SG.start / SG.dur : 0, b = SG.dur ? (SG.start + winLen()) / SG.dur : 0;
    for (let i = 0; i < bars; i++) {
      const f = i / bars;
      const v = SG.peaks ? SG.peaks[Math.floor(f * SG.peaks.length)] : 0.35;
      const h = Math.max(2 * dpr, v * (H - 8 * dpr));
      c.fillStyle = f >= a && f < b ? '#c9a24a' : '#5e5470';
      c.fillRect(i * 3 * dpr, (H - h) / 2, 2 * dpr, h);
    }
  }
  // The gold box, the "0:42–0:57" label, the first lyric in the box, and dimmed lyrics outside it
  function paintWin() {
    const list = $('lyrList');
    list.classList.toggle('haswin', hasSong() && hasTimes());
    if (!hasSong()) return;
    SG.start = clamp(SG.start, 0, maxStart());
    const a = SG.start, b = Math.min(SG.dur, a + winLen());
    $('waveWin').style.left = (a / SG.dur) * 100 + '%';
    $('waveWin').style.width = ((b - a) / SG.dur) * 100 + '%';
    $('songAt').textContent = mm(a) + '–' + mm(b);
    let first = '';
    if (hasTimes()) {
      for (const el of list.querySelectorAll('.ll')) {
        const t = lyr.times[+el.dataset.i];
        const inside = t != null && t + lyr.delay >= a - 0.01 && t + lyr.delay < b;
        el.classList.toggle('inwin', inside);
        if (inside && !first) first = lyr.lines[+el.dataset.i];
      }
    }
    $('songLyric').textContent = first ? '“' + first + '”' : 'Drag the box to pick the part of the song';
    drawWave();
  }
  window.addEventListener('resize', () => { if (hasSong()) drawWave(); });

  // Drag the box (or tap anywhere on the waveform to move the box there)
  const wave = $('wave');
  let wdrag = null;
  wave.addEventListener('pointerdown', (e) => {
    if (!hasSong() || SND.rec || tap.on) return;
    e.preventDefault();
    try { wave.setPointerCapture(e.pointerId); } catch (er) { /* not a live pointer */ }
    const r = wave.getBoundingClientRect();
    const at = ((e.clientX - r.left) / r.width) * SG.dur;
    const inBox = at >= SG.start && at <= SG.start + winLen();
    wdrag = { r, grab: inBox ? at - SG.start : winLen() / 2, was: !sv.paused };
    if (!sv.paused) sv.pause();
    wave.classList.add('drag');
    setStart(at - wdrag.grab, false);
  });
  wave.addEventListener('pointermove', (e) => {
    if (!wdrag) return;
    const at = ((e.clientX - wdrag.r.left) / wdrag.r.width) * SG.dur;
    setStart(at - wdrag.grab, false);
  });
  const endDrag = () => {
    if (!wdrag) return;
    wdrag = null;
    wave.classList.remove('drag');
    setStart(SG.start);
    // hear the pick right away, from the start of the video
    sv.currentTime = 0;
    togglePlaySound();
  };
  wave.addEventListener('pointerup', endDrag);
  wave.addEventListener('pointercancel', endDrag);

  // ---------- sound: speed, bass, reverb, limiter (from Pitchcraft) ----------
  let ctx = null, g = null, graphFailed = false;
  function makeImpulse(c, seconds = 3.2, decay = 2.8) {
    const rate = c.sampleRate;
    const preDelay = Math.floor(rate * 0.02);
    const len = Math.floor(rate * seconds);
    const buf = c.createBuffer(2, len, rate);
    for (let ch = 0; ch < 2; ch++) {
      const d = buf.getChannelData(ch);
      for (let i = preDelay; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decay);
    }
    return buf;
  }
  // sound -> sub bass -> low shelf -> headroom -> (dry + reverb) -> limiter -> speakers (and the recorder)
  // "sound" is the song when one is added (the video's own sound then goes straight to the limiter,
  // at the Video level), otherwise the video's own sound.
  // Must be made right after a tap: browsers keep sound off until you touch the page.
  function ensureGraph() {
    if (g || graphFailed) return g;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      // play as media, so the iPhone's silent switch doesn't mute it (Safari 16.4+)
      try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch (e) { /* older Safari */ }
      ctx = new AC();
      const vSrc = ctx.createMediaElementSource(sv);
      const vIn = ctx.createGain(); // the video's sound enters here (from the element, or from memory on iPhone)
      vSrc.connect(vIn);
      const sSrc = ctx.createMediaElementSource(song);
      const vGain = ctx.createGain();
      const sub = ctx.createBiquadFilter();
      sub.type = 'peaking'; sub.frequency.value = 55; sub.Q.value = 0.9; sub.gain.value = 0;
      const shelf = ctx.createBiquadFilter();
      shelf.type = 'lowshelf'; shelf.frequency.value = 110; shelf.gain.value = 0;
      const pre = ctx.createGain();
      const dry = ctx.createGain();
      const wet = ctx.createGain(); wet.gain.value = 0;
      const conv = ctx.createConvolver();
      conv.buffer = makeImpulse(ctx);
      const limiter = ctx.createDynamicsCompressor();
      limiter.knee.value = 0; limiter.attack.value = 0.002; limiter.release.value = 0.2;
      limiter.threshold.value = 0; limiter.ratio.value = 1;
      sub.connect(shelf).connect(pre);
      vGain.connect(limiter);
      pre.connect(dry).connect(limiter);
      conv.connect(wet).connect(limiter); // reverb input is plugged in only while reverb > 0
      limiter.connect(ctx.destination);
      g = { vSrc, vIn, vSrcOn: true, sSrc, vGain, sub, shelf, pre, dry, wet, conv, limiter, revOn: false, revOffTimer: null };
      ctx.addEventListener('statechange', onAudioState);
      route();
      applyFx();
    } catch (e) {
      console.error(e);
      graphFailed = true;
      stoast('Reverb and bass don’t work in this browser. Speed still does.', 4000);
    }
    return g;
  }
  function route() {
    if (!g) return;
    try { g.vIn.disconnect(); } catch (e) { /* not connected */ }
    try { g.sSrc.disconnect(); } catch (e) { /* not connected */ }
    if (hasSong()) { g.sSrc.connect(g.sub); g.vIn.connect(g.vGain); } else g.vIn.connect(g.sub);
  }
  // Reverb is the costly part. At 0% unplug it so the browser stops running it.
  function setReverbPlugged(want) {
    if (want) {
      clearTimeout(g.revOffTimer); g.revOffTimer = null;
      if (!g.revOn) { g.pre.connect(g.conv); g.revOn = true; }
    } else if (g.revOn && !g.revOffTimer) {
      g.revOffTimer = setTimeout(() => {
        g.revOffTimer = null;
        if (g.revOn) { g.pre.disconnect(g.conv); g.revOn = false; }
      }, 400);
    }
  }

  const fx = { speed: 1, reverb: 0, bass: 0, video: 0 };
  try { Object.assign(fx, JSON.parse(load('fw.sfx') || '{}')); } catch (e) { /* keep defaults */ }

  // With a song: the video plays at normal speed and only the song is slowed.
  const vRate = () => (hasSong() ? 1 : fx.speed);
  function setRate(el, r) {
    // Pitch follows speed, like a record played slower
    el.preservesPitch = false; el.webkitPreservesPitch = false; el.mozPreservesPitch = false;
    if (Math.abs(el.playbackRate - r) > 0.001) el.playbackRate = r;
    el.defaultPlaybackRate = r;
  }
  function applyFx() {
    setRate(sv, vRate());
    setRate(song, fx.speed);
    $('vidRow').hidden = !hasSong();
    // no sound graph (old browser): at least mute the video while a song plays over it
    sv.muted = !g && hasSong() && fx.video === 0;
    // Sound from memory (iPhone): unplug the element's own sound instead of muting it.
    // A muted video lets the iPhone's silent switch silence the whole page.
    if (g && g.vSrcOn === vbOn()) {
      if (g.vSrcOn) { try { g.vSrc.disconnect(g.vIn); } catch (e) { /* ignore */ } g.vSrcOn = false; }
      else { g.vSrc.connect(g.vIn); g.vSrcOn = true; }
    }
    if (!g) return;
    g.vGain.gain.setTargetAtTime(fx.video / 100, ctx.currentTime, 0.05);
    const bass = fx.bass / 100, rev = fx.reverb / 100, t = ctx.currentTime;
    g.shelf.gain.setTargetAtTime(bass * 16, t, 0.05);
    g.sub.gain.setTargetAtTime(bass * 7, t, 0.05);
    g.pre.gain.setTargetAtTime(1 / (1 + bass * 0.6), t, 0.05);
    g.wet.gain.setTargetAtTime(rev * 1.2, t, 0.05);
    g.dry.gain.setTargetAtTime(1 - rev * 0.45, t, 0.05);
    setReverbPlugged(rev > 0);
    const busy = bass > 0 || rev > 0;
    g.limiter.threshold.value = busy ? -4 : 0;
    g.limiter.ratio.value = busy ? 20 : 1;
  }
  // Some browsers reset the speed after a seek or a new file. Put ours back.
  sv.addEventListener('ratechange', () => { if (Math.abs(sv.playbackRate - vRate()) > 0.001) sv.playbackRate = vRate(); });
  song.addEventListener('ratechange', () => { if (Math.abs(song.playbackRate - fx.speed) > 0.001) song.playbackRate = fx.speed; });

  // ---------- sliders ----------
  const FMT = { speed: (v) => v.toFixed(2) + '×', reverb: (v) => v + '%', bass: (v) => v + '%', video: (v) => v + '%' };
  const ID = { speed: 'fxSpeed', reverb: 'fxReverb', bass: 'fxBass', video: 'fxVideo' };
  const PRESETS = { normal: { speed: 1, reverb: 0, bass: 0 }, slowed: { speed: 0.85, reverb: 0, bass: 0 }, reverb: { speed: 0.8, reverb: 40, bass: 15 } };
  function paintFx() {
    for (const k of Object.keys(ID)) { $(ID[k]).value = fx[k]; $(ID[k] + 'V').textContent = FMT[k](fx[k]); }
    for (const b of $('presetSeg').children) {
      const p = PRESETS[b.dataset.p];
      b.classList.toggle('on', p.speed === fx.speed && p.reverb === fx.reverb && p.bass === fx.bass);
    }
  }
  function setFx(next) {
    Object.assign(fx, next);
    store('fw.sfx', JSON.stringify(fx));
    paintFx();
    applyFx();
    if ('speed' in next) { paintWin(); if (hasSong() && !sv.paused) syncSong(); }
  }

  // Soft snapping on the speed slider (from Pitchcraft): it catches on every 0.10 step,
  // keep dragging and it lets go, so 0.99 is still reachable.
  const snap = { held: null, released: new Set() };
  function softSnap(v) {
    const t = Math.round(v * 10) / 10;
    const d = Math.abs(v - t);
    const catchZone = t === 1 ? 0.02 : 0.01;
    for (const r of [...snap.released]) if (Math.abs(v - r) >= 0.05) snap.released.delete(r);
    if (snap.held !== null) {
      if (Math.abs(v - snap.held) < 0.03) return snap.held;
      snap.released.add(snap.held);
      snap.held = null;
    }
    if (d <= catchZone + 1e-9 && !snap.released.has(t)) { snap.held = t; return t; }
    return Math.round(v * 100) / 100;
  }
  const resetSnap = () => { snap.held = null; snap.released.clear(); };
  $('fxSpeed').addEventListener('pointerdown', resetSnap);
  $('fxSpeed').addEventListener('change', resetSnap);
  for (let i = 0; i <= 10; i++) {
    const tick = document.createElement('i');
    tick.style.left = `calc(8px + (100% - 16px) * ${i / 10})`;
    if (i === 5) tick.className = 'main';
    $('speedTicks').append(tick);
  }
  for (const k of Object.keys(ID)) {
    $(ID[k]).addEventListener('input', (e) => {
      let v = Number(e.target.value);
      if (k === 'speed') v = softSnap(v);
      setFx({ [k]: v });
    });
  }
  $('presetSeg').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-p]');
    if (b) { setFx(PRESETS[b.dataset.p]); stoast(b.textContent); }
  });

  // ---------- playing and the position bar ----------
  // iPhone can stop the audio engine ("interrupted"), e.g. when the keyboard comes up
  // while typing in Edit. Wake it from any stopped state, not just "suspended".
  function wakeAudio() {
    if (ctx && ctx.state !== 'running' && ctx.state !== 'closed') ctx.resume().catch(() => {});
  }
  // iPhone: the video's picture and its own sound (which runs through the audio engine
  // for slow/reverb/bass) can start apart, e.g. when the engine wakes a moment after
  // the picture starts moving. Seeking the video to where it already is makes iPhone
  // line the two up again; the song follows through 'seeked'.
  const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  let realignTimer = 0, realignedAt = 0;
  function realign(wait) {
    clearTimeout(realignTimer);
    realignTimer = setTimeout(() => {
      if (sv.paused || sv.seeking || dragging || SND.rec || tap.on) return;
      if (ctx && ctx.state !== 'running') return; // done again once the engine is running
      realignedAt = performance.now();
      sv.currentTime = sv.currentTime;
    }, wait);
  }
  // ---------- iPhone: the video's sound from memory ----------
  // iPhone plays a video's own sound through the audio engine out of step with the
  // picture after the first play. So on iPhone the sound track is read into memory once
  // (like Listen does) and played by the engine, started at the picture's exact place on
  // every play and seek. The video element's own sound is unplugged (not muted) while this is on.
  const VB = { key: '', buf: null, src: null, t0: 0, off: 0, rate: 1, fixedAt: 0, busy: false };
  const vbWanted = () => isIOS || load('fw.vbuf') === '1'; // fw.vbuf: try it on a PC
  const vbOn = () => !!(VB.buf && g && VB.key === SND.key);
  function vbReset() { vbStop(); VB.buf = null; VB.key = ''; if (g && !g.vSrcOn) { g.vSrc.connect(g.vIn); g.vSrcOn = true; } }
  async function vbPrepare() {
    if (!vbWanted() || VB.busy || (VB.buf && VB.key === SND.key) || !SND.file) return;
    if (SND.dur * 44100 * 2 * 4 > 260e6) return; // very long video: too big to hold, keep the old way
    const key = SND.key, file = SND.file;
    VB.busy = true;
    try {
      let blob = null;
      if (isVideoFile(file) && typeof Mp4Info !== 'undefined' && Mp4Info.audioAac) blob = await Mp4Info.audioAac(file);
      if (!blob && file.size < 150e6) blob = file;
      if (!blob) return;
      const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
      const oc = new OAC(2, 1, 44100);
      const data = await blob.arrayBuffer();
      const buf = await new Promise((res, rej) => { const p = oc.decodeAudioData(data, res, rej); if (p && p.then) p.then(res, rej); });
      if (key !== SND.key) return; // another video was opened meanwhile
      VB.buf = buf; VB.key = key;
      applyFx(); // unplugs the element's own sound
      if (!sv.paused) vbStart();
    } catch (e) {
      console.warn('video sound into memory failed, keeping the normal way', e);
    } finally { VB.busy = false; }
  }
  function vbStop() {
    if (!VB.src) return;
    try { VB.src.stop(); } catch (e) { /* not started */ }
    try { VB.src.disconnect(); } catch (e) { /* ignore */ }
    VB.src = null;
  }
  function vbStart() {
    vbStop();
    if (!vbOn() || sv.paused || sv.seeking || ctx.state !== 'running') return;
    const rate = sv.playbackRate || 1, lead = 0.02;
    const off = (sv.currentTime || 0) + lead * rate;
    if (off >= VB.buf.duration) return;
    const s = ctx.createBufferSource();
    s.buffer = VB.buf; s.playbackRate.value = rate;
    s.connect(g.vIn);
    VB.t0 = ctx.currentTime + lead; VB.off = off; VB.rate = rate;
    s.start(VB.t0, off);
    VB.src = s;
  }
  // called every frame while playing: if sound and picture are apart, start the sound again at the picture
  function vbCheck() {
    if (!vbOn() || sv.paused || sv.seeking) return;
    if (!VB.src) { if (ctx.state === 'running') vbStart(); return; }
    const at = VB.off + (ctx.currentTime - VB.t0) * VB.rate;
    const now = performance.now();
    if (Math.abs(at - sv.currentTime) > 0.15 && now - VB.fixedAt > 1500) { VB.fixedAt = now; vbStart(); }
  }
  sv.addEventListener('playing', () => { if (vbOn()) vbStart(); });
  for (const ev of ['pause', 'seeking', 'waiting', 'ended', 'emptied']) sv.addEventListener(ev, vbStop);
  sv.addEventListener('seeked', () => { if (!sv.paused) vbStart(); });
  sv.addEventListener('ratechange', () => { if (VB.src && Math.abs(VB.rate - sv.playbackRate) > 0.001) vbStart(); });

  function onAudioState() {
    if (vbOn()) { if (ctx.state === 'running') vbStart(); else { vbStop(); wakeAudio(); } return; }
    if (sv.paused) return;
    if (ctx.state === 'running') realign(60); // the engine came back: line the sound up again
    else wakeAudio();
  }
  function togglePlaySound() {
    if (!SND.ready) return;
    ensureGraph();
    wakeAudio();
    if (SND.rec) { stoast('Recording. Press Stop to end it.'); return; }
    if (tap.on) return;
    if (!sv.paused) { sv.pause(); return; }
    if (sv.ended) sv.currentTime = 0;
    applyFx();
    const p = sv.play();
    if (p && p.catch) p.catch(() => {});
    if (hasSong()) { syncSong(); song.play().catch(() => {}); } // start both from the same tap (iPhone needs that)
  }
  $('sPlay').addEventListener('click', togglePlaySound);
  sv.addEventListener('click', () => { if (movedLyrics) { movedLyrics = false; return; } togglePlaySound(); });
  sv.addEventListener('playing', () => {
    // after every start on iPhone (and after an engine wake-up), line picture and sound up once
    if (performance.now() - realignedAt < 1500) return; // this start came from our own line-up
    if (isIOS && !vbOn()) realign(120);
  });
  sv.addEventListener('play', () => {
    body.classList.add('playing-s');
    wakeAudio();
    if (hasSong() && song.paused) { syncSong(); song.play().catch(() => {}); }
    requestAnimationFrame(loop);
  });
  sv.addEventListener('pause', () => { clearTimeout(realignTimer); body.classList.remove('playing-s'); if (!tap.on) song.pause(); paintTime(); });
  sv.addEventListener('seeked', () => { if (hasSong() && !tap.on && !dragging) syncSong(); paintTime(); });
  sv.addEventListener('ended', () => { if (!tap.on) song.pause(); });
  song.addEventListener('play', () => requestAnimationFrame(loop));
  song.addEventListener('pause', paintTime);

  let dragging = false;
  const seek = $('sSeek');
  seek.addEventListener('pointerdown', () => {
    // typing in Edit: close the keyboard first (on iPhone it fights the sound)
    const a = document.activeElement;
    if (a && a !== seek && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA')) a.blur();
    wakeAudio();
    dragging = true;
    if (hasSong() && !tap.on) song.pause(); // the song waits; it is lined up once when you let go
  });
  function endSeekDrag() {
    if (!dragging) return;
    dragging = false;
    wakeAudio();
    if (hasSong() && !tap.on) syncSong(); // also restarts the song if the video is playing
    nowIdx = -2; paintTime();
  }
  seek.addEventListener('input', () => {
    if (!SND.ready || SND.rec) return;
    sv.currentTime = (seek.value / 1000) * SND.dur;
    $('sCur').textContent = mm(sv.currentTime);
  });
  seek.addEventListener('change', endSeekDrag);
  window.addEventListener('pointerup', endSeekDrag);
  window.addEventListener('pointercancel', endSeekDrag);

  function paintTime() {
    const t = sv.currentTime || 0;
    $('sCur').textContent = mm(t);
    if (!dragging && SND.dur) seek.value = Math.round((t / SND.dur) * 1000);
    if (hasSong() && SG.dur) $('waveHead').style.left = (song.currentTime / SG.dur) * 100 + '%';
    follow();
    drawOverlay();
  }
  function loop() {
    const songOnly = tap.on && hasSong();
    if (songOnly ? song.paused : sv.paused) return;
    // keep the song on the video's clock (they drift a little apart over time)
    if (hasSong() && !songOnly && !dragging && !song.seeking && Math.abs(song.currentTime - wantSongT()) > 0.12) syncSong();
    paintTime();
    vbCheck();
    if (SND.rec) drawRec();
    requestAnimationFrame(loop);
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && !SND.rec) { if (!sv.paused) sv.pause(); song.pause(); }
  });

  // ---------- lyrics ----------
  // lines: the words; times: when each line starts (seconds of the video, or null); delay: Too early / Too late
  let lyr = { lines: [], times: [], delay: 0 };
  let nowIdx = -2;
  const lyrKey = () => 'fw.lyr.' + (hasSong() ? SG.key : SND.key);
  const songT = () => (hasSong() ? song.currentTime : sv.currentTime) || 0;

  // LRC: "[01:23.45] words". One line can carry several times ("[00:12][01:40] chorus").
  // Word times "<00:12.40>" are dropped; tags like [ar:Artist] are skipped.
  function parseLyrics(text) {
    const rows = String(text || '').replace(/\r/g, '').split('\n');
    const timed = [], plain = [];
    let anyTime = false;
    for (const row of rows) {
      let rest = row.trim(), ts = [], m;
      while ((m = rest.match(/^\[(\d+):(\d+(?:[.:]\d+)?)\]/))) {
        ts.push(+m[1] * 60 + parseFloat(m[2].replace(':', '.')));
        rest = rest.slice(m[0].length);
      }
      if (/^\[[a-z]+:.*\]$/i.test(rest)) continue; // [ar:..] [ti:..] [offset:..]
      const txt = rest.replace(/<\d+:\d+(?:\.\d+)?>/g, '').replace(/\s+/g, ' ').trim();
      if (ts.length) { anyTime = true; if (txt) for (const t of ts) timed.push({ t, txt }); }
      else if (txt) plain.push(txt);
    }
    if (anyTime && timed.length) {
      timed.sort((a, b) => a.t - b.t);
      return { lines: timed.map((x) => x.txt), times: timed.map((x) => x.t), delay: 0, wt: null, ends: null };
    }
    return { lines: plain, times: plain.map(() => null), delay: 0, wt: null, ends: null };
  }
  const hasTimes = () => lyr.times.some((t) => t != null);

  function saveLyrics() {
    if (!SND.key && !SG.key) return;
    if (lyr.lines.length) store(lyrKey(), JSON.stringify(lyr));
    else try { localStorage.removeItem(lyrKey()); } catch (e) { /* ignore */ }
  }
  function loadLyrics() {
    lyr = { lines: [], times: [], delay: 0 };
    try { const x = JSON.parse(load(lyrKey()) || 'null'); if (x && Array.isArray(x.lines)) lyr = x; } catch (e) { /* none saved */ }
    renderLyrics();
  }

  function renderLyrics() {
    const list = $('lyrList');
    nowIdx = -2;
    $('lyrCount').textContent = lyr.lines.length ? lyr.lines.length : '';
    $('lyrSync').hidden = !hasTimes();
    $('looks').hidden = !hasTimes();
    $('lyrEdit').hidden = !lyr.lines.length;
    $('lyrEdit').classList.toggle('on', editing);
    $('lyrEdit').textContent = editing ? 'Done' : 'Edit';
    $('lyrTap').disabled = !SND.ready || !lyr.lines.length;
    $('lyrAdd').textContent = lyr.lines.length ? 'Change' : 'Add lyrics';
    paintDelay();
    if (!lyr.lines.length) {
      list.innerHTML = '<p class="none">Add lyrics to see them follow the song. Paste plain lines or an LRC file with times.</p>';
      drawOverlay();
      return;
    }
    list.textContent = '';
    if (editing) { renderEdit(list); follow(); return; }
    if (!hasTimes()) {
      const p = document.createElement('p');
      p.className = 'none';
      p.textContent = 'No times yet. Press Tap sync, then tap as each line starts.';
      list.append(p);
    }
    lyr.lines.forEach((txt, i) => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'll'; b.dataset.i = i;
      const t = lyr.times[i];
      if (t != null) { const s = document.createElement('span'); s.className = 'lt'; s.textContent = mm(t); b.append(s); }
      b.append(txt);
      list.append(b);
    });
    paintWin();
    follow();
    drawOverlay();
  }
  function paintDelay() {
    const d = lyr.delay || 0;
    $('lyrDelay').textContent = (d > 0 ? '+' : d < 0 ? '−' : '±') + Math.abs(d).toFixed(1) + ' s';
  }

  // Tap a line: jump there and play
  $('lyrList').addEventListener('click', (e) => {
    const b = e.target.closest('.ll');
    if (!b || tap.on || SND.rec) return;
    const t = lyr.times[+b.dataset.i];
    if (t == null || !SND.ready) return;
    if (hasSong()) {
      // With a song, a line is a place to START the song (like picking a part in Reels)
      setStart(t + lyr.delay - 0.3);
      sv.currentTime = 0;
      if (sv.paused) togglePlaySound(); else syncSong();
    } else {
      sv.currentTime = Math.max(0, t + lyr.delay - 0.2);
      if (sv.paused) togglePlaySound();
    }
    nowIdx = -2; paintTime();
  });
  let userScrolled = 0;
  $('lyrList').addEventListener('wheel', () => { userScrolled = performance.now(); }, { passive: true });
  $('lyrList').addEventListener('touchmove', () => { userScrolled = performance.now(); }, { passive: true });

  function curLine(t) {
    let i = -1;
    for (let k = 0; k < lyr.times.length; k++) if (lyr.times[k] != null && lyr.times[k] <= t) i = k;
    return i;
  }
  function follow() {
    let i;
    if (tap.on) i = tap.idx;
    else if (!hasTimes()) i = -1;
    else i = curLine(songT() - lyr.delay);
    if (i === nowIdx) return;
    nowIdx = i;
    const list = $('lyrList');
    for (const el of list.querySelectorAll('.now,.tapnext')) el.classList.remove('now', 'tapnext');
    const el = i >= 0 ? list.querySelector(`[data-i="${i}"]`) : null;
    if (el) {
      el.classList.add(tap.on ? 'tapnext' : 'now');
      if (performance.now() - userScrolled > 3000 && !(editing && list.contains(document.activeElement))) {
        list.scrollTo({ top: el.offsetTop - list.clientHeight / 2 + el.offsetHeight / 2, behavior: 'smooth' });
      }
    }
  }

  function nudge(d) { lyr.delay = Math.round(((lyr.delay || 0) + d) * 10) / 10; saveLyrics(); paintDelay(); paintWin(); nowIdx = -2; follow(); drawOverlay(); }
  $('lyrEarly').addEventListener('click', () => nudge(0.2));
  $('lyrLate').addEventListener('click', () => nudge(-0.2));
  $('lyrShow').addEventListener('change', () => { store('fw.lyrShow', $('lyrShow').checked ? '1' : '0'); drawOverlay(); });
  if (load('fw.lyrShow') === '0') $('lyrShow').checked = false;

  // paste / load dialog
  const dlg = $('lyrDialog');
  $('lyrAdd').addEventListener('click', () => {
    if (SND.rec) return;
    $('lyrText').value = lyr.lines.map((l, i) => (lyr.times[i] != null ? '[' + lrcTime(lyr.times[i]) + '] ' : '') + l).join('\n');
    if (!$('lyrQ').value) $('lyrQ').value = guessQuery();
    $('lyrHits').textContent = '';
    dlg.showModal();
    // phones: no text box focused, so the keyboard stays down until you tap one.
    // PC: straight into search, ready to type.
    if (matchMedia('(pointer: coarse)').matches) { dlg.tabIndex = -1; dlg.focus(); } else $('lyrQ').focus();
  });
  const lrcTime = (t) => pad(Math.floor(t / 60)) + ':' + (t % 60).toFixed(2).padStart(5, '0');
  $('lyrCancel').addEventListener('click', () => dlg.close());

  // ---------- lyrics search (lrclib.net, the only site this page may reach) ----------
  // A good first guess from the file name: "Artist - Song (Official Video)" -> "Artist Song"
  function guessQuery() {
    return ((hasSong() ? SG.base : SND.base) || '').replace(/[_.]+/g, ' ')
      .replace(/[([][^)\]]*(official|video|audio|lyrics?|hd|4k|mv|slowed|reverb)[^)\]]*[)\]]/gi, '')
      .replace(/\b(official|video|audio|lyrics?|hd|4k|slowed|reverb)\b/gi, '')
      .replace(/\s+-\s+/g, ' ').replace(/\s+/g, ' ').trim();
  }
  let hits = [];
  async function searchLyrics() {
    const q = $('lyrQ').value.trim();
    const box = $('lyrHits');
    if (!q) { $('lyrQ').focus(); return; }
    box.innerHTML = '<p class="none">Searching…</p>';
    try {
      const r = await fetch('https://lrclib.net/api/search?q=' + encodeURIComponent(q), { referrerPolicy: 'no-referrer', credentials: 'omit' });
      if (!r.ok) throw new Error(r.status);
      hits = (await r.json()).filter((h) => h.plainLyrics || h.syncedLyrics).slice(0, 8);
    } catch (e) {
      box.innerHTML = '<p class="none">Could not reach the lyrics site. Check the connection, or paste the lyrics below.</p>';
      return;
    }
    if (!hits.length) { box.innerHTML = '<p class="none">Nothing found. Try other words, or paste the lyrics below.</p>'; return; }
    box.textContent = '';
    hits.forEach((h, i) => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'hit'; b.dataset.i = i;
      const t = document.createElement('b'); t.textContent = h.trackName || '?';
      const m = document.createElement('small');
      m.textContent = [h.artistName, h.duration ? mm(h.duration) : '', h.syncedLyrics ? '♪ Synced' : 'No times'].filter(Boolean).join(' · ');
      if (h.syncedLyrics) m.classList.add('sync');
      b.append(t, m);
      box.append(b);
    });
  }
  $('lyrSearch').addEventListener('click', searchLyrics);
  $('lyrQ').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); searchLyrics(); } });
  $('lyrHits').addEventListener('click', (e) => {
    const b = e.target.closest('.hit');
    if (!b) return;
    const h = hits[+b.dataset.i];
    $('lyrText').value = h.syncedLyrics || h.plainLyrics;
    for (const x of $('lyrHits').querySelectorAll('.hit.on')) x.classList.remove('on');
    b.classList.add('on');
  });
  $('lyrFile').addEventListener('click', () => $('lrcInput').click());
  $('lrcInput').addEventListener('change', async (e) => {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    if (f) $('lyrText').value = await f.text();
  });
  $('lyrForm').addEventListener('submit', () => {
    lyr = parseLyrics($('lyrText').value);
    saveLyrics();
    renderLyrics();
    paintWin();
    if (lyr.lines.length) stoast(hasTimes() ? `${lyr.lines.length} lines, timed` : `${lyr.lines.length} lines. Press Tap sync to time them.`, 3000);
  });

  // ---------- listening: automatic lyrics (Whisper base, on this device) ----------
  // The model runs in asr.worker.js. It is downloaded once and kept in the
  // browser's storage, so later sessions don't download it again (the user asked for that).
  let asrW = null, asrWords = [], asrBusy = false;
  const BUST = Date.now().toString(36);
  // ask the browser not to clear the kept model when space runs low
  try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch (e) { /* ignore */ }
  // PC (a mouse, not a phone or tablet) can pick the bigger, better model;
  // phones keep the small one (the bigger one ran out of memory on the iPhone)
  const asrPC = !isIOS && !/Android|Mobi/i.test(navigator.userAgent) && matchMedia('(pointer: fine)').matches;
  const asrModel = () => (asrPC && $('asrModel').value === 'small' ? 'small' : 'base');
  if (asrPC) {
    $('asrModel').hidden = false;
    $('asrModel').value = load('fw.asrModel') === 'small' ? 'small' : 'base';
    const size = () => { $('asrSize').textContent = asrModel() === 'small' ? '250 MB' : '80 MB'; };
    size();
    $('asrModel').addEventListener('change', () => { store('fw.asrModel', asrModel()); size(); });
  } else {
    // the bigger model from an earlier version (too much for iPhone memory): free its space
    try {
      if (window.caches) caches.open('transformers-cache').then((c) => c.keys().then((ks) =>
        ks.forEach((r) => { if (r.url.includes('whisper-small')) c.delete(r); })));
    } catch (e) { /* ignore */ }
  }
  function wasmPaths() {
    const ua = navigator.userAgent;
    const oldSafari = !navigator.gpu && /Safari/.test(ua) && !/Chrome|CriOS|FxiOS|Android/.test(ua);
    const name = 'ort-wasm-simd-threaded' + (oldSafari ? '' : '.asyncify');
    const u = (f) => new URL('vendor/' + f + '?s=' + BUST, location.href).href;
    return { mjs: u(name + '.mjs'), wasm: u(name + '.wasm') };
  }
  // the song (or the video's own sound) as 16 kHz mono, what the model listens to
  // A video: take just its sound track out first (small, and iPhone can decode it even when
  // it can't decode the video file). Only if that fails, try the whole file (if it isn't huge).
  async function decode16k(buf) {
    const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    const oc = new OAC(1, 1, 16000);
    return new Promise((res, rej) => { const p = oc.decodeAudioData(buf, res, rej); if (p && p.then) p.then(res, rej); });
  }
  const isVideoFile = (f) => /^video\//.test(f.type) || /\.(mp4|m4v|mov|3gp)$/i.test(f.name);
  async function audio16k(file) {
    let ab = null;
    if (isVideoFile(file) && typeof Mp4Info !== 'undefined' && Mp4Info.audioAac) {
      const aac = await Mp4Info.audioAac(file);
      if (aac) { try { ab = await decode16k(await aac.arrayBuffer()); } catch (e) { ab = null; } }
    }
    if (!ab) {
      if (file.size > 400e6) throw new Error('too big');
      ab = await decode16k(await file.arrayBuffer());
    }
    if (ab.numberOfChannels === 1) return ab.getChannelData(0).slice();
    const out = new Float32Array(ab.length);
    for (let ch = 0; ch < ab.numberOfChannels; ch++) { const d = ab.getChannelData(ch); for (let i = 0; i < d.length; i++) out[i] += d[i] / ab.numberOfChannels; }
    return out;
  }
  // Words into lines: a new line after a pause, after . ? ! , once the line has a few words, or at 8 words
  const JUNK = /^[\[(♪*].*|^(music|instrumental)$/i;
  function wordsToLyrics(words) {
    const rows = [];
    let cur = null;
    for (const x of words) {
      if (JUNK.test(x.w) || /^[♪.,!?\-–—]+$/.test(x.w)) continue;
      const brk = !cur || x.s - cur.e > 0.7 || cur.w.length >= 8 || (cur.w.length >= 3 && /[.?!,;:]$/.test(cur.w[cur.w.length - 1]));
      if (brk) { cur = { w: [], s: [], e: x.e }; rows.push(cur); }
      cur.w.push(x.w); cur.s.push(x.s); cur.e = x.e;
    }
    return {
      lines: rows.map((r) => r.w.join(' ')), times: rows.map((r) => r.s[0]),
      wt: rows.map((r) => r.s), ends: rows.map((r) => r.e), delay: 0,
    };
  }
  function asrUI(text, pct) {
    $('asrBar').hidden = text == null;
    if (text != null) $('asrText').textContent = text;
    if (pct != null) $('asrFill').style.width = clamp(pct, 0, 100) + '%';
  }
  async function listen() {
    const file = hasSong() ? SG.file : SND.file;
    if (!file || asrBusy || SND.rec) return;
    if (lyr.lines.length && !confirm('Replace the lyrics you have now with what the app hears?')) return;
    dlg.close();
    stopTap(false);
    if (editing) { editing = false; }
    asrBusy = true;
    asrUI(hasSong() ? 'Reading the song…' : 'Reading the video’s sound…', 0);
    let audio;
    try { audio = await audio16k(file); } catch (e) {
      asrBusy = false; asrUI(null);
      stoast(hasSong() ? 'Couldn’t read the sound of this song. Try an MP3 or M4A.'
        : 'Couldn’t read the sound of this video. It may have no sound, or add the song with ♪ Add a song.', 5000);
      return;
    }
    const secs = audio.length / 16000;
    asrWords = [];
    if (!asrW) asrW = new Worker('asr.worker.js?s=' + BUST, { type: 'module' });
    asrW.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'load') {
        const mb = (x) => Math.round(x / 1e6);
        asrUI(m.total ? `Downloading the listening model… ${mb(m.loaded)} / ${mb(m.total)} MB` : 'Downloading the listening model…', m.total ? (m.loaded / m.total) * 100 : 0);
      } else if (m.type === 'ready') {
        asrUI(`Listening… 0:00 / ${mm(secs)}`, 0);
      } else if (m.type === 'chunk') {
        asrWords.push(...m.words);
        lyr = wordsToLyrics(asrWords);
        saveLyrics(); renderLyrics();
        asrUI(`Listening… ${mm(Math.min(secs, m.done * 28))} / ${mm(secs)}`, (m.done / m.of) * 100);
      } else if (m.type === 'done') {
        asrBusy = false; asrUI(null);
        if (!lyr.lines.length) { stoast('No words heard. Try picking the language, or paste the lyrics.', 4500); return; }
        editing = true; renderLyrics();
        stoast(`${lyr.lines.length} lines. Fix any word here, then tap Done.`, 4500);
      } else if (m.type === 'error') {
        asrBusy = false; asrUI(null);
        console.error('listening failed:', m.msg);
        asrW.terminate(); asrW = null;
        stoast(/fetch|network|Failed to load/i.test(m.msg) ? 'Couldn’t download the listening model. Check the internet and try again.' : 'Listening failed: ' + m.msg.slice(0, 90), 5000);
      }
    };
    asrW.onerror = (e) => {
      asrBusy = false; asrUI(null);
      console.error(e);
      stoast('The listening part couldn’t start in this browser.', 4500);
      try { asrW.terminate(); } catch (er) { /* ignore */ }
      asrW = null;
    };
    asrUI('Starting…', 0);
    asrW.postMessage({ type: 'run', audio, lang: $('asrLang').value || null, model: asrModel(), paths: wasmPaths(), bust: BUST }, [audio.buffer]);
  }
  $('asrGo').addEventListener('click', listen);
  // Stop ends the listening; a fully downloaded model stays kept
  $('asrStop').addEventListener('click', () => {
    if (asrW) { asrW.terminate(); asrW = null; }
    asrBusy = false; asrUI(null);
    if (lyr.lines.length) { editing = true; renderLyrics(); }
    stoast('Stopped. The words heard so far are kept.');
  });
  $('asrLang').value = load('fw.asrLang') || '';
  $('asrLang').addEventListener('change', () => store('fw.asrLang', $('asrLang').value));

  // ---------- tap to sync (from Letroso) ----------
  // Tap: line by line. Hold Tap sync: word by word (each tap = the next word starts now).
  const tap = { on: false, idx: -1, times: [], hist: [], word: false, seq: [], pos: 0, wt: [] };
  const wordsOf = (i) => lyr.lines[i].split(' ').filter(Boolean);
  function startTap(word = false) {
    if (!SND.ready || !lyr.lines.length || SND.rec) return;
    ensureGraph();
    wakeAudio();
    Object.assign(tap, { on: true, idx: 0, times: lyr.lines.map(() => null), hist: [], word, pos: 0 });
    if (word) {
      // every word of every line, in order
      tap.seq = [];
      lyr.lines.forEach((_, i) => wordsOf(i).forEach((_, j) => tap.seq.push([i, j])));
      tap.wt = lyr.lines.map((_, i) => wordsOf(i).map(() => null));
      tap.idx = tap.seq.length ? tap.seq[0][0] : lyr.lines.length;
      stoast('Word by word: tap as each word starts', 2500);
    }
    $('tapBar').hidden = false;
    $('tapBar').classList.toggle('words', word);
    showTapLine();
    nowIdx = -2;
    applyFx();
    if (hasSong()) { sv.pause(); song.currentTime = 0; song.play().catch(() => {}); }
    else { sv.currentTime = 0; sv.play().catch(() => {}); }
  }
  const tapEl = () => (hasSong() ? song : sv);
  function showTapLine() {
    const has = tap.idx >= 0 && tap.idx < lyr.lines.length;
    const p = $('tapLine');
    if (!has) p.textContent = tap.word ? 'All words done. Press Done.' : 'All lines done. Press Done.';
    else if (!tap.word) p.textContent = lyr.lines[tap.idx];
    else {
      // the line with the words already tapped faded and the next word marked
      const j = tap.seq[tap.pos][1];
      p.textContent = '';
      wordsOf(tap.idx).forEach((w, k) => {
        const s = document.createElement('span');
        s.textContent = w;
        if (k < j) s.className = 'tw';
        else if (k === j) s.className = 'twn';
        p.append(s, ' ');
      });
    }
    $('tapBtn').disabled = !has;
    nowIdx = -2; follow();
  }
  function tapNow() {
    if (!tap.on || tap.idx < 0 || tap.idx >= lyr.lines.length) return;
    const t = tapEl().currentTime;
    if (tap.word) {
      const [i, j] = tap.seq[tap.pos];
      tap.wt[i][j] = t;
      if (j === 0) tap.times[i] = t; // a line starts with its first word
      tap.hist.push(tap.pos);
      tap.pos++;
      tap.idx = tap.pos < tap.seq.length ? tap.seq[tap.pos][0] : lyr.lines.length;
    } else {
      tap.times[tap.idx] = t;
      tap.hist.push(tap.idx);
      tap.idx++;
    }
    showTapLine();
  }
  function tapUndo() {
    if (!tap.hist.length) return;
    let prev;
    if (tap.word) {
      tap.pos = tap.hist.pop();
      const [i, j] = tap.seq[tap.pos];
      tap.wt[i][j] = null;
      if (j === 0) tap.times[i] = null;
      tap.idx = i;
      if (tap.hist.length) { const [pi, pj] = tap.seq[tap.hist[tap.hist.length - 1]]; prev = tap.wt[pi][pj]; } else prev = 0;
    } else {
      tap.idx = tap.hist.pop();
      tap.times[tap.idx] = null;
      prev = tap.hist.length ? tap.times[tap.hist[tap.hist.length - 1]] : 0;
    }
    tapEl().currentTime = Math.max(0, prev - (tap.word ? 0.5 : 0)); // a little before, to catch the word again
    showTapLine();
  }
  function stopTap(keep) {
    if (!tap.on) return;
    tap.on = false;
    $('tapBar').hidden = true;
    $('tapBar').classList.remove('words');
    if (keep && tap.hist.length) {
      const all = tap.idx >= lyr.lines.length;
      const what = tap.word ? `${tap.hist.length} of ${tap.seq.length} words` : `${tap.hist.length} of ${lyr.lines.length} lines`;
      if (all || !hasTimes() || confirm(`You tapped ${what}. Replace the saved times with your taps?`)) {
        lyr.times = tap.times; lyr.delay = 0; lyr.ends = null;
        // word by word: keep a line's word times only when every word in it was tapped
        lyr.wt = tap.word ? tap.wt.map((w) => (w.length && w.every((x) => x != null) ? w : null)) : null;
        saveLyrics();
      }
    }
    sv.pause(); song.pause();
    renderLyrics();
  }
  // Tap sync: a click = line by line; press and hold = word by word
  let holdTimer = 0, held = false;
  const lyrTapBtn = $('lyrTap');
  lyrTapBtn.addEventListener('pointerdown', () => {
    held = false;
    if (tap.on || lyrTapBtn.disabled) return;
    clearTimeout(holdTimer);
    holdTimer = setTimeout(() => { held = true; if (navigator.vibrate) navigator.vibrate(15); startTap(true); }, 450);
  });
  for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) lyrTapBtn.addEventListener(ev, () => clearTimeout(holdTimer));
  lyrTapBtn.addEventListener('contextmenu', (e) => e.preventDefault());
  lyrTapBtn.addEventListener('click', () => {
    if (held) { held = false; return; } // the hold already started word by word
    if (tap.on) stopTap(true); else startTap(false);
  });
  // Tap on finger-down, not on lift: a click only fires when the finger comes up,
  // which is late and uneven. Keyboard Enter still works through click.
  let tapDownAt = 0;
  $('tapBtn').addEventListener('pointerdown', (e) => { if (e.button > 0) return; e.preventDefault(); tapDownAt = performance.now(); tapNow(); });
  $('tapBtn').addEventListener('click', () => { if (performance.now() - tapDownAt < 1000) return; tapNow(); });
  $('tapUndo').addEventListener('click', tapUndo);
  $('tapDone').addEventListener('click', () => stopTap(true));

  // ---------- keyboard (PC) ----------
  window.addEventListener('keydown', (e) => {
    if (dlg.open || e.ctrlKey || e.metaKey || e.altKey) return;
    const t = e.target;
    if (t && (t.tagName === 'TEXTAREA' || (t.tagName === 'INPUT' && t.type !== 'range' && t.type !== 'checkbox'))) return;
    if (e.code === 'Space') {
      e.preventDefault();
      if (e.repeat) return;
      if (tap.on) tapNow(); else togglePlaySound();
    } else if (e.code === 'KeyK' && !e.repeat) {
      e.preventDefault(); togglePlaySound();
    } else if ((e.code === 'ArrowLeft' || e.code === 'ArrowRight') && SND.ready && !SND.rec && t.tagName !== 'INPUT') {
      e.preventDefault();
      sv.currentTime = clamp(sv.currentTime + (e.code === 'ArrowLeft' ? -5 : 5), 0, SND.dur || 0);
      nowIdx = -2; paintTime();
    } else if (e.code === 'Backspace' && tap.on) {
      e.preventDefault(); tapUndo();
    }
  });

  // ---------- fixing lyrics by hand (Edit) ----------
  // Each line: ‹ time › (tap the time to set it to "now" in the song), the words, ×.
  let editing = false;
  const fmtLt = (t) => (t == null ? '--:--' : Math.floor(t / 60) + ':' + (t % 60).toFixed(1).padStart(4, '0'));
  function ensureArrays() {
    if (!Array.isArray(lyr.wt) || lyr.wt.length !== lyr.lines.length) lyr.wt = lyr.lines.map((_, i) => (lyr.wt && lyr.wt[i]) || null);
    if (!Array.isArray(lyr.ends) || lyr.ends.length !== lyr.lines.length) lyr.ends = lyr.lines.map((_, i) => (lyr.ends && lyr.ends[i] != null ? lyr.ends[i] : null));
  }
  function renderEdit(list) {
    ensureArrays();
    const hint = document.createElement('p');
    hint.className = 'ledhint';
    hint.textContent = 'Fix any word. Tap a time to set it to where the song is now; ‹ › move it a little.';
    list.append(hint);
    lyr.lines.forEach((txt, i) => {
      const row = document.createElement('div');
      row.className = 'le'; row.dataset.i = i;
      row.innerHTML = '<button type="button" class="lnud" data-a="-">‹</button><button type="button" class="lset"></button><button type="button" class="lnud" data-a="+">›</button><input type="text" enterkeyhint="done"><button type="button" class="ldel" aria-label="Delete line">×</button>';
      const set = row.querySelector('.lset');
      set.textContent = fmtLt(lyr.times[i]);
      set.classList.toggle('unset', lyr.times[i] == null);
      row.querySelector('input').value = txt;
      list.append(row);
    });
    const add = document.createElement('button');
    add.type = 'button'; add.className = 'btn sm'; add.id = 'lyrAddLine'; add.textContent = '+ Line here';
    add.title = 'Add a line at the current place in the song';
    list.append(add);
  }
  function editChanged() { saveLyrics(); nowIdx = -2; follow(); drawOverlay(); }
  $('lyrList').addEventListener('click', (e) => {
    if (!editing) return;
    const b = e.target.closest('button');
    if (!b) return;
    if (b.id === 'lyrAddLine') {
      ensureArrays();
      const t = songT() - (lyr.delay || 0);
      let at = lyr.times.findIndex((x) => x != null && x > t);
      if (at < 0) at = lyr.lines.length;
      lyr.lines.splice(at, 0, ''); lyr.times.splice(at, 0, t); lyr.wt.splice(at, 0, null); lyr.ends.splice(at, 0, null);
      editChanged(); renderLyrics();
      const inp = $('lyrList').querySelector(`.le[data-i="${at}"] input`);
      if (inp) inp.focus();
      return;
    }
    const row = b.closest('.le');
    if (!row) return;
    const i = +row.dataset.i;
    ensureArrays();
    if (b.classList.contains('ldel')) {
      lyr.lines.splice(i, 1); lyr.times.splice(i, 1); lyr.wt.splice(i, 1); lyr.ends.splice(i, 1);
      editChanged(); renderLyrics();
      return;
    }
    if (b.classList.contains('lset')) lyr.times[i] = Math.max(0, songT() - (lyr.delay || 0));
    else if (b.classList.contains('lnud')) {
      if (lyr.times[i] == null) return;
      lyr.times[i] = Math.max(0, Math.round((lyr.times[i] + (b.dataset.a === '+' ? 0.1 : -0.1)) * 10) / 10);
    } else return;
    lyr.wt[i] = null; // the word times belonged to the old line time
    const set = row.querySelector('.lset');
    set.textContent = fmtLt(lyr.times[i]); set.classList.remove('unset');
    editChanged();
  });
  $('lyrList').addEventListener('input', (e) => {
    const inp = e.target.closest('.le input');
    if (!inp) return;
    const i = +inp.closest('.le').dataset.i;
    ensureArrays();
    const before = lyr.lines[i].split(' ').filter(Boolean).length;
    lyr.lines[i] = inp.value.replace(/\s+/g, ' ');
    if (lyr.lines[i].trim().split(' ').filter(Boolean).length !== before) lyr.wt[i] = null; // word count changed: guess word times again
    editChanged();
  });
  $('lyrList').addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.closest('.le input')) e.target.blur(); });
  // Done: drop empty lines and put the lines back in time order
  function stopEdit() {
    editing = false;
    ensureArrays();
    const rows = lyr.lines.map((l, i) => ({ l: l.trim(), t: lyr.times[i], w: lyr.wt[i], e: lyr.ends[i] })).filter((r) => r.l);
    if (rows.every((r) => r.t != null)) rows.sort((a, b) => a.t - b.t);
    lyr.lines = rows.map((r) => r.l); lyr.times = rows.map((r) => r.t); lyr.wt = rows.map((r) => r.w); lyr.ends = rows.map((r) => r.e);
    saveLyrics();
    renderLyrics();
  }
  $('lyrEdit').addEventListener('click', () => {
    if (SND.rec) return;
    if (editing) { stopEdit(); return; }
    stopTap(false);
    editing = true;
    renderLyrics();
  });

  // ---------- lyric looks, like Instagram stories ----------
  // One drawing for both the preview (a canvas over the video) and the saved video,
  // so what you see is what you get. t = song time minus the Too early/late shift.
  const COLORS = ['#ffffff', '#f5d76e', '#ff6fae', '#5ee0ff', '#9dff6a', '#ff5a4e'];
  const SIZES = { S: 0.78, M: 1, L: 1.3 };
  const look = { style: 'classic', color: '#ffffff', size: 'M', x: 0.5, y: 0.84 };
  try { Object.assign(look, JSON.parse(load('fw.look') || '{}')); } catch (e) { /* keep defaults */ }
  const saveLook = () => store('fw.look', JSON.stringify(look));
  const FONT = {
    classic: '800 {s}px system-ui, -apple-system, "Segoe UI", sans-serif',
    karaoke: '800 {s}px system-ui, -apple-system, "Segoe UI", sans-serif',
    type: '600 {s}px ui-monospace, "SF Mono", Menlo, Consolas, monospace',
    neon: 'italic 300 {s}px "Cormorant Garamond", Georgia, serif', // Quill
    box: '800 {s}px system-ui, -apple-system, "Segoe UI", sans-serif',
    pop: '900 {s}px system-ui, -apple-system, "Segoe UI", sans-serif',
  };
  // The lyric fonts kept in fonts/ (thin, formal). Each look remembers its own pick.
  // k: size boost, since thin fonts look smaller than the bold default at the same size.
  const FAMS = {
    def: null,
    corm: { name: 'Cormorant', css: 'normal 300 {s}px "Cormorant Garamond", Georgia, serif', k: 1.22 },
    cormi: { name: 'Cormorant italic', css: 'italic 300 {s}px "Cormorant Garamond", Georgia, serif', k: 1.22 },
    bodoni: { name: 'Bodoni', css: 'italic 400 {s}px "Bodoni Moda", Didot, Georgia, serif', k: 1.06 },
    cinzel: { name: 'Cinzel', css: 'normal 400 {s}px "Cinzel", Georgia, serif', k: 0.92 },
  };
  const famOf = (st) => FAMS[(look.fonts && look.fonts[st]) || 'def'] || null;
  // the canvas font for a look at a size; light = the softer weight used for small extra text
  function fontStr(st, px, light) {
    const f = famOf(st);
    if (f) return f.css.replace('{s}', px);
    const s = FONT[st].replace('{s}', px);
    return light ? s.replace('800', '600') : s;
  }
  const SCALE = { classic: 0.064, karaoke: 0.064, type: 0.052, neon: 0.074, box: 0.058, pop: 0.13 };
  const syl = (w) => Math.max(1, (w.toLowerCase().match(/[aeiouyáéíóúüöıâêîôû]+/g) || []).length);
  function nextStart(i) { for (let k = i + 1; k < lyr.times.length; k++) if (lyr.times[k] != null) return lyr.times[k]; return null; }
  // When each word starts: the model's word times when it gave them, else shared out by syllables
  function wordStarts(i, words) {
    const wt = lyr.wt && lyr.wt[i];
    if (wt && wt.length === words.length) return wt;
    const t0 = lyr.times[i], n = nextStart(i);
    const s = words.map(syl), tot = s.reduce((a, b) => a + b, 0) || 1;
    const end = lyr.ends && lyr.ends[i] != null ? lyr.ends[i] : null;
    const dur = end != null ? end - t0 : Math.min(n != null ? (n - t0) * 0.92 : Infinity, tot * 0.24 + 0.4);
    let acc = 0;
    return s.map((x) => { const r = t0 + (acc / tot) * dur; acc += x; return r; });
  }
  function lineEnd(i, words) {
    if (lyr.ends && lyr.ends[i] != null) return lyr.ends[i];
    const ws = wordStarts(i, words);
    return ws[ws.length - 1] + 0.5;
  }
  const lum = (hex) => { const n = parseInt(hex.slice(1), 16); return (0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255; };
  // Split words into lines that fit maxW. Returns [[word indexes], ...]
  function wrapWords(c, words, maxW) {
    const out = []; let cur = [], w = 0;
    const space = c.measureText(' ').width;
    words.forEach((wd, k) => {
      const ww = c.measureText(wd).width;
      if (cur.length && w + space + ww > maxW) { out.push(cur); cur = []; w = 0; }
      w += (cur.length ? space : 0) + ww; cur.push(k);
    });
    if (cur.length) out.push(cur);
    return out;
  }
  function drawLyrics(c, X, Y, W, H, t) {
    if (!$('lyrShow').checked || !hasTimes() || tap.on) return null;
    const i = curLine(t);
    if (i < 0) return null;
    const text = (lyr.lines[i] || '').trim();
    if (!text) return null;
    const words = text.split(' ').filter(Boolean);
    const end = lineEnd(i, words), n = nextStart(i);
    if (t > end + 2.5 && (n == null || n - end > 4)) return null; // long gap (solo, outro): clear the screen
    const st = look.style, col = look.color;
    const fs = Math.max(8, Math.round(Math.min(W, H) * SCALE[st] * SIZES[look.size] * (look.zoom || 1) * ((famOf(st) || {}).k || 1)));
    const lh = fs * (st === 'box' ? 1.42 : 1.22);
    const cx = X + W * look.x, cy = Y + H * look.y;
    const maxW = W * 0.86;
    c.save();
    c.font = fontStr(st, fs);
    c.textBaseline = 'middle';
    c.textAlign = 'left';
    const shadow = (blur, color = 'rgba(0,0,0,.85)') => { c.shadowColor = color; c.shadowBlur = blur; c.shadowOffsetY = color.startsWith('rgba(0') ? Math.max(1, fs * 0.04) : 0; };
    const ws = wordStarts(i, words);
    const space = c.measureText(' ').width;
    let box = null;

    if (st === 'pop') {
      // one word at a time, big, popping in
      let k = 0; for (let q = 0; q < ws.length; q++) if (ws[q] <= t) k = q;
      const wd = words[k].toUpperCase(), age = Math.max(0, t - ws[k]);
      const sc = 0.6 + 0.4 * Math.min(1, 1 - Math.pow(1 - Math.min(1, age / 0.14), 3));
      let size = fs * sc;
      c.font = fontStr('pop', Math.round(size));
      let ww = c.measureText(wd).width;
      if (ww > maxW) { size *= maxW / ww; c.font = fontStr('pop', Math.round(size)); ww = maxW; }
      c.textAlign = 'center';
      shadow(fs * 0.25);
      c.fillStyle = col;
      c.fillText(wd, cx, cy);
      box = { x: cx - ww / 2, y: cy - fs / 2, w: ww, h: fs };
    } else {
      const rows = wrapWords(c, words, maxW);
      const total = rows.length * lh;
      let y = cy - total / 2 + lh / 2;
      // typewriter: how many letters are shown so far
      let shown = Infinity;
      if (st === 'type') {
        const t0 = lyr.times[i], dur = Math.max(0.4, Math.min(end - t0, text.length * 0.07));
        shown = Math.floor(Math.min(1, (t - t0) / dur) * text.length) + 1;
      }
      let letters = 0, maxRow = 0;
      for (const row of rows) {
        const rowText = row.map((k) => words[k]).join(' ');
        const rw = c.measureText(rowText).width;
        maxRow = Math.max(maxRow, rw);
        let x = cx - rw / 2;
        for (const k of row) {
          const wd = words[k];
          if (st === 'type') {
            const left = shown - letters;
            letters += wd.length + 1;
            if (left <= 0) break;
            const part = wd.slice(0, left);
            shadow(fs * 0.3);
            c.fillStyle = col;
            c.fillText(part, x, y);
            x += c.measureText(part).width + space;
            continue;
          }
          if (st === 'karaoke') {
            const sung = ws[k] <= t;
            shadow(fs * 0.3);
            c.fillStyle = sung ? (lum(col) > 0.9 ? '#f5d76e' : col) : 'rgba(255,255,255,.5)';
          } else if (st === 'neon') {
            // Quill: the line keeps its place; each word is written letter by letter,
            // spread over the time until the next word (from Tap sync / Listen), like a pen
            const w0 = ws[k], w1 = k + 1 < ws.length ? ws[k + 1] : end;
            const dur = Math.max(0.12, Math.min(w1 - w0, wd.length * 0.12));
            const p = (t - w0) / dur;
            const ww = c.measureText(wd).width;
            if (p <= 0) { x += ww + space; continue; }
            const nl = wd.length * Math.min(1, p), full = Math.floor(nl);
            const head = wd.slice(0, full);
            shadow(fs * 0.3);
            c.fillStyle = col;
            if (head) c.fillText(head, x, y);
            if (full < wd.length) { // the letter being written fades in
              c.globalAlpha = nl - full;
              c.fillText(wd[full], x + c.measureText(head).width, y);
              c.globalAlpha = 1;
            }
            x += ww + space;
            continue;
          } else if (st === 'box') { // Fade
            // the whole line keeps its place from the start; each word fades in when it is sung
            const a = Math.min(1, Math.max(0, (t - ws[k]) / 0.35));
            if (a <= 0) { x += c.measureText(wd).width + space; continue; }
            shadow(fs * 0.3);
            c.globalAlpha = a;
            c.fillStyle = col;
            c.fillText(wd, x, y);
            c.globalAlpha = 1;
            x += c.measureText(wd).width + space;
            continue;
          } else {
            shadow(fs * 0.32);
            c.fillStyle = col;
          }
          c.fillText(wd, x, y);
          x += c.measureText(wd).width + space;
        }
        y += lh;
      }
      // classic: the next line small underneath
      let extra = 0;
      if (st === 'classic' && n != null && lyr.lines[i + 1]) {
        const ns = Math.round(fs * 0.6);
        c.font = fontStr('classic', ns, true);
        c.textAlign = 'center';
        shadow(ns * 0.3);
        c.fillStyle = 'rgba(255,255,255,.62)';
        const nt = lyr.lines[i + 1].trim();
        c.fillText(nt.length > 60 ? nt.slice(0, 58) + '…' : nt, cx, y - lh / 2 + ns * 1.1);
        extra = ns * 1.6;
      }
      box = { x: cx - maxRow / 2 - fs * 0.3, y: cy - total / 2, w: maxRow + fs * 0.6, h: total + extra };
    }
    c.restore();
    return box;
  }

  // the preview: a canvas over the video, the size of the picture (not the black bars)
  const ov = $('sLyrCv');
  let lyrBox = null, movedLyrics = false;
  let ldrag = null; // dragging the lyrics on the video
  function videoRect() {
    const r = $('sWrap').getBoundingClientRect();
    const vw = sv.videoWidth || 16, vh = sv.videoHeight || 9;
    const k = Math.min(r.width / vw, r.height / vh);
    return { x: (r.width - vw * k) / 2, y: (r.height - vh * k) / 2, w: vw * k, h: vh * k, W: r.width, H: r.height };
  }
  function drawOverlay() {
    const v = videoRect();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const W = Math.round(v.W * dpr), H = Math.round(v.H * dpr);
    if (ov.width !== W || ov.height !== H) { ov.width = W; ov.height = H; }
    const c = ov.getContext('2d');
    c.clearRect(0, 0, W, H);
    lyrBox = null;
    if (!SND.ready) return;
    const b = drawLyrics(c, v.x * dpr, v.y * dpr, v.w * dpr, v.h * dpr, songT() - (lyr.delay || 0));
    if (b) lyrBox = { x: b.x / dpr, y: b.y / dpr, w: b.w / dpr, h: b.h / dpr };
    // while dragging: a thin line shows the lyrics sit in the middle
    if (ldrag && (ldrag.sx || ldrag.sy)) {
      c.save();
      c.strokeStyle = 'rgba(255,255,255,.7)'; c.lineWidth = dpr; c.setLineDash([5 * dpr, 4 * dpr]);
      c.beginPath();
      if (ldrag.sx) { const x = (v.x + v.w / 2) * dpr; c.moveTo(x, v.y * dpr); c.lineTo(x, (v.y + v.h) * dpr); }
      if (ldrag.sy) { const y = (v.y + v.h / 2) * dpr; c.moveTo(v.x * dpr, y); c.lineTo((v.x + v.w) * dpr, y); }
      c.stroke();
      c.restore();
    }
  }
  window.addEventListener('resize', drawOverlay);

  // Pinch the video with two fingers to make the lyrics bigger or smaller (like a sticker).
  // On a PC, a trackpad pinch (or Ctrl + mouse wheel) over the video does the same.
  const ZMIN = 0.4, ZMAX = 3;
  let pinch = null;
  const tdist = (ts) => Math.hypot(ts[0].clientX - ts[1].clientX, ts[0].clientY - ts[1].clientY);
  $('sWrap').addEventListener('touchstart', (e) => {
    if (e.touches.length !== 2 || !hasTimes() || SND.rec || tap.on) return;
    e.preventDefault();
    ldrag = null; // the one-finger move stops; this is a pinch now
    pinch = { d0: tdist(e.touches) || 1, z0: look.zoom || 1 };
  }, { passive: false });
  $('sWrap').addEventListener('touchmove', (e) => {
    if (!pinch || e.touches.length !== 2) return;
    e.preventDefault();
    look.zoom = clamp(pinch.z0 * tdist(e.touches) / pinch.d0, ZMIN, ZMAX);
    drawOverlay();
  }, { passive: false });
  const endPinch = (e) => {
    if (!pinch || (e.touches && e.touches.length >= 2)) return;
    pinch = null; movedLyrics = true; // don't let the lift count as a tap on the video (play/pause)
    saveLook();
  };
  $('sWrap').addEventListener('touchend', endPinch);
  $('sWrap').addEventListener('touchcancel', endPinch);
  $('sWrap').addEventListener('wheel', (e) => {
    if (!e.ctrlKey || !hasTimes() || SND.rec) return;
    e.preventDefault();
    look.zoom = clamp((look.zoom || 1) * Math.exp(-e.deltaY * 0.01), ZMIN, ZMAX);
    drawOverlay();
    saveLookSoon();
  }, { passive: false });
  let saveLookTimer = 0;
  function saveLookSoon() { clearTimeout(saveLookTimer); saveLookTimer = setTimeout(saveLook, 300); }

  // Drag the lyrics on the video to move them (like a sticker)
  $('sWrap').addEventListener('pointerdown', (e) => {
    if (!lyrBox || SND.rec || pinch) return;
    const r = $('sWrap').getBoundingClientRect();
    const x = e.clientX - r.left, y = e.clientY - r.top, pad = 14;
    if (x < lyrBox.x - pad || x > lyrBox.x + lyrBox.w + pad || y < lyrBox.y - pad || y > lyrBox.y + lyrBox.h + pad) return;
    e.preventDefault();
    try { $('sWrap').setPointerCapture(e.pointerId); } catch (er) { /* not a live pointer */ }
    const v = videoRect();
    ldrag = { v, r, dx: x - (v.x + v.w * look.x), dy: y - (v.y + v.h * look.y), moved: false };
  });
  $('sWrap').addEventListener('pointermove', (e) => {
    if (!ldrag || pinch) return;
    const { v, r } = ldrag;
    let x = clamp((e.clientX - r.left - ldrag.dx - v.x) / v.w, 0.08, 0.92);
    let y = clamp((e.clientY - r.top - ldrag.dy - v.y) / v.h, 0.06, 0.94);
    // snap to the middle of the video (across and up-down) when close to it
    const SNAP = 14; // pixels
    const sx = Math.abs(x - 0.5) * v.w < SNAP, sy = Math.abs(y - 0.5) * v.h < SNAP;
    if (sx) x = 0.5;
    if (sy) y = 0.5;
    if ((sx && !ldrag.sx) || (sy && !ldrag.sy)) { if (navigator.vibrate) navigator.vibrate(8); }
    ldrag.sx = sx; ldrag.sy = sy;
    look.x = x; look.y = y;
    ldrag.moved = true;
    drawOverlay();
  });
  const endLDrag = () => { if (!ldrag) return; if (ldrag.moved) { movedLyrics = true; saveLook(); } ldrag = null; drawOverlay(); };
  $('sWrap').addEventListener('pointerup', endLDrag);
  $('sWrap').addEventListener('pointercancel', endLDrag);

  // the look buttons
  function paintLook() {
    for (const b of $('lookStyles').children) b.classList.toggle('on', b.dataset.look === look.style);
    for (const b of $('lookColors').children) b.classList.toggle('on', b.dataset.c === look.color);
    for (const b of $('lookSize').children) b.classList.toggle('on', b.dataset.s === look.size);
    const f = (look.fonts && look.fonts[look.style]) || 'def';
    for (const b of $('lookFonts').children) b.classList.toggle('on', b.dataset.f === f);
    drawOverlay();
  }
  for (const col of COLORS) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'cdot'; b.dataset.c = col; b.style.background = col;
    b.setAttribute('aria-label', 'Colour ' + col);
    $('lookColors').append(b);
  }
  $('lookStyles').addEventListener('click', (e) => { const b = e.target.closest('[data-look]'); if (b) { look.style = b.dataset.look; saveLook(); paintLook(); } });
  $('lookColors').addEventListener('click', (e) => { const b = e.target.closest('[data-c]'); if (b) { look.color = b.dataset.c; saveLook(); paintLook(); } });
  $('lookSize').addEventListener('click', (e) => { const b = e.target.closest('[data-s]'); if (b) { look.size = b.dataset.s; look.zoom = 1; saveLook(); paintLook(); } });
  // font for the look that is chosen now
  $('lookFonts').addEventListener('click', (e) => {
    const b = e.target.closest('[data-f]');
    if (!b) return;
    look.fonts = Object.assign({}, look.fonts, { [look.style]: b.dataset.f });
    saveLook(); paintLook();
  });
  // the fonts live in fonts/; draw again once they are ready (the canvas can't wait for them)
  if (document.fonts && document.fonts.load) {
    Promise.all(Object.values(FAMS).filter(Boolean).map((f) => document.fonts.load(f.css.replace('{s}', 20), 'aÅş').catch(() => {})))
      .then(() => drawOverlay());
  }
  $('lookPlace').addEventListener('click', () => { look.x = 0.5; look.y = 0.84; saveLook(); drawOverlay(); });

  // ---------- save video: play it once with the effects and lyrics, and record that ----------
  let rc = null; // { canvas, c, w, h, rec, chunks, dest, mime }
  function pickMime() {
    if (!window.MediaRecorder) return null;
    const list = ['video/mp4;codecs=avc1.640028,mp4a.40.2', 'video/mp4;codecs=avc1,mp4a', 'video/mp4',
      'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
    return list.find((m) => { try { return MediaRecorder.isTypeSupported(m); } catch (e) { return false; } }) || null;
  }
  function drawRec() {
    if (!rc) return;
    const { c, w, h } = rc;
    c.fillStyle = '#000';
    c.fillRect(0, 0, w, h);
    if (sv.videoWidth) {
      const k = Math.min(w / sv.videoWidth, h / sv.videoHeight);
      const dw = sv.videoWidth * k, dh = sv.videoHeight * k;
      c.drawImage(sv, (w - dw) / 2, (h - dh) / 2, dw, dh);
    }
    if (sv.videoWidth) {
      const k = Math.min(w / sv.videoWidth, h / sv.videoHeight);
      const dw = sv.videoWidth * k, dh = sv.videoHeight * k;
      drawLyrics(c, (w - dw) / 2, (h - dh) / 2, dw, dh, songT() - lyr.delay);
    } else drawLyrics(c, 0, 0, w, h, songT() - lyr.delay);
    $('sRecTime').textContent = mm(sv.currentTime) + ' / ' + mm(SND.dur);
  }

  async function startRec() {
    if (!SND.ready) return;
    const mime = pickMime();
    const canvas = document.createElement('canvas');
    if (!mime || !canvas.captureStream) { stoast('This browser can’t record video. Try Chrome on a PC.', 4000); return; }
    if (!ensureGraph()) { stoast('Sound effects can’t be recorded in this browser.', 4000); return; }
    if (ctx.state === 'suspended') await ctx.resume();
    stopTap(false);
    // size: the video's own size, at most 1920 on the long side (audio only: 1280×720)
    let w = sv.videoWidth || 1280, h = sv.videoHeight || 720;
    const k = Math.min(1, 1920 / Math.max(w, h));
    w = Math.round((w * k) / 2) * 2; h = Math.round((h * k) / 2) * 2;
    canvas.width = w; canvas.height = h;
    const c = canvas.getContext('2d');
    const stream = canvas.captureStream(30);
    const dest = ctx.createMediaStreamDestination();
    g.limiter.connect(dest);
    for (const tr of dest.stream.getAudioTracks()) stream.addTrack(tr);
    const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: Math.round(Math.min(12e6, w * h * 30 * 0.12)), audioBitsPerSecond: 192000 });
    const chunks = [];
    rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
    rec.onstop = () => finishRec(chunks, mime, dest, stream);
    rc = { canvas, c, w, h, rec };
    SND.rec = rec;

    sv.pause();
    sv.currentTime = 0;
    await new Promise((r) => { const done = () => { sv.removeEventListener('seeked', done); r(); }; sv.addEventListener('seeked', done); setTimeout(done, 1500); });
    drawRec();
    rec.start(1000);
    $('sRec').hidden = false;
    const b = $('sExport');
    b.textContent = 'Stop'; b.classList.add('run');
    for (const id of ['sSeek', 'sPlay', 'lyrTap', 'lyrAdd']) $(id).disabled = true;
    applyFx();
    sv.play().catch(() => stopRec());
    stoast('Recording in real time. Keep this screen open.', 4000);
  }
  function stopRec() {
    if (!SND.rec) return;
    sv.pause();
    if (SND.rec.state !== 'inactive') SND.rec.stop();
  }
  sv.addEventListener('ended', () => { if (SND.rec) stopRec(); });

  function finishRec(chunks, mime, dest, stream) {
    try { g.limiter.disconnect(dest); } catch (e) { /* already gone */ }
    for (const tr of stream.getTracks()) tr.stop();
    SND.rec = null; rc = null;
    $('sRec').hidden = true;
    const b = $('sExport');
    b.classList.remove('run');
    for (const id of ['sSeek', 'sPlay', 'lyrAdd']) $(id).disabled = false;
    $('lyrTap').disabled = !lyr.lines.length;
    if (!chunks.length) { b.textContent = 'Save video'; stoast('Nothing was recorded.'); return; }
    const type = mime.split(';')[0];
    const blob = new Blob(chunks, { type });
    const tag = fx.speed < 1 ? (fx.reverb > 0 ? '_slowed_reverb' : '_slowed') : fx.speed > 1 ? '_sped_up' : '_edit';
    const name = SND.base + tag + (type === 'video/mp4' ? '.mp4' : '.webm');
    const file = new File([blob], name, { type });
    // Phones: the share sheet must open from a tap, so the button now says "Share video"
    if (matchMedia('(pointer:coarse)').matches && navigator.canShare && navigator.canShare({ files: [file] })) {
      SND.ready2share = file;
      b.textContent = 'Share video';
      stoast('Video ready. Tap Share video to save it.', 4000);
    } else {
      download(blob, name);
      b.textContent = 'Save video';
      stoast('Saved ' + name + ' · ' + fmtBytes(blob.size), 4000);
    }
  }
  $('sExport').addEventListener('click', async () => {
    if (SND.rec) { stopRec(); return; }
    if (SND.ready2share) {
      const file = SND.ready2share;
      try {
        await navigator.share({ files: [file] });
        SND.ready2share = null;
        $('sExport').textContent = 'Save video';
      } catch (e) {
        if (e && e.name === 'AbortError') return;
        download(file, file.name);
        SND.ready2share = null;
        $('sExport').textContent = 'Save video';
      }
      return;
    }
    startRec();
  });
  window.addEventListener('beforeunload', (e) => { if (SND.rec) { e.preventDefault(); e.returnValue = ''; } });

  // ---------- start ----------
  paintFx();
  paintLook();
  setReady(false);
})();
