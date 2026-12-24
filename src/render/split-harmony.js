// Split Harmony render: the Harmony part of the Mix for songs too long to
// render in one go within the phone memory limit.
//
// The usual path (renderHarmonyStem) keeps several full-length copies at once:
// the mono mix, the timing-corrected copies, each graph's source and output,
// the widening graph's source, output and safety-limiter copy. Here only the
// two results the app keeps are full length:
// - one mono buffer, which holds the Harmony from the mono mix to the end of
//   the chain (it becomes state.harmonyProcessedPreTrim): the mono mix, the
//   timing shift, the phrase timing, the transient boost and the app reverb
//   write over it, and the browser-graph parts (EQ, compressor...) are
//   rendered a few seconds at a time over it, as in the split Mix;
// - the stereo result of the widening (state.harmonyOnlyBuffer). The mono
//   buffer is an AudioBuffer, so the widening graph plays it as is (no source
//   copy) and renders the whole song in one go; the same safety limiter as
//   renderHarmonyStereoWiden then runs in place with a lookahead-sized window.
//   (Rendering the widening in pieces would not save memory, and in Chromium
//   its delays round differently depending on where a piece starts, so pieces
//   never matched the one-go render.)
//
// Exactness. Every step gives the samples of the usual path; the chain's graph
// pieces check their seams as in src/render/split-mix.js and a mismatch stops
// with VM_SPLIT_MIX_MISMATCH (the caller then starts over on the usual path
// when that fits). tests/split-harmony-browser.cjs checks both results
// against the usual path; tests/split-harmony-equivalence.cjs checks the
// in-place sample steps in Node.
//
// Used only when the usual path would not fit the memory limit (or when
// globalThis.VM_FORCE_SPLIT_HARMONY is set, for tests; an object there
// overrides the piece settings).

const VM_SPLIT_HARMONY_WIDEN_TAIL_SEC = 0.08; // renderHarmonyStereoWiden's tail
const VM_SPLIT_HARMONY_LIMITER = Object.freeze({ ceilingDb: -0.1, lookaheadMs: 5, releaseMs: 60 });

function vmSplitHarmonyForced() {
  return !!(typeof globalThis !== 'undefined' && globalThis.VM_FORCE_SPLIT_HARMONY);
}

function vmSplitHarmonySettings() {
  const forced = typeof globalThis !== 'undefined' ? globalThis.VM_FORCE_SPLIT_HARMONY : null;
  return Object.assign({}, VM_SPLIT_MIX_DEFAULTS, forced && typeof forced === 'object' ? forced : {});
}

// Lengths of the usual path's results for a Harmony buffer at `sr`.
function vmSplitHarmonyLayout(buffer, sr, chain) {
  const frames = buffer.sampleRate === sr ? buffer.length : Math.ceil(buffer.duration * sr);
  const boost = (chain || []).some((s) => s && s.name === 'transientBoost');
  const processedFrames = frames + sr * (boost ? 2 : 1);
  const widenFrames = processedFrames + Math.floor(sr * VM_SPLIT_HARMONY_WIDEN_TAIL_SEC);
  return { frames, processedFrames, widenFrames };
}

function vmSplitHarmonyPhraseOps(phraseTiming, sr, n) {
  if (!phraseTiming || !phraseTiming.applicable) return [];
  const ops = [];
  for (const ph of phraseTiming.phrases || []) {
    if (!ph.apply) continue;
    const shift = Math.round(ph.correctionMs * sr / 1000), src0 = ph.startSample, src1 = ph.endSample;
    const dst0 = src0 + shift, dst1 = src1 + shift;
    if (dst0 < 0 || dst1 > n) continue; // skipped by applyPhraseTimingCorrection too
    ops.push({ src0, src1, dst0, dst1 });
  }
  return ops;
}

// Peak memory of the split Harmony render, counting only what it allocates
// (the decoded Harmony is already in memory, bounded by the decode limit):
// the mono result, plus the larger of the stage working sets (the stereo
// result counts as working set for the widening stage).
function estimateSplitHarmonyPeakMemory(buffer, sr, chain, relation, settings) {
  if (!buffer) return { peakBytes: 0, outputBytes: 0, workingBytes: 0 };
  settings = settings || vmSplitHarmonySettings();
  const { frames, processedFrames, widenFrames } = vmSplitHarmonyLayout(buffer, sr, chain);
  const monoBytes = processedFrames * 4;
  const stereoBytes = widenFrames * 2 * 4;
  const seg = vmSplitMixFrames(settings.segmentSec, sr);
  const maxPre = Math.max(vmSplitMixFrames(settings.prerollSec, sr), ...(settings.retryPrerollSec || []).map((s) => vmSplitMixFrames(s, sr)));
  // Input: a resampled copy (and the resampler's own) when the rates differ;
  // the phrase timing's source copies (one phrase, plus the few kept early).
  const resampleBytes = buffer.sampleRate === sr ? 0 : frames * Math.max(1, buffer.numberOfChannels) * 4 * 2;
  let maxPhrase = 0;
  for (const op of vmSplitHarmonyPhraseOps(relation && relation.phraseTiming, sr, frames)) maxPhrase = Math.max(maxPhrase, op.src1 - op.src0);
  const inputBytes = resampleBytes + maxPhrase * 4 * 2;
  // Mono graph pieces: source and rendered piece, plus the run-up carry
  // kept twice while it is renewed. The largest piece is the one where the
  // input ends, which also takes the tail (rendered two or three times, one
  // render held at a time).
  const lastPiece = seg + sr + maxPre;
  const graphBytes = lastPiece * 4 * 2 + maxPre * 4 * 2;
  // Reverb: the convolver's history and impulse spectra, and the impulse.
  let reverbBytes = 0;
  for (const step of chain || []) {
    if (!step || step.name !== 'reverb') continue;
    const p = step.params;
    const irFrames = Math.floor(Math.max(p.decay, 0.2) * 1.06 * sr) + Math.floor((p.predelayMs / 1000) * sr) + Math.floor(sr * 0.004);
    const block = VM_APP_CONVOLVER_BLOCK;
    const conv = vmAppConvolverWorkingBytes([{ block, parts: Math.max(1, Math.ceil(irFrames / block)) }]);
    reverbBytes = Math.max(reverbBytes, conv + irFrames * 4 * 2);
  }
  // Widening: the stereo result (the browser renders into it; the mono
  // buffer is its source as is). The limiter's window and ring are a few kB.
  const widenBytes = stereoBytes;
  const workingBytes = Math.max(inputBytes, graphBytes, reverbBytes, widenBytes);
  const peakBytes = Math.ceil((monoBytes + workingBytes) * 1.15);
  return { peakBytes, outputBytes: monoBytes + stereoBytes, monoBytes, stereoBytes, workingBytes, frames, processedFrames, widenFrames, sampleRate: sr };
}

// Processed mono samples -> the mono AudioBuffer that holds them, so the
// widening can play that buffer without a copy.
const VM_SPLIT_HARMONY_SOURCES = typeof WeakMap === 'function' ? new WeakMap() : null;

function vmSplitHarmonyMonoSamples(len, sr) {
  let buf = null;
  if (typeof AudioBuffer === 'function') {
    try { buf = new AudioBuffer({ numberOfChannels: 1, length: len, sampleRate: sr }); } catch (e) { buf = null; }
  }
  if (!buf && typeof audioCtx !== 'undefined' && audioCtx && typeof audioCtx.createBuffer === 'function') {
    try { buf = audioCtx.createBuffer(1, len, sr); } catch (e) { buf = null; }
  }
  if (!buf || typeof buf.getChannelData !== 'function') return new Float32Array(len);
  const x = buf.getChannelData(0);
  if (VM_SPLIT_HARMONY_SOURCES) VM_SPLIT_HARMONY_SOURCES.set(x, buf);
  return x;
}

async function vmSplitHarmonyYield(i) {
  if ((i & 131071) === 0 && i > 0 && typeof yieldToBrowserIfDue === 'function') await yieldToBrowserIfDue();
}

// shiftSamplesNoStretch, over `x` in place.
function vmShiftSamplesInPlace(x, shiftMs, sr) {
  const n = x.length;
  const shift = Math.round(shiftMs * sr / 1000);
  if (!shift) return x;
  if (shift > 0) {
    if (n - shift > 0) x.copyWithin(shift, 0, n - shift);
    x.fill(0, 0, Math.min(shift, n));
  } else {
    const k = -shift;
    if (k < n) { x.copyWithin(0, k, n); x.fill(0, n - k); } else x.fill(0);
  }
  return x;
}

// applyPhraseTimingCorrection, over `x` in place. Each phrase reads the
// samples it moves as they were before any phrase moved: a phrase whose
// source an earlier phrase writes over is copied first.
async function vmPhraseTimingInPlace(x, phraseTiming, sr) {
  const n = x.length;
  const ops = vmSplitHarmonyPhraseOps(phraseTiming, sr, n);
  if (!ops.length) return x;
  for (const op of ops) {
    if (!(op.src0 >= 0 && op.src1 >= op.src0 && op.src1 <= n && Number.isInteger(op.src0) && Number.isInteger(op.src1))) {
      throw vmSplitMixError('VM_SPLIT_MIX_UNSUPPORTED', 'このHarmonyのフレーズ補正は分割処理に対応していません');
    }
  }
  const overlaps = (a0, a1, b0, b1) => a0 < b1 && b0 < a1;
  const saved = ops.map((op, k) => {
    for (let j = 0; j < k; j++) {
      const w = ops[j];
      if (overlaps(op.src0, op.src1, w.src0, w.src1) || overlaps(op.src0, op.src1, w.dst0, w.dst1)) return x.slice(op.src0, op.src1);
    }
    return null;
  });
  const fade = Math.max(16, Math.round(sr * 0.008));
  for (let k = 0; k < ops.length; k++) {
    const op = ops[k];
    const src = saved[k] || x.slice(op.src0, op.src1);
    saved[k] = null;
    x.fill(0, op.src0, op.src1);
    const len = op.src1 - op.src0;
    for (let i = 0; i < len; i++) {
      let g = 1; if (i < fade) g = i / fade; else if (i > len - fade) g = (len - i) / fade;
      x[op.dst0 + i] = src[i] * Math.max(0, Math.min(1, g));
      if (i > 0 && i % 131072 === 0 && typeof yieldToBrowserIfDue === 'function') await yieldToBrowserIfDue();
    }
    if (typeof yieldToBrowser === 'function') await yieldToBrowser();
  }
  return x;
}

// applyTransientBoost, over `x` in place.
async function vmTransientBoostInPlace(x, sr, boostDb) {
  const fastAttack = Math.exp(-1 / (sr * 0.001));
  const fastRelease = Math.exp(-1 / (sr * 0.02));
  const slowAttack = Math.exp(-1 / (sr * 0.03));
  const slowRelease = Math.exp(-1 / (sr * 0.15));
  const maxBoost = Math.pow(10, boostDb / 20);
  let fastEnv = 0, slowEnv = 0;
  for (let i = 0; i < x.length; i++) {
    const a = Math.abs(x[i]);
    const cf = a > fastEnv ? fastAttack : fastRelease;
    fastEnv = cf * fastEnv + (1 - cf) * a;
    const cs = a > slowEnv ? slowAttack : slowRelease;
    slowEnv = cs * slowEnv + (1 - cs) * a;
    const ratio = slowEnv > 1e-6 ? fastEnv / slowEnv : 1;
    const t = Math.max(0, Math.min(1, (ratio - 1.15) / 1.35));
    const boost = 1 + (maxBoost - 1) * t;
    x[i] = x[i] * boost;
    if ((i & 131071) === 0 && i > 0 && typeof yieldToBrowserIfDue === 'function') await yieldToBrowserIfDue();
  }
  return x;
}

// applyFinalLookaheadLimiterToBuffer(buffer, ceilingDb, false) for one or two
// linked channels, in place, without the full-length gain window: the window
// minimum (buildLimiterWindowMin), its smoothing (smoothLimiterWindowMin) and
// the delayed gain (applyLookaheadLimiterInPlace) run together, one lookahead
// ahead of the writes.
async function vmStreamingLinkedLimiterInPlace(channels, sr, ceilingDb, lookaheadMs, releaseMs) {
  const n = channels[0].length;
  if (!n) return channels;
  const ceiling = Math.pow(10, ceilingDb / 20);
  const L = Math.max(1, Math.round(sr * lookaheadMs / 1000));
  const release = Math.exp(-1 / (sr * releaseMs / 1000));
  const x0 = channels[0], x1 = channels.length === 2 ? channels[1] : null;
  // Window-minimum queue over req[k .. k+L-1].
  const cap = L + 2;
  const qIndex = new Int32Array(cap), qValue = new Float32Array(cap);
  let head = 0, count = 0;
  const push = (j) => {
    let a = Math.abs(x0[j]);
    if (x1) { const o = Math.abs(x1[j]); if (o > a) a = o; }
    const req = Math.fround(a > ceiling ? ceiling / a : 1);
    while (count > 0) {
      const back = (head + count - 1) % cap;
      if (qValue[back] < req) break;
      count--;
    }
    const tail = (head + count) % cap;
    qIndex[tail] = j; qValue[tail] = req; count++;
  };
  for (let j = 0; j < Math.min(n, L); j++) push(j);
  const smooth = L > 1;
  const sRing = new Float32Array(L);
  let sum = 0, r = 0;
  const ring0 = new Float32Array(L), ring1 = x1 ? new Float32Array(L) : null;
  let g = 1;
  for (let k = 0; k < n; k++) {
    while (count > 0 && qIndex[head] < k) { head = (head + 1) % cap; count--; }
    let w = qValue[head];
    if (smooth) {
      if (k >= L) sum -= sRing[r];
      sRing[r] = w;
      sum += w;
      w = Math.fround(sum / (k + 1 < L ? k + 1 : L));
      if (++r === L) r = 0;
    }
    if (w < g) g = w;
    else g = release * g + (1 - release) * w;
    const slot = k % L;
    const outIdx = k + L;
    const a0 = k >= L ? ring0[slot] : x0[k];
    const a1 = x1 ? (k >= L ? ring1[slot] : x1[k]) : 0;
    if (outIdx < n) {
      push(outIdx);
      ring0[slot] = x0[outIdx];
      x0[outIdx] = a0 * g;
      if (x1) { ring1[slot] = x1[outIdx]; x1[outIdx] = a1 * g; }
    }
    if ((k & 131071) === 0 && k > 0 && typeof yieldToBrowserIfDue === 'function') await yieldToBrowserIfDue();
  }
  x0.fill(0, 0, Math.min(L, n));
  if (x1) x1.fill(0, 0, Math.min(L, n));
  return channels;
}

// Step 1: the mono buffer with the timing-corrected Harmony in it
// (resampleIfNeeded, monoFromAudioBuffer, shiftSamplesNoStretch,
// applyPhraseTimingCorrection of the usual path).
async function prepareSplitHarmony(harmonyBuffer, sr, chain, relation, deEssStep) {
  const layout = vmSplitHarmonyLayout(harmonyBuffer, sr, chain);
  let src = await resampleIfNeeded(harmonyBuffer, sr);
  const n = src.length;
  const out = vmSplitHarmonyMonoSamples(n + (layout.processedFrames - layout.frames), sr);
  if (src.numberOfChannels === 1) {
    out.set(src.getChannelData(0));
  } else {
    const a = src.getChannelData(0), b = src.getChannelData(1);
    for (let i = 0; i < n; i++) { out[i] = (a[i] + b[i]) / 2; await vmSplitHarmonyYield(i); }
  }
  src = null;
  const head = out.subarray(0, n);
  const timing = relation && relation.timing;
  if (timing && timing.apply) vmShiftSamplesInPlace(head, timing.correctionMs, sr);
  if (typeof yieldToBrowser === 'function') await yieldToBrowser();
  if (relation && relation.phraseTiming) await vmPhraseTimingInPlace(head, relation.phraseTiming, sr);
  // D508: the Harmony de-esser, on the same samples as the usual path.
  if (deEssStep) await vmPrecisionDeEsserInPlace(head, head, sr, deEssStep.params);
  return { samples: out, frames: n };
}

// One part of renderHarmonyMonoChain (renderHarmonyMonoChainSegment) over the
// first `sourceFrames + sr` samples of `x`, in place.
async function vmSplitHarmonySegment(x, sourceFrames, sr, chain, settings, stats, onProgress) {
  const totalFrames = sourceFrames + sr;
  const view = x.subarray(0, totalFrames);
  const graph = (part, sf) => vmSplitGraphStage({
    inCh: [view], outCh: [view], sr, sourceFrames: sf, totalFrames, settings, onProgress,
    render: (pf, tf, fill) => renderHarmonyMonoGraph(sr, part, pf, tf, fill),
  }).then((st) => {
    stats.pieces += st.pieces; stats.retries += st.retries;
    stats.confirmRenders = (stats.confirmRenders || 0) + (st.confirmRenders || 0);
    stats.confirmRetries = (stats.confirmRetries || 0) + (st.confirmRetries || 0);
  });
  const at = chain.findIndex((s) => s && s.name === 'reverb');
  if (at === -1) return graph(chain, sourceFrames);
  if (globalThis.VM_BROWSER_REVERB === true || typeof vmAppConvolveStereoBlocks !== 'function' ||
      chain.slice(at + 1).some((s) => s && s.name === 'reverb')) {
    throw vmSplitMixError('VM_SPLIT_MIX_UNSUPPORTED', 'このブラウザでは分割Harmonyを使えません');
  }
  await graph(chain.slice(0, at), sourceFrames);
  const p = chain[at].params;
  const impulse = await vmHarmonyReverbImpulse(sr, p);
  const dryGain = 1 - p.mix;
  await vmAppConvolveStereoBlocks(view, view, [impulse], 0, (q, base, wet, _wetR, count) => {
    for (let i = 0; i < count; i++) view[base + i] = Math.fround(view[base + i] * dryGain) + wet[i];
  });
  await graph(chain.slice(at + 1), totalFrames);
}

// Step 2: the Harmony chain over the prepared buffer, as renderHarmonyMonoChain
// does it. Returns the full-length processed mono samples.
async function renderSplitHarmonyChain(prepared, sr, chain, onProgress) {
  const settings = vmSplitHarmonySettings();
  const x = prepared.samples;
  const stats = { pieces: 0, retries: 0 };
  const splitIdx = chain.findIndex((s) => s.name === 'transientBoost');
  if (splitIdx === -1) {
    await vmSplitHarmonySegment(x, prepared.frames, sr, chain, settings, stats, onProgress);
  } else {
    const half = (f) => { if (onProgress) onProgress(f / 2); };
    await vmSplitHarmonySegment(x, prepared.frames, sr, chain.slice(0, splitIdx), settings, stats, half);
    await vmTransientBoostInPlace(x.subarray(0, prepared.frames + sr), sr, chain[splitIdx].params.boostDb);
    await vmSplitHarmonySegment(x, prepared.frames + sr, sr, chain.slice(splitIdx + 1), settings, stats,
      (f) => { if (onProgress) onProgress(0.5 + f / 2); });
  }
  globalThis.VM_LAST_SPLIT_HARMONY_STATS = stats;
  return x;
}

// Step 3: renderHarmonyStereoWiden from the processed mono samples: the
// widening graph in one go with the kept mono AudioBuffer as its source, then
// its safety limiter in place. Returns the stereo AudioBuffer.
async function renderSplitHarmonyWiden(monoSamples, sr, width, doublerBehind, inputGainLin, onProgress) {
  const len = monoSamples.length;
  const gain = inputGainLin == null ? 1 : inputGainLin;
  const kept = VM_SPLIT_HARMONY_SOURCES ? VM_SPLIT_HARMONY_SOURCES.get(monoSamples) : null;
  const source = kept && kept.length === len && kept.sampleRate === sr
    ? kept
    : (buf) => buf.copyToChannel(monoSamples, 0);
  const out = await renderHarmonyWidenGraph(sr, width, doublerBehind, gain, len,
    len + Math.floor(sr * VM_SPLIT_HARMONY_WIDEN_TAIL_SEC), source);
  // applySafetyLimiterIfNeeded(rendered, -0.1)
  const lim = VM_SPLIT_HARMONY_LIMITER;
  const maxPeak = await measureBufferSamplePeakCooperative(out);
  if (maxPeak > Math.pow(10, lim.ceilingDb / 20)) {
    const outCh = [out.getChannelData(0), out.getChannelData(1)];
    await vmStreamingLinkedLimiterInPlace(outCh, sr, lim.ceilingDb, lim.lookaheadMs, lim.releaseMs);
  }
  if (onProgress) onProgress(1);
  if (typeof console !== 'undefined') console.log('[split-harmony]', globalThis.VM_LAST_SPLIT_HARMONY_STATS, { widenSourceCopied: !kept });
  return out;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { vmShiftSamplesInPlace, vmPhraseTimingInPlace, vmTransientBoostInPlace, vmStreamingLinkedLimiterInPlace };
}
