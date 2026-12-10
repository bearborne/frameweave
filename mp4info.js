// mp4info.js: reads frame timing from an MP4 / MOV file without loading the whole file.
// It only reads small box headers and the "moov" index box (a few MB at most), using File.slice.
// Result: { fps, frames, times } where times[i] is when frame i starts, in seconds.
'use strict';

const Mp4Info = (() => {
  const MAX_MOOV = 300 * 1024 * 1024; // refuse absurd index sizes
  const MAX_SAMPLES = 3000000;

  async function readBytes(file, start, len) {
    const buf = await file.slice(start, start + len).arrayBuffer();
    return new DataView(buf);
  }

  function type(dv, off) {
    return String.fromCharCode(dv.getUint8(off), dv.getUint8(off + 1), dv.getUint8(off + 2), dv.getUint8(off + 3));
  }

  // Find the top-level moov box by hopping over box headers.
  async function findMoov(file) {
    let pos = 0;
    for (let guard = 0; guard < 10000 && pos + 8 <= file.size; guard++) {
      const dv = await readBytes(file, pos, 16);
      if (dv.byteLength < 8) return null;
      let size = dv.getUint32(0);
      const t = type(dv, 4);
      let header = 8;
      if (size === 1) { // 64-bit size
        if (dv.byteLength < 16) return null;
        size = dv.getUint32(8) * 4294967296 + dv.getUint32(12);
        header = 16;
      } else if (size === 0) {
        size = file.size - pos;
      }
      if (size < header) return null;
      if (t === 'moov') return { start: pos + header, len: size - header };
      pos += size;
    }
    return null;
  }

  // Iterate child boxes inside [start, end) of a DataView.
  function* boxes(dv, start, end) {
    let p = start;
    while (p + 8 <= end) {
      let size = dv.getUint32(p);
      const t = type(dv, p + 4);
      let h = 8;
      if (size === 1) { size = dv.getUint32(p + 8) * 4294967296 + dv.getUint32(p + 12); h = 16; }
      else if (size === 0) size = end - p;
      if (size < h || p + size > end) return;
      yield { type: t, start: p + h, end: p + size };
      p += size;
    }
  }

  function child(dv, box, name) {
    for (const b of boxes(dv, box.start, box.end)) if (b.type === name) return b;
    return null;
  }

  function parseTrak(dv, trak) {
    const mdia = child(dv, trak, 'mdia'); if (!mdia) return null;
    const hdlr = child(dv, mdia, 'hdlr'); if (!hdlr) return null;
    if (type(dv, hdlr.start + 8) !== 'vide') return null;
    const mdhd = child(dv, mdia, 'mdhd'); if (!mdhd) return null;
    const v = dv.getUint8(mdhd.start);
    const timescale = v === 1 ? dv.getUint32(mdhd.start + 20) : dv.getUint32(mdhd.start + 12);
    if (!timescale) return null;
    const minf = child(dv, mdia, 'minf'); if (!minf) return null;
    const stbl = child(dv, minf, 'stbl'); if (!stbl) return null;
    const stts = child(dv, stbl, 'stts'); if (!stts) return null;

    // decode deltas
    const n = dv.getUint32(stts.start + 4);
    const runs = [];
    let total = 0;
    for (let i = 0; i < n; i++) {
      const c = dv.getUint32(stts.start + 8 + i * 8), d = dv.getUint32(stts.start + 12 + i * 8);
      runs.push([c, d]); total += c;
      if (total > MAX_SAMPLES) return null;
    }
    if (!total) return null;

    // decode times
    const times = new Float64Array(total);
    let k = 0, t = 0;
    for (const [c, d] of runs) for (let j = 0; j < c; j++) { times[k++] = t; t += d; }
    const endTime = t;

    // composition offsets (B-frames) -> presentation times
    const ctts = child(dv, stbl, 'ctts');
    if (ctts) {
      const cv = dv.getUint8(ctts.start);
      const cn = dv.getUint32(ctts.start + 4);
      let s = 0;
      for (let i = 0; i < cn && s < total; i++) {
        const c = dv.getUint32(ctts.start + 8 + i * 8);
        const off = cv === 1 ? dv.getInt32(ctts.start + 12 + i * 8) : dv.getUint32(ctts.start + 12 + i * 8);
        for (let j = 0; j < c && s < total; j++) times[s++] += off;
      }
    }

    // edit list: browsers shift the timeline by the first media_time
    let shift = 0;
    const edts = child(dv, trak, 'edts');
    if (edts) {
      const elst = child(dv, edts, 'elst');
      if (elst) {
        const ev = dv.getUint8(elst.start);
        const en = dv.getUint32(elst.start + 4);
        let p = elst.start + 8;
        for (let i = 0; i < en; i++) {
          const mediaTime = ev === 1 ? Number(dv.getBigInt64(p + 8)) : dv.getInt32(p + 4);
          p += ev === 1 ? 20 : 12;
          if (mediaTime >= 0) { shift = mediaTime; break; } // skip empty edits
        }
      }
    }

    times.sort();
    const secs = new Float64Array(total);
    for (let i = 0; i < total; i++) secs[i] = (times[i] - shift) / timescale;

    // most common delta -> nominal fps
    let best = runs[0][1], bestC = 0;
    for (const [c, d] of runs) if (c > bestC && d > 0) { best = d; bestC = c; }
    const fps = best > 0 ? timescale / best : total / (endTime / timescale);

    return { fps, frames: total, times: secs };
  }

  async function read(file) {
    try {
      const moov = await findMoov(file);
      if (!moov || moov.len > MAX_MOOV) return null;
      const dv = await readBytes(file, moov.start, moov.len);
      const root = { start: 0, end: dv.byteLength };
      for (const b of boxes(dv, root.start, root.end)) {
        if (b.type !== 'trak') continue;
        const r = parseTrak(dv, b);
        if (r && isFinite(r.fps) && r.fps > 0 && r.fps < 2000) return r;
      }
    } catch (e) {
      console.warn('mp4info: could not read', e);
    }
    return null;
  }

  return { read };
})();
