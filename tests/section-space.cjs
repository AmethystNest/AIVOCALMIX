// D507: section-aware space (src/dsp/section-space.js).
// - window targets follow the instrumental's energy (-1 sparse, +1 dense)
//   with the same percentiles as the section balance;
// - the wet multiplier moves toward 1 +/- amount with 1.5 s smoothing;
// - the tempo delay's repeats are louder in a dense window than in a sparse
//   one by about (1 + a) / (1 - a);
// - the decision attaches the section curve to the reverb and the tempo
//   delay only when the section setting is on and the estimate exists, and
//   leaves the shared default rules untouched.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const ctx = { console, Math, Float32Array, Float64Array, yieldToBrowser: async () => {} };
vm.createContext(ctx);
vm.runInContext([read('src/dsp/section-space.js'), read('src/dsp/tempo-delay.js'), read('src/decision/mix-decision.js')].join('\n') +
  '\nthis.api = { vmSectionWindowTargets, vmSectionWetReader, vmTempoDelayInPlace, decideChain, getMixRulesForPreset, DEFAULT_MIX_RULES };', ctx);
const A = ctx.api;
const sr = 48000;

(async () => {
  // Instrumental: 12 s quiet, 12 s loud, 12 s medium, 12 s loud, 12 s quiet.
  const levels = [0.02, 0.3, 0.1, 0.3, 0.02];
  const inst = new Float32Array(sr * 60);
  for (let i = 0; i < inst.length; i++) inst[i] = levels[Math.floor(i / (sr * 12))] * Math.sin(2 * Math.PI * 110 * i / sr);
  const targets = A.vmSectionWindowTargets(inst, sr, 6);
  assert.deepEqual(Array.from(targets), [-1, -1, 1, 1, 0, 0, 1, 1, -1, -1]);

  const reader = A.vmSectionWetReader({ windowSec: 6, targets, amount: 0.3 }, sr);
  const at = (sec) => { let v = 1; while (reader.position <= sec * sr) v = reader.next(); return v; };
  assert.ok(Math.abs(at(11) - 0.7) < 0.01, 'sparse part about 0.7');
  assert.ok(Math.abs(at(23) - 1.3) < 0.01, 'dense part about 1.3');
  assert.ok(Math.abs(at(35) - 1.0) < 0.01, 'medium part about 1.0');
  assert.equal(A.vmSectionWetReader({ windowSec: 6, targets, amount: 0 }, sr), null);

  // Tempo delay: one click in a sparse window, one in a dense window.
  const n = sr * 30, L = new Float32Array(n), R = new Float32Array(n);
  for (const t of [10, 22]) for (let k = 0; k < 48; k++) L[t * sr + k] = R[t * sr + k] = 0.5 * Math.sin(2 * Math.PI * 1000 * k / sr) * Math.sin(Math.PI * k / 48);
  await A.vmTempoDelayInPlace(L, R, sr, { timeMs: 375, feedback: 0, mix: 0.18, duckDb: 9, sectionWet: { windowSec: 6, targets, amount: 0.3 } });
  const D = Math.round(0.375 * sr);
  const peak = (t) => { let m = 0; for (let i = t * sr + D - 100; i < t * sr + D + 300; i++) m = Math.max(m, Math.abs(L[i])); return m; };
  const ratioDb = 20 * Math.log10(peak(22) / peak(10));
  assert.ok(Math.abs(ratioDb - 20 * Math.log10(1.3 / 0.7)) < 0.3, `dense/sparse repeat ${ratioDb.toFixed(2)} dB`);
  console.log(`tempo delay repeat: dense part ${ratioDb.toFixed(2)} dB above the sparse part (expected ${(20 * Math.log10(1.3 / 0.7)).toFixed(2)})`);

  // Decision.
  const before = JSON.stringify(A.DEFAULT_MIX_RULES);
  const base = A.getMixRulesForPreset('natural', 'natural', false, true, false, false, false, false, false, true, false, false, false);
  const analysis = { activeRmsDb: -26, dynamicRangeDb: 2, sibilanceRatio: 0.05, spectralCentroidHz: 2500, rmsDbfs: -26, peakDbfs: -6, tailRt60Sec: 0.05 };
  const rel = { activeLevelDiffDb: -3, maskingRatio2_5k: 0.3, vocalPresenceRatio1_3k: 0.5, placement: 'balanced', maskingSnrDb1_4k: 6, spectralOverlap1_4k: 0.3 };
  const rules = (extra) => Object.assign({}, base, { tempoDelay: { note: '1/8d', amount: 'standard', bpm: 120 } },
    { sectionBalance: Object.assign({}, base.sectionBalance, extra) });
  const on = A.decideChain(analysis, rel, rules({ space: 0.3, targets }));
  const rv = on.find((s) => s.name === 'reverb'), td = on.find((s) => s.name === 'tempoDelay');
  assert.ok(rv, 'dry take gets the auto reverb: ' + on.map((s) => s.name).join(','));
  assert.equal(rv.params.sectionWet.amount, 0.3);
  assert.equal(td.params.sectionWet.amount, 0.3);
  const noTargets = A.decideChain(analysis, rel, rules({ space: 0.3 }));
  assert.ok(noTargets.every((s) => !s.params || !s.params.sectionWet), 'no estimate, no section curve');
  assert.equal(JSON.stringify(A.DEFAULT_MIX_RULES), before, 'default rules untouched');
  console.log('section space PASS');
})().catch((e) => { console.error(e); process.exit(1); });
