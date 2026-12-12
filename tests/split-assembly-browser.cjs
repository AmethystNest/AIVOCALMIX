// Split full-song assembly (src/render/split-assembly.js) against the one-go
// assembleFullSong(), in a real browser engine.
//  1. Same samples, bit for bit, for the kept song: with and without a
//     harmony stem, the standard and the "push" instrumental treatment,
//     ducking and section balance on and off, an instrumental shorter than
//     the vocal, 44.1/48 kHz, short pieces and the default pieces. The split
//     song is recorded for export reuse like the one-go song.
//  2. A run-up too short to settle stops the split build with
//     VM_SEGMENT_MISMATCH, and assembleFullSong() then builds in one go,
//     giving its samples.
//  3. The final vocal level (finalizeVocalLevelAgainstInstrumental) with its
//     safety limiter now run in place gives the samples of the old copy.
//  4. Prints the memory estimates for a 6-minute song.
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
    const out = { rows: [], fails: [] };
    function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
    function tone(sr, seconds, seed, f0, gain, gapEvery) {
      const r = rng(seed); const n = Math.round(sr * seconds); const x = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const t = i / sr; const ph = t % gapEvery;
        let v = 0;
        if (ph < gapEvery * 0.7) {
          for (let h = 1; h <= 6; h++) v += Math.sin(2 * Math.PI * f0 * h * t * (1 + 0.1 * Math.floor(t / gapEvery) % 3)) / h;
          v = v * 0.35 * Math.min(1, ph * 15) + 0.05 * (r() * 2 - 1);
        } else v = 0.002 * (r() * 2 - 1);
        x[i] = gain * v;
      }
      return x;
    }
    function stereo(sr, chans) {
      const b = new AudioBuffer({ numberOfChannels: chans.length, length: chans[0].length, sampleRate: sr });
      chans.forEach((c, i) => b.copyToChannel(c, i));
      return b;
    }
    function compare(a, b) {
      if (a.length !== b.length || a.numberOfChannels !== b.numberOfChannels) return { diff: -1, lengthA: a.length, lengthB: b.length };
      let diff = 0, first = -1, max = 0;
      for (let ch = 0; ch < a.numberOfChannels; ch++) {
        const x = a.getChannelData(ch), y = b.getChannelData(ch);
        for (let i = 0; i < x.length; i++) {
          if (x[i] === y[i]) continue;
          diff++; if (first < 0) first = i; max = Math.max(max, Math.abs(x[i] - y[i]));
        }
      }
      return { diff, first, maxDb: max > 0 ? +(20 * Math.log10(max)).toFixed(1) : null };
    }
    const saved = {
      finalBuffer: state.finalBuffer, mixedBuffer: state.mixedBuffer, vocalBuffer: state.vocalBuffer,
      instBuffer: state.instBuffer, harmonyOnlyBuffer: state.harmonyOnlyBuffer, harmonyOnlyFxBuffer: state.harmonyOnlyFxBuffer,
      chain: state.chain,
    };
    const treatmentEl = document.getElementById('instTreatment');
    const savedTreatment = treatmentEl.value;
    function setup(sr, opts) {
      const seconds = 16;
      const v = stereo(sr, [tone(sr, seconds, 1, 220, 1.3, 2.4), tone(sr, seconds, 2, 220, 1.2, 2.4)]);
      const instSec = opts.shortInst ? 12 : seconds;
      state.finalBuffer = null;
      state.mixedBuffer = v;
      state.vocalBuffer = v;
      state.instBuffer = stereo(sr, [tone(sr, instSec, 3, 110, 1.4, 3.1), tone(sr, instSec, 4, 165, 1.3, 3.1)]);
      state.harmonyOnlyFxBuffer = null;
      state.harmonyOnlyBuffer = opts.harmony ? stereo(sr, [tone(sr, seconds + 1, 5, 330, 0.6, 2.4), tone(sr, seconds + 1, 6, 330, 0.55, 2.4)]) : null;
      state.chain = [];
      if (opts.ducking) state.chain.push({ name: 'ducking', params: { amount: 0.4 } });
      if (opts.section) state.chain.push({ name: 'sectionBalance', params: { windowSec: 3 } });
      treatmentEl.value = opts.treatment;
    }
    const settingsList = {
      short: { segmentSec: 1, prerollSec: 0.75, retryPrerollSec: [1, 1.5], checkSec: 0.25 },
      default: true,
    };
    const cases = [
      { label: 'plain', harmony: false, treatment: 'natural', ducking: false, section: false },
      { label: 'harmony+duck+section', harmony: true, treatment: 'natural', ducking: true, section: true },
      { label: 'push+duck', harmony: false, treatment: 'push', ducking: true, section: false },
      { label: 'harmony+push+section+shortInst', harmony: true, treatment: 'push', ducking: false, section: true, shortInst: true },
      { label: 'section only', harmony: false, treatment: 'natural', ducking: false, section: true },
    ];
    try {
      for (const sr of [44100, 48000]) {
        for (const c of cases) {
          if (sr === 48000 && (c.label === 'plain' || c.label === 'section only')) continue;
          setup(sr, c);
          globalThis.VM_FORCE_SPLIT_ASSEMBLY = undefined;
          const t0 = performance.now();
          const ref = await assembleFullSong();
          const t1 = performance.now();
          for (const [sname, settings] of Object.entries(settingsList)) {
            globalThis.VM_FORCE_SPLIT_ASSEMBLY = settings;
            const plan = vmPlanSplitAssembly();
            const t2 = performance.now();
            const got = await assembleFullSong();
            const t3 = performance.now();
            globalThis.VM_FORCE_SPLIT_ASSEMBLY = undefined;
            const cmp = compare(ref, got);
            const recorded = VM_SONG_BUILD_RECORDS.has(got);
            const row = { sampleRate: sr, case: c.label, pieces: sname, planned: !!plan, segments: plan && plan.segments, ...cmp, recorded,
              usualSec: +((t1 - t0) / 1000).toFixed(2), splitSec: +((t3 - t2) / 1000).toFixed(2) };
            out.rows.push(row);
            if (!plan || cmp.diff !== 0 || !recorded) out.fails.push(row);
          }
        }
      }

      // 2. Short run-up: caught, then assembleFullSong() builds in one go.
      {
        setup(44100, cases[1]);
        const ref = await assembleFullSong();
        const bad = { segmentSec: 1, prerollSec: 0.003, retryPrerollSec: [], checkSec: 0.25 };
        globalThis.VM_FORCE_SPLIT_ASSEMBLY = bad;
        let code = null;
        try { await assembleFullSongSplit(vmPlanSplitAssembly()); } catch (e) { code = e && e.code; }
        out.mismatch = { code };
        if (code !== 'VM_SEGMENT_MISMATCH') out.fails.push({ test: 'short run-up not caught', code });
        let fb = null;
        try { fb = await assembleFullSong(); } catch (e) { out.fails.push({ test: 'fallback threw', message: String(e && e.message) }); }
        globalThis.VM_FORCE_SPLIT_ASSEMBLY = undefined;
        if (fb) {
          out.fallback = compare(ref, fb);
          if (out.fallback.diff !== 0) out.fails.push({ test: 'fallback differs', ...out.fallback });
        }
      }

      // 3. Final vocal level: in-place safety limiter vs the old copy.
      out.finalize = [];
      for (const trim of [0, 6, 10]) {
        setup(44100, cases[1]);
        const v = state.mixedBuffer;
        const a = await finalizeVocalLevelAgainstInstrumental(v, 44100, trim);
        const keep = window.vmStreamingLinkedLimiterInPlace;
        window.vmStreamingLinkedLimiterInPlace = undefined;
        let b;
        try { b = await finalizeVocalLevelAgainstInstrumental(v, 44100, trim); } finally { window.vmStreamingLinkedLimiterInPlace = keep; }
        let peak = 0; for (let ch = 0; ch < 2; ch++) { const d = b.getChannelData(ch); for (let i = 0; i < d.length; i++) peak = Math.max(peak, Math.abs(d[i])); }
        const cmp = compare(b, a);
        const row = { trim, ...cmp, peakDb: +(20 * Math.log10(peak)).toFixed(2), sameAsInput: a === v };
        out.finalize.push(row);
        if (cmp.diff !== 0) out.fails.push({ test: 'finalize differs', ...row });
      }
    } finally {
      Object.assign(state, saved);
      treatmentEl.value = savedTreatment;
      globalThis.VM_FORCE_SPLIT_ASSEMBLY = undefined;
    }

    // 4. Memory estimates for a 6-minute song (harmony, ducking, section balance).
    out.memory = [];
    for (const sr of [44100, 48000]) {
      const n = sr * 360;
      const plan = {
        sr, lenF: n, songChannels: 2, harmony: {}, inst: {}, instTreated: false, ducking: { amount: 0.4 },
        section: { numWindows: 60 }, seg: vmSegmentFrames(VM_SEGMENT_DEFAULTS.segmentSec, sr),
        maxPreroll: vmSegmentFrames(Math.max(VM_SEGMENT_DEFAULTS.prerollSec, ...VM_SEGMENT_DEFAULTS.retryPrerollSec), sr),
      };
      const MiB = (b) => +(b / 1048576).toFixed(1);
      out.memory.push({ sampleRate: sr, minutes: 6, wholeMiB: MiB(estimateWholeAssemblyMemory(plan).peakBytes),
        splitMiB: MiB(estimateSplitAssemblyMemory(plan).peakBytes), iPhoneLimitMiB: 260 });
    }
    return out;
  });

  if (errors.length) { console.error(errors); process.exit(1); }
  console.log(`Split assembly vs one-go (${name}):`);
  for (const r of result.rows) console.log(JSON.stringify(r));
  console.log('mismatch check:', JSON.stringify(result.mismatch), 'fallback:', JSON.stringify(result.fallback));
  for (const r of result.finalize || []) console.log('finalize:', JSON.stringify(r));
  for (const m of result.memory) console.log('memory:', JSON.stringify(m));
  await browser.close();
  if (result.fails.length) { console.error('FAIL', JSON.stringify(result.fails)); process.exit(1); }
  console.log('Split assembly identical to the one-go build');
})().catch((e) => { console.error(e); process.exit(1); });
