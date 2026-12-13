// Lean mode (src/render/lean-copies.js) through the real app in a browser.
// The same project goes through Mix, a volume change, FX and a second volume
// change twice in one page: first as usual, then with
// globalThis.VM_FORCE_LEAN_COPIES set. Lean mode lets go of the copies before
// the final vocal level and of the Mix song after FX, and renders or builds
// them again when needed. Checks, for each step, that the lean results have
// the samples of the usual ones (the Mix vocal, the FX vocal and both songs),
// that the copies really were let go, that the Mix song rebuilt after the
// FX result is invalidated and the one built for the Mix download match the
// usual Mix song, and prints the memory kept after FX in both modes.
// Reverb impulses depend only on their settings (src/dsp/cooperative-dsp.js),
// so the two passes are compared as they are, with Math.random left alone:
// the page counts its calls, and no Mix or FX render may draw from it. Where
// the engine itself still varies between two identical renders, pairs that
// go through such a render are judged against that measured variation (the
// Mix vocal, the FX vocal and the FX song built from it) (and
// float rounding below -120 dBFS) instead of bit for bit.
const { chromium, webkit } = require('playwright');
const { syntheticInputs, syntheticHarmony } = require('./baseline-metrics.cjs');
const baseUrl = process.env.VM_SMOKE_BASE_URL || 'http://127.0.0.1:8765/';
const VARIATION_MARGIN_DB = 3;
// Float rounding inside the engine (Chromium varies around -150 dBFS between
// two identical renders) is allowed below this level, above 24-bit
// resolution's -144 dBFS but inaudible, and far under the -26 dBFS a new reverb draw gives.
const ROUNDING_FLOOR_DB = -120;

async function runCase(browser, name, inputs) {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { const t = m.text(); if (t.includes('source-end-confirm') || t.includes('one-go-end-confirm')) console.log('page:', t); });
  page.on('dialog', (d) => d.accept());
  await page.addInitScript(() => {
    const random = Math.random;
    window.__randomCalls = 0;
    Math.random = () => { window.__randomCalls++; return random(); };
  });
  try {
    await page.goto(baseUrl);
    await page.waitForFunction(async () => {
      document.querySelector('.tab-btn[data-screen="upload"]')?.click();
      await new Promise((r) => setTimeout(r, 100));
      return document.body.dataset.screen === 'upload';
    }, null, { timeout: 30000, polling: 250 });
    await page.locator('#fileVocal').setInputFiles({ name: 'vocal.wav', mimeType: 'audio/wav', buffer: inputs.vocal });
    await page.locator('#fileInst').setInputFiles({ name: 'inst.wav', mimeType: 'audio/wav', buffer: inputs.inst });
    if (inputs.harmony) {
      await page.locator('#fileHarmony').setInputFiles({ name: 'harmony.wav', mimeType: 'audio/wav', buffer: inputs.harmony });
      await page.waitForFunction(() => !!state.harmonyBuffer, null, { timeout: 60000 });
    }
    await page.waitForFunction(() => !document.querySelector('#btnAnalyze').disabled, null, { timeout: 60000 });
    await page.locator('#btnAnalyze').click();
    await page.waitForFunction(() => document.body.dataset.screen === 'analysis' && !state.isAnalyzing, null, { timeout: 180000 });
    if (inputs.forceMixReverb) {
      // The synthetic vocal is not dry enough for the automatic reverb, so
      // one is added (before the limiter) to put the Mix reverb on the tape.
      await page.evaluate(() => {
        const decide = decideChain;
        decideChain = (analysis, rel, rules) => {
          const chain = decide(analysis, rel, rules);
          if (!chain.some((s) => s.name === 'reverb')) {
            const at = chain.findIndex((s) => s.name === 'limiter');
            const step = { name: 'reverb', params: { ...rules.reverbForDrySource.reverb }, reason: 'test' };
            chain.splice(at < 0 ? chain.length : at, 0, step);
          }
          return chain;
        };
      });
    }

    await page.evaluate((expectMixReverb) => {
      window.__lean = { saved: {}, rows: [], fails: [], expectMixReverb };
      window.__lean.copy = (buf) => {
        if (!buf) return null;
        const b = new AudioBuffer({ numberOfChannels: buf.numberOfChannels, length: buf.length, sampleRate: buf.sampleRate });
        for (let ch = 0; ch < buf.numberOfChannels; ch++) b.copyToChannel(buf.getChannelData(ch), ch);
        return b;
      };
      window.__lean.compare = (a, b) => {
        if (!a || !b) return { missing: true };
        if (a.length !== b.length || a.numberOfChannels !== b.numberOfChannels) return { diff: -1, lengthA: a.length, lengthB: b.length };
        let diff = 0, max = 0;
        for (let ch = 0; ch < a.numberOfChannels; ch++) {
          const x = a.getChannelData(ch), y = b.getChannelData(ch);
          for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) { diff++; max = Math.max(max, Math.abs(x[i] - y[i])); }
        }
        return { diff, maxDb: max > 0 ? +(20 * Math.log10(max)).toFixed(1) : null };
      };
      window.__lean.keptBytes = () => {
        const seen = new Set(); let bytes = 0;
        const add = (b) => { if (b && b.getChannelData && !seen.has(b)) { seen.add(b); bytes += b.length * b.numberOfChannels * 4; } };
        ['vocalBuffer', 'instBuffer', 'harmonyBuffer', 'mixedBuffer', 'mixedBufferPreTrim', 'finalBuffer', 'finalBufferPreTrim',
          'harmonyOnlyBuffer', 'harmonyOnlyFxBuffer', 'mixedSongBuffer', 'fxSongBuffer', 'beforeBuffer'].forEach((k) => add(state[k]));
        return { bytes, songBytes: (state.vocalBuffer.length * 2 * 4) };
      };
    }, !!inputs.forceMixReverb);

    const click = (id) => page.evaluate((id) => document.getElementById(id).click(), id);
    const idle = () => page.waitForFunction(() => !state.isRendering, null, { timeout: 300000, polling: 100 });
    async function setVolume(db) {
      await page.evaluate((db) => {
        const s = document.getElementById('finalVolumeSlider');
        s.value = String(db); s.dispatchEvent(new Event('input', { bubbles: true }));
      }, db);
    }
    async function pass(mode) {
      await page.evaluate((lean) => { globalThis.VM_FORCE_LEAN_COPIES = lean; window.__lean.randomAtStart = window.__randomCalls; }, mode === 'lean');
      await setVolume(0);
      await click('btnRenderMix');
      await page.waitForFunction(() => !state.isRendering && (state.mixedSongBuffer || state.mixedSongDropped), null, { timeout: 300000, polling: 100 });
      await page.evaluate((mode) => {
        const L = window.__lean, s = (L.saved[mode] = {});
        s.mixed1 = L.copy(state.mixedBuffer); s.mixSong1 = L.copy(state.mixedSongBuffer);
        s.mixPreTrimKept = !!state.mixedBufferPreTrim; s.mixPreTrimDropped = state.mixedPreTrimDropped;
        s.mixTrimmed = state.mixedBufferPreTrim !== state.mixedBuffer;
      }, mode);
      await setVolume(2);
      await click('btnRerenderVolume');
      await idle();
      await page.evaluate((mode) => {
        const L = window.__lean, s = L.saved[mode];
        s.mixed2 = L.copy(state.mixedBuffer); s.mixSong2 = L.copy(state.mixedSongBuffer);
      }, mode);
      await click('btnRenderFx');
      await page.waitForFunction(() => !state.isRendering && !!state.fxSongBuffer, null, { timeout: 300000, polling: 100 });
      await page.evaluate((mode) => {
        const L = window.__lean, s = L.saved[mode];
        s.final1 = L.copy(state.finalBuffer); s.fxSong1 = L.copy(state.fxSongBuffer);
        s.afterFx = { finalPreTrimKept: !!state.finalBufferPreTrim, finalPreTrimDropped: state.finalPreTrimDropped,
          mixSongKept: !!state.mixedSongBuffer, mixSongDropped: state.mixedSongDropped,
          mixDownloadEnabled: !document.getElementById('btnDownloadMix').disabled, kept: L.keptBytes() };
      }, mode);
      await setVolume(-1.5);
      await click('btnRerenderVolume');
      await idle();
      await page.evaluate(async (mode) => {
        const L = window.__lean, s = L.saved[mode];
        s.final2 = L.copy(state.finalBuffer); s.fxSong2 = L.copy(state.fxSongBuffer);
        s.mixSongForDownload = L.copy(state.mixedSongBuffer || await vmMixSongForDownload());
        s.finalAfterDownload = state.finalBuffer === null ? 'null' : 'kept';
        s.randomCalls = window.__randomCalls - window.__lean.randomAtStart;
        s.mixHasReverb = state.chain.some((step) => step.name === 'reverb');
        markFxConfigChanged();
        if (typeof vmMixSongRestore !== 'undefined' && vmMixSongRestore) await vmMixSongRestore;
        s.mixSongAfterFxChange = L.copy(state.mixedSongBuffer);
        s.latestIsMixSong = getLatestSongBuffer() === state.mixedSongBuffer && !!state.mixedSongBuffer;
      }, mode);
    }

    await pass('usual');
    await pass('lean');

    const report = await page.evaluate(async ([VARIATION_MARGIN_DB, ROUNDING_FLOOR_DB]) => {
      const L = window.__lean, u = L.saved.usual, l = L.saved.lean;
      const out = { checks: {}, flags: {}, fails: [], varies: false };
      // Does the engine itself vary between two renders with the same
      // impulses (the lean pass's kept ones)? Mix vocal and FX vocal.
      const sr = state.vocalBuffer.sampleRate;
      const mixRender = () => {
        const chain = state.chain.map((step) => ({ ...step }));
        const plan = planMixVocalRender(state.vocalBuffer, chain);
        const v = state.vocalBuffer, vl = v.getChannelData(0), vr = v.numberOfChannels > 1 ? v.getChannelData(1) : vl;
        return renderMixVocal(vl, vr, sr, chain, plan, () => {});
      };
      const fxRender = () => renderFx(state.mixedBuffer, sr, () => false, 'fx-vocal');
      // The FX song from each FX render, built the way the FX button builds
      // it (final vocal level, then the full song with its look-ahead
      // limiter): a tiny FX difference can come out larger there.
      const songOf = async (fx) => {
        const keep = state.finalBuffer;
        try {
          state.finalBuffer = await finalizeVocalLevelAgainstInstrumental(fx, sr, state.vocalManualTrimDb);
          return await assembleFullSong();
        } finally { state.finalBuffer = keep; }
      };
      const mixA = await mixRender(), mixB = await mixRender();
      const fxA = await fxRender(), fxB = await fxRender();
      const fxVariation = L.compare(fxA, fxB);
      const songA = await songOf(fxA), songB = await songOf(fxB);
      out.engineVariation = { mix: L.compare(mixA, mixB), fx: fxVariation, fxSong: L.compare(songA, songB) };
      out.varies = Object.values(out.engineVariation).some((c) => c.diff !== 0);
      const pairs = {
        mixed1: [u.mixed1, l.mixed1], mixSong1: [u.mixSong1, l.mixSong1],
        mixed2: [u.mixed2, l.mixed2], mixSong2: [u.mixSong2, l.mixSong2],
        final1: [u.final1, l.final1], fxSong1: [u.fxSong1, l.fxSong1],
        final2: [u.final2, l.final2], fxSong2: [u.fxSong2, l.fxSong2],
        mixSongForDownload: [u.mixSong2, l.mixSongForDownload],
        mixSongAfterFxChange: [u.mixSong2, l.mixSongAfterFxChange],
        leanDownloadIsMixSong: [l.mixSong2, l.mixSongForDownload],
        leanRestoreIsMixSong: [l.mixSong2, l.mixSongAfterFxChange],
        usualDownloadIsMixSong: [u.mixSong2, u.mixSongForDownload],
      };
      // Rebuilt from kept buffers only: always bit for bit.
      const alwaysExact = new Set(['leanDownloadIsMixSong', 'leanRestoreIsMixSong', 'usualDownloadIsMixSong']);
      const ev = out.engineVariation;
      const worst = Math.max(...[ev.mix, ev.fx, ev.fxSong].filter((c) => c.diff > 0 && c.maxDb != null).map((c) => c.maxDb), -Infinity);
      const bound = Math.max(ROUNDING_FLOOR_DB, out.varies ? worst + VARIATION_MARGIN_DB : -Infinity);
      const passes = (k, c) => c.diff === 0 ||
        (!alwaysExact.has(k) && c.diff > 0 && c.maxDb != null && c.maxDb <= bound);
      for (const [k, [x, y]] of Object.entries(pairs)) out.checks[k] = L.compare(x, y);
      // The full song's look-ahead limiter can turn the FX vocal's rounding
      // differences into larger ones. Each pass's FX song is built again
      // from that pass's final vocal: when both builds give their pass's
      // song bit for bit and the final vocals passed, the songs differ only
      // through the FX vocal, so the song pair passes too.
      const rebuild = async (final) => {
        const keep = state.finalBuffer;
        try { state.finalBuffer = L.copy(final); return await assembleFullSong(); } finally { state.finalBuffer = keep; }
      };
      out.rebuilt = {};
      for (const n of ['1', '2']) {
        const k = 'fxSong' + n;
        out.rebuilt[k] = { usual: L.compare(await rebuild(u['final' + n]), u[k]), lean: L.compare(await rebuild(l['final' + n]), l[k]) };
      }
      for (const [k, c] of Object.entries(out.checks)) {
        let ok = passes(k, c);
        if (!ok && out.rebuilt[k]) {
          const n = k.slice(-1), r = out.rebuilt[k];
          ok = r.usual.diff === 0 && r.lean.diff === 0 && passes('final' + n, out.checks['final' + n]);
        }
        if (!ok) out.fails.push(k);
      }
      out.randomCalls = { usual: u.randomCalls, lean: l.randomCalls };
      if (u.randomCalls || l.randomCalls) out.fails.push('Mix and FX renders should not draw from Math.random');
      if (window.__lean.expectMixReverb && !l.mixHasReverb) out.fails.push('the Mix chain should have a reverb');
      out.flags = {
        usual: { mixPreTrimKept: u.mixPreTrimKept, afterFx: u.afterFx, finalAfterDownload: u.finalAfterDownload, latestIsMixSong: u.latestIsMixSong },
        lean: { mixPreTrimKept: l.mixPreTrimKept, mixPreTrimDropped: l.mixPreTrimDropped, mixTrimmed: l.mixTrimmed, afterFx: l.afterFx, finalAfterDownload: l.finalAfterDownload, latestIsMixSong: l.latestIsMixSong },
      };
      if (!u.mixPreTrimKept) out.fails.push('usual should keep the Mix pre-trim copy');
      if (!u.afterFx.finalPreTrimKept || !u.afterFx.mixSongKept) out.fails.push('usual should keep its copies after FX');
      if (l.mixTrimmed && (l.mixPreTrimKept || !l.mixPreTrimDropped)) out.fails.push('lean should let go of the Mix pre-trim copy');
      if (l.afterFx.finalPreTrimKept || !l.afterFx.finalPreTrimDropped) out.fails.push('lean should let go of the FX pre-trim copy');
      if (l.afterFx.mixSongKept || !l.afterFx.mixSongDropped) out.fails.push('lean should let go of the Mix song after FX');
      if (!l.afterFx.mixDownloadEnabled) out.fails.push('lean Mix download button should stay enabled');
      if (l.finalAfterDownload !== 'kept') out.fails.push('lean Mix download must give back the FX vocal');
      if (!u.latestIsMixSong || !l.latestIsMixSong) out.fails.push('after an FX change the Mix song should be the latest song');
      const s = u.afterFx.kept.songBytes;
      out.keptAfterFx = { usualSongs: +(u.afterFx.kept.bytes / s).toFixed(2), leanSongs: +(l.afterFx.kept.bytes / s).toFixed(2) };
      return out;
    }, [VARIATION_MARGIN_DB, ROUNDING_FLOOR_DB]);
    if (errors.length) report.fails.push('page errors: ' + errors.join(' | '));
    return { name, ...report };
  } finally {
    await page.close();
  }
}

(async () => {
  const engine = process.env.VM_BROWSER || 'chromium';
  const browser = await ({ chromium, webkit }[engine]).launch();
  const results = [];
  try {
    const p48 = syntheticInputs(48000, 14, { vocalGain: 1.6, instGain: 1.4 });
    results.push(await runCase(browser, '48k vocal+inst', { vocal: p48.vocal, inst: p48.inst }));
    const p44 = syntheticInputs(44100, 12, { vocalGain: 1.6, instGain: 1.4 });
    results.push(await runCase(browser, '44.1k vocal+inst+harmony', { vocal: p44.vocal, inst: p44.inst, harmony: syntheticHarmony(44100, 12), forceMixReverb: true }));
  } finally {
    await browser.close();
  }
  let failed = false;
  for (const r of results) {
    console.log(JSON.stringify(r));
    if (r.fails.length) failed = true;
  }
  if (failed) { console.error(`lean copies (${engine}): FAIL`); process.exit(1); }
  console.log(`lean copies (${engine}): PASS ` + results.map((r) => `${r.name}: kept after FX ${r.keptAfterFx.usualSongs} -> ${r.keptAfterFx.leanSongs} song lengths${r.varies ? ' (engine varies)' : ''}`).join('; '));
})().catch((e) => { console.error(e); process.exit(1); });
