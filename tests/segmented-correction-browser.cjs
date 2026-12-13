// Export with a reference correction (補正を適用), segmented, through the
// real app in a browser. The same project is exported once the usual way and
// once with the segmented build forced on (VM_FORCE_SEGMENTED_EXPORT), and
// the two downloads must be byte-identical: normal, YouTube and Premaster,
// with the band EQ correction (v1, browser biquads, run-up 4 s) and the new
// method (v2, JS FIR). Also checks that with a run-up too short for the band
// EQ, the join check stops the segmented export and the usual export runs
// instead (no file written from mismatched samples).
const fs = require('fs');
const crypto = require('crypto');
const { chromium, webkit } = require('playwright');
const { syntheticInputs, syntheticHarmony, wav16 } = require('./baseline-metrics.cjs');
const baseUrl = process.env.VM_SMOKE_BASE_URL || 'http://127.0.0.1:8765/';

// Reference: brighter, wider and quieter than the mix.
function referenceWav(rate) {
  const { inst } = syntheticInputs(rate, 12, { instGain: 0.8 });
  const frames = (inst.length - 44) / 4, L = new Float32Array(frames), R = new Float32Array(frames);
  let prevL = 0, prevR = 0;
  for (let i = 0; i < frames; i++) {
    const l = inst.readInt16LE(44 + i * 4) / 32768, r = inst.readInt16LE(46 + i * 4) / 32768;
    L[i] = 0.7 * (l + 0.6 * (l - prevL)); R[i] = 0.7 * (r + 0.6 * (r - prevR)) * 0.9 - 0.1 * L[i];
    prevL = l; prevR = r;
  }
  return wav16([L, R], rate);
}

async function runProject(browser, label, rate, seconds, withHarmony, useV2, exportsToRun) {
  const context = await browser.newContext({ acceptDownloads: true, serviceWorkers: 'block' });
  await context.addInitScript(() => {
    let seed = 438;
    Math.random = () => {
      seed |= 0; seed = seed + 0x6D2B79F5 | 0;
      let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
    crypto.getRandomValues = (array) => {
      const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
      for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 73 + 41) & 255;
      return array;
    };
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', (d) => d.accept());
  const results = [];
  try {
    await page.goto(baseUrl);
    await page.waitForFunction(async () => {
      document.querySelector('.tab-btn[data-screen="upload"]')?.click();
      await new Promise((r) => setTimeout(r, 100));
      return document.body.dataset.screen === 'upload';
    }, null, { timeout: 30000, polling: 250 });
    const inputs = syntheticInputs(rate, seconds, { vocalGain: 1.6, instGain: 1.4 });
    await page.locator('#fileVocal').setInputFiles({ name: 'vocal.wav', mimeType: 'audio/wav', buffer: inputs.vocal });
    await page.locator('#fileInst').setInputFiles({ name: 'inst.wav', mimeType: 'audio/wav', buffer: inputs.inst });
    if (withHarmony) {
      await page.locator('#fileHarmony').setInputFiles({ name: 'harmony.wav', mimeType: 'audio/wav', buffer: syntheticHarmony(rate, seconds) });
      await page.waitForFunction(() => !!state.harmonyBuffer, null, { timeout: 60000 });
    }
    await page.waitForFunction(() => !document.querySelector('#btnAnalyze').disabled, null, { timeout: 60000 });
    await page.locator('#btnAnalyze').click();
    await page.waitForFunction(() => document.body.dataset.screen === 'analysis' && !state.isAnalyzing, null, { timeout: 180000 });
    await page.evaluate(() => {
      state.chain = state.chain || [];
      if (!state.chain.some((s) => s.name === 'ducking')) state.chain.push({ name: 'ducking', params: { amount: 0.4 } });
      if (!state.chain.some((s) => s.name === 'sectionBalance')) state.chain.push({ name: 'sectionBalance', params: { windowSec: 3 } });
    });
    await page.locator('.tab-btn[data-screen="mix"]').click();
    await page.locator('#btnRenderMix').click();
    await page.waitForFunction(() => !document.querySelector('#btnDownloadMix').disabled && !state.isRendering, null, { timeout: 180000 });

    await page.locator('.tab-btn[data-screen="preview"]').click();
    await page.evaluate(() => document.querySelectorAll('details').forEach((d) => { if (d.querySelector('#fileReference')) d.open = true; }));
    await page.locator('#fileReference').setInputFiles({ name: 'reference.wav', mimeType: 'audio/wav', buffer: referenceWav(rate) });
    await page.waitForFunction(() => !!state.referenceBuffer, null, { timeout: 60000 });
    if (useV2) await page.locator('#refMatchV2').check();
    await page.locator('#btnAnalyzeReference').click();
    await page.waitForFunction(() => !!state.referenceMatch && !state.referenceBusy, null, { timeout: 120000 });
    await page.locator('#btnApplyReference').click();
    await page.waitForFunction(() => !!state.referenceMatchedBuffer && !state.referenceBusy, null, { timeout: 120000 });
    const setup = await page.evaluate(() => {
      const c = getActiveReferenceCorrection();
      return {
        sr: state.vocalBuffer.sampleRate,
        correction: c ? `v${c.version}` : null,
        bands: c && c.version === 1 ? c.diffs.length : null,
        harmony: !!(state.harmonyOnlyFxBuffer || state.harmonyOnlyBuffer),
        seconds: +(getLatestSongBuffer().length / getLatestSongBuffer().sampleRate).toFixed(2),
      };
    });
    if (setup.correction !== (useV2 ? 'v2' : 'v1')) throw new Error(`${label}: correction not active (${JSON.stringify(setup)})`);
    await page.locator('.tab-btn[data-screen="export"]').click();

    const download = async (button, forced) => {
      await page.evaluate((f) => { globalThis.VM_FORCE_SEGMENTED_EXPORT = f; }, forced);
      const started = Date.now();
      // D495: the Retsu premaster card is hidden for now; the export path is still tested.
      if (button === '#btnExportMaster') await page.evaluate(() => { document.querySelector('.export-card-retsu').hidden = false; });
      const d = page.waitForEvent('download', { timeout: 300000 });
      await page.locator(button).click();
      const file = await d;
      const buf = fs.readFileSync(await file.path());
      await page.waitForFunction(() => !document.querySelector('#exportStatus').classList.contains('busy'), null, { timeout: 60000 });
      const status = await page.locator('#exportStatus').textContent();
      return { name: file.suggestedFilename(), sha: crypto.createHash('sha256').update(buf).digest('hex'), bytes: buf.length, ms: Date.now() - started, status };
    };

    for (const { kind, targetSr, bitDepth, forced, expectSegmented } of exportsToRun) {
      await page.locator('#exportSampleRate').selectOption(targetSr);
      await page.locator('#exportBitDepth').selectOption(bitDepth);
      let button = '#btnExportMaster';
      if (kind !== 'premaster') {
        button = '#btnExport';
        await page.locator('#exportFinishMode').selectOption(kind === 'youtube' ? 'youtube' : 'normal');
      }
      const whole = await download(button, false);
      const seg = await download(button, forced);
      const tag = `${label} ${kind} ${targetSr}Hz ${bitDepth}bit${expectSegmented ? '' : ' (run-up too short)'}`;
      if (whole.status.includes('分割処理')) throw new Error(`${tag}: the usual export ran segmented`);
      if (expectSegmented && !seg.status.includes('分割処理')) throw new Error(`${tag}: the segmented export did not run (${seg.status})`);
      if (!expectSegmented && seg.status.includes('分割処理')) throw new Error(`${tag}: a segmented export with a failed join check was saved (${seg.status})`);
      if (whole.name !== seg.name || whole.bytes !== seg.bytes || whole.sha !== seg.sha) {
        throw new Error(`${tag}: WAV differs (${whole.name} ${whole.bytes} ${whole.sha} vs ${seg.name} ${seg.bytes} ${seg.sha})`);
      }
      results.push({ tag, wholeMs: whole.ms, segmentedMs: seg.ms });
    }
    if (errors.length) throw new Error('page errors: ' + errors.join(' | '));
    return { label, setup, results };
  } finally {
    await context.close();
  }
}

(async () => {
  const name = process.env.VM_BROWSER || 'chromium';
  const browser = await ({ chromium, webkit }[name]).launch();
  const all = (forced) => [
    { kind: 'final', targetSr: '48000', bitDepth: '24', forced, expectSegmented: true },
    { kind: 'youtube', targetSr: '44100', bitDepth: '16', forced, expectSegmented: true },
    { kind: 'premaster', targetSr: '48000', bitDepth: '16', forced, expectSegmented: true },
  ];
  try {
    const runs = [
      await runProject(browser, 'vocal+harmony+inst v1 (44.1k files)', 44100, 20, true, false, [
        ...all(true),
        { kind: 'youtube', targetSr: '48000', bitDepth: '24', forced: { correctionPrerollSec: [0.05] }, expectSegmented: false },
      ]),
      await runProject(browser, 'vocal+inst v2 (48k files)', 48000, 14, false, true, [
        ...all(true),
        { kind: 'final', targetSr: '44100', bitDepth: '16', forced: true, expectSegmented: true },
      ]),
    ];
    let whole = 0, seg = 0, count = 0;
    for (const r of runs) {
      console.log(JSON.stringify(r.setup));
      for (const x of r.results) {
        console.log(`  ${x.tag}: identical, ${x.wholeMs} ms usual, ${x.segmentedMs} ms segmented`);
        whole += x.wholeMs; seg += x.segmentedMs; count++;
      }
    }
    console.log(`Segmented export with reference correction PASS (${name}): ${count} exports byte-identical; segmented took ${(seg / whole).toFixed(2)}x the time of the usual export`);
  } finally {
    await browser.close();
  }
})().catch((e) => { console.error(e); process.exit(1); });
