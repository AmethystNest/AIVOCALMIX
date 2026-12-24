// D508: Harmony de-esser. The decision adds a de-esser to the Harmony chain
// (threshold from the Harmony's own level; standard / strong / off), and the
// precision de-esser with those settings lowers sibilant bursts in a
// synthetic Harmony while leaving the vowels within 0.5 dB.
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const spectrum = read('src/analysis/spectrum-core.js');
const dbfsSrc = spectrum.match(/function dbfs\(linear\)[^\n]*\n/)[0];
const files = ['src/dsp/sample-dsp.js', 'src/dsp/cooperative-dsp.js', 'src/render/vocal-render.js', 'src/dsp/plosive.js', 'src/dsp/inplace-preprocess.js', 'src/decision/mix-decision.js', 'src/harmony/harmony-analysis.js'].map(read).join('\n');
const ctx = {
  console: { log() {}, warn() {}, error: console.error }, WebAssembly, atob, performance, setTimeout, Math,
  yieldToBrowser: async () => {}, yieldToBrowserIfDue: async () => {},
};
vm.createContext(ctx);
vm.runInContext(`${dbfsSrc}\n${files}\nthis.api = { vmPrecisionDeEsserInPlace, decideHarmonyChain, getHarmonyRulesForPreset };`, ctx);
const A = ctx.api;

function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
function hp(x, sr, f) { const c = Math.exp(-2 * Math.PI * f / sr); const y = new Float64Array(x.length); let px = 0, py = 0; for (let i = 0; i < x.length; i++) { py = c * (py + x[i] - px); px = x[i]; y[i] = py; } return y; }

(async () => {
  // Decision.
  const rules = (mode) => Object.assign({}, A.getHarmonyRulesForPreset('natural'), { deEss: { mode } });
  const names = (mode) => A.decideHarmonyChain(-22, -26, 1, 1, rules(mode), null);
  const std = names('standard').find((s) => s.name === 'deEsser');
  const strong = names('strong').find((s) => s.name === 'deEsser');
  assert.equal(std.params.thresholdDb, -29);
  assert.equal(std.params.ratio, 6);
  assert.equal(strong.params.thresholdDb, -34);
  assert.equal(strong.params.maxReductionDb, 14);
  assert.ok(!names('off').some((s) => s.name === 'deEsser'));
  const order = names('standard').map((s) => s.name);
  assert.ok(order.indexOf('deEsser') < order.indexOf('compressor') && order.indexOf('deEsser') < order.indexOf('reverb'));

  // DSP: vowels (220 Hz harmonics) with sibilant bursts (high-passed noise).
  const sr = 48000, n = sr * 6, x = new Float32Array(n), r = rng(9);
  const sib = [];
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    let v = 0;
    for (let h = 1; h <= 12; h++) v += Math.sin(2 * Math.PI * 220 * h * t) / h;
    x[i] = 0.05 * v;
  }
  const noise = hp(Float64Array.from({ length: n }, () => r() * 2 - 1), sr, 5000);
  for (let b = 0; b < 6; b++) { const a = Math.round((b + 0.5) * sr), e = a + Math.round(0.08 * sr); sib.push([a, e]); for (let i = a; i < e; i++) x[i] += 0.12 * noise[i]; }
  const before = new Float32Array(x);
  await A.vmPrecisionDeEsserInPlace(x, x, sr, std.params);
  const db = (y, a, e) => { const h = hp(y.subarray(a, e), sr, 5000); let s = 0; for (const v of h) s += v * v; return 10 * Math.log10(s); };
  const cut = sib.map(([a, e]) => db(x, a + 400, e) - db(before, a + 400, e));
  const vowel = (() => { let s0 = 0, s1 = 0; for (let i = Math.round(0.1 * sr); i < Math.round(0.4 * sr); i++) { s0 += before[i] ** 2; s1 += x[i] ** 2; } return 10 * Math.log10(s1 / s0); })();
  assert.ok(cut.every((c) => c < -4), 'sibilants lowered: ' + cut.map((c) => c.toFixed(1)).join(','));
  assert.ok(Math.abs(vowel) < 0.5, 'vowels kept: ' + vowel.toFixed(2));
  console.log(`harmony de-esser: sibilant bursts ${cut.map((c) => c.toFixed(1)).join(' / ')} dB, vowels ${vowel.toFixed(2)} dB`);
  console.log('harmony de-esser PASS');
})().catch((e) => { console.error(e); process.exit(1); });
