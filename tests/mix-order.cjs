// D500: the Mix Vocal chain runs in its decided order (src/render/mix-ordered.js).
// The browser graph is replaced here by a stand-in that logs which steps it
// renders and applies a simple known change, so the test can check in Node:
// - every step runs once, in chain order (sample steps, app biquads, gains,
//   reverb and graph parts interleaved as the chain says);
// - the compressor and de-esser run once, in the app, never also in the graph;
// - the usual and the split path give the same samples;
// - vmOrderedMixPlan describes the same parts.
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

function fakeBuffer(channels, length, sampleRate) {
  const data = Array.from({ length: channels }, () => new Float32Array(length));
  return {
    length, sampleRate, numberOfChannels: channels,
    getChannelData: (c) => data[c],
    copyToChannel: (src, c) => data[c].set(src.subarray(0, length)),
  };
}

const log = [];
const ctx = {
  console: { log() {}, warn: console.warn, error: console.error }, Math, performance, setTimeout, structuredClone,
  WebAssembly: undefined, yieldToBrowser: async () => {}, yieldToBrowserIfDue: async () => {},
  globalThis: null,
};
ctx.globalThis = ctx;
vm.createContext(ctx);
vm.runInContext(['src/dsp/sample-dsp.js', 'src/dsp/cooperative-dsp.js', 'src/render/vocal-render.js',
  'src/dsp/plosive.js', 'src/dsp/inplace-preprocess.js', 'src/dsp/dc-block.js', 'src/render/mix-ordered.js'].map(read).join('\n') +
  '\nthis.api = { vmOrderedMixPlan, vmRenderMixVocalOrdered, vmPrecisionCompressorApplied };', ctx);
const api = ctx.api;

// Stand-ins for the browser parts.
const graphChange = (stage, x) => {
  // A known, order-sensitive change: a gain of 0.9 per step and a soft clip.
  for (let i = 0; i < x.length; i++) { let v = x[i]; for (let k = 0; k < stage.length; k++) v = Math.tanh(v * 0.9); x[i] = v; }
};
ctx.vmSplitMixCreateBuffer = (frames, sr) => fakeBuffer(2, frames, sr);
ctx.vmSplitMixSettings = () => ({});
ctx.vmSplitMixError = (code, msg) => Object.assign(new Error(msg), { code });
ctx.renderChainGraph = async (sr, stage, sourceFrames, totalFrames, fill) => {
  log.push('graph:' + stage.map((s) => s.name).join('+'));
  const buf = fakeBuffer(2, totalFrames, sr);
  await fill(buf);
  for (let c = 0; c < 2; c++) { const d = buf.getChannelData(c); d.fill(0, sourceFrames); graphChange(stage, d); }
  return buf;
};
ctx.vmRenderFirstStageConfirmed = async (sr, stage, L, R, total) => ctx.renderChainGraph(sr, stage, L.length, total, (b) => {
  b.getChannelData(0).set(L); b.getChannelData(1).set(R);
});
ctx.vmSplitMixGraphStage = async (out, sr, stage, sourceFrames) => {
  log.push('graph:' + stage.map((s) => s.name).join('+'));
  for (let c = 0; c < 2; c++) { const d = out.getChannelData(c); d.fill(0, sourceFrames); graphChange(stage, d); }
  return { pieces: 1, retries: 0 };
};
ctx.vmAppConvolveStereoBlocks = () => {};
ctx.vmMixReverbImpulse = async () => 'impulse';
ctx.vmApplyMixReverb = async (src, dst, impulse, dry) => {
  log.push('reverb');
  for (let c = 0; c < 2; c++) { const s = src.getChannelData(c), d = dst.getChannelData(c); for (let i = d.length - 1; i >= 0; i--) d[i] = s[i] * dry + (i >= 100 ? s[i - 100] * 0.2 : 0); }
};

function take(sr, sec) {
  const n = sr * sec, L = new Float32Array(n), R = new Float32Array(n);
  let ph = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr, p = t % 2, env = p < 1.4 ? Math.min(1, p / 0.05, (1.4 - p) / 0.08) * (p > 0.7 ? 1 : 0.3) : 0;
    ph += 2 * Math.PI * 190 / sr;
    let v = 0; for (let h = 1; h <= 10; h++) v += Math.sin(h * ph) / h;
    L[i] = 0.3 * env * v + 0.01 + 0.002 * Math.sin(2 * Math.PI * 30 * t); // DC and rumble the low cut removes
    R[i] = L[i] * 0.97;
  }
  return { L, R };
}

const chain = () => [
  { name: 'inputLevel', params: { gainDb: 4 } },
  { name: 'dcBlock', params: { cutoffHz: 5 } },
  { name: 'highpass', params: { cutoffHz: 80 } },
  { name: 'expander', params: { thresholdDb: -45, ratio: 2, attackMs: 5, releaseMs: 120 } },
  { name: 'peakingEq', params: { freqHz: 300, q: 1, gainDb: -2 } },
  { name: 'dynamicEQ', params: { freqHz: 350, q: 8, thresholdRatio: 0.35, maxCutDb: 4 } },
  { name: 'compressor', params: { thresholdDb: -20, ratio: 3, attackMs: 6, releaseMs: 120 } },
  { name: 'gain', params: { gainDb: 1 } },
  { name: 'exciter', params: { freqHz: 3000, driveDb: 6, mix: 0.1 } },
  { name: 'peakingEq', params: { freqHz: 8000, q: 1, gainDb: 1 } },
  { name: 'ducking', params: {} },
  { name: 'sibilanceAwareExciter', params: { freqHz: 7000, mix: 0.1 } },
  { name: 'reverb', params: { decay: 1, predelayMs: 20, mix: 0.2 } },
  { name: 'stereoWiden', params: { width: 0.2 } },
  { name: 'outputLevel', params: { gainDb: -4 } },
  { name: 'limiter', params: { ceilingDb: -1 } },
];

(async () => {
  const sr = 22050;
  const { L, R } = take(sr, 6);

  async function run(split) {
    log.length = 0;
    const out = await api.vmRenderMixVocalOrdered(L, R, sr, chain(), { split, onPrepStep: (s) => log.push(s.name) });
    return { out, log: log.slice() };
  }
  const usual = await run(false);
  const split = await run(true);

  const expected = ['inputLevel', /* dcBlock, highpass: app filters, not logged */ 'expander', /* peakingEq: app */ 'dynamicEQ',
    'compressor', /* gain: app */ 'graph:exciter+peakingEq', 'sibilanceAwareExciter', 'reverb', /* stereoWiden, outputLevel: app */ 'graph:limiter'];
  assert.deepEqual(usual.log, expected, 'usual path order');
  assert.deepEqual(split.log, expected, 'split path order');
  assert.ok(!usual.log.some((x) => x.startsWith('graph:') && /compressor|deEsser/.test(x)), 'compressor runs once (app only)');

  let diff = 0;
  for (let c = 0; c < 2; c++) {
    const a = usual.out.getChannelData(c), b = split.out.getChannelData(c);
    assert.equal(a.length, L.length + sr * 2);
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) diff++;
  }
  assert.equal(diff, 0, 'split and usual give the same samples');

  // The low cut now runs before the expander: the DC offset is gone from the
  // signal the later steps see, so the pauses stay quiet.
  const out = usual.out.getChannelData(0);
  let dc = 0; for (let i = sr; i < L.length - sr; i++) dc += out[i];
  assert.ok(Math.abs(dc / (L.length - 2 * sr)) < 2e-3, 'DC removed');

  const plan = api.vmOrderedMixPlan(chain(), sr).map((p) => p.kind + ':' + p.steps.map((s) => s.name).join('+'));
  assert.deepEqual(JSON.parse(JSON.stringify(plan)), [
    'app:inputLevel+dcBlock+highpass+expander+peakingEq+dynamicEQ+compressor+gain',
    'graph:exciter+peakingEq',
    'app:sibilanceAwareExciter+reverb+stereoWiden+outputLevel',
    'graph:limiter',
  ]);

  // A precision compressor that fails falls back to the graph's version.
  const realComp = ctx.applyPrecisionCompressorStereoCooperative;
  ctx.applyPrecisionCompressorStereoCooperative = async () => { throw new Error('unavailable'); };
  log.length = 0;
  await api.vmRenderMixVocalOrdered(L, R, sr, [{ name: 'dcBlock', params: { cutoffHz: 5 } }, { name: 'compressor', params: { thresholdDb: -20, ratio: 3, attackMs: 6, releaseMs: 120 } }, { name: 'limiter', params: { ceilingDb: -1 } }], {});
  ctx.applyPrecisionCompressorStereoCooperative = realComp;
  assert.deepEqual(log, ['graph:compressor+limiter'], 'fallback compressor in the graph');

  console.log('Mix chain runs in its decided order; usual = split; compressor once');
})().catch((e) => { console.error(e); process.exit(1); });
