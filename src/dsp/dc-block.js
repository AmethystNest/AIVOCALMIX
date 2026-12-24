// App-side DC block (the Mix chain's dcBlock step, a 5 Hz highpass).
//
// The browser's BiquadFilterNode keeps rounding error in its state at this
// very low cutoff: a render started part-way through a song never settles to
// the samples of the render started at the beginning (measured in both
// engines, -74 to -105 dB up to 24 s of run-up). That kept the split Mix's
// seams and the Mix end check from ever matching with the app's own chain.
// Here the same filter (Web Audio highpass formula, Q 1 dB) runs in double
// precision over the whole song once, tail included, so the usual and the
// split path hand the same samples to the rest of the graph, whose input
// then lasts the whole render.
//
// Compared with the browser node the output moves by rounding only (about
// -56 dB at most on the filter's own output, -62 to -68 dBFS after the first
// graph part, 40 s test songs, both engines).

// Names of chain steps the browser graph does not render (applied earlier
// as sample processing, or not part of the vocal at all).
const VM_GRAPH_SKIPPED_STEPS = new Set(['noiseReduction', 'inputLevel', 'gainRider', 'expander', 'clickReduction', 'breathControl', 'dynamicEQ', 'sectionBalance', 'reverbTailGate', 'clipRepair', 'sibilanceAwareExciter', 'ducking', 'plosiveRepair', 'tempoDelay']);

// Biquad steps the app can run itself, with the Web Audio formulas.
const VM_APP_FILTER_STEPS = new Set(['dcBlock', 'highpass', 'lowpass', 'peakingEq']);

// The steps at the start of `chain` that the app runs instead of the graph:
// the consecutive biquad steps (dcBlock, highpass, lowpass, peakingEq) from
// the first step the graph would render. Their order is the graph's order.
// globalThis.VM_BROWSER_DC_BLOCK = true keeps them all in the browser
// (comparison measurements); VM_APP_FILTER_SCOPE = 'dc' takes dcBlock only.
function vmLeadingAppFilters(chain) {
  if (globalThis.VM_BROWSER_DC_BLOCK === true) return [];
  const dcOnly = globalThis.VM_APP_FILTER_SCOPE === 'dc';
  const taken = [];
  for (let i = 0; i < (chain || []).length; i++) {
    const step = chain[i];
    if (!step) continue;
    if (VM_APP_FILTER_STEPS.has(step.name) && (!dcOnly || step.name === 'dcBlock') && vmAppFilterCoefficients(48000, step)) { taken.push(step); continue; }
    if (VM_GRAPH_SKIPPED_STEPS.has(step.name)) continue;
    if (step.name === 'deEsser' && typeof vmPrecisionDeEsserApplied !== 'undefined' && vmPrecisionDeEsserApplied.has(step)) continue;
    break;
  }
  return taken;
}

// Kept for callers that only ask about the DC block.
function vmLeadingDcBlockIndex(chain) {
  const f = vmLeadingAppFilters(chain);
  return f.length && f[0].name === 'dcBlock' ? chain.indexOf(f[0]) : -1;
}

// Normalized coefficients, as the browsers compute them (Chromium/WebKit
// Biquad: highpass/lowpass take Q in dB, BiquadFilterNode default Q 1;
// peaking takes Q as is and the gain in dB).
function vmAppFilterCoefficients(sr, step) {
  const p = step.params || {};
  const nyquist = sr / 2;
  const peaking = step.name === 'peakingEq';
  const freq = Math.fround(peaking ? p.freqHz : p.cutoffHz);
  if (!(freq > 0)) return null;
  const f = freq / nyquist;
  if (f >= 1) return null;
  let b0, b1, b2, a0, a1, a2;
  if (peaking) {
    const q = Math.fround(p.q), gainDb = Math.fround(p.gainDb);
    if (!(q > 0) || !Number.isFinite(gainDb)) return null;
    const A = Math.pow(10, gainDb / 40);
    const w0 = Math.PI * f, alpha = Math.sin(w0) / (2 * q), k = Math.cos(w0);
    b0 = 1 + alpha * A; b1 = -2 * k; b2 = 1 - alpha * A; a0 = 1 + alpha / A; a1 = -2 * k; a2 = 1 - alpha / A;
  } else {
    const resonance = Math.pow(10, 0.05 * 1);
    const theta = Math.PI * f, alpha = Math.sin(theta) / (2 * resonance), cosw = Math.cos(theta);
    if (step.name === 'lowpass') {
      const beta = (1 - cosw) / 2;
      b0 = beta; b1 = 2 * beta; b2 = beta;
    } else {
      const beta = (1 + cosw) / 2;
      b0 = beta; b1 = -2 * beta; b2 = beta;
    }
    a0 = 1 + alpha; a1 = -2 * cosw; a2 = 1 - alpha;
  }
  const inv = 1 / a0;
  return { b0: b0 * inv, b1: b1 * inv, b2: b2 * inv, a1: a1 * inv, a2: a2 * inv };
}

function vmDcBlockCoefficients(sr, cutoffHz) {
  return vmAppFilterCoefficients(sr, { name: 'dcBlock', params: { cutoffHz } });
}

function vmApplyBiquadInPlace(x, c) {
  const { b0, b1, b2, a1, a2 } = c;
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0, n = x.length; i < n; i++) {
    const xn = x[i];
    const yn = b0 * xn + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = xn; y2 = y1; y1 = yn;
    x[i] = yn;
  }
}

// Filters x in place over its whole length (the caller puts the song in
// front and silence after it). Same arithmetic in every caller, so the usual
// and the split Mix get the same samples.
function vmApplyDcBlockInPlace(x, sr, cutoffHz) {
  const c = vmDcBlockCoefficients(sr, cutoffHz);
  if (c) vmApplyBiquadInPlace(x, c);
}

function vmApplyAppFiltersInPlace(x, sr, steps) {
  for (const step of steps) {
    const c = vmAppFilterCoefficients(sr, step);
    if (c) vmApplyBiquadInPlace(x, c);
  }
}

// One browser-graph part whose first rendered steps are biquads: the source
// is filled for the whole render (input, then silence), the app runs those
// filters over it, and the rest of the part renders from it.
// Returns null when the part does not start with such a step.
async function vmRenderWithAppDcBlock(sr, chain, sourceFrames, totalFrames, fillSource) {
  const steps = vmLeadingAppFilters(chain);
  if (!steps.length) return null;
  const rest = chain.filter((s) => !steps.includes(s));
  return renderChainGraph(sr, rest, totalFrames, totalFrames, async (buf) => {
    await fillSource(buf);
    for (let ch = 0; ch < buf.numberOfChannels; ch++) {
      const d = buf.getChannelData(ch);
      if (sourceFrames < d.length) d.fill(0, sourceFrames);
      vmApplyAppFiltersInPlace(d, sr, steps);
    }
  });
}

if (typeof module !== 'undefined') module.exports = { VM_GRAPH_SKIPPED_STEPS, VM_APP_FILTER_STEPS, vmLeadingAppFilters, vmLeadingDcBlockIndex, vmAppFilterCoefficients, vmDcBlockCoefficients, vmApplyDcBlockInPlace, vmApplyAppFiltersInPlace };
