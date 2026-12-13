// Measurement only (prints, fails only on page errors).
// 1. Does the split Mix pass its seam checks with the app's own chain
//    (which always starts with dcBlock, a 5 Hz highpass)?
// 2. How close is an app-side (JS) 5 Hz highpass to the browser's
//    BiquadFilterNode, in a few arithmetic variants?
// 3. With dcBlock done in JS over the whole song (tail included), do the
//    rest of the first graph part's pieces repeat the whole render, and how
//    far does that first graph part move from today's output?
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
    const out = {};
    if (!state.chain) updateMixChainDisplay();
    if (!state.chain) throw new Error('no chain after analysis');
    const base = state.chain.map((s) => ({ name: s.name, params: JSON.parse(JSON.stringify(s.params || {})) }));
    const fresh = (drop) => base.filter((s) => s.name !== drop).map((s) => ({ name: s.name, params: JSON.parse(JSON.stringify(s.params)) }));
    out.chain = base.map((s) => s.name);
    const vb = state.vocalBuffer;
    const sr = vb.sampleRate;
    const L0 = vb.getChannelData(0), R0 = vb.numberOfChannels > 1 ? vb.getChannelData(1) : vb.getChannelData(0);
    const db = (v) => v > 0 ? +(20 * Math.log10(v)).toFixed(1) : null;

    // 1. Split Mix as the app would run it, app chain unchanged.
    async function trySplit(label, drop) {
      globalThis.VM_FORCE_SPLIT_MIX = true;
      const warns = [];
      const ow = console.warn;
      console.warn = (...a) => { warns.push(String(a[0])); ow.apply(console, a); };
      const t0 = performance.now();
      let row;
      try {
        const chain = fresh(drop);
        const prepared = await prepareSplitMixVocal(L0, R0, sr, chain);
        await renderSplitMixChain(prepared, sr, chain);
        row = { label, ok: true, stats: globalThis.VM_LAST_SPLIT_MIX_STATS };
      } catch (e) {
        row = { label, ok: false, code: (e && e.code) || String(e && e.message) };
      }
      console.warn = ow;
      globalThis.VM_FORCE_SPLIT_MIX = false;
      row.sec = +((performance.now() - t0) / 1000).toFixed(1);
      row.seamRetries = warns.filter((w) => w.includes('seam-retry')).length;
      return row;
    }
    out.split = [await trySplit('app chain'), await trySplit('app chain without dcBlock (diagnosis only)', 'dcBlock')];

    // Preprocessed vocal, as the usual path hands it to the graph.
    const chain = fresh();
    const p = await applyPreProcessingSteps(L0, R0, sr, chain, null);
    const L = p.left, R = p.right, n = L.length, T = n + 2 * sr;
    const rev = chain.findIndex((s) => s.name === 'reverb');
    const stage = rev < 0 ? chain : chain.slice(0, rev);
    const dc = stage.find((s) => s.name === 'dcBlock');
    const rest = stage.filter((s) => s !== dc);
    out.stage = stage.map((s) => s.name);
    out.sr = sr; out.seconds = +(n / sr).toFixed(2);

    // 2. JS highpass variants against the browser node.
    const browserDc = await renderChainGraph(sr, [dc], n, T, (b) => { b.getChannelData(0).set(L); b.getChannelData(1).set(R); });
    function jsHp(x, mode) {
      const f = dc.params.cutoffHz, qDb = 1;
      const theta = Math.PI * (Math.fround(f) / (sr / 2));
      const res = Math.pow(10, 0.05 * qDb);
      const alpha = Math.sin(theta) / (2 * res), cosw = Math.cos(theta), beta = (1 + cosw) / 2;
      const k = 1 / (1 + alpha);
      let b0 = beta * k, b1 = -2 * beta * k, b2 = beta * k, a1 = -2 * cosw * k, a2 = (1 - alpha) * k;
      const fr = Math.fround;
      if (mode === 'float') { b0 = fr(b0); b1 = fr(b1); b2 = fr(b2); a1 = fr(a1); a2 = fr(a2); }
      const y = new Float32Array(T);
      let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
      for (let i = 0; i < T; i++) {
        const xn = i < n ? x[i] : 0;
        let yn;
        if (mode === 'float') yn = fr(fr(fr(fr(fr(b0 * xn) + fr(b1 * x1)) + fr(b2 * x2)) - fr(a1 * y1)) - fr(a2 * y2));
        else yn = b0 * xn + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
        x2 = x1; x1 = xn; y2 = y1; y1 = mode === 'double-float-y' ? fr(yn) : yn;
        y[i] = yn;
      }
      return y;
    }
    function compare(a, b, from, to) {
      let diffs = 0, max = 0, first = -1;
      for (let i = from; i < to; i++) if (a[i] !== b[i]) { diffs++; if (first < 0) first = i; const d = Math.abs(a[i] - b[i]); if (d > max) max = d; }
      return { diffs, maxDb: db(max), firstSec: first < 0 ? null : +(first / sr).toFixed(3) };
    }
    out.jsVsBrowser = {};
    for (const mode of ['double', 'double-float-y', 'float']) {
      const y = jsHp(L, mode);
      out.jsVsBrowser[mode] = compare(y, browserDc.getChannelData(0), 0, T);
    }
    // Rounding noise of the browser node itself: whole vs a piece started at
    // mid-song with 24 s of run-up (or from the start when shorter).
    {
      const Q = 128, s = Q * Math.floor(n / 2 / Q), a = Math.max(0, s - Q * Math.round(24 * sr / Q));
      const piece = await renderChainGraph(sr, [dc], n - a, T - a, (b) => { b.getChannelData(0).set(L.subarray(a, n)); b.getChannelData(1).set(R.subarray(a, n)); });
      const pc = piece.getChannelData(0), wc = browserDc.getChannelData(0);
      let max = 0; for (let i = s; i < n; i++) max = Math.max(max, Math.abs(pc[i - a] - wc[i]));
      out.browserSelfNoiseDb = db(max);
      const yd = jsHp(L, 'double');
      let peak = 0; for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(yd[i]));
      out.signalPeakDb = db(peak);
    }

    // 3. dcBlock in JS (double), rest of the first part in the graph with the
    // input lasting the whole render (tail included).
    const jL = jsHp(L, 'double'), jR = jsHp(R, 'double');
    const fillJ = (a) => (b) => { b.getChannelData(0).set(jL.subarray(a)); b.getChannelData(1).set(jR.subarray(a)); };
    const restWhole = await renderChainGraph(sr, rest, T, T, fillJ(0));
    const restAgain = await renderChainGraph(sr, rest, T, T, fillJ(0));
    out.restRepeat = compare(restWhole.getChannelData(0), restAgain.getChannelData(0), 0, T).diffs === 0 && compare(restWhole.getChannelData(1), restAgain.getChannelData(1), 0, T).diffs === 0;
    out.restSeams = {};
    const Q = 128, O = Q * Math.round(0.25 * sr / Q);
    for (const at of [0.25, 0.5, 0.75]) {
      const s = Q * Math.floor(n * at / Q);
      const row = {};
      for (const sec of [1, 3, 6]) {
        const a = Math.max(0, s - Q * Math.round(sec * sr / Q));
        const piece = await renderChainGraph(sr, rest, T - a, T - a, fillJ(a));
        let diffs = 0, max = 0;
        for (let ch = 0; ch < 2; ch++) {
          const d = piece.getChannelData(ch), w = restWhole.getChannelData(ch);
          for (let i = s - O; i < Math.min(T, s + 10 * sr); i++) if (d[i - a] !== w[i]) { diffs++; max = Math.max(max, Math.abs(d[i - a] - w[i])); }
        }
        row[sec + 's'] = diffs ? { diffs, maxDb: db(max) } : 'match';
      }
      out.restSeams[at] = row;
    }
    // How far the first graph part moves from today's output.
    const today = await renderChainGraph(sr, stage, n, T, (b) => { b.getChannelData(0).set(L); b.getChannelData(1).set(R); });
    out.firstPartChange = [0, 1].map((ch) => compare(restWhole.getChannelData(ch), today.getChannelData(ch), 0, T));
    let peakToday = 0; { const t = today.getChannelData(0); for (let i = 0; i < T; i++) peakToday = Math.max(peakToday, Math.abs(t[i])); }
    out.firstPartPeakDb = db(peakToday);
    return out;
  });
  await page.close();
  console.log(`== ${name}: ${result.sr} Hz, ${result.seconds} s`);
  console.log('chain:', result.chain.join(' > '));
  console.log('first graph part:', result.stage.join(' > '));
  for (const k of Object.keys(result)) if (!['chain', 'stage', 'sr', 'seconds'].includes(k)) console.log(k + ':', JSON.stringify(result[k]));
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
