// Tempo (BPM) estimate from the instrumental, for the tempo-synced delay.
//
// Method (published, general technique; no third-party code): an onset
// strength envelope from band-wise energy rises, then the autocorrelation
// of that envelope over the lags of 60-200 BPM, weighted toward 120 BPM on
// a log scale (as in D. Ellis, "Beat Tracking by Dynamic Programming",
// 2007, tempo estimation), with the autocorrelation at 2, 3 and 4 times the
// lag added at falling weights, so the beat has to agree with the bar (this
// keeps 8th-note hats from pulling the estimate to 1.5 beats).
//
// Returns { bpm, confidence, alternative } (confidence 0..1: the peak
// against the zero-lag value; alternative: twice or half the tempo when it
// fits about as well, else null), or null when the signal is too short or
// silent.

function vmTempoBiquad(type, f0, sr, q) {
  const w = 2 * Math.PI * f0 / sr, c = Math.cos(w), s = Math.sin(w), al = s / (2 * q);
  let b0, b1, b2;
  if (type === 'lowpass') { b0 = (1 - c) / 2; b1 = 1 - c; b2 = (1 - c) / 2; }
  else if (type === 'highpass') { b0 = (1 + c) / 2; b1 = -(1 + c); b2 = (1 + c) / 2; }
  else { b0 = al; b1 = 0; b2 = -al; } // bandpass, constant 0 dB peak
  const a0 = 1 + al;
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: -2 * c / a0, a2: (1 - al) / a0, z1: 0, z2: 0 };
}
function vmTempoStep(f, x) {
  const y = f.b0 * x + f.z1;
  f.z1 = f.b1 * x - f.a1 * y + f.z2;
  f.z2 = f.b2 * x - f.a2 * y;
  return y;
}

// Onset envelope: 4 bands (kick, low-mid, mid, hats), compressed energy
// per ~10 ms hop, half-wave rectified rise, summed.
async function vmTempoOnsetEnvelope(mono, sr, maxSec) {
  const hop = Math.max(1, Math.round(sr * 0.01));
  const span = Math.min(mono.length, Math.round(sr * (maxSec || 120)));
  const offset = Math.max(0, Math.floor((mono.length - span) / 2)); // middle of the song
  const bands = [
    [vmTempoBiquad('lowpass', 150, sr, Math.SQRT1_2)],
    [vmTempoBiquad('bandpass', 500, sr, 0.8)],
    [vmTempoBiquad('bandpass', 2000, sr, 0.8)],
    [vmTempoBiquad('highpass', 6000, sr, Math.SQRT1_2)],
  ];
  const frames = Math.floor(span / hop);
  const env = new Float64Array(frames);
  const prev = new Float64Array(bands.length).fill(NaN);
  for (let f = 0; f < frames; f++) {
    const e = new Float64Array(bands.length);
    const base = offset + f * hop;
    for (let k = 0; k < hop; k++) {
      const x = mono[base + k];
      for (let b = 0; b < bands.length; b++) { const y = vmTempoStep(bands[b][0], x); e[b] += y * y; }
    }
    let o = 0;
    for (let b = 0; b < bands.length; b++) {
      // Compressed amplitude (energy^0.25), not dB: in dB a quiet hat out of
      // silence rises as much as a kick, and the 8th-note grid hides the beat.
      const l = Math.pow(e[b] / hop, 0.25);
      if (!Number.isNaN(prev[b])) o += Math.max(0, l - prev[b]);
      prev[b] = l;
    }
    env[f] = o;
    if ((f & 2047) === 2047 && typeof yieldToBrowser === 'function') await yieldToBrowser();
  }
  return { env, frameRate: sr / hop };
}

async function vmEstimateTempo(mono, sr, opts) {
  opts = opts || {};
  if (!mono || mono.length < sr * 6) return null;
  const { env, frameRate } = await vmTempoOnsetEnvelope(mono, sr, opts.maxSec || 120);
  const n = env.length;
  let mean = 0;
  for (let i = 0; i < n; i++) mean += env[i];
  mean /= n;
  // Smooth a little (30 ms) and remove the mean.
  const x = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0, c = 0;
    for (let k = i - 1; k <= i + 1; k++) if (k >= 0 && k < n) { s += env[k]; c++; }
    x[i] = s / c - mean;
  }
  const lagOf = (bpm) => frameRate * 60 / bpm;
  const minLag = Math.floor(lagOf(200)), maxLag = Math.ceil(lagOf(60));
  const ac = new Float64Array(4 * maxLag + 2);
  for (let lag = 0; lag < ac.length && lag < n; lag++) {
    let s = 0;
    for (let i = lag; i < n; i++) s += x[i] * x[i - lag];
    ac[lag] = s / (n - lag);
  }
  if (!(ac[0] > 0)) return null;
  const acAt = (t) => { const i = Math.floor(t), fr = t - i; return i + 1 < ac.length ? ac[i] * (1 - fr) + ac[i + 1] * fr : 0; };
  let best = -Infinity, bestLag = 0;
  const score = (lag) => {
    const bpm = frameRate * 60 / lag;
    const w = Math.exp(-0.5 * Math.pow(Math.log2(bpm / 120) / 0.9, 2));
    return w * (acAt(lag) + 0.5 * acAt(2 * lag) + 0.33 * acAt(3 * lag) + 0.25 * acAt(4 * lag));
  };
  for (let lag = minLag; lag <= maxLag; lag++) {
    const s = score(lag);
    if (s > best) { best = s; bestLag = lag; }
  }
  // Parabolic refinement around the peak.
  const s0 = score(bestLag - 1), s1 = score(bestLag), s2 = score(bestLag + 1);
  const den = s0 - 2 * s1 + s2;
  const shift = den < 0 ? Math.max(-0.5, Math.min(0.5, 0.5 * (s0 - s2) / den)) : 0;
  const lag = bestLag + shift;
  const bpm = Math.round(frameRate * 60 / lag * 10) / 10;
  const confidence = Math.max(0, Math.min(1, acAt(lag) / ac[0]));
  // Twice or half the tempo fits the same beats equally often (a 87 BPM
  // song with 8th notes and a 174 BPM one with quarters look alike), so the
  // other one is returned too when its plain autocorrelation is close.
  let alternative = null;
  for (const k of [2, 0.5]) {
    const alt = bpm * k;
    if (alt < 60 || alt > 210) continue;
    const altLag = lag / k;
    if (altLag + 1 >= ac.length) continue;
    if (acAt(altLag) >= 0.6 * acAt(lag)) { alternative = Math.round(alt * 10) / 10; break; }
  }
  return { bpm, confidence: Math.round(confidence * 1000) / 1000, alternative };
}

// The delay time in ms for a note value at a tempo.
// note: '1/8' | '1/8d' (dotted eighth) | '1/4'
function vmTempoNoteMs(bpm, note) {
  const beat = 60000 / bpm;
  return note === '1/4' ? beat : note === '1/8d' ? beat * 0.75 : beat * 0.5;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { vmEstimateTempo, vmTempoNoteMs, vmTempoOnsetEnvelope };
}
