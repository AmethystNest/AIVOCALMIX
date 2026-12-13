// Measurement only (prints, fails only on page errors): which graph step of
// the app's own Mix chain keeps the end check / split seams from matching.
// The app analyses a synthetic project and decides its chain; the first
// graph part of the Mix (before the reverb) is rendered whole, then as an
// end piece with run-ups of 1-24 s, for the whole part and for each step
// alone and each prefix. For each it prints whether the piece repeats the
// whole render up to the input end, and if not, how much and where it
// differs.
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
    const out = { chain: [], rows: [] };
    if (!state.chain) updateMixChainDisplay();
    if (!state.chain) throw new Error('no chain after analysis');
    const base = state.chain.map((s) => ({ name: s.name, params: JSON.parse(JSON.stringify(s.params || {})) }));
    out.chain = base.map((s) => s.name + ' ' + JSON.stringify(s.params));
    const vb = state.vocalBuffer;
    const sr = vb.sampleRate;
    const L0 = vb.getChannelData(0), R0 = vb.numberOfChannels > 1 ? vb.getChannelData(1) : vb.getChannelData(0);
    const fresh = () => base.map((s) => ({ name: s.name, params: JSON.parse(JSON.stringify(s.params)) }));
    const chain = fresh();
    const p = await applyPreProcessingSteps(L0, R0, sr, chain, null);
    const L = p.left, R = p.right, n = L.length, T = n + 2 * sr;
    const rev = chain.findIndex((s) => s.name === 'reverb');
    const stage = rev < 0 ? chain : chain.slice(0, rev);
    out.stage = stage.map((s) => s.name);
    out.sr = sr; out.seconds = +(n / sr).toFixed(2);
    const Q = 128;
    const s = Q * Math.floor((n - sr) / Q);
    const O = Q * Math.round(0.25 * sr / Q);
    const fillRange = (a) => (buf) => { buf.getChannelData(0).set(L.subarray(a, n)); buf.getChannelData(1).set(R.subarray(a, n)); };
    async function check(label, steps) {
      const whole = await renderChainGraph(sr, steps, n, T, fillRange(0));
      const again = await renderChainGraph(sr, steps, n, T, fillRange(0));
      let wholeRepeat = true;
      for (let ch = 0; ch < 2 && wholeRepeat; ch++) { const x = whole.getChannelData(ch), y = again.getChannelData(ch); for (let i = 0; i < T; i++) if (x[i] !== y[i]) { wholeRepeat = false; break; } }
      const row = { label, wholeRepeat, runups: {} };
      for (const sec of [1, 3, 6, 12, 24]) {
        const pre = Q * Math.round(sec * sr / Q);
        const a = Math.max(0, s - pre);
        const piece = await renderChainGraph(sr, steps, n - a, T - a, fillRange(a));
        let first = -1, max = 0;
        for (let ch = 0; ch < 2; ch++) {
          const d = piece.getChannelData(ch), y = whole.getChannelData(ch);
          for (let i = s - O; i < n; i++) if (d[i - a] !== y[i]) { if (first < 0 || i < first) first = i; max = Math.max(max, Math.abs(d[i - a] - y[i])); }
        }
        row.runups[sec + 's'] = first < 0 ? 'match' : { fromEndSec: +((first - n) / sr).toFixed(3), maxDb: max > 0 ? +(20 * Math.log10(max)).toFixed(1) : 'nan/sign' };
        if (a === 0) break;
      }
      out.rows.push(row);
    }
    await check('whole first part', stage);
    const graphSteps = stage.filter((st) => !['gainRider', 'expander', 'clickReduction', 'breathControl', 'dynamicEQ', 'sectionBalance', 'reverbTailGate', 'clipRepair', 'sibilanceAwareExciter'].includes(st.name));
    for (let i = 0; i < graphSteps.length; i++) await check('only ' + graphSteps[i].name, [graphSteps[i]]);
    for (let i = 2; i < graphSteps.length; i++) await check('first ' + i + ' (' + graphSteps.slice(0, i).map((x) => x.name).join('+') + ')', graphSteps.slice(0, i));
    return out;
  });
  await page.close();
  console.log(`== ${name}: ${result.sr} Hz, ${result.seconds} s`);
  console.log('chain:', JSON.stringify(result.chain));
  console.log('first graph part:', result.stage.join(' > '));
  for (const r of result.rows) console.log(JSON.stringify(r));
  return errors;
}

(async () => {
  const name = process.env.VM_BROWSER || 'chromium';
  const browser = await ({ chromium, webkit })[name].launch();
  const errors = [];
  errors.push(...await runCase(browser, '48k vocal+inst 40s', syntheticInputs(48000, 40, { vocalGain: 1.6, instGain: 1.4 })));
  errors.push(...await runCase(browser, '44.1k vocal+inst 40s', syntheticInputs(44100, 40, { vocalGain: 1.6, instGain: 1.4 })));
  await browser.close();
  if (errors.length) { console.error(errors); process.exit(1); }
})().catch((e) => { console.error(e); process.exit(1); });
