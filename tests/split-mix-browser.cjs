// Split Mix render (src/render/split-mix.js) against the usual one-go Mix
// path (applyPreProcessingSteps + renderChain), in a real browser engine.
//  1. Same samples, bit for bit, for several chains (with and without the
//     reverb, with every preprocessing step), stereo and mono, 44.1/48 kHz,
//     with short pieces (many seams) and with the default pieces.
//  2. A run-up too short to settle is caught at the seam: the split render
//     stops with VM_SPLIT_MIX_MISMATCH, and renderMixVocal starts over on the
//     usual path, giving the usual samples.
//  3. Prints the memory estimates for a 6-minute song.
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
    const out = { rows: [], fails: [], endChecks: [] };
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
      // mic pops at phrase starts (D505)
      for (let t0 = 0.01; t0 < seconds - 0.06; t0 += 2.3) {
        const i0 = Math.round(t0 * sr), len = Math.round(0.05 * sr);
        for (let k = 0; k < len; k++) { const t = k / sr; x[i0 + k] += gain * 0.5 * Math.sin(Math.PI * k / len) ** 2 * (Math.sin(2 * Math.PI * 45 * t) + 0.5 * Math.sin(2 * Math.PI * 80 * t + 1)) * Math.exp(-t / 0.03); }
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
      { name: 'plosiveRepair', params: { mode: 'standard' } },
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
        { name: 'tempoDelay', params: { bpm: 120, note: '1/8d', timeMs: 375, feedback: 0.3, mix: 0.18, duckDb: 9, hpHz: 250, lpHz: 4500, sectionWet: { windowSec: 2, targets: [-1, 1, 0, 1, -1, 1, 0, -1, 1, 1, -1, 0, 1, -1, 0, 1, 1, -1, 0, 1, -1, 1, 0, 1, -1, 0, 1, 1, -1, 0, 1, -1, 1, 0, 1, -1, 0, 1, 1, -1, 0, 1, -1, 1, 0, 1, -1, 0, 1, 1, -1, 0, 1, -1, 1, 0, 1, -1, 0, 1, 1, -1, 0, 1, -1, 1, 0, 1, -1, 0, 1, 1, -1, 0, 1, -1, 1, 0, 1, -1, 0, 1, 1, -1, 0, 1, -1, 1, 0, 1, -1, 0, 1], amount: 0.3 } } },
        { name: 'sibilanceAwareExciter', params: { freqHz: 10000, driveDb: 4, mix: 0.16 } },
        { name: 'reverb', params: { decay: 1.4, predelayMs: 30, mix: 0.25, sectionWet: { windowSec: 3, targets: [1, -1, 0, 1, -1, 0, 1, 1, -1, -1, 0, 1, -1, 0, 1, 1, -1, -1, 0, 1, -1, 0, 1, 1, -1, -1, 0, 1, -1, 0, 1, 1, -1, -1, 0, 1, -1, 0, 1, 1, -1, -1, 0, 1, -1, 0, 1, 1, -1, -1, 0, 1, -1, 0, 1, 1, -1, -1, 0, 1], amount: 0.5 } } },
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
    async function usual(L, R, sr, chain) {
      seeded();
      try {
        const p = await applyPreProcessingSteps(L, R, sr, chain, null);
        globalThis.VM_LAST_ONE_GO_CONFIRM = null;
        const buf = await renderChain(p.left, p.right, sr, chain);
        out.endChecks.push(globalThis.VM_LAST_ONE_GO_CONFIRM);
        return buf;
      } finally { Math.random = realRandom; }
    }
    async function split(L, R, sr, chain, settings) {
      seeded();
      globalThis.VM_FORCE_SPLIT_MIX = settings;
      globalThis.VM_LAST_SPLIT_MIX_STATS = null;
      try {
        const prepared = await prepareSplitMixVocal(L, R, sr, chain, null);
        const buf = await renderSplitMixChain(prepared, sr, chain);
        return { buf, stats: globalThis.VM_LAST_SPLIT_MIX_STATS };
      } finally { Math.random = realRandom; globalThis.VM_FORCE_SPLIT_MIX = undefined; }
    }
    function compare(a, b) {
      if (a.length !== b.length) return { lengthA: a.length, lengthB: b.length, diffSamples: -1 };
      let diff = 0, maxDiff = 0, first = -1;
      for (let ch = 0; ch < 2; ch++) {
        const x = a.getChannelData(ch), y = b.getChannelData(ch);
        for (let i = 0; i < x.length; i++) {
          if (x[i] === y[i] || (x[i] !== x[i] && y[i] !== y[i])) continue;
          diff++; if (first < 0) first = i;
          maxDiff = Math.max(maxDiff, Math.abs(x[i] - y[i]));
        }
      }
      return { diffSamples: diff, firstDiff: first, maxDiffDb: maxDiff > 0 ? +(20 * Math.log10(maxDiff)).toFixed(1) : null };
    }
    function compareRange(a, b, from, to) {
      let diff = 0, max = 0, at = -1;
      for (let ch = 0; ch < 2; ch++) {
        const x = a.getChannelData(ch), y = b.getChannelData(ch);
        for (let i = from; i < to; i++) { const d = Math.abs(x[i] - y[i]); if (d > 0) { diff++; if (d > max) { max = d; at = i; } } }
      }
      return { diffSamples: diff, maxDiffDb: max > 0 ? +(20 * Math.log10(max)).toFixed(1) : null, atSec: at < 0 ? null : +(at / a.sampleRate).toFixed(3) };
    }
    const settingsList = {
      short: { segmentSec: 2, prerollSec: 3, retryPrerollSec: [6], checkSec: 0.25 },
      default: true,
    };
    for (const sr of [44100, 48000]) {
      const L = vocal(sr, 24, 5, 1.0), R = vocal(sr, 24, 77, 0.85);
      for (const [label, chain] of Object.entries(chains)) {
        const monoCases = (label === 'full' && sr === 44100) ? [false, true] : [false];
        for (const mono of monoCases) {
          const right = mono ? L : R;
          const t0 = performance.now();
          const ref = await usual(L, right, sr, fresh(chain));
          const t1 = performance.now();
          for (const [sname, settings] of Object.entries(settingsList)) {
            const t2 = performance.now();
            const got = await split(L, right, sr, fresh(chain), settings);
            const t3 = performance.now();
            const cmp = compare(ref, got.buf);
            const row = { sampleRate: sr, chain: label, mono, pieces: sname, ...cmp, stats: got.stats,
              usualSec: +((t1 - t0) / 1000).toFixed(2), splitSec: +((t3 - t2) / 1000).toFixed(2) };
            out.rows.push(row);
            if (cmp.diffSamples !== 0) out.fails.push(row);
          }
        }
      }
    }

    // 2. A run-up too short is caught at the seam.
    {
      const sr = 44100;
      const L = vocal(sr, 12, 9, 1.0), R = vocal(sr, 12, 19, 0.9);
      const chain = chains.noReverb;
      let code = null;
      try { await split(L, R, sr, fresh(chain), { segmentSec: 2, prerollSec: 0.003, retryPrerollSec: [], checkSec: 0.25 }); }
      catch (e) { code = e && e.code; }
      out.mismatch = { code };
      if (code !== 'VM_SPLIT_MIX_MISMATCH') out.fails.push({ test: 'short run-up not caught', code });
      // renderMixVocal starts over on the usual path (the Mix's own,
      // chain-ordered one since D500, src/render/mix-ordered.js).
      seeded();
      let ref;
      try { ref = await vmRenderMixVocalOrdered(L, R, sr, fresh(chain), {}); }
      finally { Math.random = realRandom; }
      seeded();
      globalThis.VM_FORCE_SPLIT_MIX = { segmentSec: 2, prerollSec: 0.003, retryPrerollSec: [], checkSec: 0.25 };
      let fb;
      try { fb = await renderMixVocal(L, R, sr, fresh(chain), { split: true, usualFits: true }, null); }
      catch (e) { out.fails.push({ test: 'fallback threw', message: String(e && e.message) }); }
      finally { Math.random = realRandom; globalThis.VM_FORCE_SPLIT_MIX = undefined; }
      if (fb) {
        out.fallback = compare(ref, fb);
        if (out.fallback.diffSamples !== 0) out.fails.push({ test: 'fallback differs', ...out.fallback });
      }
    }

    // 3. Cost of the end check on the usual path (same input, check on vs
    //    off, alternating). The results must be the same samples unless the
    //    check replaced a misbehaving end.
    // The app's chain starts with dcBlock, which now runs in the app and
    // leaves no input end in the render, so the check is timed on the same
    // chain without dcBlock.
    const noDc = chains.full.filter((st) => !['dcBlock', 'highpass', 'lowpass', 'peakingEq'].includes(st.name));
    out.timing = [];
    for (const [sr, sec, runs] of [[44100, 24, 3], [48000, 24, 3], [48000, 120, 1]]) {
      const L = vocal(sr, sec, 5, 1.0), R = vocal(sr, sec, 77, 0.85);
      const on = [], off = [];
      for (let k = 0; k < runs; k++) {
        globalThis.VM_ONE_GO_CONFIRM = false;
        let t = performance.now();
        const a = await usual(L, R, sr, fresh(noDc));
        off.push((performance.now() - t) / 1000);
        globalThis.VM_ONE_GO_CONFIRM = undefined;
        t = performance.now();
        const b = await usual(L, R, sr, fresh(noDc));
        on.push((performance.now() - t) / 1000);
        const st = out.endChecks[out.endChecks.length - 1];
        const cmp = compare(a, b);
        if (cmp.diffSamples !== 0 && !(st && st.replaced)) {
          // The render without the check (a) is the one that can carry WebKit's
          // source-end glitch: the checked render (b) confirmed its end. Count
          // it as the check's fault only if another unchecked render agrees
          // with a rather than with b.
          globalThis.VM_ONE_GO_CONFIRM = false;
          const c = await usual(L, R, sr, fresh(noDc));
          globalThis.VM_ONE_GO_CONFIRM = undefined;
          const againB = compare(c, b), againA = compare(c, a);
          if (againB.diffSamples === 0) out.timing.push({ note: 'unchecked render glitched once at the input end; checked render confirmed', sr, sec, ...cmp });
          // The check kept its own one-go output (replaced is false), so a
          // checked render that alone differs from two agreeing unchecked
          // renders, by a tiny amount, is the engine's own run-to-run
          // variation in that one-go render (WebKit, seen at -144.5 dB mid-song),
          // not a change made by the check.
          else if (st && !st.replaced && againA.diffSamples === 0 && cmp.maxDiffDb !== null && cmp.maxDiffDb < -120) out.timing.push({ note: 'checked one-go render varied once (tiny); check kept it unchanged', sr, sec, ...cmp });
          else out.fails.push({ test: 'end check changed samples', sr, sec, ...cmp, st, thirdVsChecked: againB, thirdVsUnchecked: againA });
        }
        if (cmp.diffSamples !== 0) out.timing.push({ note: 'end check replaced a differing end', sr, sec, ...cmp });
      }
      // For comparison: one more render of the whole first graph part (what a
      // full second render of the Mix's first part would cost).
      const firstPart = [];
      {
        const ch = fresh(noDc);
        seeded();
        const p = await applyPreProcessingSteps(L, R, sr, ch, null);
        Math.random = realRandom;
        const at = ch.findIndex((st) => st.name === 'reverb');
        for (let k = 0; k < runs; k++) {
          const t = performance.now();
          await renderChainGraph(sr, ch.slice(0, at), p.left.length, p.left.length + 2 * sr, (b) => { b.copyToChannel(p.left, 0); b.copyToChannel(p.right, 1); });
          firstPart.push((performance.now() - t) / 1000);
        }
      }
      const med = (xs) => { const y = xs.slice().sort((p, q) => p - q); return +y[Math.floor(y.length / 2)].toFixed(2); };
      out.timing.push({ sampleRate: sr, seconds: sec, runs, withoutCheckSec: med(off), withCheckSec: med(on),
        extraSec: +(med(on) - med(off)).toFixed(2), extraPct: +(100 * (med(on) / med(off) - 1)).toFixed(1),
        firstPartRenderSec: med(firstPart), firstPartPctOfMix: +(100 * med(firstPart) / med(off)).toFixed(1) });
    }
    globalThis.VM_ONE_GO_CONFIRM = undefined;
    // The app's own chain: dcBlock in the app (no end check) against the
    // browser's dcBlock node with the end check (the previous version).
    out.dcTiming = [];
    for (const [sr, sec, runs] of [[48000, 24, 3], [48000, 120, 1]]) {
      const L = vocal(sr, sec, 5, 1.0), R = vocal(sr, sec, 77, 0.85);
      const app = [], browser = [];
      let cmp = null;
      for (let k = 0; k < runs; k++) {
        globalThis.VM_BROWSER_DC_BLOCK = true;
        let t = performance.now();
        const a = await usual(L, R, sr, fresh(chains.full));
        browser.push((performance.now() - t) / 1000);
        globalThis.VM_BROWSER_DC_BLOCK = undefined;
        t = performance.now();
        const b = await usual(L, R, sr, fresh(chains.full));
        app.push((performance.now() - t) / 1000);
        cmp = { beforeInputEnd: compareRange(a, b, 0, L.length), afterInputEnd: compareRange(a, b, L.length, a.length) };
        if (k === runs - 1) {
          globalThis.VM_APP_FILTER_SCOPE = 'dc';
          const c = await usual(L, R, sr, fresh(chains.full));
          globalThis.VM_APP_FILTER_SCOPE = undefined;
          cmp.dcOnlyVsAllFilters = { beforeInputEnd: compareRange(c, b, 0, L.length), afterInputEnd: compareRange(c, b, L.length, c.length) };
        }
      }
      const med = (xs) => { const y = xs.slice().sort((p, q) => p - q); return +y[Math.floor(y.length / 2)].toFixed(2); };
      out.dcTiming.push({ sampleRate: sr, seconds: sec, runs, browserDcWithCheckSec: med(browser), appDcSec: med(app),
        changePct: +(100 * (med(app) / med(browser) - 1)).toFixed(1), outputChange: cmp });
    }
    globalThis.VM_BROWSER_DC_BLOCK = undefined;
    {
      const checks = out.endChecks.filter(Boolean);
      out.endCheckSummary = {
        checked: checks.length,
        extraRenders: checks.reduce((n, c) => n + c.renders, 0),
        replaced: checks.filter((c) => c.replaced).length,
        unverified: checks.filter((c) => c.unverified).length,
      };
      if (!checks.length || checks.every((c) => c.unverified)) out.fails.push({ test: 'end check never confirmed', ...out.endCheckSummary });
    }

    // 4. Memory estimates for a 6-minute song (typical chain).
    out.memory = [];
    for (const sr of [44100, 48000]) {
      const fake = { sampleRate: sr, length: sr * 360, duration: 360, numberOfChannels: 2 };
      const usualEst = estimateMixPreprocessPeakMemory(fake, chains.full);
      const splitEst = estimateSplitMixPeakMemory(fake, chains.full);
      const MiB = (b) => +(b / 1048576).toFixed(1);
      out.memory.push({ sampleRate: sr, minutes: 6, usualMiB: MiB(usualEst.peakBytes), splitMiB: MiB(splitEst.peakBytes),
        outputMiB: MiB(splitEst.outputBytes), workingMiB: MiB(splitEst.workingBytes), iPhoneLimitMiB: 180 });
    }
    return out;
  });

  if (errors.length) { console.error(errors); process.exit(1); }
  console.log(`Split Mix render vs usual (${name}):`);
  for (const r of result.rows) console.log(JSON.stringify(r));
  console.log('mismatch check:', JSON.stringify(result.mismatch), 'fallback:', JSON.stringify(result.fallback));
  for (const t of result.timing) console.log('usual Mix end check timing:', JSON.stringify(t));
  console.log('usual Mix end checks:', JSON.stringify(result.endCheckSummary));
  for (const t of result.dcTiming) console.log('usual Mix dcBlock app vs browser:', JSON.stringify(t));
  for (const m of result.memory) console.log('memory:', JSON.stringify(m));
  await browser.close();
  if (result.fails.length) { console.error('FAIL', JSON.stringify(result.fails)); process.exit(1); }
  console.log('Split Mix render identical to the usual path');
})().catch((e) => { console.error(e); process.exit(1); });
