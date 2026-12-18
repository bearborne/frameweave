// mp4info.js: reads frame timing from an MP4 / MOV file without loading the whole file.
// It only reads small box headers and the "moov" index box (a few MB at most), using File.slice.
// Result: { fps, frames, times } where times[i] is when frame i starts, in seconds.
// When it can, it also returns { samples, codec }: where each frame's data sits in the file and
// how to set up a decoder, so Find sharp can decode frames directly (much faster than seeking).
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
    const dts = times.slice(); // decode order, kept for the sample table

    // composition offsets (B-frames) -> presentation times
    const ctts = child(dv, stbl, 'ctts');
    if (ctts) {
      const cv = dv.getUint8(ctts.start);
      const cn = dv.getUint32(ctts.start + 4);
      let s = 0;
      for (let i = 0; i < cn && s < total; i++) {
        const c = dv.getUint32(ctts.start + 8 + i * 8);
        // Always signed: iPhone/QuickTime files write negative offsets even in version 0.
        // Reading them unsigned turns -20 ticks into ~2^32 ticks (about 1988 hours).
        const off = dv.getInt32(ctts.start + 12 + i * 8);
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

    // presentation time of each sample, still in decode order (for the decoder)
    const cts = new Float64Array(total);
    for (let i = 0; i < total; i++) cts[i] = (times[i] - shift) / timescale;
    times.sort();
    const secs = new Float64Array(total);
    for (let i = 0; i < total; i++) secs[i] = (times[i] - shift) / timescale;
    let samples = null, codec = null;
    try { samples = sampleTable(dv, stbl, total, cts); codec = codecInfo(dv, stbl); } catch (e) { samples = codec = null; }

    // most common delta -> nominal fps
    let best = runs[0][1], bestC = 0;
    for (const [c, d] of runs) if (c > bestC && d > 0) { best = d; bestC = c; }
    const fps = best > 0 ? timescale / best : total / (endTime / timescale);

    return { fps, frames: total, times: secs, samples, codec };
  }

  // Where each sample (frame) sits in the file, its size, and whether it is a keyframe.
  function sampleTable(dv, stbl, total, cts) {
    const stsz = child(dv, stbl, 'stsz'), stsc = child(dv, stbl, 'stsc');
    const big = !child(dv, stbl, 'stco');
    const stco = child(dv, stbl, big ? 'co64' : 'stco');
    if (!stsz || !stsc || !stco) return null;
    const sizes = new Uint32Array(total);
    const fixed = dv.getUint32(stsz.start + 4), sc = dv.getUint32(stsz.start + 8);
    if (sc !== total) return null;
    for (let i = 0; i < total; i++) sizes[i] = fixed || dv.getUint32(stsz.start + 12 + i * 4);
    const nChunks = dv.getUint32(stco.start + 4);
    const chunk = (c) => (big ? dv.getUint32(stco.start + 8 + c * 8) * 4294967296 + dv.getUint32(stco.start + 12 + c * 8)
      : dv.getUint32(stco.start + 8 + c * 4));
    const nRuns = dv.getUint32(stsc.start + 4);
    const offsets = new Float64Array(total);
    let s = 0;
    for (let r = 0; r < nRuns && s < total; r++) {
      const first = dv.getUint32(stsc.start + 8 + r * 12) - 1;
      const per = dv.getUint32(stsc.start + 12 + r * 12);
      const last = r + 1 < nRuns ? dv.getUint32(stsc.start + 8 + (r + 1) * 12) - 1 : nChunks;
      for (let c = first; c < last && c < nChunks && s < total; c++) {
        let off = chunk(c);
        for (let j = 0; j < per && s < total; j++) { offsets[s] = off; off += sizes[s]; s++; }
      }
    }
    if (s !== total) return null;
    const sync = new Uint8Array(total);
    const stss = child(dv, stbl, 'stss');
    if (stss) {
      const n = dv.getUint32(stss.start + 4);
      for (let i = 0; i < n; i++) { const k = dv.getUint32(stss.start + 8 + i * 4) - 1; if (k >= 0 && k < total) sync[k] = 1; }
    } else sync.fill(1);
    if (!sync[0]) return null;
    return { offsets, sizes, sync, cts };
  }

  // Codec string + setup bytes for VideoDecoder (H.264, HEVC, AV1). null = not supported here.
  function codecInfo(dv, stbl) {
    const stsd = child(dv, stbl, 'stsd'); if (!stsd) return null;
    const p = stsd.start + 8;
    const size = dv.getUint32(p), kind = type(dv, p + 4);
    const width = dv.getUint16(p + 32), height = dv.getUint16(p + 34);
    const hex = (v) => v.toString(16).padStart(2, '0');
    for (const b of boxes(dv, p + 86, p + size)) {
      const bytes = new Uint8Array(dv.buffer, dv.byteOffset + b.start, b.end - b.start);
      const description = bytes.slice();
      if (b.type === 'avcC' && (kind === 'avc1' || kind === 'avc3')) {
        return { codec: 'avc1.' + hex(bytes[1]) + hex(bytes[2]) + hex(bytes[3]), description, width, height };
      }
      if (b.type === 'hvcC' && (kind === 'hvc1' || kind === 'hev1')) {
        const space = bytes[1] >> 6, tier = (bytes[1] >> 5) & 1, prof = bytes[1] & 31;
        let compat = 0;
        for (let i = 0; i < 4; i++) compat = (compat << 8) | bytes[2 + i];
        let rev = 0;
        for (let i = 0; i < 32; i++) { rev = (rev << 1) | (compat & 1); compat >>>= 1; }
        const cons = Array.from(bytes.slice(6, 12));
        while (cons.length && cons[cons.length - 1] === 0) cons.pop();
        const codec = `${kind}.${['', 'A', 'B', 'C'][space]}${prof}.${(rev >>> 0).toString(16)}.${tier ? 'H' : 'L'}${bytes[12]}`
          + cons.map((c) => '.' + c.toString(16).toUpperCase()).join('');
        return { codec, description, width, height };
      }
      if (b.type === 'av1C' && kind === 'av01') {
        const prof = bytes[1] >> 5, lvl = bytes[1] & 31, tier = bytes[2] >> 7;
        const depth = (bytes[2] & 0x40) ? ((bytes[2] & 0x20) ? 12 : 10) : 8;
        return { codec: `av01.${prof}.${String(lvl).padStart(2, '0')}${tier ? 'H' : 'M'}.${String(depth).padStart(2, '0')}`, description, width, height };
      }
    }
    return null;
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

  // ---------- the sound track, for Sound mode's Listen ----------
  // Pulls the AAC sound out of an MP4 / MOV (reading only the sound bytes, never the whole video)
  // and returns it as a plain .aac file (ADTS), which browsers can decode even when they
  // can't decode the video file itself (iPhone Safari). null = no AAC sound track.
  function descLen(u8, p) { // MPEG-4 descriptor length: 1-4 bytes, 7 bits each
    let len = 0, n = 0;
    for (; n < 4; n++) { const b = u8[p + n]; len = (len << 7) | (b & 0x7f); if (!(b & 0x80)) break; }
    return { len, size: n + 1 };
  }
  function ascFromEsds(dv, esds) {
    const u8 = new Uint8Array(dv.buffer, dv.byteOffset + esds.start + 4, esds.end - esds.start - 4);
    let p = 0;
    if (u8[p] !== 0x03) return null;
    let d = descLen(u8, p + 1); p += 1 + d.size;
    const flags = u8[p + 2]; p += 3;
    if (flags & 0x80) p += 2;
    if (flags & 0x40) p += 1 + u8[p];
    if (flags & 0x20) p += 2;
    if (u8[p] !== 0x04) return null;
    d = descLen(u8, p + 1); p += 1 + d.size + 13;
    if (u8[p] !== 0x05) return null;
    d = descLen(u8, p + 1); p += 1 + d.size;
    if (d.len < 2) return null;
    let obj = u8[p] >> 3, freq = ((u8[p] & 7) << 1) | (u8[p + 1] >> 7);
    const ch = (u8[p + 1] >> 3) & 15;
    if (obj === 5 || obj === 29) obj = 2; // HE-AAC: its core is plain AAC
    if (obj < 1 || obj > 4 || freq > 12 || !ch || ch > 7) return null;
    return { obj, freq, ch };
  }
  function aacConfig(dv, stbl) {
    const stsd = child(dv, stbl, 'stsd'); if (!stsd) return null;
    const p = stsd.start + 8;
    const size = dv.getUint32(p);
    if (type(dv, p + 4) !== 'mp4a') return null;
    const ver = dv.getUint16(p + 16); // QuickTime sound description version: longer header
    const kids = p + 36 + (ver === 1 ? 16 : ver === 2 ? 36 : 0);
    for (const b of boxes(dv, kids, p + size)) {
      if (b.type === 'esds') return ascFromEsds(dv, b);
      if (b.type === 'wave') { const e = child(dv, b, 'esds'); if (e) return ascFromEsds(dv, e); }
    }
    return null;
  }
  async function audioAac(file) {
    try {
      const moov = await findMoov(file);
      if (!moov || moov.len > MAX_MOOV) return null;
      const dv = await readBytes(file, moov.start, moov.len);
      for (const trak of boxes(dv, 0, dv.byteLength)) {
        if (trak.type !== 'trak') continue;
        const mdia = child(dv, trak, 'mdia'); if (!mdia) continue;
        const hdlr = child(dv, mdia, 'hdlr');
        if (!hdlr || type(dv, hdlr.start + 8) !== 'soun') continue;
        const minf = child(dv, mdia, 'minf'), stbl = minf && child(dv, minf, 'stbl');
        if (!stbl) continue;
        const asc = aacConfig(dv, stbl); if (!asc) continue;
        const stsz = child(dv, stbl, 'stsz'); if (!stsz) continue;
        const total = dv.getUint32(stsz.start + 8);
        if (!total || total > MAX_SAMPLES) continue;
        const st = sampleTable(dv, stbl, total, null); if (!st) continue;
        let bytes = 0;
        for (let i = 0; i < total; i++) bytes += st.sizes[i] + 7;
        const out = new Uint8Array(bytes);
        let w = 0, i = 0;
        // read neighbouring samples in one go (they sit between the video frames)
        while (i < total) {
          const from = st.offsets[i];
          let j = i, to = from + st.sizes[i];
          while (j + 1 < total && st.offsets[j + 1] >= to && st.offsets[j + 1] - to < 65536 && st.offsets[j + 1] + st.sizes[j + 1] - from < 4194304) {
            j++; to = st.offsets[j] + st.sizes[j];
          }
          const buf = new Uint8Array(await file.slice(from, to).arrayBuffer());
          for (let k = i; k <= j; k++) {
            const len = st.sizes[k] + 7, at = st.offsets[k] - from;
            out[w] = 0xff; out[w + 1] = 0xf1;
            out[w + 2] = ((asc.obj - 1) << 6) | (asc.freq << 2) | (asc.ch >> 2);
            out[w + 3] = ((asc.ch & 3) << 6) | (len >> 11);
            out[w + 4] = (len >> 3) & 0xff;
            out[w + 5] = ((len & 7) << 5) | 0x1f;
            out[w + 6] = 0xfc;
            out.set(buf.subarray(at, at + st.sizes[k]), w + 7);
            w += len;
          }
          i = j + 1;
        }
        return new Blob([out], { type: 'audio/aac' });
      }
    } catch (e) {
      console.warn('mp4info: could not read the sound', e);
    }
    return null;
  }

  return { read, audioAac };
})();
