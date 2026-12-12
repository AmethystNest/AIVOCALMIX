// Mix render with the app-side reverb (renderChain in src/render/vocal-render.js).
//  1. Prints how far it is from the previous browser-reverb render
//     (globalThis.VM_BROWSER_REVERB = true), same reverb impulse.
//  2. Checks that rendering in 10 s segments, each started far enough back on
//     the reverb's block grid, gives exactly the one-go samples (fails if not).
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
    const out = { rows: [] };
    let noise = 3;
    const rand = () => { noise = (noise * 1103515245 + 12345) >>> 0; return noise / 4294967296 * 2 - 1; };
    function vocal(sr, seconds) {
      const n = Math.round(sr * seconds);
      const L = new Float32Array(n), R = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const t = i / sr;
        const env = (t % 3.1) < 2.2 ? 1 : 0;
        const f = 220 * (1 + 0.25 * Math.floor((t / 3.1) % 4));
        let s = 0;
        for (let h = 1; h <= 8; h++) s += Math.sin(2 * Math.PI * f * h * t) / (h * h);
        L[i] = env * (0.5 * s + 0.03 * rand());
        R[i] = env * (0.48 * s + 0.03 * rand());
      }
      return [L, R];
    }
    const chains = {
      typical: [
        { name: 'highpass', params: { cutoffHz: 90 } },
        { name: 'peakingEq', params: { freqHz: 3000, q: 1, gainDb: 2 } },
        { name: 'compressor', params: { thresholdDb: -22, ratio: 3.5, attackMs: 8, releaseMs: 120 } },
        { name: 'saturation', params: { drive: 0.3, asymmetric: false } },
        { name: 'reverb', params: { decay: 1.4, predelayMs: 30, mix: 0.25 } },
        { name: 'shortDelay', params: { timeMs: 120, feedback: 0.3, mix: 0.12 } },
        { name: 'limiter', params: { ceilingDb: -1 } },
      ],
      shortReverb: [
        { name: 'highpass', params: { cutoffHz: 100 } },
        { name: 'compressor', params: { thresholdDb: -18, ratio: 3, attackMs: 10, releaseMs: 100 } },
        { name: 'reverb', params: { decay: 0.12, predelayMs: 3, mix: 0.03 } },
        { name: 'limiter', params: { ceilingDb: -1 } },
      ],
    };
    const realRandom = Math.random;
    async function render(L, R, sr, chain, browserReverb) {
      let s = 777;
      Math.random = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
      globalThis.VM_BROWSER_REVERB = browserReverb;
      try { return await renderChain(L, R, sr, chain); }
      finally { Math.random = realRandom; globalThis.VM_BROWSER_REVERB = undefined; }
    }
    function compare(a, b, len) {
      let diff = 0, maxDiff = 0, q16 = 0, q24 = 0, peak = 0;
      for (let ch = 0; ch < 2; ch++) for (let i = 0; i < len; i++) {
        const x = a[ch][i], y = b[ch][i];
        peak = Math.max(peak, Math.abs(x));
        if (x === y) continue;
        diff++;
        maxDiff = Math.max(maxDiff, Math.abs(x - y));
        const cx = Math.max(-1, Math.min(1, x)), cy = Math.max(-1, Math.min(1, y));
        if (Math.round(cx * 32767) !== Math.round(cy * 32767)) q16++;
        if (Math.round(cx * 8388607) !== Math.round(cy * 8388607)) q24++;
      }
      return { diffSamples: diff, maxDiffDb: maxDiff > 0 ? +(20 * Math.log10(maxDiff)).toFixed(1) : null, changed16bit: q16, changed24bit: q24, peakDb: +(20 * Math.log10(peak)).toFixed(2) };
    }
    const chans = (b) => [b.getChannelData(0), b.getChannelData(1)];
    for (const sr of [44100, 48000]) {
      const [L, R] = vocal(sr, 40);
      for (const [label, chain] of Object.entries(chains)) {
        const t0 = performance.now();
        const mine = await render(L, R, sr, chain, false);
        const t1 = performance.now();
        const old = await render(L, R, sr, chain, true);
        const t2 = performance.now();
        const total = mine.length;
        const row = { sampleRate: sr, chain: label, vsBrowserReverb: compare(chans(old), chans(mine), total),
          appSeconds: +((t1 - t0) / 1000).toFixed(2), browserSeconds: +((t2 - t1) / 1000).toFixed(2) };
        // Segments: start each render on the reverb's block grid, far enough
        // back for the reverb (impulse + 2 blocks) and 1 s for the other steps.
        const decay = chain.find((s) => s.name === 'reverb').params.decay;
        const irFrames = Math.ceil(Math.max(decay, 0.3) * 3 * 1.06 * sr) + Math.round(sr * 0.29);
        const block = VM_APP_CONVOLVER_BLOCK;
        const runUp = Math.ceil((irFrames + 2 * block + sr) / block) * block;
        const segLen = block * Math.round(10 * sr / block);
        const seg = [new Float32Array(total), new Float32Array(total)];
        for (let s = 0; s < L.length; s += segLen) {
          const e = Math.min(L.length, s + segLen);
          const a = Math.max(0, s - runUp);
          const part = await render(L.subarray(a, e), R.subarray(a, e), sr, chain, false);
          const keepEnd = e === L.length ? total : e;
          for (let ch = 0; ch < 2; ch++) seg[ch].set(part.getChannelData(ch).subarray(s - a, keepEnd - a), s);
        }
        row.segmentedVsWhole = compare(chans(mine), seg, total);
        row.runUpSec = +(runUp / sr).toFixed(2);
        out.rows.push(row);
      }
    }
    // Harmony part (mono) with its own reverb.
    {
      const sr = 44100;
      const [L] = vocal(sr, 40);
      const chain = [
        { name: 'highpass', params: { cutoffHz: 150 } },
        { name: 'compressor', params: { thresholdDb: -24, ratio: 4, attackMs: 5, releaseMs: 90 } },
        { name: 'reverb', params: { decay: 1.4, predelayMs: 20, mix: 0.2, character: 'hall' } },
      ];
      async function renderH(x, browserReverb) {
        let s = 555;
        Math.random = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
        globalThis.VM_BROWSER_REVERB = browserReverb;
        try { return await renderHarmonyMonoChain(x, sr, chain); }
        finally { Math.random = realRandom; globalThis.VM_BROWSER_REVERB = undefined; }
      }
      const mine = await renderH(L, false);
      const old = await renderH(L, true);
      const total = mine.length;
      const one = (b) => [b.getChannelData(0), b.getChannelData(0)];
      const row = { sampleRate: sr, chain: 'harmony (mono)', vsBrowserReverb: compare(one(old), one(mine), total) };
      const block = VM_APP_CONVOLVER_BLOCK;
      const irFrames = Math.ceil(1.4 * 1.06 * sr) + Math.round(sr * 0.01);
      const runUp = Math.ceil((irFrames + 2 * block + sr) / block) * block;
      const segLen = block * Math.round(10 * sr / block);
      const seg = new Float32Array(total);
      for (let s = 0; s < L.length; s += segLen) {
        const e = Math.min(L.length, s + segLen);
        const a = Math.max(0, s - runUp);
        const part = await renderH(L.subarray(a, e), false);
        const keepEnd = e === L.length ? total : e;
        seg.set(part.getChannelData(0).subarray(s - a, keepEnd - a), s);
      }
      row.segmentedVsWhole = compare(one(mine), [seg, seg], total);
      row.runUpSec = +(runUp / sr).toFixed(2);
      out.rows.push(row);
    }
    return out;
  });

  if (errors.length) { console.error(errors); process.exit(1); }
  console.log(`Mix render with the app reverb (${name}):`);
  let ok = true;
  for (const r of result.rows) {
    console.log(JSON.stringify(r));
    if (r.segmentedVsWhole.diffSamples !== 0) ok = false;
  }
  await browser.close();
  if (!ok) { console.error('Segmented Mix render differs from the one-go render'); process.exit(1); }
  console.log('Segmented Mix render identical to the one-go render');
})().catch((e) => { console.error(e); process.exit(1); });
