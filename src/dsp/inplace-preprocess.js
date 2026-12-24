// In-place versions of the Mix preprocessing steps (applyPreProcessingSteps
// in src/render/vocal-render.js), for the split Mix render used when a long
// song would not fit the phone memory limit.
//
// Each function writes its result over its input arrays instead of making
// new full-length arrays, and the band filters the steps listen to are run a
// chunk at a time instead of over the whole song. The arithmetic is the same
// as the original step, in the same order, so the samples are the same:
// tests/inplace-preprocess-equivalence.cjs checks every step against the
// original, bit for bit, on both the WASM and the JS filter paths.
//
// Where a step reads samples it has already rewritten (click reduction, clip
// repair), the original values it still needs are kept on the side.
// Breath control and the gain rider look at the whole song first; they keep
// only their small per-frame tables, then apply the gain in place.

const VM_INPLACE_CHUNK = 65536;

// RBJ biquad coefficients exactly as biquadHighpassCooperative /
// biquadBandpassCooperative compute them.
function vmInplaceHighpassCoeffs(sr, freqHz, q) {
  q = q || 0.7071;
  const w0 = 2 * Math.PI * freqHz / sr;
  const alpha = Math.sin(w0) / (2 * q);
  const cosw0 = Math.cos(w0);
  const b0 = (1 + cosw0) / 2, b1 = -(1 + cosw0), b2 = (1 + cosw0) / 2;
  const a0 = 1 + alpha, a1 = -2 * cosw0, a2 = 1 - alpha;
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
}

function vmInplaceBandpassCoeffs(sr, freqHz, q) {
  const w0 = 2 * Math.PI * freqHz / sr;
  const alpha = Math.sin(w0) / (2 * q);
  const b0 = alpha, b1 = 0, b2 = -alpha;
  const a0 = 1 + alpha, a1 = -2 * Math.cos(w0), a2 = 1 - alpha;
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
}

// A biquad that keeps its state between chunks. It takes the same route as
// the whole-array filter (the WASM kernel when it is available, otherwise the
// same JS loop), and the WASM kernel's state is saved and restored around
// each call, so a song filtered chunk by chunk gives the whole-array output.
async function vmCreateStreamingBiquad(coeffs) {
  const runtime = typeof vmEnsureWasmDspRuntime === 'function' ? await vmEnsureWasmDspRuntime() : null;
  const out = new Float32Array(VM_INPLACE_CHUNK);
  if (runtime) {
    const state = new Uint8Array(32);
    return {
      process(input) {
        const len = input.length;
        if (len > VM_INPLACE_CHUNK) throw new Error('streaming biquad chunk too long');
        const scratchPtr = runtime.heapBase;
        const statePtr = (scratchPtr + VM_INPLACE_CHUNK * 4 + 15) & ~15;
        vmEnsureWasmMemory(runtime, (statePtr - runtime.heapBase) + 32 + 16);
        new Uint8Array(runtime.memory.buffer, statePtr, 32).set(state);
        const scratch = new Float32Array(runtime.memory.buffer, scratchPtr, len);
        scratch.set(input);
        runtime.exports.vm_biquad_process(scratchPtr, len, coeffs.b0, coeffs.b1, coeffs.b2, coeffs.a1, coeffs.a2, statePtr);
        out.set(new Float32Array(runtime.memory.buffer, scratchPtr, len));
        state.set(new Uint8Array(runtime.memory.buffer, statePtr, 32));
        return out.subarray(0, len);
      }
    };
  }
  const nb0 = coeffs.b0, nb1 = coeffs.b1, nb2 = coeffs.b2, na1 = coeffs.a1, na2 = coeffs.a2;
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  return {
    process(input) {
      const len = input.length;
      for (let i = 0; i < len; i++) {
        const x0 = input[i];
        const y0 = nb0 * x0 + nb1 * x1 + nb2 * x2 - na1 * y1 - na2 * y2;
        out[i] = y0;
        x2 = x1; x1 = x0; y2 = y1; y1 = y0;
      }
      return out.subarray(0, len);
    }
  };
}

async function vmInplaceYield() {
  if (typeof yieldToBrowserIfDue === 'function') await yieldToBrowserIfDue();
}

// applyGainRidingStereoCooperative
async function vmGainRiderInPlace(left, right, sr, params) {
  const n = Math.min(left.length, right.length);
  const frame = Math.max(64, Math.round(sr * 0.02));
  const hop = Math.max(32, Math.round(sr * 0.01));
  const targetDb = params.targetDb ?? -20;
  const gateDb = params.gateDb ?? -42;
  const maxBoostDb = Math.min(4.0, Math.max(0, params.maxBoostDb ?? 2.5));
  const desired = new Float32Array(Math.ceil(n / hop) + 1);
  let k = 0;
  for (let start = 0; start < n; k++, start += hop) {
    const end = Math.min(n, start + frame);
    let eL = 0, eR = 0;
    for (let i = start; i < end; i++) {
      eL += left[i] * left[i];
      eR += right[i] * right[i];
    }
    const denom = Math.max(1, end - start);
    const rL = Math.sqrt(eL / denom);
    const rR = Math.sqrt(eR / denom);
    const linkedRms = Math.max(rL, rR);
    const db = dbfs(linkedRms);
    let boost = 0;
    if (db > gateDb && db < targetDb) boost = Math.min(maxBoostDb, (targetDb - db) * 0.45);
    desired[k] = Math.pow(10, boost / 20);
    if ((k & 127) === 0 && k > 0) await vmInplaceYield();
  }
  const atk = Math.exp(-1 / (sr * 0.035));
  const rel = Math.exp(-1 / (sr * 0.18));
  let g = 1;
  for (let i = 0; i < n; i++) {
    const pos = i / hop;
    const ki = Math.floor(pos);
    const t = pos - ki;
    const dg = (desired[ki] || 1) * (1 - t)
      + (desired[Math.min(desired.length - 1, ki + 1)] || 1) * t;
    const c = dg > g ? atk : rel;
    g = c * g + (1 - c) * dg;
    left[i] = left[i] * g;
    right[i] = right[i] * g;
    if ((i & 131071) === 0 && i > 0) await vmInplaceYield();
  }
}

// applySibilanceAwareExciterStereoCooperative
async function vmSibilanceExciterInPlace(left, right, sr, opts) {
  opts = opts || {};
  const freqHz = opts.freqHz != null ? opts.freqHz : 10000;
  const drive = opts.driveDb != null ? opts.driveDb / 10 : 0.4;
  const mix = opts.mix != null ? opts.mix : 0.16;
  const sibLo = opts.sibLoHz != null ? opts.sibLoHz : 5000;
  const sibHi = opts.sibHiHz != null ? opts.sibHiHz : 9000;
  const duckAmount = opts.duckAmount != null ? opts.duckAmount : 0.75;
  const ratioStart = opts.ratioStart != null ? opts.ratioStart : 0.10;
  const ratioRange = opts.ratioRange != null ? opts.ratioRange : 0.15;
  const hpC = vmInplaceHighpassCoeffs(sr, freqHz);
  const sibCenter = Math.sqrt(sibLo * sibHi);
  const bpC = vmInplaceBandpassCoeffs(sr, sibCenter, 1.2);
  const hiLF = await vmCreateStreamingBiquad(hpC), hiRF = await vmCreateStreamingBiquad(hpC);
  const sibLF = await vmCreateStreamingBiquad(bpC), sibRF = await vmCreateStreamingBiquad(bpC);
  const n = Math.min(left.length, right.length);
  const k = 1 + Math.max(0, drive) * 8;
  const tanhK = Math.tanh(k);
  const attack = Math.exp(-1 / (sr * 0.002));
  const release = Math.exp(-1 / (sr * 0.05));
  let sibEnv = 0, fullEnv = 0;
  const hiL = new Float32Array(VM_INPLACE_CHUNK), hiR = new Float32Array(VM_INPLACE_CHUNK);
  const sibL = new Float32Array(VM_INPLACE_CHUNK), sibR = new Float32Array(VM_INPLACE_CHUNK);
  for (let a = 0; a < n; a += VM_INPLACE_CHUNK) {
    const b = Math.min(n, a + VM_INPLACE_CHUNK);
    hiL.set(hiLF.process(left.subarray(a, b)));
    hiR.set(hiRF.process(right.subarray(a, b)));
    sibL.set(sibLF.process(left.subarray(a, b)));
    sibR.set(sibRF.process(right.subarray(a, b)));
    for (let i = a; i < b; i++) {
      const j = i - a;
      const as = Math.max(Math.abs(sibL[j]), Math.abs(sibR[j]));
      const af = Math.max(Math.abs(left[i]), Math.abs(right[i]));
      const cs = as > sibEnv ? attack : release;
      sibEnv = cs * sibEnv + (1 - cs) * as;
      const cf = af > fullEnv ? attack : release;
      fullEnv = cf * fullEnv + (1 - cf) * af;
      const spectralRatio = fullEnv > 1e-6 ? sibEnv / fullEnv : 0;
      const duck = Math.max(0, Math.min(1, (spectralRatio - ratioStart) / ratioRange));
      const wetGain = mix * (1 - duckAmount * duck);
      const wetL = Math.tanh(hiL[j] * k) / tanhK;
      const wetR = Math.tanh(hiR[j] * k) / tanhK;
      left[i] = left[i] + wetL * wetGain;
      right[i] = right[i] + wetR * wetGain;
    }
    await vmInplaceYield();
  }
}

// repairClippingStereoCooperative. A run can start right after the previous
// one, and then its slope reads the previous run's last sample, which has
// been rewritten here: its original value is kept for that case.
async function vmClipRepairInPlace(left, right, opts) {
  opts = opts || {};
  const threshold = opts.threshold != null ? opts.threshold : 0.985;
  const minRun = opts.minRun != null ? opts.minRun : 3;
  const maxRun = opts.maxRunSamples != null ? opts.maxRunSamples : 220;
  const n = Math.min(left.length, right.length);
  let prevLast = -1; // index of the last sample of the previous run
  let prevLastL = 0, prevLastR = 0;

  function original(source, idx, saved) { return idx === prevLast ? saved : source[idx]; }

  function repairOneChannel(source, start, end, saved) {
    const len = end - start;
    const i0 = start - 1, i1 = end;
    if (len > maxRun || i0 < 1 || i1 >= source.length - 1) return false;
    const y0 = source[i0], y1 = source[i1];
    const d0 = y0 - original(source, i0 - 1, saved);
    const sign = Math.abs(source[start]) >= threshold
      ? (source[start] >= 0 ? 1 : -1)
      : (y0 >= 0 ? 1 : -1);
    const peakEstimate = Math.abs(y0) + Math.abs(d0) * (len / 2);
    const peakAbs = Math.min(peakEstimate, Math.max(Math.abs(y0), 1e-6) * 1.6);
    for (let k = 0; k < len; k++) {
      const t = (k + 1) / (len + 1);
      const bump = Math.sin(Math.PI * t);
      const linear = y0 + (y1 - y0) * t;
      source[start + k] = linear + sign * (peakAbs - Math.abs(y0)) * bump;
    }
    return true;
  }

  let i = 0;
  while (i < n) {
    const clipL = Math.abs(left[i]) >= threshold;
    const clipR = Math.abs(right[i]) >= threshold;
    if (clipL || clipR) {
      let j = i;
      let lCount = 0, rCount = 0;
      while (j < n && (Math.abs(left[j]) >= threshold || Math.abs(right[j]) >= threshold)) {
        if (Math.abs(left[j]) >= threshold) lCount++;
        if (Math.abs(right[j]) >= threshold) rCount++;
        j++;
        if ((j & 131071) === 0) await vmInplaceYield();
      }
      if (j - i >= minRun) {
        const savedL = prevLastL, savedR = prevLastR;
        const lastL = left[j - 1], lastR = right[j - 1];
        if (lCount >= minRun) repairOneChannel(left, i, j, savedL);
        if (rCount >= minRun) repairOneChannel(right, i, j, savedR);
        prevLast = j - 1; prevLastL = lastL; prevLastR = lastR;
      }
      i = j;
    } else {
      i++;
    }
    if ((i & 131071) === 0 && i > 0) await vmInplaceYield();
  }
}

// applyReverbTailGateStereoCooperative
async function vmReverbTailGateInPlace(left, right, sr, opts) {
  opts = opts || {};
  const thresholdDropDb = opts.thresholdDropDb != null ? opts.thresholdDropDb : 14;
  const reduceTo = opts.reduceTo != null ? opts.reduceTo : 0.35;
  const attackMs = opts.attackMs != null ? opts.attackMs : 3;
  const releaseMs = opts.releaseMs != null ? opts.releaseMs : 120;
  const n = Math.min(left.length, right.length);
  const fastAttack = Math.exp(-1 / (sr * 0.002));
  const fastRelease = Math.exp(-1 / (sr * 0.03));
  const peakDecay = Math.exp(-1 / (sr * 0.4));
  const gateAttack = Math.exp(-1 / (sr * (attackMs / 1000)));
  const gateRelease = Math.exp(-1 / (sr * (releaseMs / 1000)));
  let fastEnv = 0, peakRef = 0, gain = 1;
  for (let i = 0; i < n; i++) {
    const a = Math.max(Math.abs(left[i]), Math.abs(right[i]));
    const cf = a > fastEnv ? fastAttack : fastRelease;
    fastEnv = cf * fastEnv + (1 - cf) * a;
    if (fastEnv > peakRef) peakRef = fastEnv;
    else peakRef = peakDecay * peakRef + (1 - peakDecay) * fastEnv;
    const dropDb = dbfs(peakRef) - dbfs(fastEnv);
    const targetGain = dropDb > thresholdDropDb ? reduceTo : 1;
    const c = targetGain < gain ? gateAttack : gateRelease;
    gain = c * gain + (1 - c) * targetGain;
    left[i] = left[i] * gain;
    right[i] = right[i] * gain;
    if ((i & 131071) === 0 && i > 0) await vmInplaceYield();
  }
}

// applyExpanderStereoCooperative
async function vmExpanderInPlace(left, right, sr, thresholdDb, ratio, attackMs, releaseMs) {
  const n = Math.min(left.length, right.length);
  const attack = Math.exp(-1 / (sr * attackMs / 1000));
  const release = Math.exp(-1 / (sr * releaseMs / 1000));
  const thresholdLin = Math.pow(10, thresholdDb / 20);
  let level = 0;
  let gain = 1;
  for (let i = 0; i < n; i++) {
    const absVal = Math.max(Math.abs(left[i]), Math.abs(right[i]));
    const coef = absVal > level ? attack : release;
    level = coef * level + (1 - coef) * absVal;
    let targetGain = 1;
    if (level < thresholdLin && level > 1e-9) targetGain = Math.pow(level / thresholdLin, ratio - 1);
    gain = targetGain;
    left[i] = left[i] * gain;
    right[i] = right[i] * gain;
    if ((i & 131071) === 0 && i > 0) await vmInplaceYield();
  }
}

// applyClickReductionStereoCooperative. The detector reads the original
// samples around each position while earlier clicks have already lowered
// some of them, so the lowered values wait in a small ring and are written
// back only once no later click can read or touch that position.
async function vmClickReductionInPlace(left, right, sr) {
  const n = Math.min(left.length, right.length);
  const windowSize = Math.max(1, Math.round(sr * 0.002));
  let size = 1;
  while (size < 2 * windowSize + 8) size <<= 1;
  const mask = size - 1;
  const ringL = new Float32Array(size), ringR = new Float32Array(size);
  let filled = 0; // positions [done, filled) are in the ring
  let done = 0;
  function finalizeBelow(limit) {
    for (; done < limit && done < filled; done++) {
      left[done] = ringL[done & mask];
      right[done] = ringR[done & mask];
    }
    if (done < limit) done = Math.min(limit, n);
    if (filled < done) filled = done;
  }
  function fillThrough(last) {
    for (; filled <= last && filled < n; filled++) {
      ringL[filled & mask] = left[filled];
      ringR[filled & mask] = right[filled];
    }
  }
  for (let i = windowSize; i < n - windowSize - 1; i++) {
    const diL = Math.abs(left[i] - left[i - 1]), doL = Math.abs(left[i + 1] - left[i]), laL = (Math.abs(left[i - windowSize]) + Math.abs(left[i + windowSize])) / 2;
    const diR = Math.abs(right[i] - right[i - 1]), doR = Math.abs(right[i + 1] - right[i]), laR = (Math.abs(right[i - windowSize]) + Math.abs(right[i + windowSize])) / 2;
    const clickL = diL > 0.45 && doL > 0.3 && diL > laL * 10 + 0.05;
    const clickR = diR > 0.45 && doR > 0.3 && diR > laR * 10 + 0.05;
    if (clickL || clickR) {
      finalizeBelow(i - windowSize);
      fillThrough(i + windowSize);
      for (let k = -windowSize; k <= windowSize; k++) {
        const idx = i + k; if (idx < 0 || idx >= n) continue;
        const w = 1 - Math.abs(k) / windowSize, gain = 1 - 0.6 * w;
        ringL[idx & mask] *= gain; ringR[idx & mask] *= gain;
      }
      i += Math.max(1, Math.floor(windowSize / 2));
    }
    if ((i & 131071) === 0 && i > 0) await vmInplaceYield();
  }
  finalizeBelow(n);
}

// applyDynamicResonanceControlStereoCooperative
async function vmDynamicEqInPlace(left, right, sr, freqHz, q, thresholdRatio, maxCutDb) {
  const bpC = vmInplaceBandpassCoeffs(sr, freqHz, q);
  const bandLF = await vmCreateStreamingBiquad(bpC), bandRF = await vmCreateStreamingBiquad(bpC);
  const n = Math.min(left.length, right.length);
  const attack = Math.exp(-1 / (sr * 0.01));
  const release = Math.exp(-1 / (sr * 0.15));
  let bandLevel = 0, fullLevel = 0;
  const maxCutLin = 1 - Math.pow(10, -maxCutDb / 20);
  const bandL = new Float32Array(VM_INPLACE_CHUNK), bandR = new Float32Array(VM_INPLACE_CHUNK);
  for (let a = 0; a < n; a += VM_INPLACE_CHUNK) {
    const b = Math.min(n, a + VM_INPLACE_CHUNK);
    bandL.set(bandLF.process(left.subarray(a, b)));
    bandR.set(bandRF.process(right.subarray(a, b)));
    for (let i = a; i < b; i++) {
      const j = i - a;
      const ab = Math.max(Math.abs(bandL[j]), Math.abs(bandR[j]));
      const af = Math.max(Math.abs(left[i]), Math.abs(right[i]));
      const coefB = ab > bandLevel ? attack : release;
      bandLevel = coefB * bandLevel + (1 - coefB) * ab;
      const coefF = af > fullLevel ? attack : release;
      fullLevel = coefF * fullLevel + (1 - coefF) * af;
      const ratioNow = fullLevel > 1e-6 ? bandLevel / fullLevel : 0;
      let reduction = 0;
      if (ratioNow > thresholdRatio) {
        const excess = Math.min((ratioNow - thresholdRatio) / Math.max(thresholdRatio, 1e-6), 1);
        reduction = maxCutLin * excess;
      }
      left[i] = left[i] - bandL[j] * reduction;
      right[i] = right[i] - bandR[j] * reduction;
    }
    await vmInplaceYield();
  }
}

// applyPrecisionDeEsserStereoCooperative
async function vmPrecisionDeEsserInPlace(left, right, sr, params) {
  params = params || {};
  const freqHz = Math.max(3500, Math.min(sr * 0.45, params.freqHz || 6500));
  const thresholdDb = Number.isFinite(params.thresholdDb) ? params.thresholdDb : -26;
  const ratio = Math.max(1, Number.isFinite(params.ratio) ? params.ratio : 4);
  const kneeDb = 4;
  const maxReductionDb = Number.isFinite(params.maxReductionDb) ? params.maxReductionDb : 9; // D508: Harmony uses more
  const hpC = vmInplaceHighpassCoeffs(sr, freqHz, 0.7071);
  const detLF = await vmCreateStreamingBiquad(hpC), detRF = await vmCreateStreamingBiquad(hpC);
  const n = Math.min(left.length, right.length);
  const envAttack = Math.exp(-1 / (sr * 0.0007));
  const envRelease = Math.exp(-1 / (sr * 0.035));
  const fullAttack = Math.exp(-1 / (sr * 0.0012));
  const fullRelease = Math.exp(-1 / (sr * 0.050));
  const gainAttack = Math.exp(-1 / (sr * 0.0006));
  const gainRelease = Math.exp(-1 / (sr * 0.040));
  const ratioStart = 0.16;
  const ratioFull = 0.34;
  let env = 0, fullEnv = 0, gain = 1;
  const detL = new Float32Array(VM_INPLACE_CHUNK), detR = new Float32Array(VM_INPLACE_CHUNK);
  for (let a = 0; a < n; a += VM_INPLACE_CHUNK) {
    const b = Math.min(n, a + VM_INPLACE_CHUNK);
    detL.set(detLF.process(left.subarray(a, b)));
    detR.set(detRF.process(right.subarray(a, b)));
    for (let i = a; i < b; i++) {
      const j = i - a;
      const x = Math.max(Math.abs(detL[j]), Math.abs(detR[j]));
      const ec = x > env ? envAttack : envRelease;
      env = ec * env + (1 - ec) * x;
      const fullA = Math.max(Math.abs(left[i]), Math.abs(right[i]));
      const fc = fullA > fullEnv ? fullAttack : fullRelease;
      fullEnv = fc * fullEnv + (1 - fc) * fullA;
      const levelDb = 20 * Math.log10(Math.max(env, 1e-12));
      let reductionDb = vmCompressorGainDbSoftKnee(levelDb, thresholdDb, ratio, kneeDb);
      reductionDb = Math.max(-maxReductionDb, reductionDb);
      const spectralRatio = fullEnv > 1e-9 ? env / fullEnv : 0;
      const selectivity = Math.max(0, Math.min(1,
        (spectralRatio - ratioStart) / Math.max(1e-6, ratioFull - ratioStart)
      ));
      const targetGain = Math.pow(10, (reductionDb * selectivity) / 20);
      const gc = targetGain < gain ? gainAttack : gainRelease;
      gain = gc * gain + (1 - gc) * targetGain;
      left[i] = left[i] * gain;
      right[i] = right[i] * gain;
    }
    await vmInplaceYield();
  }
}

// applyPrecisionCompressorStereoCooperative
async function vmPrecisionCompressorInPlace(left, right, sr, params) {
  params = params || {};
  const thresholdDb = Number.isFinite(params.thresholdDb) ? params.thresholdDb : -18;
  const ratio = Math.max(1, Number.isFinite(params.ratio) ? params.ratio : 3);
  const attackMs = Math.max(0.2, Number.isFinite(params.attackMs) ? params.attackMs : 8);
  const releaseMs = Math.max(10, Number.isFinite(params.releaseMs) ? params.releaseMs : 120);
  const n = Math.min(left.length, right.length);
  const s1ThresholdDb = thresholdDb + 4;
  const s1Ratio = Math.min(2.5, ratio);
  const s1AttackMs = 2;
  const s1ReleaseMs = Math.max(50, releaseMs * 0.6);
  const s1KneeDb = 6;
  const s2ThresholdDb = thresholdDb;
  const s2Ratio = ratio;
  const s2AttackMs = attackMs;
  const s2ReleaseMs = releaseMs;
  const s2KneeDb = 8;
  const detAttack = Math.exp(-1 / (sr * 0.0015));
  const detRelease = Math.exp(-1 / (sr * 0.060));
  const rmsAttack = Math.exp(-1 / (sr * 0.010));
  const rmsRelease = Math.exp(-1 / (sr * 0.090));
  const s1GainAttack = Math.exp(-1 / (sr * (s1AttackMs / 1000)));
  const s1GainRelease = Math.exp(-1 / (sr * (s1ReleaseMs / 1000)));
  const s2GainAttack = Math.exp(-1 / (sr * (s2AttackMs / 1000)));
  const s2GainRelease = Math.exp(-1 / (sr * (s2ReleaseMs / 1000)));
  let env1 = 0;
  let rmsPower2 = 0;
  let gain1 = 1, gain2 = 1;
  for (let i = 0; i < n; i++) {
    const det1 = Math.max(Math.abs(left[i]), Math.abs(right[i]));
    const e1c = det1 > env1 ? detAttack : detRelease;
    env1 = e1c * env1 + (1 - e1c) * det1;
    const level1Db = 20 * Math.log10(Math.max(env1, 1e-12));
    const gain1Db = vmCompressorGainDb(level1Db, s1ThresholdDb, s1Ratio, s1KneeDb);
    const targetGain1 = Math.pow(10, gain1Db / 20);
    const g1c = targetGain1 < gain1 ? s1GainAttack : s1GainRelease;
    gain1 = g1c * gain1 + (1 - g1c) * targetGain1;
    const stage1L = left[i] * gain1;
    const stage1R = right[i] * gain1;
    const power2 = Math.max(stage1L * stage1L, stage1R * stage1R);
    const rc = power2 > rmsPower2 ? rmsAttack : rmsRelease;
    rmsPower2 = rc * rmsPower2 + (1 - rc) * power2;
    const rms2 = Math.sqrt(Math.max(rmsPower2, 1e-24));
    const level2Db = 20 * Math.log10(Math.max(rms2, 1e-12));
    const gain2Db = vmCompressorGainDb(level2Db, s2ThresholdDb, s2Ratio, s2KneeDb);
    const targetGain2 = Math.pow(10, gain2Db / 20);
    const g2c = targetGain2 < gain2 ? s2GainAttack : s2GainRelease;
    gain2 = g2c * gain2 + (1 - g2c) * targetGain2;
    left[i] = stage1L * gain2;
    right[i] = stage1R * gain2;
    if ((i & 131071) === 0 && i > 0) await vmInplaceYield();
  }
}

// detectAndReduceBreathsStereoCooperative
async function vmBreathControlInPlace(left, right, sr, opts) {
  opts = opts || {};
  const zcrThreshold = opts.zcrThreshold != null ? opts.zcrThreshold : 0.15;
  const rmsMinDb = opts.rmsMinDb != null ? opts.rmsMinDb : -45;
  const rmsMaxDb = opts.rmsMaxDb != null ? opts.rmsMaxDb : -18;
  const tooLoudDb = opts.tooLoudDb != null ? opts.tooLoudDb : -20;
  const reduceTo = opts.reduceTo != null ? opts.reduceTo : 0.45;
  const n = Math.min(left.length, right.length);
  const frameSize = Math.round(sr * 0.03), hop = Math.round(sr * 0.015);
  const frameCount = Math.max(0, Math.floor((n - frameSize) / hop) + 1);
  const starts = new Uint32Array(frameCount);
  const rmsValues = new Float32Array(frameCount);
  const zcrValues = new Float32Array(frameCount);
  let frameNo = 0;
  for (let start = 0; start + frameSize <= n; start += hop) {
    let sumSqL = 0, sumSqR = 0, zcL = 0, zcR = 0;
    for (let i = start; i < start + frameSize; i++) {
      const l = left[i], r = right[i];
      sumSqL += l * l; sumSqR += r * r;
      if (i > start) {
        if ((left[i] >= 0) !== (left[i - 1] >= 0)) zcL++;
        if ((right[i] >= 0) !== (right[i - 1] >= 0)) zcR++;
      }
    }
    starts[frameNo] = start;
    rmsValues[frameNo] = Math.max(Math.sqrt(sumSqL / frameSize), Math.sqrt(sumSqR / frameSize));
    zcrValues[frameNo] = Math.max(zcL, zcR) / frameSize;
    frameNo++;
    if ((frameNo & 127) === 0) await vmInplaceYield();
  }
  let i = 0;
  while (i < frameNo) {
    const db0 = dbfs(rmsValues[i]);
    const isCandidate = zcrValues[i] > zcrThreshold && db0 > rmsMinDb && db0 < rmsMaxDb;
    if (isCandidate) {
      let j = i, maxDb = db0;
      while (j < frameNo) {
        const dbj = dbfs(rmsValues[j]);
        if (zcrValues[j] <= zcrThreshold || dbj <= rmsMinDb || dbj >= rmsMaxDb + 6) break;
        maxDb = Math.max(maxDb, dbj);
        j++;
      }
      if (maxDb > tooLoudDb) {
        const segStart = starts[i];
        const segEnd = Math.min(n, starts[j - 1] + frameSize);
        const fadeLen = Math.max(1, Math.round(sr * 0.01));
        for (let k = segStart; k < segEnd; k++) {
          const distStart = k - segStart, distEnd = segEnd - k;
          const fadeFactor = Math.max(0, Math.min(1, Math.min(distStart, distEnd) / fadeLen));
          const gain = 1 - (1 - reduceTo) * fadeFactor;
          left[k] *= gain; right[k] *= gain;
          if ((k & 131071) === 0 && k > segStart) await vmInplaceYield();
        }
      }
      i = j > i ? j : i + 1;
    } else i++;
    if ((i & 127) === 0 && i > 0) await vmInplaceYield();
  }
}

// applyPreProcessingSteps, writing over `left` and `right`. Same steps, same
// order and same bookkeeping (vmPrecisionDeEsserApplied /
// vmPrecisionCompressorApplied, which the graph render reads). There is no
// fallback here: a step that fails part way has already rewritten samples, so
// the error goes to the caller, which starts over on the usual path.
async function applyPreProcessingStepsInPlace(left, right, sr, chain, onStepProgress) {
  for (const step of chain) {
    if (step.name === 'noiseReduction') {
      step.result = await vmNoiseReductionInPlace(left, right, sr, step.params);
    } else if (step.name === 'inputLevel') {
      const g = Math.pow(10, step.params.gainDb / 20);
      for (let i = 0; i < left.length; i++) left[i] *= g;
      if (right !== left) for (let i = 0; i < right.length; i++) right[i] *= g;
    } else if (step.name === 'gainRider') {
      await vmGainRiderInPlace(left, right, sr, step.params);
    } else if (step.name === 'sibilanceAwareExciter') {
      await vmSibilanceExciterInPlace(left, right, sr, step.params);
    } else if (step.name === 'clipRepair') {
      await vmClipRepairInPlace(left, right, step.params);
    } else if (step.name === 'reverbTailGate') {
      await vmReverbTailGateInPlace(left, right, sr, step.params);
    } else if (step.name === 'expander') {
      await vmExpanderInPlace(left, right, sr, step.params.thresholdDb, step.params.ratio, step.params.attackMs, step.params.releaseMs);
    } else if (step.name === 'clickReduction') {
      await vmClickReductionInPlace(left, right, sr);
    } else if (step.name === 'plosiveRepair') {
      await vmPlosiveRepairInPlace(left, right, sr, step.params);
    } else if (step.name === 'dynamicEQ') {
      await vmDynamicEqInPlace(left, right, sr, step.params.freqHz, step.params.q, step.params.thresholdRatio, step.params.maxCutDb);
    } else if (step.name === 'deEsser') {
      await vmPrecisionDeEsserInPlace(left, right, sr, step.params);
      vmPrecisionDeEsserApplied.add(step);
    } else if (step.name === 'compressor' && vmPrecisionCompressorApplied.has(step)) {
      continue;
    } else if (step.name === 'compressor') {
      await vmPrecisionCompressorInPlace(left, right, sr, step.params);
      vmPrecisionCompressorApplied.add(step);
    } else if (step.name === 'breathControl') {
      await vmBreathControlInPlace(left, right, sr, { tooLoudDb: step.params.tooLoudDb, reduceTo: step.params.reduceTo });
    }
    if (onStepProgress) onStepProgress(step);
    if (typeof yieldToBrowser === 'function') await yieldToBrowser();
  }
  await sanitizeStereoFiniteCooperative(left, right);
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    VM_INPLACE_CHUNK, vmCreateStreamingBiquad, applyPreProcessingStepsInPlace,
    vmGainRiderInPlace, vmSibilanceExciterInPlace, vmClipRepairInPlace, vmReverbTailGateInPlace,
    vmExpanderInPlace, vmClickReductionInPlace, vmDynamicEqInPlace, vmPrecisionDeEsserInPlace,
    vmPrecisionCompressorInPlace, vmBreathControlInPlace,
  };
}
