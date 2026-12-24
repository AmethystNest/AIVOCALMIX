// D499: the Mix brings the vocal's sung parts to a reference level before its
// level-dependent steps and gives the same amount back before the limiter.
// - decideChain adds inputLevel (reference - activeRmsDb, within ±18 dB) and
//   outputLevel (its opposite), and moves the gain rider's gate with it;
// - analyze() reports activeRmsDb: the sung level, unmoved by pauses;
// - the level-dependent sample steps then act the same on a take recorded
//   10 dB quieter: its result is the louder take's result, 10 dB quieter.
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
vm.runInContext(['src/analysis/spectrum-core.js', 'src/analysis/vocal-analysis.js', 'src/decision/mix-decision.js',
  'src/dsp/sample-dsp.js', 'src/dsp/cooperative-dsp.js', 'src/render/vocal-render.js', 'src/dsp/plosive.js', 'src/dsp/inplace-preprocess.js'].map(read).join('\n') +
  '\nthis.api = { analyze, getMixRulesForPreset, decideChain, applyPreProcessingSteps, applyPreProcessingStepsInPlace };', ctx);
const api = ctx.api;

function take(sr, sec, gain) {
  const n = sr * sec, x = new Float32Array(n);
  let ph = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr, p = t % 3, on = p < 2;
    // Phrases with a loud second half (peaks to compress) and pauses.
    const env = on ? Math.min(1, p / 0.05, (2 - p) / 0.08) * (p > 1 ? 1 : 0.35) : 0;
    ph += 2 * Math.PI * 200 / sr;
    let v = 0; for (let h = 1; h <= 12; h++) v += Math.sin(h * ph) / h;
    x[i] = gain * 0.45 * env * v + gain * 0.0005 * Math.sin(2 * Math.PI * 1234 * t);
  }
  return x;
}
const db = (x) => { let e = 0; for (const v of x) e += v * v; return 10 * Math.log10(e / x.length); };

(async () => {
  const sr = 44100;
  const loud = take(sr, 12, 1), quiet = take(sr, 12, Math.pow(10, -10 / 20));
  const aLoud = await api.analyze(loud, sr), aQuiet = await api.analyze(quiet, sr);
  assert.ok(Math.abs((aLoud.activeRmsDb - aQuiet.activeRmsDb) - 10) < 0.05, `activeRmsDb should follow the take's level (${aLoud.activeRmsDb} vs ${aQuiet.activeRmsDb})`);
  // Pauses do not pull it down: the same take with twice the silence reads the same.
  const padded = new Float32Array(loud.length * 2); padded.set(loud);
  const aPadded = await api.analyze(padded, sr);
  assert.ok(Math.abs(aPadded.activeRmsDb - aLoud.activeRmsDb) < 0.5, `activeRmsDb moved with silence (${aPadded.activeRmsDb} vs ${aLoud.activeRmsDb})`);

  // Decision: inputLevel/outputLevel and the gain rider's gate.
  const rules = api.getMixRulesForPreset('natural', 'natural', false, false, false, false, false, false, false, true, false, false, false);
  const rel = { placement: 'balanced', activeLevelDiffDb: -4, maskingRatio2_5k: 0, vocalPresenceRatio1_3k: 0.3 };
  const base = { ...aLoud, quietInstability: 0.6, peakInstability: 0.2, crestFactorDb: 10, noiseFloorDb: -60 };
  for (const activeRmsDb of [-30, -20.05, -12, -1]) {
    const chain = api.decideChain({ ...base, activeRmsDb }, rel, rules);
    const inL = chain.find((s) => s.name === 'inputLevel'), outL = chain.find((s) => s.name === 'outputLevel');
    const want = Math.round(Math.max(-18, Math.min(18, -20 - activeRmsDb)) * 100) / 100;
    if (Math.abs(want) < 0.1) { assert.equal(inL, undefined); assert.equal(outL, undefined); continue; }
    assert.equal(inL.params.gainDb, want);
    assert.equal(outL.params.gainDb, -want);
    assert.equal(chain.indexOf(outL), chain.length - 2, 'outputLevel should sit right before the limiter');
    const rider = chain.find((s) => s.name === 'gainRider');
    if (rider) assert.equal(rider.params.gateDb, Math.max(-48, -60 + want + 6));
  }
  // Without activeRmsDb (older analyses) the chain has neither step.
  const old = api.decideChain({ ...base, activeRmsDb: undefined }, rel, rules);
  assert.ok(!old.some((s) => s.name === 'inputLevel' || s.name === 'outputLevel'));

  // Level-independent result: the same chain of sample steps on both takes.
  const steps = (a) => {
    const g = Math.round((-20 - a.activeRmsDb) * 100) / 100;
    return [
      { name: 'inputLevel', params: { gainDb: g } },
      { name: 'expander', params: { thresholdDb: -45, ratio: 2.5, attackMs: 5, releaseMs: 120 } },
      { name: 'compressor', params: { thresholdDb: -20, ratio: 3.5, attackMs: 6, releaseMs: 90 } },
      { name: 'deEsser', params: { freqHz: 6500, thresholdDb: -26, ratio: 4 } },
    ];
  };
  const rl = await api.applyPreProcessingSteps(loud, loud, sr, steps(aLoud), null);
  const rq = await api.applyPreProcessingSteps(quiet, quiet, sr, steps(aQuiet), null);
  let maxErr = 0, peak = 0;
  for (let i = 0; i < loud.length; i++) { maxErr = Math.max(maxErr, Math.abs(rl.left[i] - rq.left[i])); peak = Math.max(peak, Math.abs(rl.left[i])); }
  const errDb = 20 * Math.log10(maxErr / peak);
  assert.ok(errDb < -60, `quiet take processed differently: ${errDb.toFixed(1)} dB`);
  // Without the staging the two takes get clearly different compression.
  const noStage = (s) => s.slice(1);
  const nl = await api.applyPreProcessingSteps(loud, loud, sr, noStage(steps(aLoud)), null);
  const nq = await api.applyPreProcessingSteps(quiet, quiet, sr, noStage(steps(aQuiet)), null);
  const cutLoud = db(loud) - db(nl.left), cutQuiet = db(quiet) - db(nq.left);
  // The in-place path gives the same samples.
  const l2 = loud.slice(), r2 = loud.slice();
  await api.applyPreProcessingStepsInPlace(l2, r2, sr, steps(aLoud), null);
  { let d = 0, first = -1; for (let i = 0; i < l2.length; i++) if (l2[i] !== rl.left[i]) { d++; if (first < 0) first = i; } assert.equal(d, 0, `in-place path differs in ${d} samples from ${first}`); }
  console.log(`activeRmsDb loud ${aLoud.activeRmsDb.toFixed(2)} / quiet ${aQuiet.activeRmsDb.toFixed(2)} / padded ${aPadded.activeRmsDb.toFixed(2)} dBFS`);
  console.log(`with staging: quiet take differs from the loud one by ${errDb.toFixed(1)} dB (after the 10 dB level difference); without: level cut ${cutLoud.toFixed(1)} dB (loud) vs ${cutQuiet.toFixed(1)} dB (quiet)`);
  console.log('Gain staging PASS');
})().catch((e) => { console.error(e); process.exit(1); });
