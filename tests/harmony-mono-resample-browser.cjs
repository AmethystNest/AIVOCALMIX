// Harmony stem at another sample rate than the vocal, in a real browser
// engine. A stereo Harmony is now resampled straight into one channel
// (vmResampleToMono) instead of into a full stereo copy that is then averaged.
//  1. Same samples as the old way, monoFromAudioBuffer(resampleIfNeeded()),
//     bit for bit: up and down, odd lengths, loud and very quiet material,
//     one channel silent. Mono and same-rate stems keep the old path.
//  2. The Harmony analysis proxy (Analyze and the Mix) is the same.
//  3. The split Harmony's prepared input is the same as the usual path's.
//  4. Prints the 6-minute split Harmony peak estimate at 48k for a 44.1k
//     stereo Harmony, old and new, against the iPhone limit (260 MiB).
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
    function sig(sr, n, seed, f0, amp, kind) {
      const r = rng(seed); const x = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const t = i / sr;
        let v = Math.sin(2 * Math.PI * f0 * t) * 0.6 + Math.sin(2 * Math.PI * f0 * 3.01 * t) * 0.2 + 0.2 * (r() * 2 - 1);
        if (kind === 'wide') v *= Math.pow(10, -6 * (0.5 + 0.5 * Math.sin(2 * Math.PI * 0.7 * t))); // 0 .. -120 dB
        x[i] = amp * v;
      }
      return x;
    }
    function buf(sr, seconds, chans, seed, opts = {}) {
      const n = Math.round(sr * seconds);
      const b = new AudioBuffer({ numberOfChannels: chans, length: n, sampleRate: sr });
      for (let c = 0; c < chans; c++) {
        if (opts.silentRight && c === 1) continue;
        b.copyToChannel(sig(sr, n, seed + c, 330 * (1 + c * 0.013), opts.amp || 0.5, opts.kind), c);
      }
      return b;
    }
    function compareArrays(x, y) {
      if (x.length !== y.length) return { diff: -1, lengthA: x.length, lengthB: y.length };
      let diff = 0, max = 0;
      for (let i = 0; i < x.length; i++) if (x[i] !== y[i] && !(x[i] !== x[i] && y[i] !== y[i])) { diff++; max = Math.max(max, Math.abs(x[i] - y[i])); }
      return { diff, maxDb: max > 0 ? +(20 * Math.log10(max)).toFixed(1) : null };
    }
    const oldMono = async (b, sr) => monoFromAudioBuffer(await resampleIfNeeded(b, sr));
    const newMono = async (b, sr) => monoFromAudioBuffer(await vmResampleToMono(b, sr));
    const cases = [
      { label: 'stereo 44.1k -> 48k', b: [44100, 6, 2, 1], sr: 48000 },
      { label: 'stereo 48k -> 44.1k', b: [48000, 6, 2, 2], sr: 44100 },
      { label: 'stereo 22.05k -> 48k, odd length', b: [22050, 5.00013, 2, 3], sr: 48000 },
      { label: 'stereo 96k -> 48k', b: [96000, 3.3, 2, 4], sr: 48000 },
      { label: 'stereo 44.1k -> 48k, loud', b: [44100, 4, 2, 5, { amp: 1.4 }], sr: 48000 },
      { label: 'stereo 44.1k -> 48k, 0 to -120 dB', b: [44100, 4, 2, 6, { kind: 'wide' }], sr: 48000 },
      { label: 'stereo 44.1k -> 48k, right silent', b: [44100, 4, 2, 7, { silentRight: true }], sr: 48000 },
      { label: 'mono 44.1k -> 48k', b: [44100, 4, 1, 8], sr: 48000 },
      { label: 'stereo same rate', b: [48000, 4, 2, 9], sr: 48000 },
    ];
    const keepH = state.harmonyBuffer;
    for (const c of cases) {
      const b = buf(...c.b);
      const resampled = await vmResampleToMono(b, c.sr);
      const cmp = compareArrays(await oldMono(b, c.sr), await newMono(b, c.sr));
      // Analysis proxy (Analyze, Mix relation) from the old stereo copy vs the new buffer.
      const main = sig(c.sr, Math.ceil(b.duration * c.sr), 77, 220, 0.5);
      const pOld = await buildHarmonyAnalysisProxyFromBuffer(main, await resampleIfNeeded(b, c.sr), c.sr);
      const pNew = await buildHarmonyAnalysisProxyFromBuffer(main, resampled, c.sr);
      const proxy = compareArrays(pOld.harmony, pNew.harmony);
      // Split Harmony prepared input vs the usual path's mono (no timing).
      const prepared = await prepareSplitHarmony(b, c.sr, [], null);
      const usual = await oldMono(b, c.sr);
      const split = compareArrays(usual, prepared.samples.subarray(0, prepared.frames));
      const row = { label: c.label, frames: usual.length, resampledChannels: resampled.numberOfChannels, ...cmp, proxyDiff: proxy.diff, splitDiff: split.diff };
      out.rows.push(row);
      if (cmp.diff !== 0) out.fails.push(c.label);
      if (proxy.diff !== 0) out.fails.push(`${c.label} (analysis proxy)`);
      if (split.diff !== 0) out.fails.push(`${c.label} (split prepared input)`);
      if (c.b[2] === 2 && c.b[0] !== c.sr && resampled.numberOfChannels !== 1) out.fails.push(`${c.label} (not mono)`);
    }
    state.harmonyBuffer = keepH;
    // 4. Six-minute split Harmony estimate for a 44.1k stereo Harmony at 48k.
    const MiB = (x) => +(x / 1048576).toFixed(1);
    const sr = 48000;
    const fake = { sampleRate: 44100, length: 44100 * 360, duration: 360, numberOfChannels: 2 };
    const chain = [{ name: 'reverb', params: { mix: 0.35, decay: 0.6, predelayMs: 25, character: 'hall' } }];
    const est = estimateSplitHarmonyPeakMemory(fake, sr, chain, null);
    const frames = Math.ceil(360 * sr);
    const oldWorking = Math.max(est.workingBytes, frames * 2 * 4 * 2);
    out.sixMinute = {
      newMiB: MiB(est.peakBytes),
      oldMiB: MiB(Math.ceil((est.monoBytes + oldWorking) * 1.15)),
      iPhoneLimitMiB: 260
    };
    if (est.peakBytes > 260 * 1048576) out.fails.push('6-minute 44.1k stereo Harmony at 48k does not fit');
    return out;
  });

  console.log(`Harmony resampled to mono vs the old stereo copy (${name}):`);
  result.rows.forEach((r) => console.log(JSON.stringify(r)));
  console.log('6-minute split Harmony peak, 44.1k stereo Harmony at 48k:', JSON.stringify(result.sixMinute));
  await browser.close();
  if (errors.length) { console.error('page errors:', errors); process.exit(1); }
  if (result.fails.length) { console.error('FAIL:', result.fails.join(', ')); process.exit(1); }
  console.log('Harmony mono resample identical to the old way');
})().catch((e) => { console.error(e); process.exit(1); });
