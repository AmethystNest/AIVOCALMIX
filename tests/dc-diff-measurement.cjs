// Measurement only: where does the app dcBlock change the usual Mix output,
// step by step through the first graph part, for the split-mix test chain.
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
    function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
    function vocal(sr, seconds, seed, gain) {
      const r = rng(seed);
      const n = Math.round(sr * seconds);
      const x = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const t = i / sr, ph = t % 2.3;
        let v = 0;
        if (ph < 1.5) {
          const f = 196 * (1 + 0.2 * Math.floor((t / 2.3) % 3));
          for (let h = 1; h <= 10; h++) v += Math.sin(2 * Math.PI * f * h * t) / h;
          v *= 0.35 * Math.min(1, ph * 8) * (1 - 0.6 * ph / 1.5);
          v += 0.08 * Math.sin(2 * Math.PI * 2500 * t);
          if (ph % 0.4 < 0.05) v += 0.25 * (r() * 2 - 1);
        } else if (ph < 1.75) v = 0.05 * (r() * 2 - 1);
        else v = 0.002 * (r() * 2 - 1);
        x[i] = gain * v;
      }
      for (let c = 0; c < 30; c++) { const i = Math.floor(r() * (n - 10)) + 5; x[i] += (r() < 0.5 ? -1 : 1) * 0.7; }
      for (let c = 0; c < 20; c++) {
        let i = Math.floor(r() * (n - 300)) + 10;
        for (let rep = 0; rep < 3; rep++) {
          const len = 3 + Math.floor(r() * 12), sign = r() < 0.5 ? -1 : 1;
          for (let k = 0; k < len && i + k < n; k++) x[i + k] = sign * 0.995;
          i += len + 1; if (i < n) x[i - 1] = sign * 0.5;
        }
      }
      return x;
    }
    const prep = [
      { name: 'clipRepair', params: { threshold: 0.985, minRun: 3, maxRunSamples: 220 } },
      { name: 'reverbTailGate', params: { thresholdDropDb: 14, reduceTo: 0.35, attackMs: 3, releaseMs: 120 } },
      { name: 'expander', params: { thresholdDb: -45, ratio: 1.6, attackMs: 3, releaseMs: 80 } },
      { name: 'clickReduction', params: {} },
      { name: 'breathControl', params: { tooLoudDb: -32, reduceTo: 0.45 } },
      { name: 'dynamicEQ', params: { freqHz: 2500, q: 8, thresholdRatio: 0.35, maxCutDb: 3 } },
      { name: 'gainRider', params: { targetDb: -20, gateDb: -42, maxBoostDb: 2.5 } },
    ];
    const chains = {
      full: [
        ...prep,
        { name: 'dcBlock', params: { cutoffHz: 5 } }, // always first in the app's chain
        { name: 'highpass', params: { cutoffHz: 90 } },
        { name: 'peakingEq', params: { freqHz: 3000, q: 1, gainDb: 2 } },
        { name: 'deEsser', params: { freqHz: 6500, thresholdDb: -26, ratio: 4 } },
        { name: 'compressor', params: { thresholdDb: -22, ratio: 3.5, attackMs: 8, releaseMs: 120 } },
        { name: 'saturation', params: { drive: 0.3, asymmetric: false } },
        { name: 'sibilanceAwareExciter', params: { freqHz: 10000, driveDb: 4, mix: 0.16 } },
        { name: 'reverb', params: { decay: 1.4, predelayMs: 30, mix: 0.25 } },
        { name: 'shortDelay', params: { timeMs: 120, feedback: 0.3, mix: 0.12 } },
        { name: 'limiter', params: { ceilingDb: -1 } },
      ],
      noReverb: [
        { name: 'highpass', params: { cutoffHz: 100 } },
        { name: 'expander', params: { thresholdDb: -45, ratio: 1.6, attackMs: 3, releaseMs: 80 } },
        { name: 'compressor', params: { thresholdDb: -18, ratio: 3, attackMs: 10, releaseMs: 100 } },
        { name: 'limiter', params: { ceilingDb: -1 } },
      ],
      shortReverb: [
        { name: 'highpass', params: { cutoffHz: 100 } },
        { name: 'compressor', params: { thresholdDb: -18, ratio: 3, attackMs: 10, releaseMs: 100 } },
        { name: 'reverb', params: { decay: 0.12, predelayMs: 3, mix: 0.03 } },
        { name: 'limiter', params: { ceilingDb: -1 } },
      ],
    };

    const fresh = (chain) => chain.map((s) => ({ name: s.name, params: Object.assign({}, s.params) }));
    const realRandom = Math.random;
    function seeded() { let s = 777; Math.random = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
    const db = (v) => v > 0 ? +(20 * Math.log10(v)).toFixed(1) : null;
    function cmp(a, b, sr) {
      let max = 0, at = -1, peak = 0;
      for (let ch = 0; ch < 2; ch++) { const x = a.getChannelData(ch), y = b.getChannelData(ch); for (let i = 0; i < x.length; i++) { const d = Math.abs(x[i] - y[i]); if (d > max) { max = d; at = i; } peak = Math.max(peak, Math.abs(x[i])); } }
      return { maxDb: db(max), atSec: +(at / sr).toFixed(3), peakDb: db(peak) };
    }
    for (const [sr, sec] of [[48000, 24], [44100, 24]]) {
      const L = vocal(sr, sec, 5, 1.0), R = vocal(sr, sec, 77, 0.85);
      const chain = fresh(chains.full);
      seeded();
      const p = await applyPreProcessingSteps(L, R, sr, chain, null);
      Math.random = realRandom;
      const n = p.left.length, T = n + 2 * sr;
      const fill = (b) => { b.copyToChannel(p.left, 0); b.copyToChannel(p.right, 1); };
      const rev = chain.findIndex((s) => s.name === 'reverb');
      const stage = chain.slice(0, rev);
      const precision = { deEsser: vmPrecisionDeEsserApplied.has(stage.find((s) => s.name === 'deEsser')), compressor: vmPrecisionCompressorApplied.has(stage.find((s) => s.name === 'compressor')) };
      out.rows.push({ sr, precision });
      const dcAt = stage.findIndex((s) => s.name === 'dcBlock');
      for (let k = dcAt + 1; k <= stage.length; k++) {
        const pre = stage.slice(0, k);
        const A = await renderChainGraph(sr, pre, n, T, fill);
        const B = await vmRenderWithAppDcBlock(sr, pre, n, T, fill);
        out.rows.push({ sr, upTo: pre[pre.length - 1].name, ...cmp(A, B, sr) });
      }
      // Whole usual Mix both ways.
      const usual = async () => { const ch = fresh(chains.full); seeded(); try { const q = await applyPreProcessingSteps(L, R, sr, ch, null); return await renderChain(q.left, q.right, sr, ch); } finally { Math.random = realRandom; } };
      globalThis.VM_BROWSER_DC_BLOCK = true; globalThis.VM_ONE_GO_CONFIRM = false;
      const A = await usual();
      const A2 = await usual();
      globalThis.VM_BROWSER_DC_BLOCK = undefined; globalThis.VM_ONE_GO_CONFIRM = undefined;
      const B = await usual();
      out.rows.push({ sr, whole: 'browser dc vs app dc', ...cmp(A, B, sr) });
      out.rows.push({ sr, whole: 'browser dc twice', ...cmp(A, A2, sr) });
    }
    return out;
  });
  for (const r of result.rows) console.log(JSON.stringify(r));
  await browser.close();
  if (errors.length) { console.error(errors); process.exit(1); }
})().catch((e) => { console.error(e); process.exit(1); });
