// Measurement, not a pass/fail check of app behaviour: how far a song built in
// segments differs from the same song built in one go. Uses the app's own
// building blocks (mixTwoBuffers for vocal+harmony and for +instrumental,
// applyInstrumentalTreatment with the "push" preset) on a 40 s synthetic
// song that drives the safety compressor. Each segment is rendered from
// `preroll` seconds before its start and only its own part is kept. Prints
// per preroll: differing samples, the largest difference (dBFS), and how many
// samples would change in a 16-bit and a 24-bit WAV (before dither). Fails
// only if the page errors.
const { chromium, webkit } = require('playwright');
const baseUrl = process.env.VM_SMOKE_BASE_URL || 'http://127.0.0.1:8765/';

(async () => {
  const name = process.env.VM_BROWSER || 'chromium';
  const browser = await ({ chromium, webkit }[name]).launch();
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  await page.goto(baseUrl + 'index.html');
  await page.waitForTimeout(800);

  const result = await page.evaluate(async () => {
    const sr = 44100;
    const seconds = 40;
    const n = sr * seconds;
    document.getElementById('instTreatment').value = 'push';

    let seed = 12345;
    const rand = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 4294967296 * 2 - 1; };
    function makeBuffer(fn) {
      const b = audioCtx.createBuffer(2, n, sr);
      for (let ch = 0; ch < 2; ch++) {
        const d = b.getChannelData(ch);
        for (let i = 0; i < n; i++) d[i] = fn(i, ch);
      }
      return b;
    }
    // Loud and quiet sections every few seconds so the compressor engages
    // and releases across the segment boundaries.
    const env = (i) => { const t = i / sr; return (Math.floor(t / 3.7) % 2 === 0) ? 1.0 : 0.25; };
    const vocal = makeBuffer((i, ch) => env(i) * (0.55 * Math.sin(2 * Math.PI * (220 + 30 * Math.sin(i / sr)) * i / sr + ch) + 0.08 * rand()));
    const harmony = makeBuffer((i, ch) => env(i) * 0.35 * Math.sin(2 * Math.PI * 330 * i / sr + 0.5 * ch));
    const inst = makeBuffer((i, ch) => 0.45 * Math.sin(2 * Math.PI * 82.4 * i / sr) + 0.25 * rand() * (ch ? 0.9 : 1));

    function slice(buf, start, end) {
      const out = audioCtx.createBuffer(buf.numberOfChannels, end - start, buf.sampleRate);
      for (let ch = 0; ch < buf.numberOfChannels; ch++) out.getChannelData(ch).set(buf.getChannelData(ch).subarray(start, end));
      return out;
    }
    async function build(v, h, ins) {
      const vh = await mixTwoBuffers(v, h, sr);
      const it = await applyInstrumentalTreatment(ins, sr);
      return await mixTwoBuffers(vh, it, sr);
    }

    const whole = await build(vocal, harmony, inst);
    const quantum = 128;
    const segLen = quantum * Math.round(10 * sr / quantum);
    const out = [];
    for (const prerollSec of [0, 0.5, 1, 3, 6]) {
      const preroll = quantum * Math.round(prerollSec * sr / quantum);
      const seg = [audioCtx.createBuffer(2, n, sr)];
      const res = seg[0];
      for (let s = 0; s < n; s += segLen) {
        const e = Math.min(n, s + segLen);
        const s0 = Math.max(0, s - preroll);
        const part = await build(slice(vocal, s0, e), slice(harmony, s0, e), slice(inst, s0, e));
        for (let ch = 0; ch < 2; ch++) res.getChannelData(ch).set(part.getChannelData(ch).subarray(s - s0, e - s0), s);
      }
      let diffCount = 0, maxDiff = 0, q16 = 0, q24 = 0, lastDiffAfterSeam = 0;
      for (let ch = 0; ch < 2; ch++) {
        const a = whole.getChannelData(ch), b = res.getChannelData(ch);
        for (let i = 0; i < n; i++) {
          if (a[i] !== b[i]) {
            diffCount++;
            const d = Math.abs(a[i] - b[i]);
            if (d > maxDiff) maxDiff = d;
            const since = i % segLen;
            if (i >= segLen && since > lastDiffAfterSeam) lastDiffAfterSeam = since;
            const ca = Math.max(-1, Math.min(1, a[i])), cb = Math.max(-1, Math.min(1, b[i]));
            if (Math.round(ca * 32767) !== Math.round(cb * 32767)) q16++;
            if (Math.round(ca * 8388607) !== Math.round(cb * 8388607)) q24++;
          }
        }
      }
      out.push({
        prerollSec,
        diffSamples: diffCount,
        maxDiffDb: maxDiff > 0 ? +(20 * Math.log10(maxDiff)).toFixed(1) : null,
        changed16bit: q16,
        changed24bit: q24,
        lastDiffMsAfterSeam: diffCount ? +(lastDiffAfterSeam / sr * 1000).toFixed(1) : 0
      });
    }
    let peak = 0;
    for (let ch = 0; ch < 2; ch++) for (const x of whole.getChannelData(ch)) peak = Math.max(peak, Math.abs(x));
    return { totalSamples: n * 2, segmentSec: +(segLen / sr).toFixed(3), wholePeakDb: +(20 * Math.log10(peak)).toFixed(2), rows: out };
  });

  if (errors.length) { console.error(errors); process.exit(1); }
  console.log(`Segment seam measurement (${name}): ${result.totalSamples} samples, segments ${result.segmentSec}s, peak ${result.wholePeakDb} dBFS`);
  for (const r of result.rows) console.log(JSON.stringify(r));
  await browser.close();
})().catch(e => { console.error(e); process.exit(1); });
