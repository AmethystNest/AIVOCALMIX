// FX render (src/render/fx-render.js) that plays the source buffer directly,
// against the FX render as it was (tests/fixtures/fx-render-reference.js),
// in a real browser engine.
//  1. Same samples for stereo and mono sources at 44.1/48 kHz with reverb,
//     delay, doubler, the global drive, FX regions (reverb, delay, doubler,
//     drive) and everything off. Two renders of the old code are compared
//     first: where the engine itself varies between two identical renders,
//     the new render is judged against that measured variation (and float
//     rounding below -120 dBFS) instead of bit for bit.
//  2. A source at another sample rate takes the old copies and still gives
//     the old samples.
//  3. The memory check refuses a render over the limit with the minutes that
//     fit, and prints the estimates for a 6-minute song against the iPhone
//     limit, old (copies) and new.
const path = require('path');
const { chromium, webkit } = require('playwright');
const baseUrl = process.env.VM_SMOKE_BASE_URL || 'http://127.0.0.1:8765/';
const ROUNDING_FLOOR_DB = -120;
const VARIATION_MARGIN_DB = 3;

(async () => {
  const name = process.env.VM_BROWSER || 'chromium';
  const browser = await ({ chromium, webkit }[name]).launch();
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(baseUrl + 'index.html');
  await page.waitForTimeout(800);
  await page.addScriptTag({ path: path.join(__dirname, 'fixtures', 'fx-render-reference.js') });

  const result = await page.evaluate(async ({ ROUNDING_FLOOR_DB, VARIATION_MARGIN_DB }) => {
    const out = { rows: [], fails: [] };
    function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
    function voice(sr, seconds, seed, f0) {
      const r = rng(seed); const n = Math.round(sr * seconds); const x = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const t = i / sr; const ph = t % 1.3;
        let v = 0;
        if (ph < 0.9) {
          for (let h = 1; h <= 6; h++) v += Math.sin(2 * Math.PI * f0 * h * t) / h;
          v = v * 0.4 * Math.min(1, ph * 12) + 0.04 * (r() * 2 - 1);
        } else v = 0.002 * (r() * 2 - 1);
        x[i] = v;
      }
      return x;
    }
    function buffer(sr, chans) {
      const b = new AudioBuffer({ numberOfChannels: chans.length, length: chans[0].length, sampleRate: sr });
      chans.forEach((c, i) => b.copyToChannel(c, i));
      return b;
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
    const ids = ['fxReverbMix', 'fxReverbDecay', 'fxReverbType', 'fxDelayTime', 'fxDelayFeedback', 'fxDelayMix',
      'fxDoublerOn', 'fxDoublerDepth', 'fxDriveOn', 'fxDriveAmount', 'fxDriveCharacter'];
    const savedDom = {};
    for (const id of ids) { const el = document.getElementById(id); savedDom[id] = el.type === 'checkbox' ? el.checked : el.value; }
    const savedRegions = state.fxRegions;
    function setFx(fx) {
      const all = { fxReverbMix: 0, fxReverbDecay: 1.2, fxReverbType: 'plate', fxDelayTime: 250, fxDelayFeedback: 0.25, fxDelayMix: 0,
        fxDoublerOn: false, fxDoublerDepth: 0.4, fxDriveOn: false, fxDriveAmount: 0.12, fxDriveCharacter: 'asymmetric', ...fx };
      for (const id of ids) {
        const el = document.getElementById(id);
        if (el.type === 'checkbox') el.checked = !!all[id]; else el.value = String(all[id]);
      }
    }

    const cases = [
      { label: 'stereo 48k reverb+delay+doubler', sr: 48000, channels: 2, fx: { fxReverbMix: 0.3, fxDelayMix: 0.2, fxDoublerOn: true } },
      { label: 'mono 44.1k reverb+delay+doubler', sr: 44100, channels: 1, fx: { fxReverbMix: 0.3, fxReverbType: 'hall', fxDelayMix: 0.2, fxDoublerOn: true } },
      { label: 'stereo 44.1k global drive + room', sr: 44100, channels: 2, fx: { fxDriveOn: true, fxDriveAmount: 0.3, fxReverbMix: 0.2, fxReverbType: 'room' } },
      { label: 'mono 48k global drive symmetric', sr: 48000, channels: 1, fx: { fxDriveOn: true, fxDriveAmount: 0.25, fxDriveCharacter: 'symmetric' } },
      { label: 'stereo 48k regions (reverb, delay, doubler, drive)', sr: 48000, channels: 2, fx: { fxReverbMix: 0.1 },
        regions: [{ startSec: 0.5, endSec: 2.2, reverbMix: 0.5, driveAmount: 0.3 }, { startSec: 2.6, endSec: 4.0, delayMix: 0.4, doublerDepth: 0.8 }] },
      { label: 'mono 44.1k regions only (FX off)', sr: 44100, channels: 1, fx: {},
        regions: [{ startSec: 1.0, endSec: 3.0, reverbMix: 0.4, doublerDepth: 0.6 }] },
      { label: 'stereo 48k everything off', sr: 48000, channels: 2, fx: {} },
      { label: 'stereo 44.1k source rendered at 48k (copies)', sr: 48000, sourceSr: 44100, channels: 2, fx: { fxReverbMix: 0.3, fxDelayMix: 0.15 } },
    ];

    try {
      for (const c of cases) {
        const srcSr = c.sourceSr || c.sr;
        const chans = [voice(srcSr, 4.5, 11, 220)];
        if (c.channels === 2) chans.push(voice(srcSr, 4.5, 29, 233));
        const src = buffer(srcSr, chans);
        setFx(c.fx);
        state.fxRegions = c.regions || [];
        const ref1 = await renderFxReference(src, c.sr, null, 'fx-vocal');
        const ref2 = await renderFxReference(src, c.sr, null, 'fx-vocal');
        const now = await renderFx(src, c.sr, null, 'fx-vocal');
        const engine = compare(ref1, ref2);
        const vsOld = compare(ref1, now);
        let ok;
        if (vsOld.diff === 0) ok = true;
        else if (vsOld.diff < 0) ok = false;
        else {
          const allowed = Math.max(ROUNDING_FLOOR_DB, engine.diff > 0 ? engine.maxDb + VARIATION_MARGIN_DB : -Infinity);
          ok = vsOld.maxDb <= allowed;
        }
        const row = { case: c.label, engineVaries: engine.diff > 0 ? engine.maxDb : false, vsOld };
        out.rows.push(row);
        if (!ok) out.fails.push(row);
      }

      // 3. Memory check.
      const fake = (sr, minutes, channels) => ({ length: Math.round(sr * minutes * 60), numberOfChannels: channels, sampleRate: sr });
      const iPhone = 260 * 1024 * 1024;
      try {
        validateFxRenderMemory(fake(48000, 12, 2), 48000, { hasDriveRegion: false, direct: true }, iPhone);
        out.fails.push({ memory: 'a 12-minute render was not refused' });
      } catch (e) {
        out.refusal = { code: e.code, message: e.message };
        if (e.code !== 'VM_FX_RENDER_MEMORY_LIMIT' || !/約[0-9.]+分/.test(e.message)) out.fails.push({ memory: 'refusal', code: e.code, message: e.message });
      }
      const MiB = (b) => +(b / 1048576).toFixed(1);
      out.memory = [];
      for (const sr of [44100, 48000]) {
        const b = fake(sr, 6, 2);
        const newEst = estimateFxRenderPeakMemory(b, sr, { hasDriveRegion: false, direct: true });
        const driveEst = estimateFxRenderPeakMemory(b, sr, { hasDriveRegion: true, direct: true });
        const oldEst = estimateFxRenderPeakMemory(b, sr, { direct: false });
        const row = { sampleRate: sr, minutes: 6, oldMiB: MiB(oldEst.peakBytes), newMiB: MiB(newEst.peakBytes),
          withDriveRegionMiB: MiB(driveEst.peakBytes), iPhoneLimitMiB: 260,
          maxMinutes: { old: +(oldEst.maxSeconds(iPhone) / 60).toFixed(1), new: +(newEst.maxSeconds(iPhone) / 60).toFixed(1),
            withDriveRegion: +(driveEst.maxSeconds(iPhone) / 60).toFixed(1) } };
        out.memory.push(row);
        if (newEst.peakBytes > iPhone) out.fails.push({ memory: '6-minute FX does not fit', row });
      }
    } finally {
      for (const id of ids) { const el = document.getElementById(id); if (el.type === 'checkbox') el.checked = savedDom[id]; else el.value = savedDom[id]; }
      state.fxRegions = savedRegions;
    }
    return out;
  }, { ROUNDING_FLOOR_DB, VARIATION_MARGIN_DB });

  if (errors.length) { console.error(errors); process.exit(1); }
  console.log(`FX render, direct source vs the old copies (${name}):`);
  for (const r of result.rows) console.log(JSON.stringify(r));
  console.log('refusal:', JSON.stringify(result.refusal));
  for (const m of result.memory || []) console.log('memory:', JSON.stringify(m));
  await browser.close();
  if (result.fails.length) { console.error('FAIL', JSON.stringify(result.fails)); process.exit(1); }
  console.log('FX render gives the old samples');
})().catch((e) => { console.error(e); process.exit(1); });
