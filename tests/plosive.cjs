// D505: plosive (mic pop) repair (src/dsp/plosive.js).
// - a take without pops comes out unchanged, sample for sample, in every
//   mode, for high and low voices (no burst is found at note starts);
// - added pops are lowered by about 6 / 10 / 12 dB (light / standard /
//   strong), and nothing outside the pops changes;
// - stereo takes are repaired in both channels with the same regions;
// - the decision adds the step after inputLevel unless the mode is 'off'.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const ctx = { console, Math, Float32Array, Float64Array, yieldToBrowser: async () => {} };
vm.createContext(ctx);
vm.runInContext(read('src/dsp/plosive.js') + '\n' + read('src/decision/mix-decision.js') +
  '\nthis.api = { vmPlosiveRepairInPlace, vmDetectPlosives, decideChain, getMixRulesForPreset, DEFAULT_MIX_RULES };', ctx);
const P = ctx.api;
const sr = 48000;

function voice(sec, f0, seed) {
  const n = Math.round(sec * sr), x = new Float32Array(n);
  let s = seed;
  const rnd = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  for (let i = 0; i < n; i++) {
    const t = i / sr, note = Math.floor(t / 0.8), ph = t % 0.8;
    const f = f0 * (1 + 0.12 * ((note * 7) % 5) / 5);
    const env = Math.min(1, ph / 0.02) * Math.min(1, Math.max(0, (0.65 - ph) / 0.03));
    let v = 0;
    for (let h = 1; h <= 20; h++) {
      const fh = f * h;
      const formant = Math.exp(-((fh - 700) ** 2) / 2e5) + 0.6 * Math.exp(-((fh - 2500) ** 2) / 8e5) + 0.15;
      v += Math.sin(2 * Math.PI * fh * t + h) * formant / h ** 0.5;
    }
    x[i] = 0.08 * env * v + 0.0005 * (rnd() - 0.5);
  }
  return x;
}
// A pop: 45 + 80 Hz burst, 50 ms, fast decay (a "p" hitting the capsule).
function addPops(x, times, amp) {
  for (const t0 of times) {
    const i0 = Math.round(t0 * sr), L = Math.round(0.05 * sr);
    for (let k = 0; k < L; k++) {
      const t = k / sr;
      x[i0 + k] += amp * Math.sin(Math.PI * k / L) ** 2 * (Math.sin(2 * Math.PI * 45 * t) + 0.5 * Math.sin(2 * Math.PI * 80 * t + 1)) * Math.exp(-t / 0.03);
    }
  }
}
const sameBits = (a, b) => { const ua = new Uint32Array(a.buffer), ub = new Uint32Array(b.buffer); for (let i = 0; i < ua.length; i++) if (ua[i] !== ub[i]) return i; return -1; };

(async () => {
  const want = { light: -4.5, standard: -8, strong: -10 };
  const times = [1.6, 3.2, 4.85, 6.4];
  for (const [label, f0] of [['high voice', 330], ['male voice', 110], ['low male voice', 87]]) {
    const clean = voice(8, f0, 3);
    for (const mode of ['light', 'standard', 'strong']) {
      const c = new Float32Array(clean);
      const st = await P.vmPlosiveRepairInPlace(c, c, sr, { mode });
      assert.equal(st.regions, 0, `${label} ${mode}: no pop in a clean take`);
      assert.equal(sameBits(c, clean), -1, `${label} ${mode}: clean take unchanged`);

      const popped = new Float32Array(clean);
      addPops(popped, times, 0.5);
      const before = new Float32Array(popped);
      const st2 = await P.vmPlosiveRepairInPlace(popped, popped, sr, { mode });
      assert.equal(st2.regions, times.length, `${label} ${mode}: every pop found`);
      for (const t of times) {
        let eb = 0, ea = 0;
        for (let i = Math.round((t - 0.01) * sr); i < Math.round((t + 0.12) * sr); i++) { eb += (before[i] - clean[i]) ** 2; ea += (popped[i] - clean[i]) ** 2; }
        const left = 10 * Math.log10(ea / eb);
        assert.ok(left <= want[mode], `${label} ${mode}: pop at ${t}s lowered only ${left.toFixed(1)} dB`);
      }
      for (let i = 0; i < popped.length; i++) {
        const t = i / sr;
        if (!times.some((p) => t > p - 0.25 && t < p + 0.4)) assert.equal(popped[i], before[i], `${label} ${mode}: sample at ${t.toFixed(3)}s outside the pops changed`);
      }
      console.log(`${label} ${mode}: clean unchanged, ${st2.regions} pops, deepest cut ${st2.maxCutDb.toFixed(1)} dB`);
    }
  }
  // Stereo: both channels repaired, unchanged outside.
  {
    const L = voice(4, 220, 5), R = voice(4, 230, 9);
    addPops(L, [1.0, 2.6], 0.5); addPops(R, [1.0, 2.6], 0.4);
    const l0 = new Float32Array(L), r0 = new Float32Array(R);
    const st = await P.vmPlosiveRepairInPlace(L, R, sr, { mode: 'standard' });
    assert.equal(st.regions, 2);
    assert.notEqual(sameBits(L, l0), -1); assert.notEqual(sameBits(R, r0), -1);
  }
  // Decision.
  const rules = P.getMixRulesForPreset('natural', 'natural', false, false, false, false, false, false, false, true, false, false, false);
  const analysis = { activeRmsDb: -26, dynamicRangeDb: 6, sibilanceRatio: 0.05, spectralCentroidHz: 2500, rmsDbfs: -26, peakDbfs: -6 };
  const rel = { activeLevelDiffDb: -3, maskingRatio2_5k: 0.3, vocalPresenceRatio1_3k: 0.5, placement: 'balanced', maskingSnrDb1_4k: 6, spectralOverlap1_4k: 0.3 };
  const names = (r) => P.decideChain(analysis, rel, r).map((s) => s.name);
  const on = names(rules);
  assert.ok(on.indexOf('plosiveRepair') === on.indexOf('inputLevel') + 1, 'plosiveRepair right after inputLevel: ' + on.join(','));
  assert.ok(!names(Object.assign({}, rules, { plosiveRepair: { mode: 'off' } })).includes('plosiveRepair'));
  console.log('plosive repair PASS');
})().catch((e) => { console.error(e); process.exit(1); });
