// Measurement (not a pass/fail test): can a reference correction be applied
// a few seconds at a time and give the samples of the one-go correction?
//  - v1 (peaking biquads in an OfflineAudioContext): each segment is rendered
//    from a run-up before its start; prints the largest difference per run-up.
//  - v2 (JS FFT overlap-add FIR): each segment is rendered from the 4096-frame
//    block grid of the whole song (one block before the first output block,
//    one after the last); expected identical.
const { chromium, webkit } = require('playwright');
const baseUrl = process.env.VM_SMOKE_BASE_URL || 'http://127.0.0.1:8765/';

(async () => {
  const name = process.env.VM_BROWSER || 'chromium';
  const browser = await ({ chromium, webkit }[name]).launch();
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(baseUrl + 'index.html');
  await page.waitForTimeout(800);

  const result = await page.evaluate(async () => {
    function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
    function song(sr, seconds, seed, tilt) {
      const r = rng(seed); const n = Math.round(sr * seconds);
      const L = new Float32Array(n), R = new Float32Array(n);
      let lp = 0;
      for (let i = 0; i < n; i++) {
        const t = i / sr;
        const beat = Math.exp(-((t * 2) % 1) * 6);
        const noise = r() * 2 - 1;
        lp += tilt * (noise - lp);
        const tone = Math.sin(2 * Math.PI * 55 * t) * 0.35 + Math.sin(2 * Math.PI * 440 * t * (1 + 0.01 * Math.sin(t))) * 0.2;
        L[i] = 0.8 * (tone + 0.6 * beat * lp);
        R[i] = 0.8 * (tone * 0.9 + 0.6 * beat * (lp * 0.8 + 0.2 * noise));
      }
      const b = new AudioBuffer({ numberOfChannels: 2, length: n, sampleRate: sr });
      b.copyToChannel(L, 0); b.copyToChannel(R, 1);
      return b;
    }
    function slice(buf, a, b) {
      const out = new AudioBuffer({ numberOfChannels: buf.numberOfChannels, length: b - a, sampleRate: buf.sampleRate });
      for (let ch = 0; ch < buf.numberOfChannels; ch++) out.copyToChannel(buf.getChannelData(ch).subarray(a, b), ch);
      return out;
    }
    function diffInto(acc, whole, part, s, e, off) {
      for (let ch = 0; ch < whole.numberOfChannels; ch++) {
        const w = whole.getChannelData(ch), p = part.getChannelData(ch);
        for (let i = s; i < e; i++) {
          const d = Math.abs(w[i] - p[i - off]);
          if (d > 0) { acc.count++; if (d > acc.max) acc.max = d; }
        }
      }
    }
    const db = (x) => x > 0 ? +(20 * Math.log10(x)).toFixed(1) : null;
    const rows = [];
    for (const sr of [44100, 48000]) {
      const current = song(sr, 40, 7, 0.05);
      const reference = song(sr, 12, 19, 0.6);
      const len = current.length;
      const seg = 128 * Math.round(3 * sr / 128);
      const v1 = { version: 1, amount: 1, diffs: [
        { centerHz: 60, diffDb: 5 }, { centerHz: 250, diffDb: -4 }, { centerHz: 1000, diffDb: 3 },
        { centerHz: 4000, diffDb: 5 }, { centerHz: 12000, diffDb: 6 }] };
      const whole1 = (await applyReferenceCorrection(current, v1)).rendered;
      const whole1b = (await applyReferenceCorrection(current, v1)).rendered;
      const again = { count: 0, max: 0 }; diffInto(again, whole1, whole1b, 0, len, 0);
      rows.push({ sr, correction: 'v1', what: 'two one-go renders', diffSamples: again.count, maxDb: db(again.max) });
      for (const pre of [0.1, 0.25, 0.5, 1, 2, 4]) {
        const P = 128 * Math.round(pre * sr / 128);
        const acc = { count: 0, max: 0 };
        for (let s = 0; s < len; s += seg) {
          const e = Math.min(len, s + seg), a = Math.max(0, s - P);
          const part = (await applyReferenceCorrection(slice(current, a, e), v1)).rendered;
          diffInto(acc, whole1, part, s, e, a);
        }
        rows.push({ sr, correction: 'v1', what: `segments with ${pre} s run-up`, diffSamples: acc.count, maxDb: db(acc.max) });
      }

      const match = await analyzeReferenceMatchV2(reference, current, () => false);
      const v2 = { version: 2, amount: 1, match };
      const whole2 = (await applyReferenceCorrection(current, v2)).rendered;
      const B = 4096, delay = (VM_REF2.firTaps - 1) / 2;
      const acc2 = { count: 0, max: 0 };
      for (let s = 0; s < len; s += seg) {
        const e = Math.min(len, s + seg);
        const first = Math.floor((s + delay) / B) * B, last = Math.floor((e - 1 + delay) / B) * B;
        const a = Math.max(0, first - B), b = Math.min(len, last + B);
        const part = (await applyReferenceCorrection(slice(current, a, b), v2)).rendered;
        diffInto(acc2, whole2, part, s, e, a);
      }
      rows.push({ sr, correction: 'v2', what: 'segments on the whole-song block grid', diffSamples: acc2.count, maxDb: db(acc2.max) });
    }
    return rows;
  });
  if (errors.length) { console.error(errors); process.exit(1); }
  console.log(`Reference correction seam measurement (${name}):`);
  for (const r of result) console.log(JSON.stringify(r));
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
