// The iPhone memory test page (memory-test.html): a short run finishes and
// reports, a run cut off by a page crash is reported from the saved record,
// and opening the page does not leave it as the app's offline copy.
const assert = require('node:assert/strict');
const { chromium, webkit } = require('playwright');
const baseUrl = process.env.VM_SMOKE_BASE_URL || 'http://127.0.0.1:8765/';
const MARKER = 'aivm-memory-test-page';

(async () => {
  const browser = await ({ chromium, webkit }[process.env.VM_BROWSER || 'chromium']).launch();
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();

  // 1. App first, so its service worker is installed and controls the site.
  await page.goto(baseUrl + 'index.html');
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload();
  await page.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 30000 });
  const offlineCopy = () => page.evaluate(async () => {
    const keys = (await caches.keys()).filter((k) => k.startsWith('aivocalmix-main-'));
    const out = [];
    for (const k of keys) {
      const r = await (await caches.open(k)).match('./index.html');
      out.push(r ? await r.text() : '');
    }
    return out;
  });
  const before = await offlineCopy();
  assert.ok(before.length >= 1 && before.every((t) => t.includes('id="btnExport"')), 'app offline copy present');

  // 2. Opening the test page: the worker stores it as index.html, the page puts the app back.
  await page.goto(baseUrl + 'memory-test.html?max=64');
  await page.waitForTimeout(4500);
  const after = await offlineCopy();
  assert.ok(after.every((t) => !t.includes(MARKER) && t.includes('id="btnExport"')),
    'offline copy is the app again after the test page loads');

  // 3. A short run completes and reports.
  await page.click('#start');
  await page.waitForFunction(() => document.getElementById('result').textContent.includes('最後まで'), null, { timeout: 60000 });
  const done = await page.textContent('#result');
  assert.match(done, /64MB 以上/);
  assert.match(await page.textContent('#now'), /64 MB/);
  const after2 = await offlineCopy();
  assert.ok(after2.every((t) => !t.includes(MARKER)), 'offline copy still the app after a run');

  // 4. A run cut off by a crash is reported after the reload.
  await page.evaluate(() => localStorage.setItem('aivm-memory-test-v1', JSON.stringify({
    status: 'running', okMB: 320, at: Date.now(), run: 2, standalone: false, ua: 'test'
  })));
  await page.reload();
  const crashed = await page.textContent('#result');
  assert.match(crashed, /320MBまで確保したところでページが落ちました/);
  assert.match(crashed, /約\d+\.\d分ぶん/);

  await browser.close();
  console.log('memory test page PASS');
})().catch((e) => { console.error(e); process.exit(1); });
