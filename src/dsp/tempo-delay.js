// Tempo-synced vocal delay (D506): a ping-pong echo at a note value of the
// song's tempo, filtered (repeats darker each time, no low end, no
// sibilants), and ducked while the voice sings so the repeats are heard in
// the gaps. Runs in the app on the whole Mix buffer (input plus tail), in
// place, so the split Mix and the usual Mix give the same samples.
//
// Method (published, general technique; no third-party code): feedback
// delay lines, RBJ Audio EQ Cookbook biquads, a peak envelope follower for
// the ducking.
//
// params: { timeMs, feedback, mix, duckDb, hpHz, lpHz, sectionWet? }

// Amounts (mix, feedback) are set by the decision (src/decision/mix-decision.js).

function vmTempoDelayBiquad(type, f0, sr, q) {
  const w = 2 * Math.PI * f0 / sr, c = Math.cos(w), s = Math.sin(w), al = s / (2 * q);
  let b0, b1, b2;
  if (type === 'lowpass') { b0 = (1 - c) / 2; b1 = 1 - c; b2 = (1 - c) / 2; }
  else { b0 = (1 + c) / 2; b1 = -(1 + c); b2 = (1 + c) / 2; }
  const a0 = 1 + al;
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: -2 * c / a0, a2: (1 - al) / a0, z1: 0, z2: 0 };
}
function vmTempoDelayFilter(f, x) {
  const y = f.b0 * x + f.z1;
  f.z1 = f.b1 * x - f.a1 * y + f.z2;
  f.z2 = f.b2 * x - f.a2 * y;
  return y;
}

async function vmTempoDelayInPlace(left, right, sr, params) {
  const n = left.length;
  const D = Math.max(1, Math.round((params.timeMs || 375) * sr / 1000));
  const fb = Math.max(0, Math.min(0.7, params.feedback != null ? params.feedback : 0.3));
  const mix = Math.max(0, Math.min(0.5, params.mix != null ? params.mix : 0.18));
  const duck = 1 - Math.pow(10, -(params.duckDb != null ? params.duckDb : 9) / 20);
  const hp = vmTempoDelayBiquad('highpass', params.hpHz || 250, sr, Math.SQRT1_2);
  const lpIn = vmTempoDelayBiquad('lowpass', params.lpHz || 4500, sr, Math.SQRT1_2);
  const lpFb = vmTempoDelayBiquad('lowpass', Math.min(sr * 0.45, (params.lpHz || 4500) * 1.2), sr, Math.SQRT1_2);
  const bufA = new Float64Array(D), bufB = new Float64Array(D);
  const att = 1 - Math.exp(-1 / (0.005 * sr)), rel = 1 - Math.exp(-1 / (0.2 * sr));
  // Ducking: fully down above -30 dBFS of the voice's envelope, none below
  // -40 dBFS (levels after the Mix's level staging, about -20 dBFS active).
  const lo = Math.pow(10, -40 / 20), hi = Math.pow(10, -30 / 20);
  // Section-aware return (D507), when the decision attached one.
  const wet = typeof vmSectionWetReader === 'function' ? vmSectionWetReader(params.sectionWet, sr) : null;
  let env = 0, idx = 0;
  const stereo = right !== left;
  for (let i = 0; i < n; i++) {
    const l = left[i], r = stereo ? right[i] : l;
    const m = 0.5 * (l + r);
    const a = Math.abs(m);
    env += (a > env ? att : rel) * (a - env);
    const x = vmTempoDelayFilter(lpIn, vmTempoDelayFilter(hp, m));
    const outA = bufA[idx], outB = bufB[idx];
    bufA[idx] = x + fb * vmTempoDelayFilter(lpFb, outB);
    bufB[idx] = fb * outA;
    if (++idx === D) idx = 0;
    const k = env <= lo ? 0 : env >= hi ? 1 : (env - lo) / (hi - lo);
    const g = mix * (1 - duck * k) * (wet ? wet.next() : 1);
    left[i] = l + g * outA;
    if (stereo) right[i] = r + g * outB;
    if ((i & 262143) === 262143 && typeof yieldToBrowser === 'function') await yieldToBrowser();
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { vmTempoDelayInPlace };
}
