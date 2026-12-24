// D504: screens sit under three steps (音源 / 仕上げ / 書き出し); a screen's
// sub-tab is visible only while its step is open. openScreen clicks the step,
// then the screen's sub-tab when the step has more than one screen.
const VM_TEST_STEP_OF = { home: 'source', upload: 'source', analysis: 'source', mix: 'finish', preview: 'finish', fx: 'finish', export: 'export' };
async function openScreen(page, name) {
  await page.locator(`.step-btn[data-step="${VM_TEST_STEP_OF[name]}"]`).click();
  const tab = page.locator(`.tab-btn[data-screen="${name}"]`);
  if (await tab.isVisible()) await tab.click();
  await page.waitForFunction((n) => document.body.dataset.screen === n, name, { timeout: 30000 });
}
module.exports = { openScreen, VM_TEST_STEP_OF };
