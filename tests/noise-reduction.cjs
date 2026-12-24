// D498: the optional background noise reduction (src/dsp/noise-reduction.js).
// On a test take (phrases of a harmonic voice with vibrato, steady pink-ish
// noise in both channels):
// - the pauses come down by about the set 12 dB at most;
// - during the singing, the difference from the clean voice (noise plus
//   anything the step did to the voice) gets smaller, not larger;
// - a take whose quiet parts are already very quiet, or one with no pauses,
//   is left exactly as it was;
// - with reduceDb 0 it gives back the input exactly;
// - the toggle puts the step after clip repair and before everything else.
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const ctx = { console, Math, performance, structuredClone, yieldToBrowserIfDue: async () => {} };
vm.createContext(ctx);
vm.runInContext(`${read('src/analysis/spectrum-core.js')}\n${read('src/dsp/noise-reduction.js')}\n${read('src/decision/mix-decision.js')}\n` +
  'this.api = { vmNoiseReductionInPlace, getMixRulesForPreset, decideChain };', ctx);
const { vmNoiseReductionInPlace, getMixRulesForPreset, decideChain } = ctx.api;

function rng(seed) { let a = seed | 0; return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
function voice(sr, len, gapless) {
  const x = new Float32Array(len); let ph = 0;
  for (let i = 0; i < len; i++) {
    const t = i / sr, k = Math.floor(t / 2.5), inP = gapless || (t % 2.5) < 1.8;
    const env = inP ? (gapless ? 1 : Math.min(1, (t % 2.5) / 0.05, (1.8 - (t % 2.5)) / 0.08)) : 0;
    const f0 = 220 * Math.pow(2, [0, 3, 5, 7, 5, 3, 0, 2][k % 8] / 12) * (1 + 0.01 * Math.sin(2 * Math.PI * 5.5 * t));
    ph += 2 * Math.PI * f0 / sr;
    let v = 0; for (let h = 1; h <= 20; h++) v += Math.sin(h * ph) / h * Math.exp(-h * 0.12);
    x[i] = 0.25 * env * v;
  }
  return x;
}
function noise(seed, db, len) {
  const r = rng(seed), g = Math.pow(10, db / 20) * 0.51, out = new Float32Array(len);
  let b0 = 0, b1 = 0, b2 = 0;
  for (let i = 0; i < len; i++) { const w = r() * 2 - 1; b0 = 0.99765 * b0 + w * 0.099; b1 = 0.963 * b1 + w * 0.2965; b2 = 0.57 * b2 + w * 1.0526; out[i] = g * (b0 + b1 + b2 + w * 0.1848); }
  return out;
}
function levelDb(x, ranges) {
  let e = 0, n = 0;
  for (const [a, b] of ranges) for (let i = a; i < b; i++) { e += x[i] * x[i]; n++; }
  return 10 * Math.log10(e / n + 1e-30);
}

(async () => {
  const rows = [];
  for (const sr of [44100, 48000]) {
    const len = sr * 20;
    const v = voice(sr, len, false);
    const gaps = [], sung = [];
    for (let p = 0; p < 8; p++) {
      gaps.push([Math.floor((p * 2.5 + 1.95) * sr), Math.floor((p * 2.5 + 2.4) * sr)]);
      sung.push([Math.floor((p * 2.5 + 0.3) * sr), Math.floor((p * 2.5 + 1.6) * sr)]);
    }
    for (const nDb of [-45, -55]) {
      const nl = noise(1, nDb, len), nr = noise(2, nDb, len);
      const L = new Float32Array(len), R = new Float32Array(len);
      for (let i = 0; i < len; i++) { L[i] = v[i] + nl[i]; R[i] = v[i] + nr[i]; }
      const L0 = Float32Array.from(L);
      const res = await vmNoiseReductionInPlace(L, R, sr, { reduceDb: 12 });
      assert.equal(res.applied, true, `${sr} ${nDb}: not applied (${res.reason})`);
      const gapBefore = levelDb(L0, gaps), gapAfter = levelDb(L, gaps);
      const errBefore = new Float32Array(len), errAfter = new Float32Array(len);
      for (let i = 0; i < len; i++) { errBefore[i] = L0[i] - v[i]; errAfter[i] = L[i] - v[i]; }
      const eb = levelDb(errBefore, sung), ea = levelDb(errAfter, sung);
      const cut = gapBefore - gapAfter;
      assert.ok(cut > 7 && cut < 12.5, `${sr} ${nDb}: pauses down ${cut.toFixed(1)} dB (expected about 9-12, never past 12)`);
      assert.ok(ea < eb - 2, `${sr} ${nDb}: difference from the clean voice while singing ${eb.toFixed(1)} -> ${ea.toFixed(1)} dB`);
      rows.push(`${sr} Hz, noise ${nDb} dB: pauses ${gapBefore.toFixed(1)} -> ${gapAfter.toFixed(1)} dB, sung parts' noise+change ${eb.toFixed(1)} -> ${ea.toFixed(1)} dB (voice ${levelDb(v, sung).toFixed(1)} dB)`);
    }
    // Already quiet: untouched.
    {
      const nl = noise(3, -85, len), L = new Float32Array(len), R = new Float32Array(len);
      for (let i = 0; i < len; i++) { L[i] = v[i] + nl[i]; R[i] = L[i]; }
      const L0 = Float32Array.from(L);
      const res = await vmNoiseReductionInPlace(L, R, sr, {});
      assert.equal(res.applied, false); assert.equal(res.reason, 'already-quiet');
      assert.deepEqual(L, L0, 'quiet take changed');
    }
    // No pauses: untouched (the quiet tenth would be voice, not noise).
    {
      const g = voice(sr, len, true), nl = noise(4, -45, len), L = new Float32Array(len), R = new Float32Array(len);
      for (let i = 0; i < len; i++) { L[i] = g[i] + nl[i]; R[i] = L[i]; }
      const L0 = Float32Array.from(L);
      const res = await vmNoiseReductionInPlace(L, R, sr, {});
      assert.equal(res.applied, false, 'take without pauses was processed');
      assert.deepEqual(L, L0, 'take without pauses changed');
    }
    // reduceDb 0: exactly the input.
    {
      const nl = noise(5, -45, len), L = new Float32Array(len), R = new Float32Array(len);
      for (let i = 0; i < len; i++) { L[i] = v[i] + nl[i]; R[i] = v[i] - nl[i]; }
      const L0 = Float32Array.from(L), R0 = Float32Array.from(R);
      await vmNoiseReductionInPlace(L, R, sr, { reduceDb: 0 });
      assert.deepEqual(L, L0); assert.deepEqual(R, R0);
    }
  }
  // Decision: off by default, after clip repair and before the rest when on.
  const fixture = JSON.parse(read('tests/fixtures/mix-decision.json'));
  const input = Object.values(fixture.inputs)[0];
  const decode = (x) => JSON.parse(JSON.stringify(x), (k, val) => (val && val.__num ? Number(val.__num) : val));
  const base = ['natural', 'natural', false, false, false, false, false, false, false, true, false, false, true];
  const off = decideChain(decode(input.analysis), decode(input.rel), getMixRulesForPreset(...base));
  assert.ok(!off.some((s) => s.name === 'noiseReduction'), 'noise reduction in the chain while off');
  const on = decideChain(decode(input.analysis), decode(input.rel), getMixRulesForPreset(...base, true));
  assert.equal(on[0].name, 'clipRepair');
  assert.equal(on[1].name, 'noiseReduction');
  assert.equal(on[1].params.reduceDb, 12);
  assert.deepEqual(on.filter((s) => s.name !== 'noiseReduction').map((s) => s.name), off.map((s) => s.name), 'the toggle changed other steps');
  console.log(rows.join('\n'));
  console.log('Noise reduction PASS (pauses about 9-12 dB down, sung parts closer to the clean voice, quiet or gapless takes untouched)');
})().catch((e) => { console.error(e); process.exit(1); });
