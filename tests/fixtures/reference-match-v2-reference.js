// The one-go v2 reference correction as it was before it ran through
// vmCreateReferenceMatchV2Stream (src/reference/reference-match-v2.js), kept
// to check that the stream gives the same samples. Uses the helpers of
// reference-match-v2.js (FIR design, FIR spectrum, VM_REF2_BLOCK).
// Applies the correction at `amount` (0-1). Returns a new AudioBuffer of the
// same length, aligned with the source (the FIR delay is removed); the caller
// runs the final limiter as for v1.
async function applyReferenceMatchV2Reference(source, match, amount) {
  const sr = source.sampleRate, len = source.length, channels = source.numberOfChannels;
  const scale = c => Float64Array.from(c, v => v * amount);
  const midFir = buildReferenceMatchFirV2(match.gridHz, scale(match.midDb), sr);
  const sideFir = buildReferenceMatchFirV2(match.gridHz, scale(match.sideDb), sr);
  const taps = midFir.length, delay = (taps - 1) / 2;
  const n = nextPow2(VM_REF2_BLOCK + taps - 1);
  const hm = vmRef2FirSpectrum(midFir, n), hs = vmRef2FirSpectrum(sideFir, n);

  const left = source.getChannelData(0);
  const right = channels > 1 ? source.getChannelData(1) : null;
  const out = audioCtx.createBuffer(channels, len, sr);
  const outL = out.getChannelData(0), outR = channels > 1 ? out.getChannelData(1) : null;
  // Overlap-add tails for Mid (re) and Side (im), indexed in convolution time.
  const tailM = new Float64Array(n), tailS = new Float64Array(n);
  const re = new Float64Array(n), im = new Float64Array(n);
  const zr = new Float64Array(n), zi = new Float64Array(n);

  let blocks = 0;
  for (let start = 0; start < len + delay; start += VM_REF2_BLOCK) {
    re.fill(0); im.fill(0);
    const end = Math.min(len, start + VM_REF2_BLOCK);
    for (let i = start; i < end; i++) {
      const l = left[i], r = right ? right[i] : l;
      re[i - start] = (l + r) * 0.5;
      im[i - start] = (l - r) * 0.5;
    }
    fft(re, im);
    for (let k = 0; k < n; k++) {
      const nk = (n - k) % n;
      // M_k = (X_k + conj(X_-k)) / 2, S_k = (X_k - conj(X_-k)) / (2j)
      const mr = (re[k] + re[nk]) * 0.5, mi = (im[k] - im[nk]) * 0.5;
      const sr_ = (im[k] + im[nk]) * 0.5, si = (re[nk] - re[k]) * 0.5;
      const ymr = mr * hm.re[k] - mi * hm.im[k], ymi = mr * hm.im[k] + mi * hm.re[k];
      const ysr = sr_ * hs.re[k] - si * hs.im[k], ysi = sr_ * hs.im[k] + si * hs.re[k];
      // Z = Ym + j*Ys, conjugated for the inverse transform via the forward FFT.
      zr[k] = ymr - ysi;
      zi[k] = -(ymi + ysr);
    }
    fft(zr, zi);
    // zr/n = mid output, -zi/n = side output for convolution times start..start+n-1.
    for (let i = 0; i < n; i++) {
      const t = start + i;
      const m = zr[i] / n + tailM[i], sd = -zi[i] / n + tailS[i];
      if (i < VM_REF2_BLOCK) {
        const o = t - delay;
        if (o >= 0 && o < len) {
          if (outR) { outL[o] = m + sd; outR[o] = m - sd; } else outL[o] = m;
        }
      } else {
        tailM[i - VM_REF2_BLOCK] = m; tailS[i - VM_REF2_BLOCK] = sd;
      }
    }
    // Shift: the part beyond one block becomes the next block's tail.
    tailM.fill(0, n - VM_REF2_BLOCK); tailS.fill(0, n - VM_REF2_BLOCK);
    if (++blocks % 16 === 0) await yieldToBrowserIfDue();
  }
  return out;
}
