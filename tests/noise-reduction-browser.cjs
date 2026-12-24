// D498: the 「背景ノイズを減らす」 toggle in the real app. A noisy test vocal
// (phrases with pauses, steady noise at -45 dB) is mixed, automatic reverb
// off, with the toggle off
// and on; with it on, the chain has the noise reduction step, the step
// reports that it acted, and the pauses in the Mix sit lower against the
// singing than with it off. The Mix runs without page errors either way.
const path = require('path');
const assert = require('node:assert/strict');
let playwright;
try { playwright = require('playwright'); }
catch (_) { playwright = require(path.join(process.env.APPDATA, 'npm', 'node_modules', 'playwright')); }
const browserType = playwright[process.env.VM_BROWSER || 'chromium'];
const baseUrl = process.env.VM_SMOKE_BASE_URL || 'http://127.0.0.1:8765/';
const SR = 48000, SEC = 15;

function wav(samples) {
  const data = Buffer.alloc(44 + samples.length * 2);
  data.write('RIFF', 0); data.writeUInt32LE(data.length - 8, 4);
  data.write('WAVEfmt ', 8); data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22);
  data.writeUInt32LE(SR, 24); data.writeUInt32LE(SR * 2, 28);
  data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34);
  data.write('data', 36); data.writeUInt32LE(samples.length * 2, 40);
  for (let i = 0; i < samples.length; i++) data.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32767))), 44 + i * 2);
  return data;
}
function rng(seed) { let a = seed | 0; return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
// 3 s per phrase: 1.8 s sung, 1.2 s pause.
function noisyVocal() {
  const n = SR * SEC, x = new Float32Array(n), r = rng(7);
  let ph = 0, b0 = 0, b1 = 0, b2 = 0;
  for (let i = 0; i < n; i++) {
    const t = i / SR, k = Math.floor(t / 3), inP = (t % 3) < 1.8;
    const env = inP ? Math.min(1, (t % 3) / 0.05, (1.8 - (t % 3)) / 0.08) : 0;
    ph += 2 * Math.PI * 220 * Math.pow(2, [0, 4, 7, 5, 2][k % 5] / 12) * (1 + 0.01 * Math.sin(2 * Math.PI * 5.5 * t)) / SR;
    let v = 0; for (let h = 1; h <= 20; h++) v += Math.sin(h * ph) / h * Math.exp(-h * 0.12);
    const w = r() * 2 - 1; b0 = 0.99765 * b0 + w * 0.099; b1 = 0.963 * b1 + w * 0.2965; b2 = 0.57 * b2 + w * 1.0526;
    x[i] = 0.3 * env * v + Math.pow(10, -45 / 20) * 0.51 * (b0 + b1 + b2 + w * 0.1848);
  }
  return x;
}
function inst() {
  const n = SR * SEC, x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = 0.2 * Math.sin(2 * Math.PI * 110 * i / SR) + 0.1 * Math.sin(2 * Math.PI * 330 * i / SR);
  return x;
}

(async () => {
  const browser = await browserType.launch();
  const context = await browser.newContext();
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  try {
    await page.goto(baseUrl);
    await page.locator('.tab-btn[data-screen="upload"]').click();
    await page.locator('#fileVocal').setInputFiles({ name: 'vocal.wav', mimeType: 'audio/wav', buffer: wav(noisyVocal()) });
    await page.locator('#fileInst').setInputFiles({ name: 'inst.wav', mimeType: 'audio/wav', buffer: wav(inst()) });
    await page.waitForFunction(() => !document.querySelector('#btnAnalyze').disabled, null, { timeout: 60000 });
    assert.equal(await page.locator('#vocalNoiseReduction').isChecked(), false, 'noise reduction should be off by default');
    await page.locator('#btnAnalyze').click();
    await page.waitForFunction(() => document.body.dataset.screen === 'analysis' && state.rel && !state.isAnalyzing, null, { timeout: 180000 });
    // No automatic reverb, so the pauses hold only what is left of the noise
    // and not the singing's reverb tail.
    await page.evaluate(() => {
      const el = document.getElementById('vocalReverbAuto');
      if (el.checked) { el.checked = false; el.dispatchEvent(new Event('change')); }
    });
    const results = {};
    for (const on of [false, true]) {
      await page.evaluate((v) => {
        const el = document.getElementById('vocalNoiseReduction');
        if (el.checked !== v) { el.checked = v; el.dispatchEvent(new Event('change')); }
      }, on);
      // Three steps (D504): the Mix screen sits under the finish step.
      if (await page.evaluate(() => document.body.dataset.screen) !== 'mix') {
        await page.locator('.step-btn[data-step="finish"]').click();
        await page.waitForFunction(() => document.body.dataset.screen === 'mix' || document.body.dataset.screen === 'preview');
        if (await page.evaluate(() => document.body.dataset.screen) !== 'mix') await page.locator('.tab-btn[data-screen="mix"]').click();
      }
      const idle = () => !state.isRendering && !state.isAnalyzing && !state.isExporting && !state.referenceBusy && !state.meterBusy && !(state.activeLoads > 0);
      try {
        await page.waitForFunction(`(${idle})()`, null, { timeout: 60000 });
      } catch (e) {
        console.log('not idle:', await page.evaluate(() => JSON.stringify({ screen: document.body.dataset.screen, isRendering: state.isRendering, isAnalyzing: state.isAnalyzing, isExporting: state.isExporting, referenceBusy: state.referenceBusy, meterBusy: state.meterBusy, activeLoads: state.activeLoads, disabled: document.querySelector('#btnRenderMix').disabled })));
        throw e;
      }
      await page.evaluate(() => { state.mixedBuffer = null; document.getElementById('btnRenderMix').click(); });
      await page.waitForFunction(() => !!state.mixedBuffer && !document.querySelector('#btnDownloadMix').disabled, null, { timeout: 180000 });
      results[on ? 'on' : 'off'] = await page.evaluate(({ SEC }) => {
        const step = state.chain.find((s) => s.name === 'noiseReduction');
        const b = state.mixedBuffer, L = b.getChannelData(0), SR = b.sampleRate; // the app may decode at another rate
        const lvl = (a, z) => { let e = 0; for (let i = Math.floor(a * SR); i < Math.floor(z * SR); i++) e += L[i] * L[i]; return 10 * Math.log10(e / ((z - a) * SR) + 1e-30); };
        let sung = 0, pause = 0, k = 0;
        // The last 0.5 s of each pause, after any reverb has died away.
        for (let p = 0; p + 3 <= SEC; p += 3) { sung += lvl(p + 0.3, p + 1.5); pause += lvl(p + 2.4, p + 2.9); k++; }
        return { inChain: !!step, result: step ? step.result : null, sungDb: sung / k, pauseDb: pause / k, chain: state.chain.map((s) => s.name).join(',') };
      }, { SR, SEC });
      // The same measurement on the vocal after the sample-processing steps
      // alone (before the compressors and the rest of the graph).
      results[(on ? 'on' : 'off') + 'Prep'] = await page.evaluate(async ({ SEC }) => {
        let SR;
        const src = state.vocalBuffer; SR = src.sampleRate; // the app may decode at another rate
        const L0 = src.getChannelData(0), R0 = src.numberOfChannels > 1 ? src.getChannelData(1) : L0;
        const chain = state.chain.map((s) => ({ name: s.name, params: Object.assign({}, s.params) }));
        const out = await applyPreProcessingSteps(L0, R0, SR, chain, null);
        const L = out.left;
        const lvl = (a, z) => { let e = 0; for (let i = Math.floor(a * SR); i < Math.floor(z * SR); i++) e += L[i] * L[i]; return 10 * Math.log10(e / ((z - a) * SR) + 1e-30); };
        let sung = 0, pause = 0, k = 0;
        for (let p = 0; p + 3 <= SEC; p += 3) { sung += lvl(p + 0.3, p + 1.5); pause += lvl(p + 2.4, p + 2.9); k++; }
        let srcSung = 0, srcPause = 0;
        for (let p = 0; p + 3 <= SEC; p += 3) {
          const l = (a, z) => { let e = 0; for (let i = Math.floor(a * SR); i < Math.floor(z * SR); i++) e += L0[i] * L0[i]; return 10 * Math.log10(e / ((z - a) * SR) + 1e-30); };
          srcSung += l(p + 0.3, p + 1.5); srcPause += l(p + 2.4, p + 2.9);
        }
        return { sungDb: sung / k, pauseDb: pause / k, sourceSungDb: srcSung / k, sourcePauseDb: srcPause / k };
      }, { SR, SEC });
    }
    console.log(JSON.stringify(results));
    assert.equal(results.off.inChain, false);
    assert.equal(results.on.inChain, true);
    assert.equal(results.on.result && results.on.result.applied, true, `noise reduction did not act: ${JSON.stringify(results.on.result)}`);
    const offGap = results.off.sungDb - results.off.pauseDb, onGap = results.on.sungDb - results.on.pauseDb;
    assert.ok(onGap > offGap + 5, `pauses against the singing: off ${offGap.toFixed(1)} dB, on ${onGap.toFixed(1)} dB`);
    assert.deepEqual(errors, []);
    console.log(`noise reduction browser PASS (${process.env.VM_BROWSER || 'chromium'}): pauses ${offGap.toFixed(1)} dB below the singing with it off, ${onGap.toFixed(1)} dB with it on`);
  } finally {
    await browser.close();
  }
})().catch((e) => { console.error(e); process.exit(1); });
