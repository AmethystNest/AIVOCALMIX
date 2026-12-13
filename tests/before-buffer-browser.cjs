// Preview "Before" buffer (index.html ensureBeforeBuffer) in a real browser
// engine. Stems at another sample rate are now played as they are in the
// Before render instead of being resampled to a full-length copy first.
//  1. Same samples as the old way (resampleIfNeeded copies, then one render)
//     for stems at the same rate, at another rate, longer and shorter than
//     the vocal, mono and stereo. The old way is rendered twice first: where
//     the engine itself varies between two identical renders (Chromium's
//     compressor), the new render is judged against that measured variation
//     (plus a 3 dB margin) or float rounding below -120 dBFS instead of bit
//     for bit. WebKit is expected bit-exact.
//  3. The instrumental for the Mix (vmInstrumentalForMix) gives the same
//     samples as resampleIfNeeded + the old treatment render, for every MIX
//     method, at the same and at another rate.
//  2. Where Before is made only on request (guarded mode here), a Before over
//     the Mix memory limit is refused with the minutes that fit; under it,
//     nothing is refused. Prints the 6-minute peak estimate, old and new.
const { chromium, webkit } = require('playwright');
const baseUrl = process.env.VM_SMOKE_BASE_URL || 'http://127.0.0.1:8765/';
const ROUNDING_FLOOR_DB = -120;

(async () => {
  const name = process.env.VM_BROWSER || 'chromium';
  const browser = await ({ chromium, webkit }[name]).launch();
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(baseUrl + 'index.html');
  await page.waitForTimeout(800);

  const result = await page.evaluate(async ({ ROUNDING_FLOOR_DB }) => {
    const out = { rows: [], fails: [] };
    function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
    function sig(sr, seconds, seed, f0, amp) {
      const r = rng(seed); const n = Math.round(sr * seconds); const x = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const t = i / sr;
        x[i] = amp * (Math.sin(2 * Math.PI * f0 * t) * 0.6 + Math.sin(2 * Math.PI * f0 * 3.01 * t) * 0.2 + 0.2 * (r() * 2 - 1));
      }
      return x;
    }
    function buf(sr, seconds, chans, seed, f0, amp) {
      const b = new AudioBuffer({ numberOfChannels: chans, length: Math.round(sr * seconds), sampleRate: sr });
      for (let c = 0; c < chans; c++) b.copyToChannel(sig(sr, seconds, seed + c, f0 * (1 + c * 0.01), amp), c);
      return b;
    }
    // The Before render as it was before D491.
    async function oldBefore(vocal, harmony, inst) {
      const sr = vocal.sampleRate;
      const buffers = [vocal];
      if (harmony) buffers.push(await resampleIfNeeded(harmony, sr));
      if (inst) buffers.push(await resampleIfNeeded(inst, sr));
      if (buffers.length === 1) return buffers[0];
      const len = Math.max(...buffers.map((b) => b.length));
      const ctx = new OfflineAudioContext(2, len, sr);
      const safety = ctx.createDynamicsCompressor();
      safety.threshold.value = -1.0; safety.ratio.value = 4; safety.attack.value = 0.01; safety.release.value = 0.15;
      safety.connect(ctx.destination);
      for (const b of buffers) { const s = ctx.createBufferSource(); s.buffer = b; s.connect(safety); s.start(); }
      return await ctx.startRendering();
    }
    function compare(a, b) {
      if (a.length !== b.length || a.numberOfChannels !== b.numberOfChannels) return { diff: -1, lengthA: a.length, lengthB: b.length };
      let diff = 0, max = 0;
      for (let ch = 0; ch < a.numberOfChannels; ch++) {
        const x = a.getChannelData(ch), y = b.getChannelData(ch);
        for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) { diff++; max = Math.max(max, Math.abs(x[i] - y[i])); }
      }
      return { diff, maxDb: max > 0 ? +(20 * Math.log10(max)).toFixed(1) : null };
    }
    const cases = [
      { label: 'all 48k', v: [48000, 8, 1], h: [48000, 8, 1], i: [48000, 8, 2] },
      { label: 'inst 44.1k, vocal 48k', v: [48000, 8, 1], h: null, i: [44100, 8, 2] },
      { label: 'harmony+inst 44.1k, vocal 48k', v: [48000, 8, 1], h: [44100, 8, 1], i: [44100, 8, 2] },
      { label: 'inst 48k, vocal 44.1k, inst longer', v: [44100, 6, 1], h: null, i: [48000, 8.3, 2] },
      { label: 'inst 44.1k, vocal 48k, inst shorter', v: [48000, 8, 2], h: [44100, 7.1, 1], i: [44100, 5.7, 2] },
      { label: 'inst 22.05k, vocal 48k, odd length', v: [48000, 7.00007, 1], h: null, i: [22050, 7.00013, 2] },
      { label: 'vocal only', v: [44100, 5, 1], h: null, i: null },
    ];
    const keep = { v: state.vocalBuffer, h: state.harmonyBuffer, i: state.instBuffer, b: state.beforeBuffer, m: state.resourceMode };
    for (const [k, c] of cases.entries()) {
      const vocal = buf(c.v[0], c.v[1], c.v[2], 100 + k * 10, 220, 0.5);
      const harmony = c.h ? buf(c.h[0], c.h[1], c.h[2], 200 + k * 10, 330, 0.4) : null;
      const inst = c.i ? buf(c.i[0], c.i[1], c.i[2], 300 + k * 10, 110, 0.7) : null;
      const before = await oldBefore(vocal, harmony, inst);
      // Chromium's compressor varies now and then between identical renders
      // (seen from -129 to -116 dB); measure it over three more old renders.
      let variationDb = null;
      for (let r = 0; r < 3; r++) {
        const v = compare(before, await oldBefore(vocal, harmony, inst));
        if (v.diff > 0 && v.maxDb != null) variationDb = Math.max(variationDb == null ? -Infinity : variationDb, v.maxDb);
      }
      state.vocalBuffer = vocal; state.harmonyBuffer = harmony; state.instBuffer = inst; state.beforeBuffer = null;
      await ensureBeforeBuffer();
      const cmp = compare(before, state.beforeBuffer);
      out.rows.push({ label: c.label, frames: state.beforeBuffer.length, ...cmp, oldVsOldMaxDb: variationDb });
      const within = cmp.diff === 0 || (cmp.diff > 0 && cmp.maxDb != null &&
        (cmp.maxDb <= ROUNDING_FLOOR_DB || (variationDb != null && cmp.maxDb <= variationDb + 3)));
      if (!within) out.fails.push(c.label);
    }
    // 3. Instrumental for the Mix vs resampleIfNeeded + the old treatment.
    async function oldTreat(buf, sr) {
      const preset = INST_PRESETS[document.getElementById('instTreatment').value] || INST_PRESETS.natural;
      if (preset.gainDb === 0 && preset.highShelfDb === 0) return buf;
      const ctx = new OfflineAudioContext(buf.numberOfChannels, buf.length, sr);
      const src = ctx.createBufferSource(); src.buffer = buf;
      const shelf = ctx.createBiquadFilter();
      shelf.type = 'highshelf'; shelf.frequency.value = 6000; shelf.gain.value = preset.highShelfDb;
      const gain = ctx.createGain(); gain.gain.value = Math.pow(10, preset.gainDb / 20);
      src.connect(shelf); shelf.connect(gain); gain.connect(ctx.destination); src.start();
      return await ctx.startRendering();
    }
    const sel = document.getElementById('instTreatment');
    const keepTreat = sel.value;
    out.instRows = [];
    for (const key of Object.keys(INST_PRESETS)) {
      sel.value = key;
      for (const [k, rates] of [[48000, 48000], [44100, 48000], [22050, 48000], [48000, 44100]].entries()) {
        const inst = buf(rates[0], 6.00011, 2, 500 + k, 140, 0.7);
        const oldOut = await oldTreat(await resampleIfNeeded(inst, rates[1]), rates[1]);
        const newOut = await vmInstrumentalForMix(inst, rates[1]);
        const cmp = compare(oldOut, newOut);
        out.instRows.push({ method: key, from: rates[0], to: rates[1], frames: newOut.length, ...cmp });
        if (cmp.diff !== 0) out.fails.push(`instrumental ${key} ${rates[0]}->${rates[1]}`);
      }
    }
    sel.value = keepTreat;
    // 2. Memory check.
    state.resourceMode = 'guarded';
    const limit = getMixPreprocessMemoryLimit();
    const sr = 48000;
    const overFrames = Math.ceil(limit / 8) + 1;
    let refused = null;
    try { validateBeforeBufferMemory(overFrames, sr); } catch (e) { refused = { code: e.code, message: e.message }; }
    let underOk = true;
    try { validateBeforeBufferMemory(Math.floor(limit / 8), sr); } catch (e) { underOk = false; }
    out.memory = { limitMiB: +(limit / 1048576).toFixed(1), refused, underOk };
    if (!refused || refused.code !== 'VM_BEFORE_MEMORY_LIMIT' || !/約\d+\.\d分まで/.test(refused.message)) out.fails.push('memory refusal');
    if (!underOk) out.fails.push('memory under limit refused');
    const six = 6 * 60 * sr;
    out.sixMinute48k = {
      newMiB: +(estimateBeforeBufferBytes(six) / 1048576).toFixed(1),
      oldWithInst441StereoMiB: +((estimateBeforeBufferBytes(six) + 2 * six * 4) / 1048576).toFixed(1),
      oldWithInstAndHarmony441MiB: +((estimateBeforeBufferBytes(six) + 3 * six * 4) / 1048576).toFixed(1),
      iPhoneLimitMiB: 180
    };
    state.vocalBuffer = keep.v; state.harmonyBuffer = keep.h; state.instBuffer = keep.i; state.beforeBuffer = keep.b; state.resourceMode = keep.m;
    return out;
  }, { ROUNDING_FLOOR_DB });

  console.log(`Before buffer vs the old resampled copies (${name}):`);
  result.rows.forEach((r) => console.log(JSON.stringify(r)));
  console.log(`Instrumental for the Mix vs resample + old treatment (${name}):`);
  result.instRows.forEach((r) => console.log(JSON.stringify(r)));
  console.log('memory check:', JSON.stringify(result.memory));
  console.log('6-minute 48k Before peak:', JSON.stringify(result.sixMinute48k));
  await browser.close();
  if (errors.length) { console.error('page errors:', errors); process.exit(1); }
  if (name === 'webkit') result.rows.filter((r) => r.diff !== 0).forEach((r) => result.fails.push(`${r.label} (WebKit not bit-exact)`));
  if (result.fails.length) { console.error('FAIL:', result.fails.join(', ')); process.exit(1); }
  console.log('Before buffer identical to the old way');
})().catch((e) => { console.error(e); process.exit(1); });
