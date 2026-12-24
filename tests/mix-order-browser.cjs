// D500: the Mix Vocal chain in its decided order (src/render/mix-ordered.js),
// in the browser, with the chain the app decides for a synthetic project and
// with a hand-written chain that alternates sample and graph steps.
// - the split path gives the same samples as the usual path;
// - renderMixVocal uses the ordered path;
// - how far the result moved from the previous order is printed (not a
//   listening test), and must stay a level change of a few dB at most.
const { chromium, webkit } = require('playwright');
const { syntheticInputs } = require('./baseline-metrics.cjs');
const baseUrl = process.env.VM_SMOKE_BASE_URL || 'http://127.0.0.1:8765/';

async function runCase(browser, name, inputs) {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', (d) => d.accept());
  await page.goto(baseUrl);
  await page.waitForFunction(async () => {
    document.querySelector('.tab-btn[data-screen="upload"]')?.click();
    await new Promise((r) => setTimeout(r, 100));
    return document.body.dataset.screen === 'upload';
  }, null, { timeout: 30000, polling: 250 });
  await page.locator('#fileVocal').setInputFiles({ name: 'vocal.wav', mimeType: 'audio/wav', buffer: inputs.vocal });
  await page.locator('#fileInst').setInputFiles({ name: 'inst.wav', mimeType: 'audio/wav', buffer: inputs.inst });
  await page.waitForFunction(() => !document.querySelector('#btnAnalyze').disabled, null, { timeout: 60000 });
  await page.locator('#btnAnalyze').click();
  await page.waitForFunction(() => document.body.dataset.screen === 'analysis' && !state.isAnalyzing, null, { timeout: 180000 });
  const result = await page.evaluate(async () => {
    if (!state.chain) updateMixChainDisplay();
    if (!state.chain) throw new Error('no chain after analysis');
    const appChain = state.chain.map((s) => ({ name: s.name, params: JSON.parse(JSON.stringify(s.params || {})) }));
    const handChain = [
      { name: 'inputLevel', params: { gainDb: 3 } },
      { name: 'dcBlock', params: { cutoffHz: 5 } },
      { name: 'highpass', params: { cutoffHz: 90 } },
      { name: 'expander', params: { thresholdDb: -45, ratio: 1.6, attackMs: 3, releaseMs: 80 } },
      { name: 'peakingEq', params: { freqHz: 300, q: 1, gainDb: -2 } },
      { name: 'deEsser', params: { freqHz: 6500, thresholdDb: -26, ratio: 4 } },
      { name: 'compressor', params: { thresholdDb: -22, ratio: 3.5, attackMs: 8, releaseMs: 120 } },
      { name: 'gain', params: { gainDb: 1 } },
      { name: 'exciter', params: { freqHz: 3000, driveDb: 6, mix: 0.12, asymmetric: false } },
      { name: 'peakingEq', params: { freqHz: 9000, q: 0.9, gainDb: 1.5 } },
      { name: 'dynamicEQ', params: { freqHz: 3500, q: 4, thresholdRatio: 0.3, maxCutDb: 3 } },
      { name: 'sibilanceAwareExciter', params: { freqHz: 10000, driveDb: 4, mix: 0.16 } },
      { name: 'reverb', params: { decay: 1.4, predelayMs: 30, mix: 0.25 } },
      { name: 'thickenDelay', params: { timeLMs: 11, timeRMs: 17, mix: 0.08 } },
      { name: 'stereoWiden', params: { width: 0.2 } },
      { name: 'outputLevel', params: { gainDb: -3 } },
      { name: 'limiter', params: { ceilingDb: -1 } },
    ];
    const fresh = (c) => c.map((s) => ({ name: s.name, params: JSON.parse(JSON.stringify(s.params)) }));
    const vb = state.vocalBuffer, sr = vb.sampleRate;
    const L = vb.getChannelData(0), R = vb.numberOfChannels > 1 ? vb.getChannelData(1) : vb.getChannelData(0);
    const realRandom = Math.random;
    function seeded() { let s = 777; Math.random = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
    async function ordered(chain, settings) {
      seeded();
      globalThis.VM_FORCE_SPLIT_MIX = settings;
      try { return { buf: await vmRenderMixVocalOrdered(L, R, sr, fresh(chain), { split: !!settings }), stats: globalThis.VM_LAST_ORDERED_MIX_STATS }; }
      catch (e) { return { code: (e && e.code) || String(e && e.message) }; }
      finally { Math.random = realRandom; globalThis.VM_FORCE_SPLIT_MIX = undefined; }
    }
    async function legacy(chain) {
      seeded();
      globalThis.VM_LEGACY_MIX_ORDER = true;
      try { return await renderMixVocal(L, R, sr, fresh(chain), { split: false }, null); }
      finally { Math.random = realRandom; globalThis.VM_LEGACY_MIX_ORDER = undefined; }
    }
    async function viaApp(chain) {
      seeded();
      try { return await renderMixVocal(L, R, sr, fresh(chain), { split: false }, null); }
      finally { Math.random = realRandom; }
    }
    function compare(a, b) {
      if (a.length !== b.length) return { diffSamples: -1 };
      let diff = 0, max = 0;
      for (let ch = 0; ch < 2; ch++) { const x = a.getChannelData(ch), y = b.getChannelData(ch); for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) { diff++; max = Math.max(max, Math.abs(x[i] - y[i])); } }
      return { diffSamples: diff, maxDiffDb: max > 0 ? +(20 * Math.log10(max)).toFixed(1) : null };
    }
    function level(buf) {
      let e = 0, n = 0, finite = true, peak = 0;
      for (let ch = 0; ch < 2; ch++) { const x = buf.getChannelData(ch); for (let i = 0; i < x.length; i++) { const v = x[i]; if (!Number.isFinite(v)) finite = false; e += v * v; n++; peak = Math.max(peak, Math.abs(v)); } }
      return { rmsDb: +(10 * Math.log10(e / n + 1e-30)).toFixed(2), peakDb: +(20 * Math.log10(peak + 1e-30)).toFixed(2), finite };
    }
    const out = { sr, seconds: +(L.length / sr).toFixed(1), cases: [] };
    const without = (names) => handChain.filter((st) => !names.includes(st.name));
    const variants = [
      ['app', appChain], ['hand', handChain],
      // Diagnostics: which graph part keeps a split seam from matching, and
      // how much of the level change is the compressor no longer running twice.
      ['hand without compressor', without(['compressor'])],
      ['hand without exciter', without(['exciter'])],
      ['hand without thicken/widen', without(['thickenDelay', 'stereoWiden'])],
      ['hand graph only', handChain.filter((st) => ['exciter', 'peakingEq', 'thickenDelay', 'stereoWiden', 'limiter'].includes(st.name))],
    ];
    for (const [label, chain] of variants) {
      const c = { label, chain: chain.map((s) => s.name), rows: [] };
      const ref = await ordered(chain, null);
      if (!ref.buf) { c.error = ref.code; out.cases.push(c); continue; }
      c.parts = ref.stats.parts;
      for (const [sl, settings] of [['split default', true], ['split short pieces', { segmentSec: 2, prerollSec: 3, retryPrerollSec: [6], checkSec: 0.25 }]]) {
        const got = await ordered(chain, settings);
        c.rows.push(got.buf ? { label: sl, ...compare(ref.buf, got.buf), stats: got.stats } : { label: sl, code: got.code });
      }
      const app = await viaApp(chain);
      c.viaApp = compare(ref.buf, app);
      const old = await legacy(chain);
      c.level = { ordered: level(ref.buf), previous: level(old) };
      c.vsPrevious = compare(ref.buf, old);
      out.cases.push(c);
    }
    return out;
  });
  await page.close();
  console.log(`== ${name}: ${result.sr} Hz, ${result.seconds} s`);
  const fails = [];
  for (const c of result.cases) {
    console.log(`-- ${c.label}: ${c.chain.join(' > ')} (graph parts ${c.parts})`);
    if (c.error) { fails.push({ case: c.label, error: c.error }); console.log('error', c.error); continue; }
    for (const r of c.rows) { console.log(JSON.stringify(r)); if (r.diffSamples !== 0) fails.push({ case: c.label, ...r }); }
    console.log('renderMixVocal vs ordered:', JSON.stringify(c.viaApp));
    if (c.viaApp.diffSamples !== 0) fails.push({ case: c.label, test: 'renderMixVocal not the ordered path', ...c.viaApp });
    console.log('level ordered / previous order:', JSON.stringify(c.level), 'difference:', JSON.stringify(c.vsPrevious));
    if (!c.level.ordered.finite) fails.push({ case: c.label, test: 'non-finite samples' });
    // The compressor used to run twice (precision, then the graph's
    // two-stage DynamicsCompressorNode with its automatic make-up gain), so a
    // chain with one comes out quieter now; the Mix's final vocal level step
    // sets the level against the instrumental afterwards either way.
    // The thickening delay and the widener now run in the app: against the
    // browser's DelayNode / M-S gains only rounding may differ.
    if (c.label === 'hand graph only' && c.vsPrevious.maxDiffDb != null && c.vsPrevious.maxDiffDb > -80) {
      fails.push({ case: c.label, test: 'app thicken/widen differ from the browser graph', ...c.vsPrevious });
    }
    const hasComp = c.chain.includes('compressor');
    if (!hasComp && Math.abs(c.level.ordered.rmsDb - c.level.previous.rmsDb) > 3) fails.push({ case: c.label, test: 'level moved more than 3 dB', level: c.level });
  }
  return { errors, fails };
}

(async () => {
  const name = process.env.VM_BROWSER || 'chromium';
  const browser = await ({ chromium, webkit })[name].launch();
  const all = [];
  for (const [label, inputs] of [
    ['48k vocal+inst 30s', syntheticInputs(48000, 30, { vocalGain: 1.6, instGain: 1.4 })],
    ['44.1k quiet vocal+inst 30s', syntheticInputs(44100, 30, { vocalGain: 0.5, instGain: 1.4 })],
  ]) all.push(await runCase(browser, label, inputs));
  await browser.close();
  const errors = all.flatMap((r) => r.errors), fails = all.flatMap((r) => r.fails);
  if (errors.length) { console.error(errors); process.exit(1); }
  if (fails.length) { console.error('FAIL', JSON.stringify(fails)); process.exit(1); }
  console.log(`Mix chain in decided order: split = usual, renderMixVocal uses it (${name})`);
})().catch((e) => { console.error(e); process.exit(1); });
