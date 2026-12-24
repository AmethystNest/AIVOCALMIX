// D502: the Mix tells a dry take from one that already has reverb by how its
// phrase ends die away (analysis.tailRt60Sec), and adds its own reverb only
// to the dry one; the dynamic range is only the fallback when no phrase end
// could be measured.
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const ctx = {
  console: { log() {}, warn: console.warn, error: console.error }, Math, performance, setTimeout, structuredClone,
  WebAssembly: undefined, yieldToBrowser: async () => {}, yieldToBrowserIfDue: async () => {},
};
vm.createContext(ctx);
vm.runInContext(['src/analysis/spectrum-core.js', 'src/analysis/vocal-analysis.js', 'src/decision/mix-decision.js'].map(read).join('\n') +
  '\nthis.api = { analyze, getMixRulesForPreset, decideChain, vmMeasurePhraseTailRt60 };', ctx);
const api = ctx.api;

const sr = 44100;
// Phrases of 1.3 s with 0.7 s pauses, an 80 ms release, optional reverb
// (six feedback combs with the given decay) and noise.
function take(rt, noise, sec = 12, fade = false) {
  const n = sr * sec, x = new Float32Array(n);
  let ph = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr, p = t % 2;
    // fade: the singer fades the note out by 24 dB over 0.3 s, then stops.
    const env = p < 1.3
      ? (fade ? Math.min(1, p / 0.04) * (p > 1.0 ? Math.pow(10, -24 * (p - 1.0) / 0.3 / 20) : 1)
        : Math.min(1, p / 0.04, Math.max(0, (1.3 - p) / 0.08)))
      : 0;
    ph += 2 * Math.PI * 220 / sr;
    let v = 0; for (let h = 1; h <= 8; h++) v += Math.sin(h * ph) / h;
    x[i] = 0.3 * env * v;
  }
  if (rt > 0) {
    const y = Float32Array.from(x);
    for (const D of [1557, 1617, 1491, 1422, 1277, 1356]) {
      const g = Math.pow(10, -3 * D / (sr * rt)), c = new Float32Array(n);
      for (let i = 0; i < n; i++) c[i] = x[i] + (i >= D ? g * c[i - D] : 0);
      for (let i = 0; i < n; i++) y[i] += 0.25 * (c[i] - x[i]);
    }
    x.set(y);
  }
  let s = 9;
  for (let i = 0; i < n; i++) { s = (s * 1664525 + 1013904223) >>> 0; x[i] += noise * (s / 4294967296 - 0.5); }
  return x;
}

(async () => {
  const rows = [];
  for (const [rt, noise] of [[0, 0.0005], [0, 0.01], [0.3, 0.0005], [0.5, 0.0005], [0.8, 0.003], [1.5, 0.0005]]) {
    const a = await api.analyze(take(rt, noise), sr);
    rows.push({ rt, noise, tail: a.tailRt60Sec, ends: a.tailEnds, dr: a.dynamicRangeDb });
  }
  {
    const a = await api.analyze(take(0, 0.0005, 12, true), sr);
    rows.push({ rt: 0, noise: 0.0005, fade: true, tail: a.tailRt60Sec, ends: a.tailEnds });
    assert.ok(a.tailRt60Sec < 0.15, `dry take with faded note ends reads dry (${a.tailRt60Sec})`);
  }
  const at = (rt, noise) => rows.find((r) => r.rt === rt && r.noise === noise && !r.fade);
  assert.ok(at(0, 0.0005).tail < 0.1, 'dry take reads dry');
  assert.ok(at(0, 0.01).tail < 0.1, 'dry noisy take reads dry');
  assert.ok(at(0.3, 0.0005).tail > 0.15 && at(0.3, 0.0005).tail < 0.45, 'short reverb measured');
  assert.ok(at(0.8, 0.003).tail > 0.5, 'longer reverb measured');
  // So wet that the pauses never clear: either read as wet or not measured
  // (then the dynamic range decides, as before).
  assert.ok(at(1.5, 0.0005).tail == null || at(1.5, 0.0005).tail >= 1, 'very wet take not read as dry');
  assert.ok(at(0.3, 0.0005).tail < at(0.5, 0.0005).tail && at(0.5, 0.0005).tail < at(0.8, 0.003).tail, 'longer reverb, longer decay');

  // Too few pauses: no measurement, the dynamic range decides as before.
  const flat = new Float32Array(sr * 6).map((_, i) => 0.2 * Math.sin(2 * Math.PI * 220 * i / sr));
  assert.equal(api.vmMeasurePhraseTailRt60(flat, sr, -17, -80).rt60Sec, null);

  // Decision: same analysis, only the tail differs.
  const rules = api.getMixRulesForPreset('natural', 'natural', false, false, false, false, false, false, false, true, false, false, false);
  const base = await api.analyze(take(0, 0.0005), sr);
  const rel = { levelDiffDb: 0, activeLevelDiffDb: 0, maskingRatio2_5k: 0, vocalPresenceRatio1_3k: 0.3, maskingSnrDb1_4k: 30,
    spectralOverlap1_4k: 0, maskingOccupancy: 0, activeVocalFrameRatio: 0.6, floatingScore: 0.2, buriedScore: 0.2, placement: 'balanced' };
  const hasSpace = (analysis) => api.decideChain(analysis, JSON.parse(JSON.stringify(rel)), JSON.parse(JSON.stringify(rules)))
    .some((st) => st.name === 'reverb' || st.name === 'shortDelay');
  const dry = { ...base, dynamicRangeDb: 30, tailRt60Sec: 0.05 };
  const wet = { ...base, dynamicRangeDb: 2, tailRt60Sec: 0.9 };
  assert.equal(hasSpace(dry), true, 'dry take gets space even with a wide dynamic range');
  assert.equal(hasSpace(wet), false, 'take with its own reverb gets none even with a narrow dynamic range');
  assert.equal(hasSpace({ ...base, dynamicRangeDb: 2, tailRt60Sec: null }), true, 'fallback: narrow dynamic range');
  assert.equal(hasSpace({ ...base, dynamicRangeDb: 30, tailRt60Sec: null }), false, 'fallback: wide dynamic range');
  console.log('Reverb dryness PASS', JSON.stringify(rows.map((r) => ({ rt: r.rt, noise: r.noise, fade: !!r.fade, tail: r.tail == null ? null : +r.tail.toFixed(3), ends: r.ends }))));
})().catch((e) => { console.error(e); process.exit(1); });
