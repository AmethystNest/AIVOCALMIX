// Measurement only (prints, never fails): does the same browser-graph render
// give the same samples every time? Renders one input repeatedly through parts
// of the Vocal chain (renderChainGraph) and through the whole usual Mix path,
// and prints how many repeats differ from the first and by how much.
// Prompted by a one-off WebKit difference in split-mix-browser.cjs (48 kHz,
// full chain, -1.3 dB in the last piece) that did not repeat on re-run.
const { chromium, webkit } = require('playwright');
const baseUrl = process.env.VM_SMOKE_BASE_URL || 'http://127.0.0.1:8765/';

(async () => {
  const name = process.env.VM_BROWSER || 'chromium';
  const browser = await ({ chromium, webkit }[name]).launch();
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('crash', () => errors.push('page crashed'));
  await page.goto(baseUrl + 'index.html');
  await page.waitForTimeout(800);
  const rows = await page.evaluate(async () => {
    function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
    function vocal(sr, seconds, seed, gain) {
      const r = rng(seed); const n = Math.round(sr * seconds); const x = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const t = i / sr, ph = t % 2.3; let v = 0;
        if (ph < 1.5) {
          const f = 196 * (1 + 0.2 * Math.floor((t / 2.3) % 3));
          for (let h = 1; h <= 10; h++) v += Math.sin(2 * Math.PI * f * h * t) / h;
          v *= 0.35 * Math.min(1, ph * 8) * (1 - 0.6 * ph / 1.5);
          v += 0.08 * Math.sin(2 * Math.PI * 2500 * t);
          if (ph % 0.4 < 0.05) v += 0.25 * (r() * 2 - 1);
        } else if (ph < 1.75) v = 0.05 * (r() * 2 - 1); else v = 0.002 * (r() * 2 - 1);
        x[i] = gain * v;
      }
      return x;
    }
    const steps = {
      highpass: { name: 'highpass', params: { cutoffHz: 90 } },
      peakingEq: { name: 'peakingEq', params: { freqHz: 3000, q: 1, gainDb: 2 } },
      deEsser: { name: 'deEsser', params: { freqHz: 6500, thresholdDb: -26, ratio: 4 } },
      compressor: { name: 'compressor', params: { thresholdDb: -22, ratio: 3.5, attackMs: 8, releaseMs: 120 } },
      saturation: { name: 'saturation', params: { drive: 0.3, asymmetric: false } },
      shortDelay: { name: 'shortDelay', params: { timeMs: 120, feedback: 0.3, mix: 0.12 } },
      limiter: { name: 'limiter', params: { ceilingDb: -1 } },
    };
    const S = (k) => ({ name: steps[k].name, params: Object.assign({}, steps[k].params) });
    const cases = {
      preReverb: ['highpass', 'peakingEq', 'deEsser', 'compressor', 'saturation'],
      postReverb: ['shortDelay', 'limiter'],
      compressor: ['compressor'], deEsser: ['deEsser'], saturation: ['saturation'],
      shortDelay: ['shortDelay'], limiter: ['limiter'], highpass: ['highpass'],
    };
    function compare(a, b) {
      let diff = 0, maxDiff = 0, first = -1;
      for (let ch = 0; ch < a.numberOfChannels; ch++) {
        const x = a.getChannelData(ch), y = b.getChannelData(ch);
        for (let i = 0; i < x.length; i++) {
          if (x[i] === y[i]) continue;
          diff++; if (first < 0 || i < first) first = i; maxDiff = Math.max(maxDiff, Math.abs(x[i] - y[i]));
        }
      }
      return { diff, first, maxDb: maxDiff > 0 ? +(20 * Math.log10(maxDiff)).toFixed(1) : null };
    }
    const out = [];
    const N = 10;
    for (const sr of [48000, 44100]) {
      const L = vocal(sr, 24, 5, 1.0), R = vocal(sr, 24, 77, 0.85);
      const n = L.length, total = n + Math.round(sr * 2);
      for (const [label, keys] of Object.entries(cases)) {
        let ref = null; const bad = []; const t0 = performance.now();
        for (let k = 0; k < N; k++) {
          const buf = await renderChainGraph(sr, keys.map(S), n, total, (b) => { b.getChannelData(0).set(L); b.getChannelData(1).set(R); });
          if (!ref) { ref = buf; continue; }
          const c = compare(ref, buf);
          if (c.diff) bad.push({ repeat: k, ...c, firstSec: +(c.first / sr).toFixed(3) });
        }
        out.push({ sr, case: label, repeats: N, differing: bad.length, sec: +((performance.now() - t0) / 1000).toFixed(1), bad });
      }
      // Whole usual Mix path (as split-mix-browser.cjs "full" without the
      // preprocessing steps that are plain JS).
      const full = ['highpass', 'peakingEq', 'deEsser', 'compressor', 'saturation'].map(S)
        .concat([{ name: 'reverb', params: { decay: 1.4, predelayMs: 30, mix: 0.25 } }], ['shortDelay', 'limiter'].map(S));
      let ref = null; const bad = []; const t0 = performance.now();
      for (let k = 0; k < 6; k++) {
        const chain = full.map((s) => ({ name: s.name, params: Object.assign({}, s.params) }));
        const buf = await renderChain(L, R, sr, chain);
        if (!ref) { ref = buf; continue; }
        const c = compare(ref, buf);
        if (c.diff) bad.push({ repeat: k, ...c, firstSec: +(c.first / sr).toFixed(3) });
      }
      out.push({ sr, case: 'renderChain full', repeats: 6, differing: bad.length, sec: +((performance.now() - t0) / 1000).toFixed(1), bad });
    }
    return out;
  });
  console.log(`Render determinism (${name}):`);
  for (const r of rows) console.log(JSON.stringify(r));
  if (errors.length) console.log('page errors:', JSON.stringify(errors));
  await browser.close();
})().catch((e) => { console.log('measurement error:', String(e && e.stack || e)); });
