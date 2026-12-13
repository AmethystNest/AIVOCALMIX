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
const VM_GRAPH_SKIPPED_STEPS = new Set(['gainRider', 'expander', 'clickReduction', 'breathControl', 'dynamicEQ', 'sectionBalance', 'reverbTailGate', 'clipRepair', 'sibilanceAwareExciter', 'ducking']);

// Index of the dcBlock step when it is the first step the graph would render
// in `chain`, else -1. globalThis.VM_BROWSER_DC_BLOCK = true keeps the
// browser node (comparison measurements).
function vmLeadingDcBlockIndex(chain) {
  if (globalThis.VM_BROWSER_DC_BLOCK === true) return -1;
  for (let i = 0; i < (chain || []).length; i++) {
    const step = chain[i];
    if (!step) continue;
    if (step.name === 'dcBlock') return i;
    if (VM_GRAPH_SKIPPED_STEPS.has(step.name)) continue;
    if (step.name === 'deEsser' && typeof vmPrecisionDeEsserApplied !== 'undefined' && vmPrecisionDeEsserApplied.has(step)) continue;
    return -1;
  }
  return -1;
}

function vmDcBlockCoefficients(sr, cutoffHz) {
  const nyquist = sr / 2;
  const cutoff = Math.min(1, Math.max(0, Math.fround(cutoffHz) / nyquist));
  if (cutoff <= 0 || cutoff >= 1) return null;
  const resonance = Math.pow(10, 0.05 * 1); // BiquadFilterNode Q default, dB
  const theta = Math.PI * cutoff;
  const alpha = Math.sin(theta) / (2 * resonance);
  const cosw = Math.cos(theta);
  const beta = (1 + cosw) / 2;
  const k = 1 / (1 + alpha);
  return { b0: beta * k, b1: -2 * beta * k, b2: beta * k, a1: -2 * cosw * k, a2: (1 - alpha) * k };
}

// Filters x in place over its whole length (the caller puts the song in
// front and silence after it). Same arithmetic in every caller, so the usual
// and the split Mix get the same samples.
function vmApplyDcBlockInPlace(x, sr, cutoffHz) {
  const c = vmDcBlockCoefficients(sr, cutoffHz);
  if (!c) return;
  const { b0, b1, b2, a1, a2 } = c;
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0, n = x.length; i < n; i++) {
    const xn = x[i];
    const yn = b0 * xn + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = xn; y2 = y1; y1 = yn;
    x[i] = yn;
  }
}

// One browser-graph part whose first rendered step may be dcBlock: the
// source is filled for the whole render (input, then silence), the DC block
// runs over it in the app, and the rest of the part renders from it.
// Returns null when the part does not start with dcBlock.
async function vmRenderWithAppDcBlock(sr, chain, sourceFrames, totalFrames, fillSource) {
  const at = vmLeadingDcBlockIndex(chain);
  if (at < 0) return null;
  const cutoffHz = chain[at].params.cutoffHz;
  const rest = chain.slice(0, at).concat(chain.slice(at + 1));
  return renderChainGraph(sr, rest, totalFrames, totalFrames, async (buf) => {
    await fillSource(buf);
    for (let ch = 0; ch < buf.numberOfChannels; ch++) {
      const d = buf.getChannelData(ch);
      if (sourceFrames < d.length) d.fill(0, sourceFrames);
      vmApplyDcBlockInPlace(d, sr, cutoffHz);
    }
  });
}

if (typeof module !== 'undefined') module.exports = { VM_GRAPH_SKIPPED_STEPS, vmLeadingDcBlockIndex, vmDcBlockCoefficients, vmApplyDcBlockInPlace };
