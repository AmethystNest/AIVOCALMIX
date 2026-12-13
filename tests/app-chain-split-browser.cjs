// The split Mix with the chain the app itself decides (analysis of a
// synthetic project), not a hand-written chain: the split result must be the
// same samples as the usual path. The app's chain always starts with dcBlock
// (5 Hz highpass); with the browser's filter node there, the split seams
// never matched (VM_SPLIT_MIX_MISMATCH), so dcBlock now runs in the app
// (src/dsp/dc-block.js). The previous behaviour is printed for reference.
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
    const base = state.chain.map((s) => ({ name: s.name, params: JSON.parse(JSON.stringify(s.params || {})) }));
    const fresh = () => base.map((s) => ({ name: s.name, params: JSON.parse(JSON.stringify(s.params)) }));
    const vb = state.vocalBuffer, sr = vb.sampleRate;
    const L = vb.getChannelData(0), R = vb.numberOfChannels > 1 ? vb.getChannelData(1) : vb.getChannelData(0);
    const realRandom = Math.random;
    function seeded() { let s = 777; Math.random = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
    async function usual() {
      seeded();
      try { const ch = fresh(); const p = await applyPreProcessingSteps(L, R, sr, ch, null); return await renderChain(p.left, p.right, sr, ch); }
      finally { Math.random = realRandom; }
    }
    async function split(settings) {
      seeded();
      globalThis.VM_FORCE_SPLIT_MIX = settings;
      try {
        const ch = fresh();
        const prepared = await prepareSplitMixVocal(L, R, sr, ch, null);
        const buf = await renderSplitMixChain(prepared, sr, ch);
        return { buf, stats: globalThis.VM_LAST_SPLIT_MIX_STATS };
      } catch (e) { return { code: (e && e.code) || String(e && e.message) }; }
      finally { Math.random = realRandom; globalThis.VM_FORCE_SPLIT_MIX = undefined; }
    }
    function compare(a, b) {
      if (a.length !== b.length) return { diffSamples: -1 };
      let diff = 0, max = 0;
      for (let ch = 0; ch < 2; ch++) { const x = a.getChannelData(ch), y = b.getChannelData(ch); for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) { diff++; max = Math.max(max, Math.abs(x[i] - y[i])); } }
      return { diffSamples: diff, maxDiffDb: max > 0 ? +(20 * Math.log10(max)).toFixed(1) : null };
    }
    const out = { chain: base.map((s) => s.name), sr, seconds: +(L.length / sr).toFixed(1), rows: [] };
    const ref = await usual();
    for (const [label, settings] of [['default', true], ['short pieces', { segmentSec: 2, prerollSec: 3, retryPrerollSec: [6], checkSec: 0.25 }]]) {
      const got = await split(settings);
      out.rows.push(got.buf ? { label, ...compare(ref, got.buf), stats: got.stats } : { label, code: got.code });
    }
    globalThis.VM_BROWSER_DC_BLOCK = true;
    const old = await split(true);
    globalThis.VM_BROWSER_DC_BLOCK = undefined;
    out.previous = old.buf ? { ok: true, stats: old.stats } : { ok: false, code: old.code };
    return out;
  });
  await page.close();
  console.log(`== ${name}: ${result.sr} Hz, ${result.seconds} s; chain: ${result.chain.join(' > ')}`);
  for (const r of result.rows) console.log(JSON.stringify(r));
  console.log('previous (browser dcBlock):', JSON.stringify(result.previous));
  const fails = result.rows.filter((r) => r.diffSamples !== 0);
  return { errors, fails };
}

(async () => {
  const name = process.env.VM_BROWSER || 'chromium';
  const browser = await ({ chromium, webkit })[name].launch();
  const all = [];
  for (const [label, inputs] of [
    ['48k vocal+inst 40s', syntheticInputs(48000, 40, { vocalGain: 1.6, instGain: 1.4 })],
    ['44.1k vocal+inst 40s', syntheticInputs(44100, 40, { vocalGain: 1.6, instGain: 1.4 })],
  ]) all.push(await runCase(browser, label, inputs));
  await browser.close();
  const errors = all.flatMap((r) => r.errors), fails = all.flatMap((r) => r.fails);
  if (errors.length) { console.error(errors); process.exit(1); }
  if (fails.length) { console.error('FAIL', JSON.stringify(fails)); process.exit(1); }
  console.log(`App chain split Mix identical to the usual path (${name})`);
})().catch((e) => { console.error(e); process.exit(1); });
