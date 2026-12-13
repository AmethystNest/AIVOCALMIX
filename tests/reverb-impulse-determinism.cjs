// Reverb impulses (buildReverbImpulse, src/dsp/cooperative-dsp.js) depend only
// on their settings and label: the same call gives the same impulse, without
// drawing from Math.random; the two channels and different labels get
// unrelated noise; and the impulse's energy over time matches impulses built
// from Math.random noise (the noise the app used before), so the reverb
// sounds the same, only no longer different on every render.
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const root = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(root, 'src/dsp/cooperative-dsp.js'), 'utf8');

function load() {
  const ctx = {
    console, Math: Object.create(Math), performance, setTimeout,
    yieldToBrowser: async () => {}, yieldToBrowserIfDue: async () => {},
  };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  return ctx;
}
function fakeCtx(sampleRate) {
  return {
    sampleRate,
    createBuffer: (channels, length, sr) => {
      const data = Array.from({ length: channels }, () => new Float32Array(length));
      return { numberOfChannels: channels, length, sampleRate: sr, getChannelData: (c) => data[c] };
    },
  };
}
function correlation(a, b) {
  const n = Math.min(a.length, b.length);
  let ab = 0, aa = 0, bb = 0;
  for (let i = 0; i < n; i++) { ab += a[i] * b[i]; aa += a[i] * a[i]; bb += b[i] * b[i]; }
  return aa > 0 && bb > 0 ? ab / Math.sqrt(aa * bb) : 0;
}
function envelope(data, windows) {
  const out = [];
  const size = Math.floor(data.length / windows);
  for (let w = 0; w < windows; w++) {
    let e = 0;
    for (let i = w * size; i < (w + 1) * size; i++) e += data[i] * data[i];
    out.push(e);
  }
  return out;
}

(async () => {
  const app = load();
  // Any draw from Math.random during a build fails the test.
  let draws = 0;
  app.Math.random = () => { draws++; return 0.5; };
  const settings = [
    { sr: 44100, decay: 0.9, predelay: 15, ch: 2, character: 'room', label: 'vocal' },
    { sr: 48000, decay: 0.6, predelay: 15, ch: 2, character: 'plate', label: 'vocal' },
    { sr: 44100, decay: 1.2, predelay: 20, ch: 1, character: 'hall', label: 'harmony' },
    { sr: 48000, decay: 1.5, predelay: 15, ch: 1, character: 'plate', label: 'fx-vocal' },
  ];
  const rows = [];
  for (const s of settings) {
    const build = (label) => app.buildReverbImpulse(fakeCtx(s.sr), s.decay, s.predelay, s.ch, s.character, label);
    const a = await build(s.label), b = await build(s.label);
    assert.equal(draws, 0, 'buildReverbImpulse drew from Math.random');
    for (let c = 0; c < s.ch; c++) assert.deepEqual(a.getChannelData(c), b.getChannelData(c), `${s.character} ch${c}: same settings, different impulse`);
    const other = await build(s.label === 'fx-vocal' ? 'fx-harmony' : 'other');
    const labelCorr = correlation(a.getChannelData(0), other.getChannelData(0));
    assert.ok(Math.abs(labelCorr) < 0.1, `${s.character}: another label should give unrelated noise (correlation ${labelCorr})`);
    let lrCorr = null;
    if (s.ch === 2) {
      lrCorr = correlation(a.getChannelData(0), a.getChannelData(1));
      assert.ok(Math.abs(lrCorr) < 0.1, `${s.character}: L and R should be unrelated (correlation ${lrCorr})`);
    }
    // Energy over time against the mean of impulses built from Math.random.
    const seeded = app.vmReverbNoise;
    app.vmReverbNoise = () => Math.random;
    const W = 12, runs = 16;
    const ref = new Array(W).fill(0);
    for (let r = 0; r < runs; r++) {
      const imp = await build(s.label);
      envelope(imp.getChannelData(0), W).forEach((e, w) => { ref[w] += e / runs; });
    }
    app.vmReverbNoise = seeded;
    const env = envelope(a.getChannelData(0), W);
    const total = env.reduce((x, y) => x + y, 0), refTotal = ref.reduce((x, y) => x + y, 0);
    const totalDb = 10 * Math.log10(total / refTotal);
    // Windows that carry at least 1% of the energy (the tail's last windows are near silence).
    const worstDb = Math.max(...env.map((e, w) => (ref[w] > refTotal * 0.01 ? Math.abs(10 * Math.log10(e / ref[w])) : 0)));
    assert.ok(Math.abs(totalDb) < 0.5, `${s.character}: total energy ${totalDb.toFixed(2)} dB off the Math.random impulses`);
    assert.ok(worstDb < 1.5, `${s.character}: energy over time up to ${worstDb.toFixed(2)} dB off the Math.random impulses`);
    rows.push(`${s.character} ${s.sr} ${s.label}: total ${totalDb >= 0 ? '+' : ''}${totalDb.toFixed(2)} dB, worst window ${worstDb.toFixed(2)} dB, L/R ${lrCorr == null ? '-' : lrCorr.toFixed(3)}, other label ${labelCorr.toFixed(3)}`);
  }
  console.log(rows.join('\n'));
  console.log(`Reverb impulse determinism PASS (${settings.length} settings: same impulse every time, no Math.random, energy matches the random impulses)`);
})().catch((e) => { console.error(e); process.exit(1); });
