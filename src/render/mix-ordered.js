// Mix Vocal chain in its decided order (D500).
//
// Before this, the Mix ran every sample-array step first (expander, dynamic
// EQ, precision compressor and de-esser, breath control...) and only then the
// browser-graph steps (DC block, low cut, EQ, exciter, saturation, widener,
// limiter...), whatever order decideChain had put them in. So the expander
// and the compressor heard the rumble and DC the low cut was meant to remove,
// and an exciter placed before the sibilance-aware exciter ran after it.
// The compressor also ran twice: once as the precision (sample) compressor
// and again as the graph's two-stage DynamicsCompressorNode, because the
// graph never skipped it.
//
// Here the steps run one after another in chain order over one full-length
// stereo buffer (input, then two seconds for tails):
// - sample steps run in the app (the same functions as before);
// - a biquad (DC block, low cut, high cut, peaking EQ) that does not follow a
//   graph step runs in the app with the browser's formulas (dc-block.js);
// - a gain that does not follow a graph step is multiplied in the app (the
//   same float32 product as a GainNode);
// - the reverb runs in the app convolver, as before; the thickening delay
//   and the stereo widener run in the app too (their browser versions do not
//   give the same samples when a render starts part-way, so the split Mix
//   could not match with them);
// - consecutive graph steps render together in one OfflineAudioContext
//   (one part); a sample step or the reverb ends the part.
// The compressor and the de-esser run once, in the app; only if the precision
// version fails do they go to the graph instead.
//
// The usual path renders each graph part in one go; the split path
// (vmSplitMixGraphStage) renders it piece by piece over the same buffer.
// Every other step works on the whole buffer, so both paths give the same
// samples (tests/split-mix-browser.cjs).
//
// Sample steps before the first graph part (or reverb) work on the input's
// own length, as before; after it they cover the tail too.
// globalThis.VM_LEGACY_MIX_ORDER = true keeps the old two-pass order
// (comparison measurements).

const VM_ORDERED_SAMPLE_STEPS = new Set(['inputLevel', 'gainRider', 'expander', 'clickReduction', 'breathControl', 'dynamicEQ', 'reverbTailGate', 'clipRepair', 'sibilanceAwareExciter', 'noiseReduction', 'plosiveRepair']);
const VM_ORDERED_IGNORED_STEPS = new Set(['ducking', 'sectionBalance']); // applied to the instrumental / at the final combine
// Graph steps the app runs itself here: the browser renders them differently
// when a render starts part-way through the song (the split Mix's seams then
// never matched with them in the chain, measured in Chromium), and they are
// simple enough to run exactly as written (see vmOrderedThickenInPlace and
// vmOrderedWidenInPlace).
const VM_ORDERED_APP_GRAPH_STEPS = new Set(['thickenDelay', 'stereoWiden', 'tempoDelay']); // tempoDelay: app only (src/dsp/tempo-delay.js)

// thickenDelay: each channel plus `mix` times itself delayed by timeLMs /
// timeRMs, the delay read between samples by linear interpolation, as the
// browser's DelayNode does. Written from the end backwards, in place.
function vmOrderedThickenInPlace(L, R, sr, p) {
  for (const [x, ms] of [[L, p.timeLMs], [R, p.timeRMs]]) {
    const d = Math.max(0, ms / 1000 * sr), i0 = Math.floor(d), frac = d - i0;
    const mix = Math.fround(p.mix);
    for (let n = x.length - 1; n >= 0; n--) {
      const a = n - i0 >= 0 ? x[n - i0] : 0, b = n - i0 - 1 >= 0 ? x[n - i0 - 1] : 0;
      x[n] = x[n] + mix * ((1 - frac) * a + frac * b);
    }
  }
}

// stereoWiden: Mid = (L + R) / 2, Side = (L - R) / 2 * (1 + width),
// L' = Mid + Side, R' = Mid - Side (the graph's own M/S gains).
function vmOrderedWidenInPlace(L, R, p) {
  const k = 1 + p.width;
  for (let i = 0; i < L.length; i++) {
    const mid = 0.5 * L[i] + 0.5 * R[i], side = (0.5 * L[i] - 0.5 * R[i]) * k;
    L[i] = mid + side;
    R[i] = mid - side;
  }
}

function vmOrderedAppFilterAllowed(sr, step) {
  if (globalThis.VM_BROWSER_DC_BLOCK === true) return false;
  if (globalThis.VM_APP_FILTER_SCOPE === 'dc' && step.name !== 'dcBlock') return false;
  return VM_APP_FILTER_STEPS.has(step.name) && !!vmAppFilterCoefficients(sr, step);
}

// The parts the chain runs as, without running anything (for tests and the
// memory estimate). Each entry: { kind: 'app' | 'graph', steps: [...] }.
// Compressor and de-esser are counted as app steps (precision versions).
function vmOrderedMixPlan(chain, sr) {
  const parts = [];
  let pending = [];
  const flush = () => { if (pending.length) { parts.push({ kind: 'graph', steps: pending }); pending = []; } };
  const app = (step) => {
    const last = parts[parts.length - 1];
    if (last && last.kind === 'app') last.steps.push(step); else parts.push({ kind: 'app', steps: [step] });
  };
  for (const step of chain || []) {
    if (!step || VM_ORDERED_IGNORED_STEPS.has(step.name)) continue;
    if (VM_ORDERED_SAMPLE_STEPS.has(step.name) || VM_ORDERED_APP_GRAPH_STEPS.has(step.name) || step.name === 'compressor' || step.name === 'deEsser') { flush(); app(step); continue; }
    if (step.name === 'reverb' && globalThis.VM_BROWSER_REVERB !== true) { flush(); app(step); continue; }
    if (!pending.length && (vmOrderedAppFilterAllowed(sr, step) || step.name === 'gain' || step.name === 'outputLevel')) { app(step); continue; }
    pending.push(step);
  }
  flush();
  return parts;
}

// Renders the Mix Vocal chain. opts.split: render graph parts piece by piece
// (split Mix). opts.onPrepStep(step): called after each sample step.
// opts.onProgress(f): 0..1 over the graph parts. Returns an AudioBuffer of
// input length + 2 s.
async function vmRenderMixVocalOrdered(vocalL, vocalR, sr, chain, opts) {
  opts = opts || {};
  const split = !!opts.split;
  const n = vocalL.length;
  const total = n + sr * 2;
  let out = vmSplitMixCreateBuffer(total, sr);
  out.getChannelData(0).set(vocalL.subarray(0, n));
  out.getChannelData(1).set((vocalR || vocalL).subarray(0, n));

  if (split && globalThis.VM_BROWSER_REVERB === true && (chain || []).some((s) => s && s.name === 'reverb')) {
    throw vmSplitMixError('VM_SPLIT_MIX_UNSUPPORTED', 'このブラウザでは分割Mixを使えません');
  }
  if (globalThis.VM_BROWSER_REVERB !== true && typeof vmAppConvolveStereoBlocks !== 'function' && (chain || []).some((s) => s && s.name === 'reverb')) {
    throw new Error('リバーブの計算を準備できませんでした');
  }

  const settings = split ? vmSplitMixSettings() : null;
  const stats = { pieces: 0, retries: 0, confirmRenders: 0, confirmRetries: 0, parts: 0 };
  const graphParts = vmOrderedMixPlan(chain, sr).filter((p) => p.kind === 'graph').length;
  let partsDone = 0;
  let sourceFrames = n; // where the input ends for the next graph part
  let region = n;       // what sample steps work on
  let firstGraph = true;
  let pending = [];

  const flush = async () => {
    if (!pending.length) return;
    const stage = pending;
    pending = [];
    const report = (f) => { if (opts.onProgress) opts.onProgress(Math.min(1, (partsDone + Math.min(1, f)) / Math.max(1, graphParts))); };
    if (split) {
      const st = await vmSplitMixGraphStage(out, sr, stage, sourceFrames, settings, report);
      stats.pieces += st.pieces; stats.retries += st.retries;
      stats.confirmRenders += st.confirmRenders || 0; stats.confirmRetries += st.confirmRetries || 0;
    } else if (firstGraph && sourceFrames < total) {
      // The input still ends inside this render (no app filter ran first).
      const src = out;
      out = await vmRenderFirstStageConfirmed(sr, stage, src.getChannelData(0).subarray(0, n), src.getChannelData(1).subarray(0, n), total);
    } else {
      const src = out;
      out = await renderChainGraph(sr, stage, total, total, (buf) => {
        buf.copyToChannel(src.getChannelData(0), 0);
        buf.copyToChannel(src.getChannelData(1), 1);
      });
    }
    stats.parts++;
    partsDone++;
    report(0);
    firstGraph = false;
    sourceFrames = total;
    region = total;
  };

  const runSample = async (step) => {
    const L = out.getChannelData(0), R = out.getChannelData(1);
    const subL = L.subarray(0, region), subR = R.subarray(0, region);
    if (split) {
      await applyPreProcessingStepsInPlace(subL, subR, sr, [step], opts.onPrepStep);
    } else {
      const res = await applyPreProcessingSteps(subL, subR, sr, [step], opts.onPrepStep);
      if (res.left !== subL) L.set(res.left.subarray(0, region));
      if (res.right !== subR) R.set(res.right.subarray(0, region));
    }
  };

  for (const step of chain || []) {
    if (!step || VM_ORDERED_IGNORED_STEPS.has(step.name)) continue;
    if (VM_ORDERED_SAMPLE_STEPS.has(step.name)) {
      await flush();
      await runSample(step);
      continue;
    }
    if (step.name === 'compressor' || step.name === 'deEsser') {
      await flush();
      const applied = step.name === 'compressor' ? vmPrecisionCompressorApplied : vmPrecisionDeEsserApplied;
      applied.delete(step);
      await runSample(step);
      if (!applied.has(step)) pending.push(step); // precision version failed: the graph's version
      continue;
    }
    if (VM_ORDERED_APP_GRAPH_STEPS.has(step.name)) {
      await flush();
      const L = out.getChannelData(0), R = out.getChannelData(1);
      if (step.name === 'thickenDelay') vmOrderedThickenInPlace(L, R, sr, step.params);
      else if (step.name === 'tempoDelay') await vmTempoDelayInPlace(L, R, sr, step.params);
      else vmOrderedWidenInPlace(L, R, step.params);
      sourceFrames = total;
      region = total;
      continue;
    }
    if (step.name === 'reverb' && globalThis.VM_BROWSER_REVERB !== true) {
      await flush();
      const impulse = await vmMixReverbImpulse(sr, step.params);
      const wet = typeof vmSectionWetReader === 'function' ? vmSectionWetReader(step.params.sectionWet, sr) : null;
      await vmApplyMixReverb(out, out, impulse, 1 - step.params.mix * 0.5, wet);
      sourceFrames = total;
      region = total;
      continue;
    }
    if (!pending.length && vmOrderedAppFilterAllowed(sr, step)) {
      vmApplyAppFiltersInPlace(out.getChannelData(0), sr, [step]);
      vmApplyAppFiltersInPlace(out.getChannelData(1), sr, [step]);
      sourceFrames = total;
      continue;
    }
    if (!pending.length && (step.name === 'gain' || step.name === 'outputLevel')) {
      const g = Math.fround(Math.pow(10, step.params.gainDb / 20));
      for (let ch = 0; ch < 2; ch++) {
        const d = out.getChannelData(ch);
        for (let i = 0; i < total; i++) d[i] = d[i] * g;
      }
      continue;
    }
    pending.push(step);
  }
  await flush();
  await sanitizeStereoFiniteCooperative(out.getChannelData(0), out.getChannelData(1));
  if (split) {
    if (typeof console !== 'undefined') console.log('[split-mix]', stats);
    globalThis.VM_LAST_SPLIT_MIX_STATS = stats;
  }
  globalThis.VM_LAST_ORDERED_MIX_STATS = stats;
  return out;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { VM_ORDERED_SAMPLE_STEPS, VM_ORDERED_IGNORED_STEPS, VM_ORDERED_APP_GRAPH_STEPS, vmOrderedMixPlan, vmRenderMixVocalOrdered, vmOrderedThickenInPlace, vmOrderedWidenInPlace };
}
