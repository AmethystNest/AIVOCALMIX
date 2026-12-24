// D497: reverb impulses (buildReverbImpulse, src/dsp/cooperative-dsp.js) decay
// faster in the highs than in the lows, like a real room or plate, while
// keeping the old impulse's length, energy and early decay time, so the
// reverb's level, apparent length and the app's memory estimates stay as
// they were. Also: the impulse is silent before its pre-delay, starts without
// a click, ends at zero, and Room/Hall carry early reflections that Plate
// does not.
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const src = fs.readFileSync(path.join(__dirname, '..', 'src/dsp/cooperative-dsp.js'), 'utf8');
const ctx = { console, Math, performance, setTimeout, yieldToBrowser: async () => {}, yieldToBrowserIfDue: async () => {} };
vm.createContext(ctx);
vm.runInContext(src, ctx);
const fake = (sr) => ({
  sampleRate: sr,
  createBuffer: (c, l) => { const d = Array.from({ length: c }, () => new Float32Array(l)); return { numberOfChannels: c, length: l, getChannelData: (i) => d[i] }; },
});
// Band-pass (RBJ, constant 0 dB peak) for measuring one octave-ish band.
function bandpass(x, f, sr, q = 1.4) {
  const w = 2 * Math.PI * f / sr, c = Math.cos(w), a = Math.sin(w) / (2 * q);
  const b0 = a / (1 + a), b2 = -a / (1 + a), a1 = -2 * c / (1 + a), a2 = (1 - a) / (1 + a);
  const y = new Float64Array(x.length); let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) { const v = b0 * x[i] + b2 * x2 - a1 * y1 - a2 * y2; x2 = x1; x1 = x[i]; y2 = y1; y1 = v; y[i] = v; }
  return y;
}
// Early decay time from Schroeder's backward integration (time to -10 dB, x6).
function edt(x, sr) {
  const n = x.length, sch = new Float64Array(n); let acc = 0;
  for (let i = n - 1; i >= 0; i--) { acc += x[i] * x[i]; sch[i] = acc; }
  let i10 = 0; while (i10 < n && sch[i10] > sch[0] * 0.1) i10++;
  return 6 * i10 / sr;
}
// The impulse the app built before D497, for the length and early decay time.
function oldEdt(decay, character) {
  const exponent = { room: 3.0, plate: 1.6, hall: 1.9 }[character];
  return 6 * (1 - Math.pow(10, -0.5 / exponent)) * decay;
}

(async () => {
  const rows = [];
  const cases = [
    { sr: 48000, decay: 2.7, pre: 15, character: 'room', highMax: 0.7 },
    { sr: 44100, decay: 1.2, pre: 20, character: 'plate', highMax: 0.95 },
    { sr: 48000, decay: 1.5, pre: 20, character: 'hall', highMax: 0.85 },
    { sr: 48000, decay: 0.9, pre: 3, character: 'room', highMax: 0.7 },
  ];
  for (const s of cases) {
    const imp = await ctx.buildReverbImpulse(fake(s.sr), s.decay, s.pre, 2, s.character, 'vocal');
    const pre = Math.floor(s.pre / 1000 * s.sr);
    assert.equal(imp.length, Math.floor(s.decay * 1.06 * s.sr) + pre + Math.floor(s.sr * 0.004), 'impulse length changed');
    for (let ch = 0; ch < 2; ch++) {
      const d = imp.getChannelData(ch);
      const start = pre + (ch ? Math.floor(s.sr * 0.004) : 0);
      const body = d.subarray(start);
      for (let i = 0; i < start; i++) assert.equal(d[i], 0, `${s.character} ch${ch}: sound before the pre-delay`);
      let peak = 0, e = 0;
      for (const v of body) { peak = Math.max(peak, Math.abs(v)); e += v * v; }
      assert.ok(Math.abs(body[0]) < peak * 0.05, `${s.character} ch${ch}: starts with a click`);
      const bodyLen = Math.min(d.length - start, Math.floor(s.decay * (1 + ch * 0.06) * s.sr));
      assert.ok(Math.abs(d[start + bodyLen - 1]) < peak * 1e-3, `${s.character} ch${ch}: does not end at zero`);
      // Energy: expected energy of the old impulse (uniform noise, one-pole, (1-t/T)^n).
      const c = { room: [3.0, 0.55], plate: [1.6, 0.12], hall: [1.9, 0.32] }[s.character];
      const damp = Math.min(0.95, c[1] * (1 + ch * 0.1)), T = s.decay * (1 + ch * 0.06);
      const expected = (1 / 3) * ((1 - damp) / (1 + damp)) * T * s.sr / (2 * c[0] + 1);
      const eDb = 10 * Math.log10(e / expected);
      assert.ok(Math.abs(eDb) < 0.05, `${s.character} ch${ch}: energy ${eDb.toFixed(2)} dB off the old impulse`);
      if (ch === 0) {
        const whole = edt(body, s.sr), old = oldEdt(T, s.character);
        const low = edt(bandpass(body, 250, s.sr), s.sr), mid = edt(bandpass(body, 1000, s.sr), s.sr), high = edt(bandpass(body, 8000, s.sr), s.sr);
        // Schroeder integration over a buffer that stops at T reads short of
        // the envelope's own EDT; the old impulse read 0.85-0.9x, so allow a band.
        assert.ok(whole > old * 0.7 && whole < old * 1.0, `${s.character}: early decay ${whole.toFixed(2)} s against old ${old.toFixed(2)} s`);
        assert.ok(high < mid * s.highMax, `${s.character}: highs (${high.toFixed(2)} s) should die away faster than mids (${mid.toFixed(2)} s)`);
        assert.ok(low >= mid * 0.95, `${s.character}: lows (${low.toFixed(2)} s) should last at least as long as mids (${mid.toFixed(2)} s)`);
        // Early reflections: Room/Hall have single taps that stand out in the first 40 ms; Plate is smooth.
        const win = Math.round(0.04 * s.sr);
        let maxAbs = 0, rms = 0;
        for (let i = 0; i < win; i++) { maxAbs = Math.max(maxAbs, Math.abs(body[i])); rms += body[i] * body[i]; }
        const crest = maxAbs / Math.sqrt(rms / win);
        if (s.character === 'plate') assert.ok(crest < 5.5, `plate: early part should be smooth (crest ${crest.toFixed(1)})`);
        else assert.ok(crest > 4.5, `${s.character}: early reflections should stand out (crest ${crest.toFixed(1)})`);
        rows.push(`${s.character} T=${s.decay}: EDT ${whole.toFixed(2)} s (old ${old.toFixed(2)} s), 250 Hz ${low.toFixed(2)} / 1 kHz ${mid.toFixed(2)} / 8 kHz ${high.toFixed(2)} s, early crest ${crest.toFixed(1)}, energy ${eDb >= 0 ? '+' : ''}${eDb.toFixed(3)} dB`);
      }
    }
  }
  console.log(rows.join('\n'));
  console.log('Reverb impulse shape PASS (highs decay faster, same length, energy and early decay as before)');
})().catch((e) => { console.error(e); process.exit(1); });
