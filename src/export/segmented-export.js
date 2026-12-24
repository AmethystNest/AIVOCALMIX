// Segmented YouTube and premaster export for songs too long to build in one
// piece within the phone memory limit.
//
// The one-go export builds the full song (vocal side + harmony, instrumental
// treatment, ducking, section balance, final mix, limiter) as several
// full-length buffers at once. Here the song is built a few seconds at a time
// and streamed straight into the measurements and the WAV encoder, so only
// the kept song and the WAV parts stay in memory. Each value the one-go export
// computes over the whole song (true peak, loudness, the gain steps that
// follow from them) needs its own pass over the song, so the song is built
// again for every pass: slower, but the memory stays small.
//
// Exactness. Every step is meant to give the same samples as the one-go
// build:
// - The JS stages (ducking, section balance, final limiter, gain steps, LUFS,
//   true peak, resampling, WAV encoding) carry their state from one segment to
//   the next and use the same arithmetic, so they match by construction.
// - The WebAudio stages (the safety compressor in mixTwoBuffers, the
//   instrumental high shelf) keep internal state that cannot be carried. Each
//   segment is rendered from a short run-up (preroll) before its start, on
//   128-frame render-quantum boundaries. A CI measurement found 0.5 s enough
//   for identical samples. At run time every segment also checks the end of
//   its run-up against the samples the previous segment kept; any difference
//   retries the segment with a longer run-up, and a difference that remains
//   stops the segmented export (VM_SEGMENT_MISMATCH) so the caller can use
//   the one-go build instead or report it. Nothing is ever written with
//   samples that failed the check.
//
// A reference correction (補正を適用) runs as one more stage after the song,
// as applyReferenceCorrectionForExport does: the new method (v2, a JS FIR)
// streams on the same block grid as the one-go correction, so it matches by
// construction; the band EQ (v1, browser biquads) renders each chunk from a
// longer run-up (a CI measurement found 4 s enough) with the same check and
// retries as the other browser stages.
//
// Not used (the plan returns null and the one-go export runs as before): a
// stem has another sample rate, or a WASM kernel (true peak, resampler) is
// unavailable.

const VM_SEGMENT_QUANTUM = 128;
const VM_SEGMENT_DEFAULTS = Object.freeze({
  // A shorter segment keeps the working memory small enough for a 6-minute
  // 16-bit export on iPhone; a CI measurement found 0.5 s of run-up enough
  // for identical samples, so 0.75 s leaves a margin and the retries more.
  segmentSec: 3,
  prerollSec: 0.75,
  retryPrerollSec: [1, 1.5],
  checkSec: 0.25,
  // Run-up for the band EQ reference correction (v1). A CI measurement found
  // 2 s not always enough and 4 s identical in both engines.
  correctionPrerollSec: [4, 6, 8],
});

function vmSegmentedExportForced() {
  return !!(typeof globalThis !== 'undefined' && globalThis.VM_FORCE_SEGMENTED_EXPORT);
}

function vmSegmentSettings() {
  const forced = typeof globalThis !== 'undefined' ? globalThis.VM_FORCE_SEGMENTED_EXPORT : null;
  return Object.assign({}, VM_SEGMENT_DEFAULTS, forced && typeof forced === 'object' ? forced : {});
}

function vmSegmentFrames(sec, sr) {
  return Math.max(VM_SEGMENT_QUANTUM, VM_SEGMENT_QUANTUM * Math.round(sec * sr / VM_SEGMENT_QUANTUM));
}

function vmSegmentCancelled(shouldCancel) {
  if (typeof shouldCancel === 'function' && shouldCancel()) {
    const err = new Error('export cancelled');
    err.code = 'VM_EXPORT_CANCELLED';
    throw err;
  }
}

function vmSegmentError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

// Inputs of assembleFullSong / assembleFullSongUnmastered, read once.
// Returns null when the segmented build cannot reproduce the one-go build.
function vmSegmentedSongInputs(options) {
  options = options || {};
  const correction = options.referenceCorrection || null;
  if (correction && correction.version !== 1 && correction.version !== 2) return null;
  if (typeof OfflineAudioContext === 'undefined') return null;
  const vocal = typeof getBestVocalSide === 'function' ? getBestVocalSide() : null;
  if (!vocal || !vocal.length) return null;
  const sr = vocal.sampleRate;
  const harmony = state.harmonyOnlyFxBuffer || state.harmonyOnlyBuffer || null;
  const inst = state.instBuffer || null;
  if (harmony && harmony.sampleRate !== sr) return null;
  if (inst && inst.sampleRate !== sr) return null;
  if (vocal.numberOfChannels > 2 || (harmony && harmony.numberOfChannels > 2) || (inst && inst.numberOfChannels > 2)) return null;

  const chain = state.chain || [];
  const duckingStep = inst ? chain.find((s) => s.name === 'ducking') : null;
  const sectionStep = inst ? chain.find((s) => s.name === 'sectionBalance') : null;
  const instKey = document.getElementById('instTreatment')?.value || 'natural';
  const preset = INST_PRESETS[instKey] || INST_PRESETS.natural;

  const lenV = vocal.length;
  const lenH = harmony ? harmony.length : 0;
  const lenC0 = harmony ? Math.max(lenV, lenH) : lenV;
  const lenI = inst ? inst.length : 0;
  const lenF = inst ? Math.max(lenC0, lenI) : lenC0;
  const c0Channels = harmony ? 2 : vocal.numberOfChannels;
  const songChannels = inst ? 2 : c0Channels;

  let section = null;
  if (sectionStep) {
    const opts = sectionStep.params || {};
    const windowSec = opts.windowSec != null ? opts.windowSec : 6;
    const windowSize = Math.max(1, Math.round(sr * windowSec));
    section = {
      windowSize,
      numWindows: Math.max(1, Math.ceil(lenI / windowSize)),
      boostDb: opts.boostDb != null ? opts.boostDb : 1.5,
      cutDb: opts.cutDb != null ? opts.cutDb : -0.5,
      targets: null,
    };
  }

  const settings = options.settings || vmSegmentSettings();
  const seg = vmSegmentFrames(settings.segmentSec, sr);
  const prerolls = [settings.prerollSec].concat(settings.retryPrerollSec || [])
    .map((sec) => vmSegmentFrames(sec, sr));
  const maxPreroll = Math.max.apply(null, prerolls);
  const check = Math.min(prerolls[0], Math.max(1, Math.round(settings.checkSec * sr)));
  const correctionPrerolls = (settings.correctionPrerollSec || VM_SEGMENT_DEFAULTS.correctionPrerollSec)
    .map((sec) => vmSegmentFrames(sec, sr));

  return {
    sr, vocal, harmony, inst,
    correction, correctionPrerolls,
    instTreated: !(preset.gainDb === 0 && preset.highShelfDb === 0),
    ducking: duckingStep ? { amount: duckingStep.params.amount, lowHz: duckingStep.params.lowHz, highHz: duckingStep.params.highHz } : null,
    section,
    lenV, lenH, lenC0, lenI, lenF,
    c0Channels, songChannels,
    seg, prerolls, maxPreroll, check,
    segments: Math.max(1, Math.ceil(lenF / seg)),
  };
}

// Memory: the kept song stays in state, the WAV parts accumulate, and each
// segment needs a handful of short stereo buffers (input slices, the render
// outputs and the browser's own render buffers) plus the run-up carries.
function estimateSegmentedExportPeakMemory(keptSong, plan, bitDepth, targetSampleRate) {
  const targetSr = Number(targetSampleRate) > 0 ? Number(targetSampleRate) : plan.sr;
  const targetFrames = Math.max(1, Math.ceil(plan.lenF / plan.sr * targetSr));
  const bytesPerSample = Number(bitDepth) === 24 ? 3 : 2;
  const sourceBytes = keptSong
    ? Math.max(1, keptSong.length) * Math.max(2, keptSong.numberOfChannels || 1) * 4
    : 0;
  const wavBytes = 44 + targetFrames * 2 * bytesPerSample;
  const windowFrames = plan.seg + plan.maxPreroll;
  let workspaceBytes = 10 * windowFrames * 2 * 4 + 2 * plan.maxPreroll * 2 * 4;
  if (plan.correction && plan.correction.version === 1) {
    // Band EQ correction: the input history and one chunk with its run-up
    // rendered (input and output).
    const maxCorrectionPreroll = Math.max.apply(null, plan.correctionPrerolls);
    workspaceBytes += (maxCorrectionPreroll + 3 * plan.seg + 2 * (plan.seg + maxCorrectionPreroll)) * 2 * 4;
  } else if (plan.correction) {
    // FIR correction: six FFT arrays and the output of the current pieces.
    workspaceBytes += 6 * 8192 * 8 + 2 * (plan.seg + 8192) * 2 * 4;
  }
  const peakBytes = Math.ceil((sourceBytes + wavBytes + workspaceBytes) * 1.2);
  return { peakBytes, sourceBytes, wavBytes, workspaceBytes, targetFrames, segmented: true };
}

// The plan for a segmented export, or null when it is not possible or does not
// fit either. wholeFits records whether the one-go build would have been
// allowed (forced test runs), so a failed run-up check can fall back to it.
async function vmPlanSegmentedExport(options) {
  const plan = vmSegmentedSongInputs(options);
  if (!plan) return null;
  if (!(await vmEnsureTruePeakRuntime())) return null;
  if (plan.sr !== options.targetSr && !(await vmEnsureHqResamplerRuntime())) return null;
  const estimate = estimateSegmentedExportPeakMemory(options.keptSong, plan, options.bitDepth, options.targetSr);
  if (!options.ignoreMemory && estimate.peakBytes > getWavExportMemoryLimit()) return null;
  plan.estimate = estimate;
  plan.wholeFits = !!options.wholeFits;
  return plan;
}

function vmSegmentAudioBuffer(numCh, len, sr, fill) {
  const buf = audioCtx.createBuffer(numCh, len, sr);
  for (let ch = 0; ch < numCh; ch++) fill(buf.getChannelData(ch), ch);
  return buf;
}

// Frames [a, b) of an AudioBuffer as a new AudioBuffer (same channel count),
// or null when the range is empty.
function vmSegmentSlice(buffer, a, b, sr) {
  const end = Math.min(b, buffer.length);
  if (a >= end) return null;
  return vmSegmentAudioBuffer(buffer.numberOfChannels, end - a, sr,
    (dst, ch) => dst.set(buffer.getChannelData(ch).subarray(a, end)));
}

// mixTwoBuffers for a window where one input has already ended: the one-go
// render then hears only the other input, which is the same as hearing it
// with silence (x + 0 is x), so a silent stand-in keeps the same graph.
async function vmSegmentMix(a, b, len, sr) {
  if (a && b) return await mixTwoBuffers(a, b, sr);
  const silent = audioCtx.createBuffer(1, len, sr);
  return await mixTwoBuffers(a || silent, b || silent, sr);
}

// Last `size` frames of a stage's output, by global frame index.
function vmSegmentTail(numCh, size) {
  return {
    start: 0,
    len: 0,
    data: Array.from({ length: numCh }, () => new Float32Array(0)),
    push(arrays, start, len) {
      if (len <= 0) return;
      if (start !== this.start + this.len) { this.data = this.data.map(() => new Float32Array(0)); this.start = start; this.len = 0; }
      const keep = Math.min(size, this.len + len);
      const from = this.len + len - keep;
      for (let ch = 0; ch < numCh; ch++) {
        const joined = new Float32Array(keep);
        const old = this.data[ch];
        let w = 0;
        for (let i = from; i < this.len; i++) joined[w++] = old[i];
        const src = arrays[Math.min(ch, arrays.length - 1)];
        for (let i = Math.max(0, from - this.len); i < len; i++) joined[w++] = src[i];
        this.data[ch] = joined;
      }
      this.start = this.start + this.len + len - keep;
      this.len = keep;
    },
    covers(a, b) { return a >= this.start && b <= this.start + this.len; },
    get(ch, i) { return this.data[ch][i - this.start]; }
  };
}

function vmSegmentSame(render, renderStart, tail, from, to) {
  if (from >= to) return true;
  if (!tail.covers(from, to)) return false;
  const numCh = render.numberOfChannels;
  for (let ch = 0; ch < numCh; ch++) {
    const d = render.getChannelData(ch);
    for (let i = from; i < to; i++) {
      if (d[i - renderStart] !== tail.get(Math.min(ch, tail.data.length - 1), i)) return false;
    }
  }
  return true;
}

// Ducking gain (computeDuckingGainCurveFromAudioBuffer) fused into one pass:
// the second smoothing pass only needs the first-pass value at the same index
// and the first-pass value at index 0.
function vmSegmentDuckingState(sr, amount, band) {
  return {
    band, // vmCreateDuckBand (D501) or null
    attack: Math.exp(-1 / (sr * 0.035)),
    release: Math.exp(-1 / (sr * 0.45)),
    smoothCoef: Math.exp(-1 / (sr * 0.12)),
    amount,
    level: 0,
    smoothed: 0,
    started: false,
    snapshot() { return { level: this.level, smoothed: this.smoothed, started: this.started, band: this.band ? this.band.snapshot() : null }; },
    restore(s) { this.level = s.level; this.smoothed = s.smoothed; this.started = s.started; if (this.band) this.band.restore(s.band); },
  };
}

function vmSegmentSectionTargets(section, sums, n) {
  const W = section.windowSize;
  const windowRms = new Float64Array(section.numWindows);
  for (let w = 0; w < section.numWindows; w++) {
    const start = w * W;
    const end = Math.min(n, start + W);
    windowRms[w] = Math.sqrt(sums[w] / Math.max(1, end - start));
  }
  const sorted = Array.from(windowRms).sort((x, y) => x - y);
  const p60 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.6))];
  const p30 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.3))];
  const targets = new Float64Array(section.numWindows);
  for (let w = 0; w < section.numWindows; w++) {
    if (windowRms[w] >= p60) targets[w] = section.boostDb;
    else if (windowRms[w] <= p30) targets[w] = section.cutDb;
    else targets[w] = 0;
  }
  return targets;
}

// Final lookahead limiter (applyFinalLookaheadLimiterToBuffer without the
// true peak loop), fed in order. Same required gain, window minimum over the
// next `lookahead` samples (cut at the song end), lookahead averaging, gain
// recursion and delayed output as buildLimiterWindowMin /
// smoothLimiterWindowMin / applyLookaheadLimiter. Output sample j needs
// input up to j - 1, so each push returns the output that became final.
function vmCreateStreamingLimiter(numCh, n, sr, ceilingDb, lookaheadMs, releaseMs) {
  const ceiling = Math.pow(10, ceilingDb / 20);
  const L = Math.max(1, Math.round(sr * lookaheadMs / 1000));
  const release = Math.exp(-1 / (sr * releaseMs / 1000));
  const cap = L + 2;
  const dqIndex = new Int32Array(cap);
  const dqValue = new Float32Array(cap);
  let head = 0, count = 0;
  const hist = Array.from({ length: numCh }, () => new Float32Array(L));
  const ring = new Float32Array(L);
  let sum = 0;
  let g = 1;
  let inPos = 0;
  let zerosSent = false;

  return {
    lookahead: L,
    push(channels, len) {
      const zeros = zerosSent ? 0 : Math.min(L, n);
      const out = Array.from({ length: numCh }, () => new Float32Array(zeros + len));
      let w = zeros;
      zerosSent = true;
      const x0 = channels[0];
      const x1 = numCh > 1 ? channels[1] : null;
      for (let t = 0; t < len; t++) {
        const i = inPos++;
        let a = Math.abs(x0[t]);
        if (x1) { const o = Math.abs(x1[t]); if (o > a) a = o; }
        const req = a > ceiling ? ceiling / a : 1;
        while (count > 0) {
          const back = (head + count - 1) % cap;
          if (dqValue[back] < req) break;
          count--;
        }
        const tail = (head + count) % cap;
        dqIndex[tail] = i;
        dqValue[tail] = req;
        count++;
        const slot = i % L;
        hist[0][slot] = x0[t];
        if (x1) hist[1][slot] = x1[t];

        if (i < L - 1) continue;
        const k = i - L + 1;
        while (count > 0 && dqIndex[head] < k) { head = (head + 1) % cap; count--; }
        let wm = dqValue[head];
        if (L > 1) {
          const r = k % L;
          if (k >= L) sum -= ring[r];
          ring[r] = wm;
          sum += wm;
          wm = Math.fround(sum / (k + 1 < L ? k + 1 : L));
        }
        if (wm < g) g = wm;
        else g = release * g + (1 - release) * wm;
        if (k + L < n) {
          const ks = k % L;
          for (let ch = 0; ch < numCh; ch++) out[ch][w] = hist[ch][ks] * g;
          w++;
        }
      }
      return { data: out, length: w };
    }
  };
}

// The song (final mix, optionally limited at ceilingDb) as blocks in order.
// mode.prepass: only collect the section balance window energies.
function vmCreateSegmentedSongReader(plan, mode) {
  const sr = plan.sr;
  const O = plan.check;
  const duck = plan.ducking
    ? vmSegmentDuckingState(sr, plan.ducking.amount, plan.inst ? vmCreateDuckBand(plan.inst.numberOfChannels, sr, plan.ducking) : null)
    : null;
  const sec = plan.section && !mode.prepass ? { cur: 0, smoothCoef: Math.exp(-1 / (sr * 1.5)) } : null;
  const sums = plan.section && mode.prepass ? new Float64Array(plan.section.numWindows) : null;
  const instCh = plan.inst ? plan.inst.numberOfChannels : 0;
  const c0Tail = vmSegmentTail(plan.c0Channels, O);
  const itTail = vmSegmentTail(instCh || 1, O);
  const finalTail = vmSegmentTail(2, O);
  const adjCarry = vmSegmentTail(plan.c0Channels, plan.maxPreroll);
  const instTCarry = vmSegmentTail(instCh || 1, plan.maxPreroll);
  const limiter = mode.mastered && !mode.prepass
    ? vmCreateStreamingLimiter(plan.songChannels, plan.lenF, sr, mode.ceilingDb, 5, 60)
    : null;
  let k = 0;

  async function renderC0(a, b) {
    if (plan.harmony) {
      const v = vmSegmentSlice(plan.vocal, a, b, sr);
      const h = vmSegmentSlice(plan.harmony, a, b, sr);
      return await vmSegmentMix(v, h, b - a, sr);
    }
    return null; // read straight from the vocal buffer
  }

  async function renderIT(a, b) {
    if (!plan.instTreated) return null; // read straight from the instrumental
    return await applyInstrumentalTreatment(vmSegmentSlice(plan.inst, a, b, sr), sr);
  }

  async function segment(s, e, P) {
    const a = Math.max(0, s - P);
    const result = { a };
    const checkFrom = Math.max(a, s - O);

    if (s < plan.lenC0) {
      const bC = Math.min(e, plan.lenC0);
      const r = await renderC0(a, bC);
      if (r && s > 0 && !vmSegmentSame(r, a, c0Tail, checkFrom, Math.min(s, plan.lenC0))) return null;
      result.c0 = r
        ? Array.from({ length: plan.c0Channels }, (_, ch) => r.getChannelData(ch).subarray(s - a, bC - a))
        : Array.from({ length: plan.c0Channels }, (_, ch) => plan.vocal.getChannelData(ch).subarray(s, bC));
      result.c0Len = bC - s;
    }

    if (plan.inst && s < plan.lenI) {
      const bI = Math.min(e, plan.lenI);
      const r = await renderIT(a, bI);
      if (r && s > 0 && !vmSegmentSame(r, a, itTail, checkFrom, Math.min(s, plan.lenI))) return null;
      result.it = r
        ? Array.from({ length: instCh }, (_, ch) => r.getChannelData(ch).subarray(s - a, bI - a))
        : Array.from({ length: instCh }, (_, ch) => plan.inst.getChannelData(ch).subarray(s, bI));
      result.itLen = bI - s;
    }
    return result;
  }

  // Ducked instrumental and section-balanced vocal side for the core frames.
  function shape(s, part) {
    const lenC0 = plan.lenC0, lenI = plan.lenI;
    if (part.it) {
      const n = part.itLen;
      const instT = Array.from({ length: instCh }, () => new Float32Array(n));
      const duckEnd = duck ? Math.max(0, Math.min(n, lenC0 - s)) : 0;
      const c0 = part.c0;
      const twoC0 = plan.c0Channels > 1;
      for (let t = 0; t < duckEnd; t++) {
        const sample = twoC0 ? (c0[0][t] + c0[1][t]) / 2 : c0[0][t];
        const abs = Math.abs(sample);
        const coef = abs > duck.level ? duck.attack : duck.release;
        duck.level = coef * duck.level + (1 - coef) * abs;
        const db = 20 * Math.log10(Math.max(duck.level, 1e-6));
        const normalized = Math.min(1, Math.max(0, (db + 40) / 30));
        const g1 = Math.fround(1 - duck.amount * normalized);
        if (!duck.started) { duck.smoothed = g1 || 1; duck.started = true; }
        duck.smoothed = duck.smoothCoef * duck.smoothed + (1 - duck.smoothCoef) * g1;
        const g = Math.fround(duck.smoothed);
        if (duck.band) for (let ch = 0; ch < instCh; ch++) instT[ch][t] = part.it[ch][t] + (g - 1) * vmDuckBandStep(duck.band, ch, part.it[ch][t]);
        else for (let ch = 0; ch < instCh; ch++) instT[ch][t] = part.it[ch][t] * g;
      }
      for (let ch = 0; ch < instCh; ch++) instT[ch].set(part.it[ch].subarray(duckEnd, n), duckEnd);
      part.instT = instT;
      if (sums) {
        const W = plan.section.windowSize;
        const two = instCh > 1;
        for (let t = 0; t < n; t++) {
          const v = two ? (instT[0][t] + instT[1][t]) / 2 : instT[0][t];
          sums[Math.floor((s + t) / W)] += v * v;
        }
      }
    }
    if (part.c0 && !mode.prepass) {
      const n = part.c0Len;
      const sectionEnd = sec ? Math.max(0, Math.min(n, lenI - s)) : 0;
      if (sectionEnd > 0) {
        const adj = Array.from({ length: plan.c0Channels }, () => new Float32Array(n));
        const W = plan.section.windowSize, last = plan.section.numWindows - 1, T = plan.section.targets;
        for (let t = 0; t < sectionEnd; t++) {
          const w = Math.min(last, Math.floor((s + t) / W));
          sec.cur = sec.smoothCoef * sec.cur + (1 - sec.smoothCoef) * T[w];
          const g = Math.fround(Math.pow(10, sec.cur / 20));
          for (let ch = 0; ch < plan.c0Channels; ch++) adj[ch][t] = part.c0[ch][t] * g;
        }
        for (let ch = 0; ch < plan.c0Channels; ch++) adj[ch].set(part.c0[ch].subarray(sectionEnd, n), sectionEnd);
        part.adj = adj;
      } else {
        part.adj = part.c0;
      }
    }
  }

  function windowBuffer(numCh, carry, core, a, s, coreLen, stageLen) {
    const end = Math.min(s + coreLen, stageLen);
    if (a >= end) return null;
    return vmSegmentAudioBuffer(numCh, end - a, sr, (dst, ch) => {
      const pre = Math.min(s, end);
      for (let i = a; i < pre; i++) dst[i - a] = carry.get(ch, i);
      if (core && end > s) dst.set(core[ch].subarray(0, end - s), s - a);
    });
  }

  async function processSegment() {
    const s = k * plan.seg;
    const e = Math.min(plan.lenF, s + plan.seg);
    let attempt = 0;
    for (const P of plan.prerolls) {
      vmSegmentCancelled(mode.shouldCancel);
      if (attempt++ > 0) plan.retries = (plan.retries || 0) + 1;
      const duckSnap = duck && duck.snapshot();
      const secSnap = sec && sec.cur;
      const part = await segment(s, e, P);
      if (!part) continue;
      shape(s, part);
      if (mode.prepass) return { s, e, part };
      let finalCore;
      if (plan.inst) {
        const a = part.a;
        if (s > 0 && (!adjCarry.covers(Math.max(a, s - plan.maxPreroll), Math.min(s, plan.lenC0)) && a < Math.min(s, plan.lenC0))) {
          throw vmSegmentError('VM_SEGMENT_MISMATCH', '分割処理の内部状態が一致しません');
        }
        const adjBuf = windowBuffer(plan.c0Channels, adjCarry, part.adj, a, s, part.c0Len || 0, plan.lenC0);
        const instBuf = windowBuffer(instCh, instTCarry, part.instT, a, s, part.itLen || 0, plan.lenI);
        const r = await vmSegmentMix(adjBuf, instBuf, e - a, sr);
        if (s > 0 && !vmSegmentSame(r, a, finalTail, Math.max(a, s - O), s)) {
          if (duck) duck.restore(duckSnap);
          if (sec) sec.cur = secSnap;
          continue;
        }
        finalCore = [r.getChannelData(0).subarray(s - a, e - a), r.getChannelData(1).subarray(s - a, e - a)];
      } else {
        finalCore = part.c0;
      }
      return { s, e, part, finalCore };
    }
    throw vmSegmentError('VM_SEGMENT_MISMATCH', '分割処理のつなぎ目が一致しませんでした');
  }

  function keep(done) {
    const { s, part } = done;
    if (part.c0) c0Tail.push(part.c0, s, part.c0Len);
    if (part.it) itTail.push(part.it, s, part.itLen);
    if (!mode.prepass) {
      if (part.adj) adjCarry.push(part.adj, s, part.c0Len);
      if (part.instT) instTCarry.push(part.instT, s, part.itLen);
      if (plan.inst) finalTail.push(done.finalCore, s, done.e - s);
    }
  }

  return {
    segments: plan.segments,
    get position() { return k; },
    sums,
    // Next block of song frames ({ data, length }), or null at the end.
    async pull() {
      while (k < plan.segments) {
        const done = await processSegment();
        keep(done);
        k++;
        if (typeof mode.onSegment === 'function') mode.onSegment(k, plan.segments);
        if (mode.prepass) continue;
        const len = done.e - done.s;
        let block;
        if (limiter) {
          block = limiter.push(done.finalCore, len);
        } else {
          block = { data: done.finalCore.map((d) => d.slice(0, len)), length: len };
        }
        await yieldToBrowserIfDue();
        if (block.length > 0) return block;
      }
      return null;
    }
  };
}

// The reference correction (applyReferenceCorrection) of frames that arrive
// in order, frame 0 first. push() returns the corrected frames that are
// final, finish() the rest; together they are the one-go correction.
function vmCreateSegmentedCorrection(plan, shouldCancel) {
  const correction = plan.correction;
  const sr = plan.sr, numCh = plan.songChannels, len = plan.lenF;
  const empty = () => ({ data: Array.from({ length: numCh }, () => new Float32Array(0)), length: 0 });

  if (correction.version === 2) {
    const stream = vmCreateReferenceMatchV2Stream(correction.match, correction.amount, sr, numCh, len);
    let next = 0;
    const take = (r) => {
      if (r.length === 0) return empty();
      if (r.start !== next) throw vmSegmentError('VM_SEGMENT_MISMATCH', '分割処理: 補正の出力位置が不正です');
      next += r.length;
      return { data: r.data, length: r.length };
    };
    return {
      async push(data, n) { return take(stream.push(data, n)); },
      async finish() { return take(stream.finish()); }
    };
  }

  // Band EQ: browser biquads keep internal state that cannot be carried, so
  // each chunk renders from a run-up of earlier input. The end of the run-up
  // must give the frames the previous chunk kept; otherwise a longer run-up
  // is tried, and a difference that remains stops the segmented export.
  const prerolls = plan.correctionPrerolls;
  const maxPre = Math.max.apply(null, prerolls);
  const C = plan.seg;
  const O = plan.check;
  const input = vmSegmentTail(numCh, maxPre + 3 * C);
  const kept = vmSegmentTail(numCh, O);
  let fed = 0;
  let s = 0;

  async function chunk(e) {
    for (let attempt = 0; attempt < prerolls.length; attempt++) {
      vmSegmentCancelled(shouldCancel);
      if (attempt > 0) plan.retries = (plan.retries || 0) + 1;
      const a = Math.max(0, s - prerolls[attempt]);
      if (!input.covers(a, e)) throw vmSegmentError('VM_SEGMENT_MISMATCH', '分割処理: 補正の入力が足りません');
      const src = vmSegmentAudioBuffer(numCh, e - a, sr,
        (dst, ch) => dst.set(input.data[ch].subarray(a - input.start, e - input.start)));
      const { rendered } = await applyReferenceCorrection(src, correction);
      if (s > 0 && !vmSegmentSame(rendered, a, kept, Math.max(a, s - O), s)) continue;
      const out = Array.from({ length: numCh }, (_, ch) => rendered.getChannelData(Math.min(ch, rendered.numberOfChannels - 1)).slice(s - a, e - a));
      kept.push(out, s, e - s);
      s = e;
      return out;
    }
    throw vmSegmentError('VM_SEGMENT_MISMATCH', '分割処理: 補正のつなぎ目が一致しませんでした');
  }

  function join(parts) {
    const total = parts.reduce((n, p) => n + p[0].length, 0);
    if (parts.length === 1) return { data: parts[0], length: total };
    const data = Array.from({ length: numCh }, () => new Float32Array(total));
    let w = 0;
    for (const p of parts) { for (let ch = 0; ch < numCh; ch++) data[ch].set(p[ch], w); w += p[0].length; }
    return { data, length: total };
  }

  return {
    async push(data, n) {
      input.push(data, fed, n);
      fed += n;
      const parts = [];
      while (fed - s >= C) parts.push(await chunk(s + C));
      return parts.length ? join(parts) : empty();
    },
    async finish() {
      if (fed !== len) throw vmSegmentError('VM_SEGMENT_MISMATCH', '分割処理: 補正の入力長が一致しません');
      return s < len ? join([await chunk(len)]) : empty();
    }
  };
}

// The song after the reference correction, as Export builds it
// (applyReferenceCorrectionForExport): the song as the song reader gives it,
// with its own true peak steps (corrected.baseGains), corrected, then limited
// again at corrected.ceilingDb (Premaster: no limiter).
function vmCreateCorrectedSongReader(plan, mode, corrected) {
  const base = vmCreateSegmentedSongReader(plan, mode);
  const correction = vmCreateSegmentedCorrection(plan, mode.shouldCancel);
  const limiter = corrected.ceilingDb != null
    ? vmCreateStreamingLimiter(plan.songChannels, plan.lenF, plan.sr, corrected.ceilingDb, 5, 60)
    : null;
  const baseGains = corrected.baseGains || [];
  let ended = false;
  return {
    async pull() {
      while (!ended) {
        const block = await base.pull();
        let out;
        if (block) {
          for (let ch = 0; ch < plan.songChannels; ch++) vmApplyGainStepsToArray(block.data[ch], 0, block.length, baseGains);
          out = await correction.push(block.data, block.length);
        } else {
          ended = true;
          out = await correction.finish();
        }
        if (out.length > 0) {
          const limited = limiter ? limiter.push(out.data, out.length) : out;
          if (limited.length > 0) return limited;
        }
      }
      return null;
    }
  };
}

async function vmEnsureSegmentedSectionTargets(plan, shouldCancel, onProgress) {
  if (!plan.section || plan.section.targets) return;
  const reader = vmCreateSegmentedSongReader(plan, { prepass: true, shouldCancel, onSegment: onProgress });
  while (await reader.pull()) { /* prepass returns no blocks */ }
  plan.section.targets = vmSegmentSectionTargets(plan.section, reader.sums, plan.lenI);
}

// Frames of an ordered block source, readable by global range.
function vmSegmentQueue(numCh, pull) {
  let start = 0;
  let data = Array.from({ length: numCh }, () => new Float32Array(0));
  let ended = false;
  return {
    get end() { return start + data[0].length; },
    get ended() { return ended; },
    async ensure(end) {
      while (start + data[0].length < end && !ended) {
        const block = await pull();
        if (!block) { ended = true; break; }
        data = data.map((old, ch) => {
          const joined = new Float32Array(old.length + block.length);
          joined.set(old, 0);
          joined.set(block.data[Math.min(ch, block.data.length - 1)].subarray(0, block.length), old.length);
          return joined;
        });
      }
    },
    view(ch, a, b) {
      if (a < start || b > start + data[0].length) throw new Error('分割処理: 読み出し範囲が不正です');
      return data[ch].subarray(a - start, b - start);
    },
    drop(before) {
      if (before <= start) return;
      const cut = Math.min(before, start + data[0].length) - start;
      data = data.map((d) => d.slice(cut));
      start += cut;
    }
  };
}

// The song at the export rate, with gain steps applied to the song (srcGains)
// before conversion, in output chunks [start, end) read in order. Chunks are
// the resampler's own output chunks, so every sample matches
// resampleHighQualityForExport. onSongBlock sees each gained song block.
async function vmCreateSegmentedTargetReader(plan, songReader, srcGains, targetSr, onSongBlock) {
  const numCh = plan.songChannels;
  const total = plan.lenF;
  const pull = async () => {
    const block = await songReader.pull();
    if (!block) return null;
    for (let ch = 0; ch < numCh; ch++) vmApplyGainStepsToArray(block.data[ch], 0, block.length, srcGains);
    if (onSongBlock) await onSongBlock(block);
    return block;
  };
  const songQueue = vmSegmentQueue(numCh, pull);

  if (targetSr === plan.sr) {
    return {
      frames: total,
      chunk: VM_HQ_RESAMPLER_OUT_CHUNK,
      async read(start, end) {
        await songQueue.ensure(end);
        const out = [];
        for (let ch = 0; ch < numCh; ch++) out.push(songQueue.view(ch, start, end).slice());
        songQueue.drop(end);
        return out;
      }
    };
  }

  // A stand-in for the song AudioBuffer: the resampler only reads its length
  // and subarrays of its channels, which the queue holds in time.
  const source = {
    sampleRate: plan.sr,
    length: total,
    duration: total / plan.sr,
    numberOfChannels: numCh,
    getChannelData(ch) {
      return { length: total, subarray: (a, b) => songQueue.view(ch, a, b) };
    }
  };
  const stream = await vmCreateHqResampleStream(source, targetSr, []);
  if (!stream) throw vmSegmentError('VM_SEGMENT_UNAVAILABLE', 'Sample Rate変換を開始できませんでした');
  const ratio = plan.sr / targetSr;
  const half = VM_HQ_RESAMPLER_TAPS / 2;
  const srcStartFor = (outStart) => Math.max(0, Math.floor(outStart * ratio) - half - 3);
  const srcEndFor = (outEnd) => Math.min(total, Math.ceil((outEnd - 1) * ratio) + half + 4);
  return {
    frames: stream.targetFrames,
    chunk: stream.outChunk,
    async read(start, end) {
      if (start % stream.outChunk !== 0 || (end - start !== stream.outChunk && end !== stream.targetFrames)) {
        throw new Error('分割処理: 変換チャンクの境界が不正です');
      }
      await songQueue.ensure(srcEndFor(end));
      const out = [];
      for (let ch = 0; ch < numCh; ch++) {
        const dest = new Float32Array(end - start);
        stream.readChunk(ch, start, dest, 0);
        out.push(dest);
      }
      songQueue.drop(srcStartFor(end));
      return out;
    }
  };
}

// Integrated LUFS (computeIntegratedLufsCooperative) of channels that arrive
// in order. Same K-weighting arithmetic as the JS kernel, per channel state;
// block powers are combined across channels in the same order (channel 0
// stored as Float32, then channel 1 added and stored as Float32).
function vmCreateStreamingLufs(numCh, n, sr) {
  const blockSize = Math.round(sr * 0.4);
  const hop = Math.round(sr * 0.1);
  const blockCount = n < blockSize ? 0 : Math.max(0, Math.floor((n - blockSize) / hop) + 1);
  const { stage1, stage2 } = kWeightingCoeffs(sr);
  const blockPowers = new Float32Array(blockCount);
  const channelPowers = Array.from({ length: numCh }, () => new Float64Array(blockCount));
  const states = Array.from({ length: numCh }, () => ({
    s1x1: 0, s1x2: 0, s1y1: 0, s1y2: 0, s2x1: 0, s2x2: 0, s2y1: 0, s2y2: 0,
    windowSum: 0, bi: 0, i: 0, ring: new Float64Array(blockSize)
  }));
  return {
    push(ch, samples, len) {
      const st = states[ch];
      const out = channelPowers[ch];
      let { s1x1, s1x2, s1y1, s1y2, s2x1, s2x2, s2y1, s2y2, windowSum, bi, i } = st;
      const ring = st.ring;
      for (let t = 0; t < len; t++, i++) {
        const x0 = samples[t];
        let y1 = stage1.b0 * x0 + stage1.b1 * s1x1 + stage1.b2 * s1x2
               - stage1.a1 * s1y1 - stage1.a2 * s1y2;
        y1 = Math.fround(y1);
        s1x2 = s1x1; s1x1 = x0; s1y2 = s1y1; s1y1 = y1;
        let y2 = stage2.b0 * y1 + stage2.b1 * s2x1 + stage2.b2 * s2x2
               - stage2.a1 * s2y1 - stage2.a2 * s2y2;
        y2 = Math.fround(y2);
        s2x2 = s2x1; s2x1 = y1; s2y2 = s2y1; s2y1 = y2;
        const sq = y2 * y2;
        const ringIndex = i % blockSize;
        if (i >= blockSize) windowSum -= ring[ringIndex];
        ring[ringIndex] = sq;
        windowSum += sq;
        if (i + 1 >= blockSize) {
          const blockStart = i + 1 - blockSize;
          if ((blockStart % hop) === 0 && bi < blockCount) {
            out[bi] = Math.max(0, windowSum) / blockSize;
            bi++;
          }
        }
      }
      Object.assign(st, { s1x1, s1x2, s1y1, s1y2, s2x1, s2x2, s2y1, s2y2, windowSum, bi, i });
    },
    finish() {
      if (n < blockSize) return { lufs: -Infinity, blockCount: 0 };
      for (let ch = 0; ch < numCh; ch++) {
        const p = channelPowers[ch];
        for (let b = 0; b < blockCount; b++) blockPowers[b] += p[b];
      }
      return finalizeIntegratedLufsFromBlockPowers(blockPowers);
    }
  };
}

// One pass over the song. Measures what is asked and, with encode, writes the
// WAV. Returns { srcTp, srcLufs, targetTp, blob }.
async function vmSegmentedPass(plan, opts) {
  const numCh = plan.songChannels;
  const shouldCancel = opts.shouldCancel;
  const songMode = {
    mastered: !!opts.mastered,
    ceilingDb: opts.ceilingDb,
    shouldCancel,
    onSegment: opts.onProgress ? (done, total) => opts.onProgress(done / total) : null,
  };
  // opts.corrected: the song after the reference correction (see
  // vmCreateCorrectedSongReader); without it, the song before it.
  const songReader = opts.corrected
    ? vmCreateCorrectedSongReader(plan, songMode, opts.corrected)
    : vmCreateSegmentedSongReader(plan, songMode);
  const srcScanners = [];
  if (opts.srcTp) {
    for (let ch = 0; ch < numCh; ch++) {
      const sc = await vmCreateTruePeakStreamScanner(plan.lenF, 8, 16, shouldCancel);
      if (!sc) throw vmSegmentError('VM_SEGMENT_UNAVAILABLE', 'True Peak確認を開始できませんでした');
      srcScanners.push(sc);
    }
  }
  const srcLufs = opts.srcLufs ? vmCreateStreamingLufs(numCh, plan.lenF, plan.sr) : null;
  const onSongBlock = (srcScanners.length || srcLufs) ? async (block) => {
    for (let ch = 0; ch < numCh; ch++) {
      if (srcScanners.length) await srcScanners[ch].push(block.data[ch].subarray(0, block.length));
      if (srcLufs) srcLufs.push(ch, block.data[ch], block.length);
    }
  } : null;
  const srcGains = opts.srcGains || [];
  const result = {};

  if (!opts.targetSr) {
    // Measure the song only.
    while (true) {
      const block = await songReader.pull();
      if (!block) break;
      for (let ch = 0; ch < numCh; ch++) vmApplyGainStepsToArray(block.data[ch], 0, block.length, srcGains);
      if (onSongBlock) await onSongBlock(block);
    }
  } else {
    const target = await vmCreateSegmentedTargetReader(plan, songReader, srcGains, opts.targetSr, onSongBlock);
    const targetGains = opts.targetGains || [];
    const targetScanners = [];
    if (opts.targetTp) {
      for (let ch = 0; ch < numCh; ch++) {
        const sc = await vmCreateTruePeakStreamScanner(target.frames, 8, 16, shouldCancel);
        if (!sc) throw vmSegmentError('VM_SEGMENT_UNAVAILABLE', 'True Peak確認を開始できませんでした');
        targetScanners.push(sc);
      }
    }
    const readTarget = async (start, end) => {
      const chans = await target.read(start, end);
      for (let ch = 0; ch < numCh; ch++) {
        vmApplyGainStepsToArray(chans[ch], 0, end - start, targetGains);
        if (targetScanners.length) await targetScanners[ch].push(chans[ch]);
      }
      return chans;
    };
    if (opts.encode) {
      const filename = opts.encode.filename;
      result.saveResult = await vmSaveEncodedWav(filename, opts.encode.statusEl, shouldCancel, (onProgress) =>
        encodeWavBlobFromBlocksAsync(2, target.frames, opts.targetSr, opts.encode.bitDepth, target.chunk,
          async (start, end, block) => {
            const chans = await readTarget(start, end);
            block[0].set(chans[0], 0);
            block[1].set(chans[numCh > 1 ? 1 : 0], 0);
          }, onProgress, shouldCancel));
    } else {
      for (let start = 0; start < target.frames; start += target.chunk) {
        vmSegmentCancelled(shouldCancel);
        await readTarget(start, Math.min(target.frames, start + target.chunk));
      }
    }
    if (targetScanners.length) result.targetTp = Math.max.apply(null, targetScanners.map((sc) => sc.finish()));
  }
  if (srcScanners.length) result.srcTp = Math.max.apply(null, srcScanners.map((sc) => sc.finish()));
  if (srcLufs) result.srcLufs = srcLufs.finish().lufs;
  return result;
}

function vmSegmentSaved(saveResult) {
  return !!saveResult && (saveResult.method === 'download' || saveResult.method === 'share');
}

function vmSegmentStatus(statusEl, text) {
  if (!statusEl) return;
  statusEl.textContent = text;
  statusEl.className = 'status-line busy';
}

function vmSegmentProgress(statusEl, label) {
  return (ratio) => vmSegmentStatus(statusEl, `${label} ${Math.round(ratio * 100)}%`);
}

// The true peak loop of applyFinalLookaheadLimiterToBuffer(..., true): up to
// two gain steps, each measured on the song with the steps before it.
// Returns the steps and the last measurement when it was taken with all of
// them (null when the last step was added after it).
async function vmSegmentedTruePeakSteps(plan, ceilingDb, passOptions, onMeasure) {
  const ceilingLin = Math.pow(10, ceilingDb / 20);
  const gains = [];
  let last = null;
  for (let iter = 0; iter < 2; iter++) {
    last = await vmSegmentedPass(plan, Object.assign({}, passOptions, { srcGains: gains, srcTp: true }, onMeasure()));
    if (last.srcTp <= ceilingLin * 1.001) break;
    const step = vmGainStepFromDb(20 * Math.log10(Math.max(ceilingLin / last.srcTp, 1e-12)));
    last = null;
    if (step != null) gains.push(step);
    else break;
  }
  return { gains, last };
}

// With a reference correction: the steps of the song before the correction
// (assembleFullSong(ceilingDb, true)) and the ceiling of the limiter after
// it, for vmCreateCorrectedSongReader. Null without a correction.
async function vmSegmentedCorrectionSetup(plan, ceilingDb, shouldCancel, progress) {
  if (!plan.correction) return null;
  const { gains } = await vmSegmentedTruePeakSteps(plan, ceilingDb,
    { mastered: true, ceilingDb, shouldCancel },
    () => ({ onProgress: progress('補正前のTrue Peakを確認中') }));
  return { baseGains: gains, ceilingDb };
}

// YouTube export, segmented. Mirrors, step for step:
//   assembleFullSong(-1.5, true)                       (limiter, true peak steps)
//   [applyReferenceCorrectionForExport(base, c, -1.5)] (correction, limiter, true peak steps)
//   masterForYouTube(base)                              (LUFS gain, true peak, LUFS check)
//   exportBufferAsWav(..., { finalCeilingDb: -1.5 })   (resample, true peak, encode)
// Every gain is kept as a step and applied to the samples as they pass.
async function vmExportYouTubeSegmented(plan, statusEl, options) {
  const shouldCancel = options.shouldCancel;
  const targetSr = options.targetSr;
  const bitDepth = options.bitDepth;
  // D509: YouTube by default; other posting targets (VM_LOUDNESS_TARGETS).
  const target = options.target || { lufs: -14, ceilingDb: -1.5, label: 'YouTube', suffix: 'youtube_master' };
  const ceilingDb = target.ceilingDb;
  const ceilingLin = Math.pow(10, ceilingDb / 20);
  const targetLufs = target.lufs;
  let passNo = 0;
  const label = (what) => `${target.label}用書き出し(分割処理${++passNo}): ${what}`;
  let corrected = null;
  const measure = async (gains, what) => vmSegmentedPass(plan, {
    mastered: true, ceilingDb, corrected, srcGains: gains, srcTp: true, srcLufs: true, shouldCancel,
    onProgress: vmSegmentProgress(statusEl, label(what)),
  });

  if (plan.section) {
    await vmEnsureSegmentedSectionTargets(plan, shouldCancel, vmSegmentProgress(statusEl, label('セクションバランスを解析中')));
  }
  corrected = await vmSegmentedCorrectionSetup(plan, ceilingDb, shouldCancel,
    (what) => vmSegmentProgress(statusEl, label(what)));

  // assembleFullSong(-1.5, true), or with a correction the true peak loop
  // after it: up to two true peak gain steps.
  const gains = [];
  let base = null;
  for (let iter = 0; iter < 2; iter++) {
    base = await measure(gains, 'True Peakを確認中');
    if (base.srcTp <= ceilingLin * 1.001) break;
    const step = vmGainStepFromDb(20 * Math.log10(Math.max(ceilingLin / base.srcTp, 1e-12)));
    base = null;
    if (step != null) gains.push(step);
    else break;
  }
  if (!base) base = await measure(gains, 'LUFSを測定中');

  // masterForYouTube
  const postTpStep = (measured) => {
    if (!(measured > ceilingLin)) return null;
    const targetLin = Math.pow(10, (ceilingDb - 0.02) / 20);
    return vmGainStepFromDb(20 * Math.log10(targetLin / Math.max(measured, 1e-12)));
  };
  let loudnessLimited = false;
  let finalLufs = null;
  if (!isFinite(base.srcLufs)) {
    const step = postTpStep(base.srcTp);
    if (step != null) gains.push(step);
  } else {
    let gainDb = targetLufs - base.srcLufs;
    gainDb = Math.max(-18, Math.min(10, gainDb));
    const maxSafeBoostDb = Math.max(0, ceilingDb - dbfs(base.srcTp) + 1.0);
    loudnessLimited = gainDb > maxSafeBoostDb;
    gainDb = Math.min(gainDb, maxSafeBoostDb);
    const loudStep = vmGainStepFromDb(gainDb);
    if (loudStep != null) gains.push(loudStep);

    let after = await measure(gains, `${gainDb >= 0 ? '+' : ''}${gainDb.toFixed(1)}dB調整後のTrue Peakを確認中`);
    const tpStep = postTpStep(after.srcTp);
    if (tpStep != null) {
      gains.push(tpStep);
      after = await measure(gains, 'LUFSを再確認中');
    }
    if (isFinite(after.srcLufs) && after.srcLufs > targetLufs + 0.15) {
      const step = vmGainStepFromDb(targetLufs - after.srcLufs);
      if (step != null) gains.push(step);
      finalLufs = null; // measured with the post-resample pass below
    } else {
      finalLufs = after.srcLufs;
    }
  }

  // exportBufferAsWav: true peak after conversion, then encode.
  const post = await vmSegmentedPass(plan, {
    mastered: true, ceilingDb, corrected, srcGains: gains, srcLufs: finalLufs == null && isFinite(base.srcLufs),
    targetSr, targetTp: true, shouldCancel,
    onProgress: vmSegmentProgress(statusEl, label(`最終True Peak ${ceilingDb.toFixed(1)} dBTPを確認中`)),
  });
  if (finalLufs == null && post.srcLufs != null) finalLufs = post.srcLufs;
  const targetGains = [];
  const postStep = postTpStep(post.targetTp);
  if (postStep != null) targetGains.push(postStep);

  const filename = `vocal_mix_${target.suffix}_${bitDepth}bit_${targetSr}hz.wav`;
  const encoded = await vmSegmentedPass(plan, {
    mastered: true, ceilingDb, corrected, srcGains: gains, targetSr, targetGains, shouldCancel,
    encode: { filename, bitDepth, statusEl },
  });
  if (vmSegmentSaved(encoded.saveResult) && finalLufs != null && isFinite(finalLufs)) {
    statusEl.textContent += ` / 約 ${finalLufs.toFixed(1)} LUFS${loudnessLimited ? '（音割れ防止のため音圧上昇を制限）' : ''} / 分割処理`;
  }
  return { gains, targetGains, finalLufs, passes: passNo + 1 };
}

// Premaster export, segmented. Mirrors assembleFullSongUnmastered,
// [applyReferenceCorrectionForExport(..., null): correction, no limiter],
// vmPremasterAtTargetRate, prepareFireLitPremaster(-4.0) and
// exportBufferAsWav (no final ceiling).
async function vmExportPremasterSegmented(plan, statusEl, options) {
  const shouldCancel = options.shouldCancel;
  const targetSr = options.targetSr;
  const bitDepth = options.bitDepth;
  const ceilingDb = -4.0;
  const ceilingLin = Math.pow(10, ceilingDb / 20);
  let passNo = 0;
  const label = (what) => `Premaster書き出し(分割処理${++passNo}): ${what}`;
  const corrected = plan.correction ? { baseGains: [], ceilingDb: null } : null;
  const targetPass = (targetGains, what) => vmSegmentedPass(plan, {
    mastered: false, corrected, targetSr, targetGains, targetTp: true, shouldCancel,
    onProgress: vmSegmentProgress(statusEl, label(what)),
  });

  if (plan.section) {
    await vmEnsureSegmentedSectionTargets(plan, shouldCancel, vmSegmentProgress(statusEl, label('セクションバランスを解析中')));
  }

  const targetGains = [];
  const measured = (await targetPass(targetGains, 'Fire Lit用True Peakを確認中')).targetTp;
  let totalGainDb = 0;
  let finalTruePeak = measured;
  let finalKnown = true;
  if (measured > ceilingLin) {
    const targetLin = Math.pow(10, (ceilingDb - 0.02) / 20);
    totalGainDb = 20 * Math.log10(targetLin / Math.max(measured, 1e-12));
    const step = vmGainStepFromDb(totalGainDb);
    if (step != null) targetGains.push(step);
    finalTruePeak = (await targetPass(targetGains, 'ヘッドルーム調整後のTrue Peakを確認中')).targetTp;
    if (finalTruePeak > ceilingLin * 1.0005) {
      const verifyTargetLin = Math.pow(10, (ceilingDb - 0.03) / 20);
      const extraGainDb = 20 * Math.log10(verifyTargetLin / Math.max(finalTruePeak, 1e-12));
      const extra = vmGainStepFromDb(extraGainDb);
      if (extra != null) targetGains.push(extra);
      totalGainDb += extraGainDb;
      finalKnown = false; // measured while encoding
    }
  }

  const filename = `vocal_mix_retsu_premaster_${bitDepth}bit_${targetSr}hz.wav`;
  const encoded = await vmSegmentedPass(plan, {
    mastered: false, corrected, targetSr, targetGains, targetTp: !finalKnown, shouldCancel,
    encode: { filename, bitDepth, statusEl },
  });
  if (!finalKnown) finalTruePeak = encoded.targetTp;
  if (vmSegmentSaved(encoded.saveResult)) {
    statusEl.textContent += ` / ${dbfs(finalTruePeak).toFixed(2)} dBTP / 全体Gain ${totalGainDb < -0.01 ? totalGainDb.toFixed(2) + ' dB' : '変更なし'} / 分割処理`;
  }
  return { targetGains, gainDb: totalGainDb, finalTruePeakDb: dbfs(finalTruePeak), passes: passNo + 1 };
}

// Normal export with a reference correction, segmented. Mirrors:
//   assembleFullSong(-0.3, true)                       (limiter, true peak steps)
//   applyReferenceCorrectionForExport(src, c, -0.3)    (correction, limiter, true peak steps)
//   exportBufferAsWav(..., { finalCeilingDb: -0.3 })   (resample, true peak, encode)
// Without a correction the normal export reuses the kept song instead.
async function vmExportFinalSegmented(plan, statusEl, options) {
  const shouldCancel = options.shouldCancel;
  const targetSr = options.targetSr;
  const bitDepth = options.bitDepth;
  const ceilingDb = -0.3;
  const ceilingLin = Math.pow(10, ceilingDb / 20);
  let passNo = 0;
  const label = (what) => `書き出し(分割処理${++passNo}): ${what}`;
  const progress = (what) => vmSegmentProgress(statusEl, label(what));

  if (plan.section) {
    await vmEnsureSegmentedSectionTargets(plan, shouldCancel, progress('セクションバランスを解析中'));
  }
  const corrected = await vmSegmentedCorrectionSetup(plan, ceilingDb, shouldCancel, progress);
  const { gains } = await vmSegmentedTruePeakSteps(plan, ceilingDb,
    { mastered: true, ceilingDb, corrected, shouldCancel },
    () => ({ onProgress: progress('True Peakを確認中') }));

  // exportBufferAsWav: true peak after conversion, then encode.
  const post = await vmSegmentedPass(plan, {
    mastered: true, ceilingDb, corrected, srcGains: gains, targetSr, targetTp: true, shouldCancel,
    onProgress: progress(`最終True Peak ${ceilingDb.toFixed(1)} dBTPを確認中`),
  });
  const targetGains = [];
  if (post.targetTp > ceilingLin) {
    const targetLin = Math.pow(10, (ceilingDb - 0.02) / 20);
    const step = vmGainStepFromDb(20 * Math.log10(targetLin / Math.max(post.targetTp, 1e-12)));
    if (step != null) targetGains.push(step);
  }

  const filename = `vocal_mix_final_${bitDepth}bit_${targetSr}hz.wav`;
  const encoded = await vmSegmentedPass(plan, {
    mastered: true, ceilingDb, corrected, srcGains: gains, targetSr, targetGains, shouldCancel,
    encode: { filename, bitDepth, statusEl },
  });
  if (vmSegmentSaved(encoded.saveResult)) statusEl.textContent += ' / 分割処理';
  return { gains, targetGains, passes: passNo + 1 };
}

function vmIsExportMemoryLimit(e) {
  const code = e && (e.code || (e.cause && e.cause.code));
  return code === 'VM_FINAL_EXPORT_MEMORY_LIMIT' || code === 'VM_PREMASTER_MEMORY_LIMIT' ||
    code === 'VM_WAV_EXPORT_MEMORY_LIMIT';
}

// Runs a segmented export. Returns true when it wrote the file (or the save
// was cancelled), false when a join check failed and the one-go build is
// allowed to run instead. A failed check with no one-go build to fall back
// to is reported as an error; no WAV is written in either case.
async function vmRunSegmentedExport(plan, operation, run) {
  try {
    await runVMStage(operation, '分割書き出し', run);
    return true;
  } catch (e) {
    const code = e && (e.code || (e.cause && e.cause.code));
    if (code === 'VM_SEGMENT_MISMATCH') {
      console.warn('[segmented-export] join check failed', e);
      if (plan.wholeFits) return false;
      const err = new Error('長い曲を分割して書き出す処理で、つなぎ目の音が一致しませんでした。音が変わる恐れがあるため保存していません');
      err.code = 'VM_SEGMENT_MISMATCH';
      throw err;
    }
    throw e;
  }
}
