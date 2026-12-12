// Measurement, not a pass/fail check of app behaviour: how far the Mix render
// (renderChain: EQ, two-stage compressor, saturation, room + plate
// convolution reverb, short feedback delay, limiter) differs when it is built
// in segments instead of in one go. Each segment is rendered from `runUp`
// seconds before its start and only its own part is kept; the last segment
// keeps the 2 s tail too. Math.random is reset before every render so every
// segment gets the same reverb impulse.
//
// For scale it also prints how far two one-go renders differ when the
// reverb impulse is drawn again (what the app does today on every Mix
// render, since the impulse is random noise).
// Prints per run-up: differing samples, the largest difference (dBFS), and
// how many samples would change in a 16-bit and a 24-bit WAV (before
// dither). Fails only if the page errors.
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
    const sr = 44100;
    const seconds = 40;
    const n = sr * seconds;
    let noiseSeed = 1;
    const rand = () => { noiseSeed = (noiseSeed * 1103515245 + 12345) >>> 0; return noiseSeed / 4294967296 * 2 - 1; };
    const L = new Float32Array(n), R = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const t = i / sr;
      // Phrases with gaps, so the reverb tail and the compressors move
      // across the segment boundaries.
      const env = (t % 3.1) < 2.2 ? 1 : 0;
      const f = 220 * (1 + 0.25 * Math.floor((t / 3.1) % 4));
      let s = 0;
      for (let h = 1; h <= 8; h++) s += Math.sin(2 * Math.PI * f * h * t) / (h * h);
      L[i] = env * (0.5 * s + 0.03 * rand());
      R[i] = env * (0.48 * s + 0.03 * rand());
    }
    const chain = [
      { name: 'highpass', params: { cutoffHz: 90 } },
      { name: 'peakingEq', params: { freqHz: 3000, q: 1, gainDb: 2 } },
      { name: 'compressor', params: { thresholdDb: -22, ratio: 3.5, attackMs: 8, releaseMs: 120 } },
      { name: 'saturation', params: { drive: 0.3, asymmetric: false } },
      { name: 'reverb', params: { decay: 1.8, predelayMs: 30, mix: 0.25 } },
      { name: 'shortDelay', params: { timeMs: 120, feedback: 0.3, mix: 0.12 } },
      { name: 'limiter', params: { ceilingDb: -1 } },
    ];

    let mathSeed;
    const realRandom = Math.random;
    const seedRandom = (s) => {
      mathSeed = s >>> 0;
      Math.random = () => { mathSeed = (mathSeed * 1664525 + 1013904223) >>> 0; return mathSeed / 4294967296; };
    };
    async function render(a, b, impulseSeed, useChain = chain) {
      seedRandom(impulseSeed);
      try { return await renderChain(L.subarray(a, b), R.subarray(a, b), sr, useChain); }
      finally { Math.random = realRandom; }
    }
    function compare(x, y, len) {
      let diffCount = 0, maxDiff = 0, maxAt = -1, q16 = 0, q24 = 0;
      for (let ch = 0; ch < 2; ch++) {
        const a = x[ch], b = y[ch];
        for (let i = 0; i < len; i++) {
          if (a[i] !== b[i]) {
            diffCount++;
            const d = Math.abs(a[i] - b[i]);
            if (d > maxDiff) { maxDiff = d; maxAt = i; }
            const ca = Math.max(-1, Math.min(1, a[i])), cb = Math.max(-1, Math.min(1, b[i]));
            if (Math.round(ca * 32767) !== Math.round(cb * 32767)) q16++;
            if (Math.round(ca * 8388607) !== Math.round(cb * 8388607)) q24++;
          }
        }
      }
      return { diffSamples: diffCount, maxDiffDb: maxDiff > 0 ? +(20 * Math.log10(maxDiff)).toFixed(1) : null, maxDiffAtSec: maxAt >= 0 ? +(maxAt / sr).toFixed(3) : null, changed16bit: q16, changed24bit: q24 };
    }

    const wholeBuf = await render(0, n, 777);
    const total = wholeBuf.length;
    const whole = [wholeBuf.getChannelData(0), wholeBuf.getChannelData(1)];
    const again = await render(0, n, 777);
    const rowsControl = { case: 'one-go render twice, same impulse (is the browser repeatable?)', ...compare(whole, [again.getChannelData(0), again.getChannelData(1)], total) };
    const redrawn = await render(0, n, 778);
    const rows = [rowsControl, { case: 'one-go render with the impulse drawn again (today, every render)', ...compare(whole, [redrawn.getChannelData(0), redrawn.getChannelData(1)], total) }];

    const quantum = 128;
    const segLen = quantum * Math.round(10 * sr / quantum);
    for (const runUpSec of [0, 3, 6, 8]) {
      const runUp = quantum * Math.round(runUpSec * sr / quantum);
      const out = [new Float32Array(total), new Float32Array(total)];
      for (let s = 0; s < n; s += segLen) {
        const e = Math.min(n, s + segLen);
        const a = Math.max(0, s - runUp);
        const part = await render(a, e, 777);
        const keepEnd = e === n ? total : e;
        for (let ch = 0; ch < 2; ch++) out[ch].set(part.getChannelData(ch).subarray(s - a, keepEnd - a), s);
      }
      rows.push({ case: `segments of 10 s, run-up ${runUpSec} s`, ...compare(whole, out, total) });
    }
    // One step at a time, 6 s run-up, to see which step does not settle.
    async function segmented(useChain, runUpSec) {
      const runUp = quantum * Math.round(runUpSec * sr / quantum);
      const ref = await render(0, n, 777, useChain);
      const len = ref.length;
      const out = [new Float32Array(len), new Float32Array(len)];
      for (let s = 0; s < n; s += segLen) {
        const e = Math.min(n, s + segLen);
        const a = Math.max(0, s - runUp);
        const part = await render(a, e, 777, useChain);
        const keepEnd = e === n ? len : e;
        for (let ch = 0; ch < 2; ch++) out[ch].set(part.getChannelData(ch).subarray(s - a, keepEnd - a), s);
      }
      return compare([ref.getChannelData(0), ref.getChannelData(1)], out, len);
    }
    for (const step of chain) rows.push({ case: `only ${step.name}, run-up 6 s`, ...(await segmented([step], 6)) });
    let peak = 0;
    for (const d of whole) for (const x of d) peak = Math.max(peak, Math.abs(x));
    return { totalSamples: total * 2, peakDb: +(20 * Math.log10(peak)).toFixed(2), roomImpulseSec: +(1.8 * 3 * 1.06 + 0.034).toFixed(2), rows };
  });

  if (errors.length) { console.error(errors); process.exit(1); }
  console.log(`Mix reverb seam measurement (${name}): ${result.totalSamples} samples, peak ${result.peakDb} dBFS, room impulse ${result.roomImpulseSec} s`);
  for (const r of result.rows) console.log(JSON.stringify(r));
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
