// D498: steady background noise reduction for the vocal (optional, off by
// default). Home recordings often carry a steady hiss or hum from the room, a
// PC fan or the microphone. Like the noise suppressors in open-source tools
// (noisereduce, speexdsp), it learns the noise's spectrum from the quietest
// parts of the take, then turns down each frequency of each short frame by how
// little it rises above that noise. The gain per frequency is the classic
// Wiener gain with the "decision-directed" signal-to-noise estimate of
// Ephraim and Malah (1984), which follows the voice smoothly and keeps the
// flickering of isolated frequencies (musical noise) low; frequencies well
// above the noise (the voice's harmonics) pass unchanged. Written for this
// app from the published method; no code taken.
//
// Choices for a vocal:
// - The noise is turned down by at most `reduceDb` (12 dB by default), never
//   removed, which keeps the "watery" artefacts of full gating away.
// - One gain per frequency for both channels (from their mid), so the stereo
//   image does not wobble.
// - Gains open at once and close over `releaseMs`, so word endings and
//   breathy tails are not cut short.
// - Nothing changes when the take has no quiet part to learn the noise from,
//   or when its quiet parts are already very quiet: the step reports that it
//   skipped and leaves the samples as they were.
//
// Runs in place over the whole song in one pass after a short learning pass,
// with a few frames of working memory (no copy of the song), so it suits the
// iPhone memory limits. Uses fft() from src/analysis/spectrum-core.js.

const VM_NR_DEFAULTS = {
  reduceDb: 12,        // largest cut, dB
  ddAlpha: 0.98,       // decision-directed smoothing (Ephraim-Malah)
  releaseMs: 60,       // how long a frequency takes to close after the voice stops
  quietFloorDb: -72,   // quiet parts below this already: nothing worth reducing
  minQuietFrames: 24,  // at least this many quiet frames to learn the noise from
};

function vmNrFrameSize(sr) { return sr > 64000 ? 4096 : 2048; }

// Learn the noise: per-bin mean power over the quietest frames.
// Returns null (with a reason) when there is nothing to learn from.
async function vmNrLearnNoise(left, right, sr, opts) {
  const n = vmNrFrameSize(sr), hop = n / 4, bins = n / 2 + 1;
  const len = left.length;
  const frames = Math.floor((len - n) / hop) + 1;
  if (frames < opts.minQuietFrames * 4) return { skip: 'too-short' };
  // Frame levels from the mid signal; digital silence does not count.
  const levels = new Float64Array(frames);
  for (let f = 0; f < frames; f++) {
    let e = 0;
    const s = f * hop;
    for (let i = 0; i < n; i += 2) { const m = 0.5 * (left[s + i] + right[s + i]); e += m * m; }
    levels[f] = e / (n / 2);
    if ((f & 1023) === 1023 && typeof yieldToBrowserIfDue === 'function') await yieldToBrowserIfDue();
  }
  const audible = [];
  for (let f = 0; f < frames; f++) if (levels[f] > 1e-12) audible.push(f);
  if (audible.length < opts.minQuietFrames * 4) return { skip: 'mostly-silent' };
  const sorted = audible.map((f) => levels[f]).sort((a, b) => a - b);
  const quietCut = sorted[Math.floor(sorted.length * 0.1)];
  const median = sorted[Math.floor(sorted.length * 0.5)];
  const quietDb = 10 * Math.log10(sorted[Math.floor(sorted.length * 0.05)]);
  if (quietDb < opts.quietFloorDb) return { skip: 'already-quiet', quietDb };
  // The quiet tenth must be clearly quieter than the typical frame, or it is
  // voice, not noise between phrases.
  if (10 * Math.log10(median / quietCut) < 12) return { skip: 'no-pauses', quietDb };
  let quiet = audible.filter((f) => levels[f] <= quietCut);
  if (quiet.length < opts.minQuietFrames) return { skip: 'no-pauses', quietDb };
  if (quiet.length > 400) {
    const step = quiet.length / 400;
    quiet = Array.from({ length: 400 }, (_, k) => quiet[Math.floor(k * step)]);
  }
  const win = vmNrWindow(n);
  const re = new Float64Array(n), im = new Float64Array(n);
  const power = new Float64Array(bins);
  let count = 0;
  for (const f of quiet) {
    const s = f * hop;
    for (let i = 0; i < n; i++) { re[i] = 0.5 * (left[s + i] + right[s + i]) * win[i]; im[i] = 0; }
    fft(re, im);
    count++;
    for (let k = 0; k < bins; k++) power[k] += re[k] * re[k] + im[k] * im[k];
    if ((count & 63) === 0 && typeof yieldToBrowserIfDue === 'function') await yieldToBrowserIfDue();
  }
  for (let k = 0; k < bins; k++) power[k] = Math.max(power[k] / count, 1e-20);
  return { noise: power, quietDb, quietFrames: count };
}

const vmNrWindowCache = new Map();
function vmNrWindow(n) {
  let w = vmNrWindowCache.get(n);
  if (!w) {
    // Periodic Hann: at a quarter-frame hop, analysis x synthesis windows add
    // up to exactly 1.5, so unchanged frames give back the input.
    w = new Float64Array(n);
    for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
    vmNrWindowCache.set(n, w);
  }
  return w;
}

// Reduce steady noise in left/right in place. Returns what it did.
async function vmNoiseReductionInPlace(left, right, sr, params) {
  const opts = Object.assign({}, VM_NR_DEFAULTS, params || {});
  const learned = await vmNrLearnNoise(left, right, sr, opts);
  if (!learned.noise) return { applied: false, reason: learned.skip, quietDb: learned.quietDb };
  const n = vmNrFrameSize(sr), hop = n / 4, bins = n / 2 + 1;
  const len = left.length;
  const win = vmNrWindow(n);
  const floor = Math.pow(10, -opts.reduceDb / 20);
  const release = Math.exp(-hop / (sr * opts.releaseMs / 1000));
  const noise = learned.noise;
  const alpha = opts.ddAlpha;
  const re = new Float64Array(n), im = new Float64Array(n);
  // Last frame's cleaned power over noise, per frequency, and the gain held for the release.
  const prevClean = new Float64Array(bins), held = new Float64Array(bins), gains = new Float64Array(bins);
  // Overlap-add accumulators: one frame of output still being built.
  const accL = new Float64Array(n + hop), accR = new Float64Array(n + hop);
  const norm = 1 / 1.5;
  // Frames start one frame minus one hop before the song, so every sample is
  // covered by four frames; samples outside the song read as zero.
  const first = -(n - hop);
  let sumGain = 0, gainCount = 0;
  for (let s = first; s < len; s += hop) {
    for (let i = 0; i < n; i++) {
      const p = s + i;
      const inside = p >= 0 && p < len;
      re[i] = inside ? left[p] * win[i] : 0;
      im[i] = inside ? right[p] * win[i] : 0;
    }
    // One complex FFT carries both channels: L in the real part, R in the
    // imaginary part. Their mid at bin k is (Z[k] + conj(Z[n-k])) / 2 for L
    // plus the same for R, i.e. the real-input spectra recombined.
    fft(re, im);
    for (let k = 0; k < bins; k++) {
      const j = (n - k) % n;
      // X_L = (Z[k] + conj Z[j]) / 2, X_R = (Z[k] - conj Z[j]) / 2i; mid = (X_L + X_R) / 2.
      const lRe = 0.5 * (re[k] + re[j]), lIm = 0.5 * (im[k] - im[j]);
      const rRe = 0.5 * (im[k] + im[j]), rIm = -0.5 * (re[k] - re[j]);
      const mRe = 0.5 * (lRe + rRe), mIm = 0.5 * (lIm + rIm);
      // Ratio of this frame's power to the noise (a posteriori SNR), and the
      // decision-directed estimate of the voice's own SNR (a priori).
      const post = (mRe * mRe + mIm * mIm) / noise[k];
      const prio = alpha * prevClean[k] + (1 - alpha) * Math.max(post - 1, 0);
      const wiener = prio / (1 + prio);
      prevClean[k] = wiener * wiener * post;
      // Open at once, close over the release time.
      held[k] = wiener > held[k] ? wiener : held[k] * release + wiener * (1 - release);
      const gain = floor + (1 - floor) * held[k];
      gains[k] = gain;
      sumGain += gain; gainCount++;
    }
    for (let k = 0; k < bins; k++) {
      const gain = gains[k];
      re[k] *= gain; im[k] *= gain;
      if (k > 0 && k < n / 2) { re[n - k] *= gain; im[n - k] *= gain; }
    }
    // Inverse FFT by conjugation: ifft(z) = conj(fft(conj(z))) / n.
    for (let i = 0; i < n; i++) im[i] = -im[i];
    fft(re, im);
    const scale = norm / n;
    for (let i = 0; i < n; i++) {
      accL[i] += re[i] * scale * win[i];
      accR[i] += -im[i] * scale * win[i];
    }
    // The first hop of the accumulator is now final (later frames start after
    // it), and every later frame reads only samples after it: write it back.
    for (let i = 0; i < hop; i++) {
      const p = s + i;
      if (p >= 0 && p < len) { left[p] = accL[i]; right[p] = accR[i]; }
    }
    accL.copyWithin(0, hop); accL.fill(0, n);
    accR.copyWithin(0, hop); accR.fill(0, n);
    if (((s - first) / hop & 255) === 255 && typeof yieldToBrowserIfDue === 'function') await yieldToBrowserIfDue();
  }
  // The last frame starts within one hop of the end, so every sample has
  // been written back with all four of its frames.
  return { applied: true, quietDb: learned.quietDb, quietFrames: learned.quietFrames, meanGainDb: 20 * Math.log10(sumGain / Math.max(1, gainCount)) };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { VM_NR_DEFAULTS, vmNrLearnNoise, vmNoiseReductionInPlace, vmNrFrameSize };
}
