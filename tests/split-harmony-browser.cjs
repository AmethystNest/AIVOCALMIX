// Split Harmony render (src/render/split-harmony.js) against the usual one-go
// Harmony path of renderHarmonyStem, in a real browser engine.
//  1. Same samples, bit for bit, for the processed mono Harmony (kept as
//     state.harmonyProcessedPreTrim) and the widened stereo Harmony (kept as
//     state.harmonyOnlyBuffer; where the engine's own two one-go renders of
//     the widening differ, as in Chromium, within that variation): the usual chain (EQ, compressor, reverb), a
//     chain with a transient boost, a chain without reverb; mono and stereo
//     sources; timing shift and phrase timing; a hot level that makes the
//     safety limiter work; 44.1/48 kHz; short pieces and the default pieces.
//  2. A run-up too short to settle stops with VM_SPLIT_MIX_MISMATCH, and the
//     planned functions start over on the usual path, giving its samples.
//  3. Prints the memory estimates for a 6-minute Harmony.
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
    const out = { rows: [], fails: [], usualVaries: [] };
    function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
    function voice(sr, seconds, seed, gain) {
      const r = rng(seed);
      const n = Math.round(sr * seconds);
      const x = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const t = i / sr, ph = t % 2.1;
        let v = 0;
        if (ph < 1.4) {
          const f = 262 * (1 + 0.25 * Math.floor((t / 2.1) % 3));
          for (let h = 1; h <= 8; h++) v += Math.sin(2 * Math.PI * f * h * t) / h;
          v *= 0.3 * Math.min(1, ph * 20) * (1 - 0.5 * ph / 1.4);
          if (ph % 0.35 < 0.01) v += 0.4 * (r() * 2 - 1);
        } else v = 0.001 * (r() * 2 - 1);
        x[i] = gain * v;
      }
      return x;
    }
    function makeBuffer(sr, chans) {
      const b = new AudioBuffer({ numberOfChannels: chans.length, length: chans[0].length, sampleRate: sr });
      chans.forEach((c, i) => b.copyToChannel(c, i));
      return b;
    }
    const base = [
      { name: 'highpass', params: { cutoffHz: 180 } },
      { name: 'peakingEq', params: { freqHz: 2200, gainDb: -2.5, q: 1.3 } },
      { name: 'peakingEq', params: { freqHz: 9000, gainDb: -2, q: 0.8 } },
      { name: 'compressor', params: { thresholdDb: -24, ratio: 7, attackMs: 4, releaseMs: 80 } },
    ];
    const reverb = { name: 'reverb', params: { mix: 0.35, decay: 0.6, predelayMs: 25, character: 'hall' } };
    const chains = {
      usual: [...base, reverb],
      boost: [...base, { name: 'transientBoost', params: { boostDb: 4 } }, reverb],
      noReverb: base,
    };
    const widen = { width: 0.65, doublerBehind: { enabled: true, timeLMs: 23, timeRMs: 31, mix: 0.18 } };
    const fresh = (chain) => chain.map((s) => ({ name: s.name, params: Object.assign({}, s.params) }));
    const realRandom = Math.random;
    function seeded() { let s = 4242; Math.random = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }

    async function usual(buffer, sr, chain, relation, trimLin, deEss) {
      seeded();
      try {
        const res = await resampleIfNeeded(buffer, sr);
        const mono = monoFromAudioBuffer(res);
        const t = relation && relation.timing;
        const g = t && t.apply ? shiftSamplesNoStretch(mono, t.correctionMs, sr) : mono;
        const a = relation && relation.phraseTiming ? await applyPhraseTimingCorrection(g, relation.phraseTiming, sr) : g;
        if (deEss) await vmPrecisionDeEsserInPlace(a, a, sr, deEss.params); // D508, as renderHarmonyProcessed
        const processed = (await renderHarmonyMonoChain(a, sr, chain)).getChannelData(0);
        const stereo = await renderHarmonyStereoWiden(processed, sr, widen.width, widen.doublerBehind, trimLin);
        return { processed, stereo };
      } finally { Math.random = realRandom; }
    }
    async function split(buffer, sr, chain, relation, trimLin, settings, deEss) {
      seeded();
      globalThis.VM_FORCE_SPLIT_HARMONY = settings;
      globalThis.VM_LAST_SPLIT_HARMONY_STATS = null;
      try {
        const prepared = await prepareSplitHarmony(buffer, sr, chain, relation, deEss);
        const processed = await renderSplitHarmonyChain(prepared, sr, chain);
        const stereo = await renderSplitHarmonyWiden(processed, sr, widen.width, widen.doublerBehind, trimLin);
        return { processed, stereo, stats: globalThis.VM_LAST_SPLIT_HARMONY_STATS };
      } finally { Math.random = realRandom; globalThis.VM_FORCE_SPLIT_HARMONY = undefined; }
    }
    function compareArrays(x, y) {
      if (x.length !== y.length) return { lengthA: x.length, lengthB: y.length, diff: -1 };
      let diff = 0, max = 0, first = -1;
      for (let i = 0; i < x.length; i++) {
        if (x[i] === y[i] || (x[i] !== x[i] && y[i] !== y[i])) continue;
        diff++; if (first < 0) first = i; max = Math.max(max, Math.abs(x[i] - y[i]));
      }
      return { diff, first, maxDb: max > 0 ? +(20 * Math.log10(max)).toFixed(1) : null };
    }
    function compareStereo(a, b) {
      if (a.length !== b.length) return { diff: -1, maxDb: null };
      let diff = 0, maxDb = null;
      for (let ch = 0; ch < 2; ch++) {
        const r = compareArrays(a.getChannelData(ch), b.getChannelData(ch));
        diff += r.diff;
        if (r.maxDb != null && (maxDb == null || r.maxDb > maxDb)) maxDb = r.maxDb;
      }
      return { diff, maxDb };
    }
    function compare(ref, got) {
      const mono = compareArrays(ref.processed, got.processed);
      const st = compareStereo(ref.stereo, got.stereo);
      return { monoDiff: mono.diff, monoFirst: mono.first, stereoDiff: st.diff, stereoMaxDb: st.maxDb };
    }
    // The widening graph (allpass filters and fractional delays) is not
    // reproducible in every engine: in Chromium two identical one-go renders
    // in the same page can differ in the last bits. Where the engine's own
    // two renders differ, the split stereo result (the same graph and input)
    // can only be held to the size of that variation; elsewhere it must be
    // identical. The processed mono Harmony must be identical everywhere.
    const VARIES_BOUND_DB = -60;
    function stereoOk(diff, maxDb, usualVaries) {
      if (diff === 0) return true;
      return usualVaries && diff > 0 && maxDb != null && maxDb <= VARIES_BOUND_DB;
    }
    let peakOf = (b) => { let p = 0; for (let ch = 0; ch < b.numberOfChannels; ch++) { const d = b.getChannelData(ch); for (let i = 0; i < d.length; i++) p = Math.max(p, Math.abs(d[i])); } return p; };
    const settingsList = {
      short: { segmentSec: 2, prerollSec: 3, retryPrerollSec: [6], checkSec: 0.25 },
      default: true,
    };
    for (const sr of [44100, 48000]) {
      const seconds = 20;
      const L = voice(sr, seconds, 3, 1), R = voice(sr, seconds, 31, 0.9);
      const n = L.length;
      const relation = {
        timing: { apply: true, correctionMs: -18 },
        phraseTiming: { applicable: true, phrases: [
          { startSample: Math.round(1.45 * sr), endSample: Math.round(2.05 * sr), correctionMs: 22, apply: true },
          { startSample: Math.round(5.6 * sr), endSample: Math.round(6.25 * sr), correctionMs: -14, apply: true },
        ] },
      };
      const cases = [
        { label: 'usual', chain: chains.usual, stereo: true, relation, trim: 0.8 },
        { label: 'deEss', chain: chains.usual, stereo: true, relation, trim: 0.8, deEss: { name: 'deEsser', params: { freqHz: 6000, thresholdDb: -24, ratio: 6, maxReductionDb: 10 } } },
        { label: 'usual-hot', chain: chains.usual, stereo: true, relation: null, trim: 6 },
        { label: 'boost', chain: chains.boost, stereo: false, relation, trim: 1 },
        { label: 'noReverb', chain: chains.noReverb, stereo: true, relation: null, trim: 1.2 },
      ];
      for (const c of cases) {
        if (sr === 48000 && c.label === 'boost') continue;
        const buffer = makeBuffer(sr, c.stereo ? [L, R] : [L]);
        const t0 = performance.now();
        const ref = await usual(buffer, sr, fresh(c.chain), c.relation, c.trim, c.deEss);
        const t1 = performance.now();
        let usualVaries = false;
        for (let r = 0; r < 2; r++) {
          const again = compareStereo(ref.stereo, await renderHarmonyStereoWiden(ref.processed, sr, widen.width, widen.doublerBehind, c.trim));
          if (again.diff !== 0) { usualVaries = true; out.usualVaries.push({ sampleRate: sr, chain: c.label, diff: again.diff, maxDb: again.maxDb }); }
        }
        for (const [sname, settings] of Object.entries(settingsList)) {
          const t2 = performance.now();
          const got = await split(buffer, sr, fresh(c.chain), c.relation, c.trim, settings, c.deEss);
          const t3 = performance.now();
          const cmp = compare(ref, got);
          // Preview's volume change widens the kept processed Harmony again.
          const rewiden = compareStereo(ref.stereo, await renderHarmonyStereoWiden(got.processed, sr, widen.width, widen.doublerBehind, c.trim));
          cmp.rewidenDiff = rewiden.diff; cmp.rewidenMaxDb = rewiden.maxDb;
          const row = { sampleRate: sr, chain: c.label, stereoSource: c.stereo, pieces: sname, frames: n, ...cmp, stats: got.stats,
            refPeak: +peakOf(ref.stereo).toFixed(4), usualSec: +((t1 - t0) / 1000).toFixed(2), splitSec: +((t3 - t2) / 1000).toFixed(2) };
          out.rows.push(row);
          row.usualVaries = usualVaries;
        }
      }
    }

    // 2. A run-up too short is caught; the planned functions fall back.
    {
      const sr = 44100;
      const L = voice(sr, 10, 8, 1), R = voice(sr, 10, 18, 0.9);
      const buffer = makeBuffer(sr, [L, R]);
      const chain = chains.usual;
      const bad = { segmentSec: 2, prerollSec: 0.003, retryPrerollSec: [], checkSec: 0.25 };
      let code = null;
      try { await split(buffer, sr, fresh(chain), null, 1, bad); } catch (e) { code = e && e.code; }
      out.mismatch = { code };
      if (code !== 'VM_SPLIT_MIX_MISMATCH') out.fails.push({ test: 'short run-up not caught', code });
      const ref = await usual(buffer, sr, fresh(chain), null, 1);
      const saved = state.harmonyBuffer;
      seeded();
      globalThis.VM_FORCE_SPLIT_HARMONY = bad;
      let fb = null;
      try {
        state.harmonyBuffer = buffer;
        const plan = { split: true, usualFits: true };
        const processed = await renderHarmonyProcessed(sr, fresh(chain), null, plan);
        const stereo = await renderHarmonyWidenPlanned(processed, sr, widen.width, widen.doublerBehind, 1, plan);
        fb = { processed, stereo };
      } catch (e) { out.fails.push({ test: 'fallback threw', message: String(e && e.message) }); }
      finally { Math.random = realRandom; globalThis.VM_FORCE_SPLIT_HARMONY = undefined; state.harmonyBuffer = saved; }
      if (fb) {
        out.fallback = compare(ref, fb);
        const again = compareStereo(ref.stereo, await renderHarmonyStereoWiden(ref.processed, sr, widen.width, widen.doublerBehind, 1));
        if (again.diff !== 0) out.usualVaries.push({ sampleRate: sr, chain: 'fallback', diff: again.diff, maxDb: again.maxDb });
      }
    }

    // The variation is a property of the engine (it comes and goes between
    // renders), so one varying pair anywhere allows it for every case.
    const engineVaries = out.usualVaries.length > 0;
    out.engineVaries = engineVaries;
    for (const row of out.rows) {
      if (row.monoDiff !== 0 || !stereoOk(row.stereoDiff, row.stereoMaxDb, engineVaries) ||
          !stereoOk(row.rewidenDiff, row.rewidenMaxDb, engineVaries)) out.fails.push(row);
    }
    if (out.fallback) {
      if (out.fallback.monoDiff !== 0 || !stereoOk(out.fallback.stereoDiff, out.fallback.stereoMaxDb, engineVaries)) {
        out.fails.push({ test: 'fallback differs', ...out.fallback });
      }
    }

    // 3. Memory estimates for a 6-minute Harmony (usual chain).
    out.memory = [];
    for (const sr of [44100, 48000]) {
      const fake = { sampleRate: sr, length: sr * 360, duration: 360, numberOfChannels: 2 };
      const usualEst = estimateHarmonyRenderPeakMemory(fake, sr);
      const splitEst = estimateSplitHarmonyPeakMemory(fake, sr, chains.usual, null);
      const MiB = (b) => +(b / 1048576).toFixed(1);
      out.memory.push({ sampleRate: sr, minutes: 6, usualMiB: MiB(usualEst.peakBytes), splitMiB: MiB(splitEst.peakBytes),
        keptMonoMiB: MiB(splitEst.monoBytes), keptStereoMiB: MiB(splitEst.stereoBytes), workingMiB: MiB(splitEst.workingBytes), iPhoneLimitMiB: 260 });
    }
    return out;
  });

  if (errors.length) { console.error(errors); process.exit(1); }
  console.log(`Split Harmony render vs usual (${name}):`);
  for (const r of result.rows) console.log(JSON.stringify(r));
  console.log('mismatch check:', JSON.stringify(result.mismatch), 'fallback:', JSON.stringify(result.fallback));
  console.log('usual widening renders that differ from themselves:', JSON.stringify(result.usualVaries));
  for (const m of result.memory) console.log('memory:', JSON.stringify(m));
  await browser.close();
  if (result.fails.length) { console.error('FAIL', JSON.stringify(result.fails)); process.exit(1); }
  console.log('Split Harmony render identical to the usual path');
})().catch((e) => { console.error(e); process.exit(1); });
