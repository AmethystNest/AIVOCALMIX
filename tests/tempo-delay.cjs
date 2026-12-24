// D506: tempo estimate (src/analysis/tempo.js) and the tempo-synced delay
// (src/dsp/tempo-delay.js, decided in src/decision/mix-decision.js).
// - synthetic drum loops at 72-190 BPM, straight, swung and with the kick
//   on every other beat: the estimate or its twice/half alternative is
//   within 0.5 % of the true tempo;
// - the delay repeats a click at the note length, ping-pong (left, right,
//   left) with the feedback between repeats, and lowers the repeats by the
//   ducking amount while the voice is loud;
// - the decision turns note + BPM into the delay time, and adds nothing when
//   the note is 'off' or the tempo is unknown.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const ctx = { console, Math, Float32Array, Float64Array, yieldToBrowser: async () => {} };
vm.createContext(ctx);
vm.runInContext([read('src/analysis/tempo.js'), read('src/dsp/tempo-delay.js'), read('src/decision/mix-decision.js')].join('\n') +
  '\nthis.api = { vmEstimateTempo, vmTempoNoteMs, vmTempoDelayInPlace, decideChain, getMixRulesForPreset };', ctx);
const A = ctx.api;

function loop(bpm, sec, sr, opts) {
  const n = Math.round(sec * sr), x = new Float32Array(n);
  let s = 7;
  const rnd = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const beat = 60 / bpm;
  for (let b = 0; b * beat < sec; b++) {
    const t0 = b * beat, i0 = Math.round(t0 * sr);
    if (!opts.kickEvery2 || b % 2 === 0) for (let k = 0; k < 0.15 * sr && i0 + k < n; k++) { const t = k / sr; x[i0 + k] += 0.6 * Math.sin(2 * Math.PI * (50 + 100 * Math.exp(-t * 30)) * t) * Math.exp(-t * 18); }
    if (b % 2 === 1) for (let k = 0; k < 0.12 * sr && i0 + k < n; k++) x[i0 + k] += 0.3 * (rnd() - 0.5) * Math.exp(-k / sr * 25);
    for (const off of [0, 0.5]) {
      const j = Math.round((t0 + off * beat * (opts.swing && off ? 1.33 : 1)) * sr);
      for (let k = 0; k < 0.03 * sr && j + k < n; k++) x[j + k] += 0.08 * (rnd() - 0.5) * Math.exp(-k / sr * 120);
    }
  }
  for (let i = 0; i < n; i++) x[i] += 0.05 * Math.sin(2 * Math.PI * 220 * i / sr);
  return x;
}

(async () => {
  // 1. Tempo.
  for (const sr of [44100, 48000]) {
    for (const bpm of [72, 90, 120, 128, 145, 174, 190]) {
      for (const opts of [{}, { swing: true }, { kickEvery2: true }]) {
        const r = await A.vmEstimateTempo(loop(bpm, 40, sr, opts), sr);
        const near = (v) => v && Math.abs(v - bpm) / bpm < 0.005;
        assert.ok(near(r.bpm) || near(r.alternative), `${sr} ${bpm} ${JSON.stringify(opts)}: got ${r.bpm} / ${r.alternative}`);
      }
    }
  }
  assert.equal(await A.vmEstimateTempo(new Float32Array(44100 * 3), 44100), null, 'too short');
  console.log('tempo: every loop within 0.5 % (estimate or its twice/half alternative)');

  // 2. Delay: a click in silence.
  const sr = 48000, D = Math.round(375 * sr / 1000);
  const L = new Float32Array(sr * 3), R = new Float32Array(sr * 3);
  const at = Math.round(0.1 * sr);
  for (let k = 0; k < 48; k++) { const v = 0.5 * Math.sin(2 * Math.PI * 1000 * k / sr) * Math.sin(Math.PI * k / 48); L[at + k] = v; R[at + k] = v; }
  await A.vmTempoDelayInPlace(L, R, sr, { timeMs: 375, feedback: 0.3, mix: 0.18, duckDb: 9 });
  const peak = (x, a, b) => { let m = 0; for (let i = a; i < b; i++) m = Math.max(m, Math.abs(x[i])); return m; };
  const win = (k) => [at + k * D - 200, at + k * D + 400];
  const l1 = peak(L, ...win(1)), r1 = peak(R, ...win(1)), r2 = peak(R, ...win(2)), l2 = peak(L, ...win(2)), l3 = peak(L, ...win(3));
  assert.ok(l1 > 0.02 && r1 < l1 * 0.01, `first repeat on the left (L ${l1}, R ${r1})`);
  assert.ok(r2 > 0 && l2 < r2 * 0.01, `second repeat on the right (R ${r2}, L ${l2})`);
  assert.ok(Math.abs(20 * Math.log10(r2 / l1) - 20 * Math.log10(0.3)) < 1.5, `feedback between repeats ${(20 * Math.log10(r2 / l1)).toFixed(1)} dB`);
  assert.ok(l3 > 0 && l3 < r2, 'third repeat back on the left, quieter');
  console.log(`delay: repeats L ${(20 * Math.log10(l1)).toFixed(1)} / R ${(20 * Math.log10(r2)).toFixed(1)} / L ${(20 * Math.log10(l3)).toFixed(1)} dBFS at ${D} samples`);

  // 3. Ducking: wet level under a loud steady voice vs a quiet one.
  async function wetDb(amp) {
    const n = sr * 2, x = new Float32Array(n);
    for (let i = 0; i < n; i++) x[i] = amp * Math.sin(2 * Math.PI * 1000 * i / sr);
    const y = new Float32Array(x), z = new Float32Array(x);
    await A.vmTempoDelayInPlace(y, z, sr, { timeMs: 375, feedback: 0, mix: 0.18, duckDb: 9 });
    let e = 0, ex = 0;
    for (let i = sr; i < n; i++) { e += (y[i] - x[i]) ** 2; ex += x[i] ** 2; }
    return 10 * Math.log10(e / ex);
  }
  const loud = await wetDb(0.3), quiet = await wetDb(0.003);
  assert.ok(Math.abs((quiet - loud) - 9) < 1, `ducking ${(quiet - loud).toFixed(1)} dB`);
  console.log(`ducking: repeats ${(quiet - loud).toFixed(1)} dB lower while the voice is loud`);

  // 4. Decision.
  const base = A.getMixRulesForPreset('natural', 'natural', false, false, false, false, false, false, false, true, false, false, false);
  const analysis = { activeRmsDb: -26, dynamicRangeDb: 6, sibilanceRatio: 0.05, spectralCentroidHz: 2500, rmsDbfs: -26, peakDbfs: -6 };
  const rel = { activeLevelDiffDb: -3, maskingRatio2_5k: 0.3, vocalPresenceRatio1_3k: 0.5, placement: 'balanced', maskingSnrDb1_4k: 6, spectralOverlap1_4k: 0.3 };
  const chain = (td) => A.decideChain(analysis, rel, Object.assign({}, base, { tempoDelay: td }));
  assert.ok(!chain({ note: 'off', amount: 'standard', bpm: 120 }).some((s) => s.name === 'tempoDelay'));
  assert.ok(!chain({ note: '1/8d', amount: 'standard', bpm: null }).some((s) => s.name === 'tempoDelay'));
  for (const [note, ms] of [['1/8', 250], ['1/8d', 375], ['1/4', 500]]) {
    const c = chain({ note, amount: 'more', bpm: 120 });
    const st = c.find((s) => s.name === 'tempoDelay');
    assert.equal(st.params.timeMs, ms);
    assert.equal(st.params.mix, 0.26);
    assert.ok(c.findIndex((s) => s.name === 'tempoDelay') < c.findIndex((s) => s.name === 'limiter'));
    assert.equal(Math.round(A.vmTempoNoteMs(120, note)), ms);
  }
  console.log('tempo delay PASS');
})().catch((e) => { console.error(e); process.exit(1); });
