// App-side convolution reverb (same result whether a song is rendered in one
// go or in segments).
//
// The browser's ConvolverNode gives slightly different output when the same
// signal is rendered in pieces (WebKit: up to about -49 dBFS, measured in
// tests/mix-reverb-seam-measurement.cjs), so a segmented Mix render could not
// be checked sample by sample. This convolver works on a fixed block grid
// counted from the start of the song: every output block is the same sum of
// the same products in the same order, so a segment that starts far enough
// back (vmAppConvolverRunUpFrames) gives bit-identical samples.
//
// Gain follows the Web Audio spec's ConvolverNode normalization, and stereo
// input with a stereo impulse is filtered channel by channel (left with
// impulse channel 0, right with channel 1), as ConvolverNode does.
//
// Uniformly partitioned overlap-save in the frequency domain, Float64 FFT.
// Both channels share one complex FFT (left in the real part, right in the
// imaginary part), and several impulses on the same input share the forward
// FFT.

const VM_APP_CONVOLVER_BLOCK = 16384;

function vmConvolverNormalizationScale(channels, sampleRate) {
  // Web Audio spec, "ConvolverNode: normalization". Chromium and WebKit use
  // -58 dB (0.0012589...), not the rounded 0.00125; measured gain ratio
  // 1.00715 before this was matched.
  const GainCalibration = Math.pow(10, -58 * 0.05);
  const GainCalibrationSampleRate = 44100;
  const MinPower = 0.000125;
  let power = 0;
  let length = 0;
  for (const data of channels) {
    length = data.length;
    for (let i = 0; i < data.length; i++) power += data[i] * data[i];
  }
  power = Math.sqrt(power / (channels.length * length));
  if (!Number.isFinite(power) || power < MinPower) power = MinPower;
  let scale = (1 / power) * GainCalibration;
  if (sampleRate) scale *= GainCalibrationSampleRate / sampleRate;
  if (channels.length === 4) scale *= 0.5;
  return scale;
}

const vmAppFftCache = new Map();
function vmAppFftTables(n) {
  let t = vmAppFftCache.get(n);
  if (t) return t;
  const bits = Math.round(Math.log2(n));
  const rev = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    let r = 0;
    for (let b = 0, x = i; b < bits; b++, x >>= 1) r = (r << 1) | (x & 1);
    rev[i] = r;
  }
  const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) {
    cos[i] = Math.cos((2 * Math.PI * i) / n);
    sin[i] = Math.sin((2 * Math.PI * i) / n);
  }
  t = { rev, cos, sin };
  vmAppFftCache.set(n, t);
  return t;
}

// In-place radix-2 FFT. inverse=true uses the conjugate twiddles and does not
// scale (the caller folds 1/n into its impulse spectra).
function vmAppFft(re, im, inverse) {
  const n = re.length;
  const { rev, cos, sin } = vmAppFftTables(n);
  for (let i = 0; i < n; i++) {
    const j = rev[i];
    if (j > i) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  const sign = inverse ? 1 : -1;
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const step = n / size;
    for (let start = 0; start < n; start += size) {
      for (let k = 0, w = 0; k < half; k++, w += step) {
        const wr = cos[w], wi = sign * sin[w];
        const a = start + k, b = a + half;
        const xr = re[b] * wr - im[b] * wi;
        const xi = re[b] * wi + im[b] * wr;
        re[b] = re[a] - xr; im[b] = im[a] - xi;
        re[a] += xr; im[a] += xi;
      }
    }
  }
}

// Impulse spectra for one stereo impulse: per partition, the left and right
// channel spectra, bins 0..n/2 only (the signals are real), stored as
// Float32 to keep the working memory small (a 5.4 s room impulse at 44.1 kHz
// takes about 2 MB). Scaled by normalization / n.
// `gain`, when given, replaces the ConvolverNode normalization (for an
// impulse that already carries its gain).
function vmPrepareAppImpulse(impulseChannels, sampleRate, block = VM_APP_CONVOLVER_BLOCK, gain = null) {
  const n = block * 2;
  const bins = block + 1;
  const chans = impulseChannels.length === 1 ? [impulseChannels[0], impulseChannels[0]] : impulseChannels;
  const scale = (gain == null ? vmConvolverNormalizationScale(impulseChannels, sampleRate) : gain) / n;
  const len = chans[0].length;
  const parts = Math.max(1, Math.ceil(len / block));
  const re = new Float64Array(n), im = new Float64Array(n);
  const spectra = [];
  for (let p = 0; p < parts; p++) {
    const pair = [];
    for (let ch = 0; ch < 2; ch++) {
      re.fill(0); im.fill(0);
      const src = chans[ch];
      const end = Math.min(len, (p + 1) * block);
      for (let i = p * block; i < end; i++) re[i - p * block] = src[i] * scale;
      vmAppFft(re, im, false);
      pair.push({ re: Float32Array.from(re.subarray(0, bins)), im: Float32Array.from(im.subarray(0, bins)) });
    }
    spectra.push(pair);
  }
  return { block, n, parts, length: len, spectra };
}

function vmAppImpulseBytes(imp) {
  return imp.parts * 2 * 2 * (imp.block + 1) * 4;
}

// Frames a segment has to start before its first kept frame so that its
// output equals the one-go output exactly.
function vmAppConvolverRunUpFrames(impulses) {
  let parts = 1, block = VM_APP_CONVOLVER_BLOCK;
  for (const imp of impulses) { parts = Math.max(parts, imp.parts); block = imp.block; }
  return (parts + 1) * block;
}

// Working memory of vmAppConvolveStereo besides its outputs (bytes).
function vmAppConvolverWorkingBytes(impulses) {
  if (!impulses.length) return 0;
  const block = impulses[0].block;
  const maxParts = impulses.reduce((m, imp) => Math.max(m, imp.parts), 1);
  const ring = maxParts * 4 * (block + 1) * 4;
  const scratch = 4 * 2 * block * 8 + 2 * block * 8;
  return ring + scratch + impulses.reduce((sum, imp) => sum + vmAppImpulseBytes(imp), 0);
}

// Convolve stereo input (inL, inR, Float32Array) with each prepared impulse.
// `startFrame` is the input's position in the song; it must be a multiple of
// the block size so the block grid stays the same for every segment.
// `emit(q, base, wetL, wetR, count)` receives each finished block of impulse q
// (Float64Array views, valid only during the call) for frames
// [base, base + count) of the input. The input may be overwritten from inside
// emit for frames up to base + count (the convolver keeps its own copy of the
// block it still needs).
async function vmAppConvolveStereoBlocks(inL, inR, impulses, startFrame, emit) {
  if (!impulses.length) return;
  const block = impulses[0].block;
  const n = block * 2;
  const bins = block + 1;
  if (startFrame % block !== 0) throw new Error('vmAppConvolveStereo: startFrame must be on the block grid');
  const len = inL.length;
  const blocks = Math.ceil(len / block);
  const maxParts = impulses.reduce((m, imp) => Math.max(m, imp.parts), 1);
  // Ring of the latest input spectra (bins 0..n/2), per channel.
  const ring = [];
  for (let i = 0; i < maxParts; i++) {
    ring.push({ lr: new Float32Array(bins), li: new Float32Array(bins), rr: new Float32Array(bins), ri: new Float32Array(bins) });
  }
  const prevL = new Float64Array(block), prevR = new Float64Array(block);
  const zr = new Float64Array(n), zi = new Float64Array(n);
  const yr = new Float64Array(n), yi = new Float64Array(n);
  for (let b = 0; b < blocks; b++) {
    // Overlap-save input window: previous block + this block.
    const base = b * block;
    for (let i = 0; i < block; i++) { zr[i] = prevL[i]; zi[i] = prevR[i]; }
    for (let i = 0; i < block; i++) {
      const idx = base + i;
      const ok = idx < len;
      const l = ok ? inL[idx] : 0, r = ok ? inR[idx] : 0;
      zr[block + i] = l; zi[block + i] = r;
      prevL[i] = l; prevR[i] = r;
    }
    vmAppFft(zr, zi, false);
    const slot = ring[b % maxParts];
    // Split the packed spectrum into the left and right channel spectra.
    for (let k = 0; k < bins; k++) {
      const m = (n - k) & (n - 1);
      const ar = zr[k], ai = zi[k], br = zr[m], bi = -zi[m];
      slot.lr[k] = 0.5 * (ar + br); slot.li[k] = 0.5 * (ai + bi);
      slot.rr[k] = 0.5 * (ai - bi); slot.ri[k] = -0.5 * (ar - br);
    }
    const count = Math.min(block, len - base);
    for (let q = 0; q < impulses.length; q++) {
      const imp = impulses[q];
      yr.fill(0); yi.fill(0);
      for (let p = 0; p < imp.parts && p <= b; p++) {
        const x = ring[(b - p) % maxParts];
        const hl = imp.spectra[p][0], hr = imp.spectra[p][1];
        for (let k = 0; k < bins; k++) {
          // Left product goes to the real part, right product to the
          // imaginary part (Y = YL + i*YR), so one inverse FFT gives both.
          const plr = x.lr[k] * hl.re[k] - x.li[k] * hl.im[k];
          const pli = x.lr[k] * hl.im[k] + x.li[k] * hl.re[k];
          const prr = x.rr[k] * hr.re[k] - x.ri[k] * hr.im[k];
          const pri = x.rr[k] * hr.im[k] + x.ri[k] * hr.re[k];
          yr[k] += plr - pri;
          yi[k] += pli + prr;
          if (k > 0 && k < block) {
            // Bin n-k: conj(YL) + i*conj(YR).
            const m = n - k;
            yr[m] += plr + pri;
            yi[m] += prr - pli;
          }
        }
      }
      vmAppFft(yr, yi, true);
      emit(q, base, yr.subarray(block, block + count), yi.subarray(block, block + count), count);
    }
    // Hand control back to the page now and then (same helper as the other
    // long DSP loops); the numbers do not depend on it.
    if (typeof yieldToBrowserIfDue === 'function') await yieldToBrowserIfDue();
  }
}

// Convenience form: resolves to, per impulse, [outL, outR] (Float32Array, same
// length as the input).
async function vmAppConvolveStereo(inL, inR, impulses, startFrame = 0) {
  const len = inL.length;
  const outs = impulses.map(() => [new Float32Array(len), new Float32Array(len)]);
  await vmAppConvolveStereoBlocks(inL, inR, impulses, startFrame, (q, base, wl, wr, count) => {
    const [oL, oR] = outs[q];
    for (let i = 0; i < count; i++) { oL[base + i] = wl[i]; oR[base + i] = wr[i]; }
  });
  return outs;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { VM_APP_CONVOLVER_BLOCK, vmConvolverNormalizationScale, vmAppFft, vmPrepareAppImpulse, vmAppImpulseBytes, vmAppConvolverRunUpFrames, vmAppConvolverWorkingBytes, vmAppConvolveStereoBlocks, vmAppConvolveStereo };
}
