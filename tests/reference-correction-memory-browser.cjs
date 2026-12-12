// Reference correction with the final limiter written into the corrected
// buffer (src/reference/reference-correction.js, index.html), in a real
// browser engine.
//  1. For a v1 (band EQ) and a v2 (FIR) correction, the limiter run in place
//     gives the samples of the limiter's copy, for the apply button
//     (-0.3 dB, no true-peak pass) and for export (-0.3 and -1.5 dB with the
//     true-peak pass).
//  2. Prints the memory estimates for a 6-minute song against the iPhone
//     limit, old (corrected buffer plus the limiter's copy) and new.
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
    function song(sr, seconds, seed, tilt) {
      const r = rng(seed); const n = Math.round(sr * seconds);
      const L = new Float32Array(n), R = new Float32Array(n);
      let lp = 0;
      for (let i = 0; i < n; i++) {
        const t = i / sr;
        const beat = Math.exp(-((t * 2) % 1) * 6);
        const noise = r() * 2 - 1;
        lp += tilt * (noise - lp);
        const tone = Math.sin(2 * Math.PI * 110 * t) * 0.3 + Math.sin(2 * Math.PI * 440 * t * (1 + 0.01 * Math.sin(t))) * 0.2;
        L[i] = 0.9 * (tone + 0.6 * beat * lp);
        R[i] = 0.9 * (tone * 0.9 + 0.6 * beat * (lp * 0.8 + 0.2 * noise));
      }
      const b = new AudioBuffer({ numberOfChannels: 2, length: n, sampleRate: sr });
      b.copyToChannel(L, 0); b.copyToChannel(R, 1);
      return b;
    }
    function compare(a, b) {
      if (a.length !== b.length || a.numberOfChannels !== b.numberOfChannels) return { diff: -1 };
      let diff = 0, max = 0;
      for (let ch = 0; ch < a.numberOfChannels; ch++) {
        const x = a.getChannelData(ch), y = b.getChannelData(ch);
        for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) { diff++; max = Math.max(max, Math.abs(x[i] - y[i])); }
      }
      return { diff, maxDb: max > 0 ? +(20 * Math.log10(max)).toFixed(1) : null };
    }

    for (const sr of [44100, 48000]) {
      const current = song(sr, 8, 7, 0.05);
      const reference = song(sr, 8, 19, 0.6);
      const v2 = await analyzeReferenceMatchV2(reference, current, () => false);
      const corrections = [
        { label: 'v1', c: { version: 1, amount: 0.8, diffs: [
          { centerHz: 80, diffDb: 4 }, { centerHz: 250, diffDb: -3 }, { centerHz: 1000, diffDb: 2.5 },
          { centerHz: 4000, diffDb: 5 }, { centerHz: 10000, diffDb: 6 }] } },
        { label: 'v2', c: { version: 2, amount: 0.7, match: v2 } },
      ];
      for (const { label, c } of corrections) {
        for (const [ceiling, tp, use] of [[-0.3, false, 'apply'], [-0.3, true, 'export'], [-1.5, true, 'export YouTube']]) {
          const a = (await applyReferenceCorrection(current, c)).rendered;
          const b = (await applyReferenceCorrection(current, c)).rendered;
          const same = compare(a, b);
          const copied = await applyFinalLookaheadLimiterToBuffer(a, ceiling, tp);
          const inPlace = await applyFinalLookaheadLimiterToBuffer(b, ceiling, tp, true);
          const row = { sr, correction: label, use, renderedTwiceSame: same.diff === 0, inPlaceVsCopy: compare(copied, inPlace), wroteIntoCorrected: inPlace === b };
          out.rows.push(row);
          if (same.diff !== 0 || row.inPlaceVsCopy.diff !== 0 || !row.wroteIntoCorrected) out.fails.push(row);
        }
      }
    }

    const MiB = (x) => +(x / 1048576).toFixed(1);
    out.memory = [];
    for (const sr of [44100, 48000]) {
      const fake = { length: sr * 360, numberOfChannels: 2, sampleRate: sr };
      const now = estimateReferenceCorrectionMemory(fake).workingBytes;
      const old = fake.length * 2 * 4 * 2;
      out.memory.push({ sampleRate: sr, minutes: 6, oldMiB: MiB(old), newMiB: MiB(now), iPhoneLimitMiB: 260 });
      if (now > 260 * 1048576) out.fails.push({ memory: '6-minute correction does not fit', sr });
    }
    return out;
  });

  if (errors.length) { console.error(errors); process.exit(1); }
  console.log(`Reference correction, limiter in place vs its copy (${name}):`);
  for (const r of result.rows) console.log(JSON.stringify(r));
  for (const m of result.memory) console.log('memory:', JSON.stringify(m));
  await browser.close();
  if (result.fails.length) { console.error('FAIL', JSON.stringify(result.fails)); process.exit(1); }
  console.log('Reference correction gives the same samples with one buffer less');
})().catch((e) => { console.error(e); process.exit(1); });
