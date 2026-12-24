// D496: the Home start panel loads stems through the Upload path and starts
// Analyze. Saves phone-width screenshots of Home (empty and loaded) to
// test-output/ so the look can be checked from the CI run's artifact.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
let playwright;
try { playwright = require('playwright'); }
catch (_) { playwright = require(path.join(process.env.APPDATA || '', 'npm', 'node_modules', 'playwright')); }

function wav(freq) {
  const frames = 44100 * 2;
  const out = Buffer.alloc(44 + frames * 2);
  out.write('RIFF', 0); out.writeUInt32LE(out.length - 8, 4);
  out.write('WAVEfmt ', 8); out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20); out.writeUInt16LE(1, 22);
  out.writeUInt32LE(44100, 24); out.writeUInt32LE(88200, 28);
  out.writeUInt16LE(2, 32); out.writeUInt16LE(16, 34);
  out.write('data', 36); out.writeUInt32LE(frames * 2, 40);
  for (let i = 0; i < frames; i++) out.writeInt16LE(Math.round(8000 * Math.sin(i * freq * Math.PI * 2 / 44100)), 44 + i * 2);
  return out;
}

(async () => {
  const name = process.env.VM_BROWSER || 'chromium';
  const outDir = path.join(__dirname, '..', 'test-output');
  fs.mkdirSync(outDir, { recursive: true });
  const browser = await playwright[name].launch({ headless: true });
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, reducedMotion: 'reduce' });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  try {
    await page.goto(process.env.VM_SMOKE_BASE_URL || 'http://127.0.0.1:8765/');
    await page.evaluate(() => document.fonts && document.fonts.ready);
    assert.equal(await page.evaluate(() => document.body.dataset.screen || 'home'), 'home');
    assert.equal(await page.locator('#homeStart .home-slot').count(), 3);
    assert.equal(await page.locator('#btnHomeAnalyze').isDisabled(), true, 'Home Analyze enabled with no stems');
    assert.equal(await page.locator('#homeStart').isVisible(), true);
    assert.equal(await page.locator('.home-title').textContent(), '音源を入れてください');
    // The title breaks only between its phrases, never inside one.
    for (const part of await page.locator('.home-title > span').all()) {
      const lines = await part.evaluate(el => el.getClientRects().length);
      assert.equal(lines, 1, 'Home title phrase split across lines');
    }
    assert.ok(Number(await page.locator('#btnHomeAnalyze').evaluate(el => getComputedStyle(el).opacity)) < 0.6, 'disabled Home Analyze looks enabled');
    for (const slot of await page.locator('#homeStart .home-slot-input').all()) {
      assert.equal(await slot.getAttribute('accept'), null, 'Home picker restricts the iOS file types');
    }
    await page.waitForTimeout(800);
    await page.screenshot({ path: path.join(outDir, `home-start-${name}-empty.png`) });

    await page.locator('.home-slot[data-target="fileVocal"] .home-slot-input').setInputFiles({ name: 'vocal.wav', mimeType: 'audio/wav', buffer: wav(440) });
    await page.waitForFunction(() => !!state.vocalBuffer);
    await page.waitForFunction(() => document.querySelector('.home-slot[data-target="fileVocal"]').classList.contains('loaded'));
    assert.equal(await page.locator('#btnHomeAnalyze').isDisabled(), true, 'Home Analyze enabled with only the vocal');
    assert.match(await page.locator('.home-slot[data-target="fileVocal"] .home-slot-sub').textContent(), /vocal\.wav/);
    assert.equal(await page.locator('#dropVocal').evaluate(el => el.classList.contains('loaded')), true, 'Upload card not updated');

    // A file the app can't read shows its message on the Home slot too.
    await page.locator('.home-slot[data-target="fileHarmony"] .home-slot-input').setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('x') });
    await page.waitForFunction(() => document.querySelector('.home-slot[data-target="fileHarmony"] .home-slot-sub').textContent.includes('非対応'));
    assert.equal(await page.evaluate(() => state.harmonyBuffer), null);

    await page.locator('.home-slot[data-target="fileInst"] .home-slot-input').setInputFiles({ name: 'inst.wav', mimeType: 'audio/wav', buffer: wav(220) });
    await page.waitForFunction(() => !!state.instBuffer && !document.querySelector('#btnHomeAnalyze').disabled);
    assert.equal(Number(await page.locator('#btnHomeAnalyze').evaluate(el => getComputedStyle(el).opacity)), 1, 'enabled Home Analyze looks dimmed');
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(outDir, `home-start-${name}-loaded.png`) });

    await page.locator('#btnHomeAnalyze').click();
    await page.waitForFunction(() => document.body.dataset.screen === 'analysis' && !state.isAnalyzing, null, { timeout: 120000 });
    assert.ok(await page.evaluate(() => !!state.vocalAnalysis), 'Analyze did not run from Home');
    assert.deepEqual(errors, []);
    console.log('home start panel browser check PASS (screenshots in test-output/)');
  } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
