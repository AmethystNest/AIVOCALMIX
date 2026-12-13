// Measurement only (prints, never fails). split-mix-browser.cjs has failed a
// few times in WebKit with the same pattern: 48 kHz (once 44.1 kHz), full
// chain, the split result differs from the usual one from ~23.8 s of a 24 s
// vocal, -1.3 dB at most, and passes on re-run. This repeats that case and
// records where the two paths first part: after the preprocessing, after the
// browser-graph part before the reverb, or only at the end.
const { chromium, webkit } = require('playwright');
const baseUrl = process.env.VM_SMOKE_BASE_URL || 'http://127.0.0.1:8765/';
const ITER = Number(process.env.VM_GLITCH_ITER || 14);

(async () => {
  const name = process.env.VM_BROWSER || 'chromium';
  const browser = await ({ chromium, webkit }[name]).launch();
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('crash', () => errors.push('page crashed'));
  page.on('console', (m) => { const t = m.text(); if (t.startsWith('[glitch]')) console.log(t); });
  await page.goto(baseUrl + 'index.html');
  await page.waitForTimeout(800);
  try {
    await page.evaluate(async (ITER) => {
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
      const chain = [
        { name: 'clipRepair', params: { threshold: 0.985, minRun: 3, maxRunSamples: 220 } },
        { name: 'reverbTailGate', params: { thresholdDropDb: 14, reduceTo: 0.35, attackMs: 3, releaseMs: 120 } },
        { name: 'expander', params: { thresholdDb: -45, ratio: 1.6, attackMs: 3, releaseMs: 80 } },
        { name: 'clickReduction', params: {} },
        { name: 'breathControl', params: { tooLoudDb: -32, reduceTo: 0.45 } },
        { name: 'dynamicEQ', params: { freqHz: 2500, q: 8, thresholdRatio: 0.35, maxCutDb: 3 } },
        { name: 'gainRider', params: { targetDb: -20, gateDb: -42, maxBoostDb: 2.5 } },
        { name: 'highpass', params: { cutoffHz: 90 } },
        { name: 'peakingEq', params: { freqHz: 3000, q: 1, gainDb: 2 } },
        { name: 'deEsser', params: { freqHz: 6500, thresholdDb: -26, ratio: 4 } },
        { name: 'compressor', params: { thresholdDb: -22, ratio: 3.5, attackMs: 8, releaseMs: 120 } },
        { name: 'saturation', params: { drive: 0.3, asymmetric: false } },
        { name: 'sibilanceAwareExciter', params: { freqHz: 10000, driveDb: 4, mix: 0.16 } },
        { name: 'reverb', params: { decay: 1.4, predelayMs: 30, mix: 0.25 } },
        { name: 'shortDelay', params: { timeMs: 120, feedback: 0.3, mix: 0.12 } },
        { name: 'limiter', params: { ceilingDb: -1 } },
      ];
      const fresh = () => chain.map((s) => ({ name: s.name, params: Object.assign({}, s.params) }));
      function cmp(a, b, n) {
        let diff = 0, max = 0, first = -1;
        for (let ch = 0; ch < a.length; ch++) {
          const x = a[ch], y = b[ch], m = Math.min(n || x.length, x.length, y.length);
          for (let i = 0; i < m; i++) { if (x[i] === y[i]) continue; diff++; if (first < 0 || i < first) first = i; max = Math.max(max, Math.abs(x[i] - y[i])); }
        }
        return diff ? { diff, firstSec: +(first / 48000).toFixed(4), maxDb: +(20 * Math.log10(max)).toFixed(1) } : 0;
      }
      const copy = (buf) => [new Float32Array(buf.getChannelData(0)), new Float32Array(buf.getChannelData(1))];
      const realReverb = globalThis.vmApplyMixReverb;
      let snap = null;
      globalThis.vmApplyMixReverb = async (before, target, impulse, dryGain) => { snap = copy(before); return realReverb(before, target, impulse, dryGain); };
      const sr = 48000;
      const L = vocal(sr, 24, 5, 1.0), R = vocal(sr, 24, 77, 0.85);
      let ref = null;
      for (let k = 0; k < ITER; k++) {
        const t0 = performance.now();
        const uChain = fresh();
        const p = await applyPreProcessingSteps(L, R, sr, uChain, null);
        const uPrep = [new Float32Array(p.left), new Float32Array(p.right)];
        snap = null;
        const uOut = copy(await renderChain(p.left, p.right, sr, uChain));
        const uStage1 = snap;
        globalThis.VM_FORCE_SPLIT_MIX = true;
        const sChain = fresh();
        const prepared = await prepareSplitMixVocal(L, R, sr, sChain, null);
        const sPrep = copy(prepared.buffer);
        snap = null;
        const sOutBuf = await renderSplitMixChain(prepared, sr, sChain);
        const sStage1 = snap;
        const sOut = copy(sOutBuf);
        globalThis.VM_FORCE_SPLIT_MIX = undefined;
        if (!ref) ref = { uPrep, uStage1, uOut };
        const row = {
          k, sec: +((performance.now() - t0) / 1000).toFixed(1), stats: globalThis.VM_LAST_SPLIT_MIX_STATS,
          prepSplitVsUsual: cmp(uPrep, sPrep, L.length), stage1SplitVsUsual: cmp(uStage1, sStage1), outSplitVsUsual: cmp(uOut, sOut),
          usualPrepVsFirst: cmp(ref.uPrep, uPrep), usualStage1VsFirst: cmp(ref.uStage1, uStage1), usualOutVsFirst: cmp(ref.uOut, uOut),
          splitOutVsFirstUsual: cmp(ref.uOut, sOut),
        };
        console.log('[glitch] ' + JSON.stringify(row));
      }
      globalThis.vmApplyMixReverb = realReverb;
    }, ITER);
  } catch (e) { console.log('measurement error:', String(e && e.message || e)); }
  if (errors.length) console.log('page errors:', JSON.stringify(errors));
  await browser.close();
})().catch((e) => { console.log('measurement error:', String(e && e.stack || e)); });
