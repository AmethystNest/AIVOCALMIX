// Segmented YouTube and premaster export through the real app in a browser:
// the same project is exported once the usual way and once with the
// segmented build forced on (VM_FORCE_SEGMENTED_EXPORT, default segment and
// run-up settings), and the two downloads must be byte-identical. Uses the
// browser's own compressor and filter renders, so this is the check that the
// run-up before each segment really gives identical samples. Covers 44.1 kHz
// and 48 kHz projects, export at 44.1/48 kHz, 16/24-bit, a harmony stem, an
// instrumental shorter than the vocal, ducking, section balance and the
// "push" treatment. Prints how much longer the segmented export took.
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { chromium, webkit } = require('playwright');
const { syntheticInputs, syntheticHarmony, wav16 } = require('./baseline-metrics.cjs');
const baseUrl = process.env.VM_SMOKE_BASE_URL || 'http://127.0.0.1:8765/';

function readWavFloat(buf) {
  // 16-bit PCM written by wav16 only.
  const n = buf.readUInt16LE(22), rate = buf.readUInt32LE(24);
  const frames = (buf.length - 44) / (2 * n);
  const ch = Array.from({ length: n }, () => new Float32Array(frames));
  for (let i = 0; i < frames; i++) for (let c = 0; c < n; c++) ch[c][i] = buf.readInt16LE(44 + (i * n + c) * 2) / 32767;
  return { ch, rate };
}

function project(rate, seconds, instSeconds, withHarmony) {
  const full = syntheticInputs(rate, seconds, { vocalGain: 1.6, instGain: 1.4 });
  const inst = readWavFloat(syntheticInputs(rate, instSeconds, { instGain: 1.4 }).inst);
  return {
    vocal: full.vocal,
    inst: wav16(inst.ch, rate),
    harmony: withHarmony ? syntheticHarmony(rate, seconds) : null,
  };
}

async function runProject(browser, label, inputs, treatment) {
  const context = await browser.newContext({ acceptDownloads: true, serviceWorkers: 'block' });
  await context.addInitScript(() => {
    let seed = 438;
    Math.random = () => {
      seed |= 0; seed = seed + 0x6D2B79F5 | 0;
      let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
    // The same dither seed for every WAV, so two exports can be compared.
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
    await page.locator('#fileVocal').setInputFiles({ name: 'vocal.wav', mimeType: 'audio/wav', buffer: inputs.vocal });
    await page.locator('#fileInst').setInputFiles({ name: 'inst.wav', mimeType: 'audio/wav', buffer: inputs.inst });
    if (inputs.harmony) {
      await page.locator('#fileHarmony').setInputFiles({ name: 'harmony.wav', mimeType: 'audio/wav', buffer: inputs.harmony });
      await page.waitForFunction(() => !!state.harmonyBuffer, null, { timeout: 60000 });
    }
    await page.waitForFunction(() => !document.querySelector('#btnAnalyze').disabled, null, { timeout: 60000 });
    await page.locator('#btnAnalyze').click();
    await page.waitForFunction(() => document.body.dataset.screen === 'analysis' && !state.isAnalyzing, null, { timeout: 180000 });
    await page.locator('.tab-btn[data-screen="mix"]').click();
    await page.locator('#btnRenderMix').click();
    await page.waitForFunction(() => !document.querySelector('#btnDownloadMix').disabled && !state.isRendering, null, { timeout: 180000 });

    // Make sure every step of the song build runs. The exports rebuild the
    // song from these, so both exports see the same settings.
    const setup = await page.evaluate((treatmentValue) => {
      state.chain = state.chain || [];
      if (!state.chain.some((s) => s.name === 'ducking')) state.chain.push({ name: 'ducking', params: { amount: 0.4 } });
      if (!state.chain.some((s) => s.name === 'sectionBalance')) state.chain.push({ name: 'sectionBalance', params: { windowSec: 3 } });
      document.getElementById('instTreatment').value = treatmentValue;
      return {
        sr: state.vocalBuffer.sampleRate,
        harmony: !!(state.harmonyOnlyFxBuffer || state.harmonyOnlyBuffer),
        vocalSeconds: +(getBestVocalSide().length / getBestVocalSide().sampleRate).toFixed(2),
        instSeconds: +(state.instBuffer.length / state.instBuffer.sampleRate).toFixed(2),
      };
    }, treatment);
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

    for (const targetSr of ['44100', '48000']) {
      for (const bitDepth of ['16', '24']) {
        await page.locator('#exportSampleRate').selectOption(targetSr);
        await page.locator('#exportBitDepth').selectOption(bitDepth);
        for (const [kind, button] of [['youtube', '#btnExport'], ['premaster', '#btnExportMaster']]) {
          if (kind === 'youtube') await page.locator('#exportFinishMode').selectOption('youtube');
          const whole = await download(button, false);
          const seg = await download(button, true);
          const tag = `${label} ${kind} ${targetSr}Hz ${bitDepth}bit`;
          if (!seg.status.includes('分割処理')) throw new Error(`${tag}: the segmented export did not run (${seg.status})`);
          if (whole.status.includes('分割処理')) throw new Error(`${tag}: the usual export ran segmented`);
          if (whole.name !== seg.name || whole.bytes !== seg.bytes || whole.sha !== seg.sha) {
            throw new Error(`${tag}: segmented WAV differs (${whole.name} ${whole.bytes} ${whole.sha} vs ${seg.name} ${seg.bytes} ${seg.sha})`);
          }
          results.push({ tag, wholeMs: whole.ms, segmentedMs: seg.ms });
        }
      }
    }
    if (errors.length) throw new Error('page errors: ' + errors.join(' | '));
    return { setup, results };
  } finally {
    await context.close();
  }
}

(async () => {
  const name = process.env.VM_BROWSER || 'chromium';
  const browser = await ({ chromium, webkit }[name]).launch();
  try {
    const runs = [
      await runProject(browser, '44.1k vocal+harmony+inst', project(44100, 20, 16, true), 'push'),
      await runProject(browser, '48k vocal+inst', project(48000, 14, 11, false), 'natural'),
    ];
    let whole = 0, seg = 0, count = 0;
    for (const r of runs) {
      console.log(JSON.stringify(r.setup));
      for (const x of r.results) {
        console.log(`  ${x.tag}: identical, ${x.wholeMs} ms usual, ${x.segmentedMs} ms segmented`);
        whole += x.wholeMs; seg += x.segmentedMs; count++;
      }
    }
    console.log(`Segmented export browser PASS (${name}): ${count} exports byte-identical; segmented took ${(seg / whole).toFixed(2)}x the time of the usual export`);
  } finally {
    await browser.close();
  }
})().catch((e) => { console.error(e); process.exit(1); });
