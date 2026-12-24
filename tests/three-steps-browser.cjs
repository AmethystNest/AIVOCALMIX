// D504: the app's screens under three steps (音源 / 仕上げ / 書き出し).
// - the step bar opens each step; only the current step's sub-tabs show, and
//   the row hides for a step with one screen;
// - 音源 reads done after Analyze, 仕上げ after a Mix, and 書き出しへ進む
//   appears on the Mix screen once there is a Mix;
// - phone-width screenshots are printed into the log as base64 between
//   SHOT-<name>-START / SHOT-<name>-END lines (the run's artifacts cannot
//   always be downloaded) and saved to test-output/.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium, webkit } = require('playwright');
const { syntheticInputs } = require('./baseline-metrics.cjs');

(async () => {
  const name = process.env.VM_BROWSER || 'chromium';
  const outDir = path.join(__dirname, '..', 'test-output');
  fs.mkdirSync(outDir, { recursive: true });
  const browser = await ({ chromium, webkit })[name].launch({ headless: true });
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, reducedMotion: 'reduce' });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', (d) => d.accept());
  const shot = async (label) => {
    await page.waitForTimeout(500);
    const buf = await page.screenshot();
    fs.writeFileSync(path.join(outDir, `three-steps-${name}-${label}.png`), buf);
    if (name === 'chromium') console.log(`SHOT-${label}-START\n${buf.toString('base64')}\nSHOT-${label}-END`);
  };
  const visibleTabs = () => page.evaluate(() => [...document.querySelectorAll('.tab-btn')].filter((b) => b.offsetParent !== null).map((b) => b.dataset.screen));
  const stepState = () => page.evaluate(() => [...document.querySelectorAll('.step-btn')].map((b) => b.dataset.step + (b.classList.contains('active') ? '*' : '') + (b.classList.contains('done') ? '+' : '')));
  try {
    await page.goto(process.env.VM_SMOKE_BASE_URL || 'http://127.0.0.1:8765/');
    await page.evaluate(() => document.fonts && document.fonts.ready);
    assert.equal(await page.locator('.step-btn').count(), 3);
    assert.deepEqual(await stepState(), ['source*', 'finish', 'export']);
    assert.deepEqual(await visibleTabs(), ['home', 'upload', 'analysis']);
    await shot('home');

    const inputs = syntheticInputs(44100, 20, { vocalGain: 1.6, instGain: 1.4 });
    await page.locator('.home-slot[data-target="fileVocal"] .home-slot-input').setInputFiles({ name: 'vocal.wav', mimeType: 'audio/wav', buffer: inputs.vocal });
    await page.locator('.home-slot[data-target="fileInst"] .home-slot-input').setInputFiles({ name: 'inst.wav', mimeType: 'audio/wav', buffer: inputs.inst });
    await page.waitForFunction(() => !!state.instBuffer && !document.querySelector('#btnHomeAnalyze').disabled, null, { timeout: 60000 });
    await page.locator('#btnHomeAnalyze').click();
    await page.waitForFunction(() => document.body.dataset.screen === 'analysis' && !state.isAnalyzing, null, { timeout: 180000 });
    await shot('analysis');

    await page.locator('.step-btn[data-step="finish"]').click();
    await page.waitForFunction(() => document.body.dataset.screen === 'mix');
    assert.deepEqual(await stepState(), ['source+', 'finish*', 'export']);
    assert.deepEqual(await visibleTabs(), ['mix', 'preview', 'fx']);
    assert.equal(await page.locator('#btnToExportStep').isVisible(), false, '書き出しへ進む before a Mix');
    await shot('finish');

    await page.locator('#btnRenderMix').click();
    await page.waitForFunction(() => !!state.mixedBuffer && !state.isRendering, null, { timeout: 300000 });
    await page.locator('.step-btn[data-step="finish"]').click();
    await page.waitForFunction(() => document.body.dataset.screen === 'preview' || document.body.dataset.screen === 'mix');
    if (await page.evaluate(() => document.body.dataset.screen) !== 'mix') await page.locator('.tab-btn[data-screen="mix"]').click();
    assert.equal(await page.locator('#btnToExportStep').isVisible(), true, '書き出しへ進む after a Mix');
    await shot('finish-done');

    // The step remembers the screen last shown in it.
    await page.locator('.tab-btn[data-screen="preview"]').click();
    await page.locator('.step-btn[data-step="source"]').click();
    await page.waitForFunction(() => document.body.dataset.screen === 'analysis');
    await page.locator('.step-btn[data-step="finish"]').click();
    await page.waitForFunction(() => document.body.dataset.screen === 'preview');

    await page.locator('.step-btn[data-step="export"]').click();
    await page.waitForFunction(() => document.body.dataset.screen === 'export');
    assert.deepEqual(await stepState(), ['source+', 'finish+', 'export*']);
    assert.deepEqual(await visibleTabs(), [], 'a one-screen step shows no sub-tab row');
    await shot('export');
    assert.deepEqual(errors, []);
    console.log(`three steps browser check PASS (${name})`);
  } finally { await browser.close(); }
})().catch((e) => { console.error(e); process.exitCode = 1; });
