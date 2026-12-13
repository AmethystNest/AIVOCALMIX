// The Mix chain's leading filters (dcBlock, a 5 Hz highpass, and the
// highpass/lowpass/peaking EQ steps right after it) run in the app over the
// whole song, tail included (src/dsp/dc-block.js), because the browser's
// BiquadFilterNode never lets a render started part-way through reliably
// settle to the samples of the whole render. Checks:
// - the filters are the Web Audio formulas and the DC block removes DC;
// - only the biquad steps the graph would render first are taken;
// - the usual path (vmRenderWithAppDcBlock) and the split path (in place over
//   the split buffer) give the same samples, and the rest of the part reads
//   the whole render as its input;
// - renderChain and the split Mix are wired to it.
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const ctx = { console: { log() {}, warn() {}, error: console.error }, Math, Float32Array, Set };
ctx.globalThis = ctx;
vm.createContext(ctx);
vm.runInContext(read('src/dsp/dc-block.js') + '\nthis.api = { vmLeadingAppFilters, vmLeadingDcBlockIndex, vmAppFilterCoefficients, vmDcBlockCoefficients, vmApplyDcBlockInPlace, vmApplyAppFiltersInPlace, vmRenderWithAppDcBlock };', ctx);
const { vmLeadingAppFilters, vmLeadingDcBlockIndex, vmAppFilterCoefficients, vmDcBlockCoefficients, vmApplyDcBlockInPlace, vmApplyAppFiltersInPlace, vmRenderWithAppDcBlock } = ctx.api;

(async () => {
  // Coefficients: Web Audio spec highpass with Q = 1 dB.
  for (const sr of [44100, 48000]) {
    const c = vmDcBlockCoefficients(sr, 5);
    const w0 = 2 * Math.PI * 5 / sr, alpha = Math.sin(w0) / (2 * Math.pow(10, 1 / 20)), a0 = 1 + alpha;
    const near = (a, b) => Math.abs(a - b) < 1e-15;
    assert.ok(near(c.b0, (1 + Math.cos(w0)) / 2 / a0) && near(c.b1, -(1 + Math.cos(w0)) / a0) && near(c.b2, c.b0));
    assert.ok(near(c.a1, -2 * Math.cos(w0) / a0) && near(c.a2, (1 - alpha) / a0));
    // DC goes away, a 1 kHz tone passes unchanged (within 0.01 dB).
    const n = sr * 4, x = new Float32Array(n), t = new Float32Array(n);
    for (let i = 0; i < n; i++) { x[i] = 0.3; t[i] = 0.5 * Math.sin(2 * Math.PI * 1000 * i / sr); }
    vmApplyDcBlockInPlace(x, sr, 5); vmApplyDcBlockInPlace(t, sr, 5);
    assert.ok(Math.abs(x[n - 1]) < 1e-6, 'DC removed ' + x[n - 1]);
    let peak = 0; for (let i = n - sr; i < n; i++) peak = Math.max(peak, Math.abs(t[i]));
    assert.ok(Math.abs(20 * Math.log10(peak / 0.5)) < 0.01, '1 kHz gain ' + peak);
  }
  assert.equal(vmDcBlockCoefficients(48000, 0), null);

  // Lowpass and peaking: Web Audio formulas.
  {
    const sr = 48000, near = (a, b) => Math.abs(a - b) < 1e-15;
    const w0 = 2 * Math.PI * 12000 / sr, al = Math.sin(w0) / (2 * Math.pow(10, 1 / 20)), a0 = 1 + al;
    const lp = vmAppFilterCoefficients(sr, { name: 'lowpass', params: { cutoffHz: 12000 } });
    assert.ok(near(lp.b0, (1 - Math.cos(w0)) / 2 / a0) && near(lp.b1, (1 - Math.cos(w0)) / a0) && near(lp.a2, (1 - al) / a0));
    const pw = 2 * Math.PI * 3000 / sr, A = Math.pow(10, 2 / 40), pa = Math.sin(pw) / (2 * 1.5), p0 = 1 + pa / A;
    const pk = vmAppFilterCoefficients(sr, { name: 'peakingEq', params: { freqHz: 3000, q: 1.5, gainDb: 2 } });
    assert.ok(near(pk.b0, (1 + pa * A) / p0) && near(pk.b2, (1 - pa * A) / p0) && near(pk.a1, -2 * Math.cos(pw) / p0) && near(pk.a2, (1 - pa / A) / p0));
    // A peaking step's gain at its centre is its gainDb.
    const n = sr * 2, t = new Float32Array(n);
    for (let i = 0; i < n; i++) t[i] = 0.25 * Math.sin(2 * Math.PI * 3000 * i / sr);
    vmApplyAppFiltersInPlace(t, sr, [{ name: 'peakingEq', params: { freqHz: 3000, q: 1.5, gainDb: 2 } }]);
    let peak = 0; for (let i = n - sr; i < n; i++) peak = Math.max(peak, Math.abs(t[i]));
    assert.ok(Math.abs(20 * Math.log10(peak / 0.25) - 2) < 0.01, 'peaking gain ' + peak);
  }

  // Which steps are taken.
  const st = (name, params) => ({ name, params: params || {} });
  const dc = () => st('dcBlock', { cutoffHz: 5 }), hp = () => st('highpass', { cutoffHz: 80 }), eq = () => st('peakingEq', { freqHz: 3000, q: 1, gainDb: 2 });
  const names = (c) => Array.from(vmLeadingAppFilters(c), (x) => x.name).join(',');
  assert.equal(names([dc(), hp(), st('limiter')]), 'dcBlock,highpass');
  assert.equal(names([st('reverbTailGate'), dc(), st('expander'), hp(), eq(), st('compressor'), st('lowpass', { cutoffHz: 9000 })]), 'dcBlock,highpass,peakingEq', 'stops at the first other graph step');
  assert.equal(names([st('compressor'), dc()]), '', 'after another graph step stays in the graph');
  assert.equal(names([st('highpass', { cutoffHz: 0 }), dc()]), '', 'a filter the app cannot compute stays in the graph');
  assert.equal(names([]), '');
  assert.equal(vmLeadingDcBlockIndex([st('expander'), dc(), hp()]), 1);
  assert.equal(vmLeadingDcBlockIndex([hp(), dc()]), -1);
  ctx.VM_APP_FILTER_SCOPE = 'dc';
  assert.equal(names([dc(), hp()]), 'dcBlock', 'DC block only');
  ctx.VM_APP_FILTER_SCOPE = undefined;
  ctx.VM_BROWSER_DC_BLOCK = true;
  assert.equal(names([dc(), hp()]), '', 'comparison switch');
  ctx.VM_BROWSER_DC_BLOCK = false;

  // Usual path with a stand-in graph, against the split path's in-place run.
  const sr = 8000, n = 3001, T = n + 2 * sr;
  const L = new Float32Array(n), R = new Float32Array(n);
  for (let i = 0; i < n; i++) { L[i] = 0.2 + 0.4 * Math.sin(i * 0.05); R[i] = -0.1 + 0.3 * Math.sin(i * 0.031); }
  let seen = null;
  ctx.renderChainGraph = async (s, chain, sf, tf, fill) => {
    const data = [new Float32Array(sf), new Float32Array(sf)];
    data[0].fill(9, n); data[1].fill(9, n); // stale values after the input must not leak
    const buf = { numberOfChannels: 2, length: sf, getChannelData: (c) => data[c], copyToChannel: (a, c) => data[c].set(a) };
    await fill(buf);
    seen = { chain: chain.map((x) => x.name), sf, tf };
    return buf;
  };
  const chain = [st('reverbTailGate'), st('dcBlock', { cutoffHz: 5 }), st('highpass', { cutoffHz: 80 }), st('limiter')];
  const taken = [chain[1], chain[2]];
  const out = await vmRenderWithAppDcBlock(sr, chain, n, T, (b) => { b.copyToChannel(L, 0); b.copyToChannel(R, 1); });
  assert.deepEqual(seen, { chain: ['reverbTailGate', 'limiter'], sf: T, tf: T });
  for (const [ch, src] of [[0, L], [1, R]]) {
    const split = new Float32Array(T); split.set(src);
    vmApplyAppFiltersInPlace(split, sr, taken);
    const got = out.getChannelData(ch);
    assert.ok(got.every((v, i) => v === split[i]), 'usual = split, ch ' + ch);
    assert.ok(Math.abs(got[T - 1]) < 1e-4 && got[n + 10] !== 0, 'tail rings out from silence');
  }
  assert.equal(await vmRenderWithAppDcBlock(sr, [st('compressor'), hp()], n, T, () => {}), null);

  // Wiring.
  const render = read('src/render/vocal-render.js'), split = read('src/render/split-mix.js'), html = read('index.html'), sw = read('service-worker.js');
  assert.match(render, /const viaApp = await vmRenderWithAppDcBlock\(sr, stageChain, L\.length, totalFrames, fillAll\);\s*if \(viaApp\) return viaApp;/);
  assert.match(render, /return \(await vmRenderWithAppDcBlock\(sr, chain, sourceSamplesL\.length, totalFrames, fill\)\)/);
  assert.match(split, /const skip = vmLeadingAppFilters\(firstPart\);[\s\S]*vmApplyAppFiltersInPlace\(out\.getChannelData\(ch\), sr, skip\);\s*sourceFrames = totalFrames;/);
  assert.match(split, /vmSplitMixGraphStage\(out, sr, part\(from\), sourceFrames/);
  assert.ok(html.indexOf('src/dsp/dc-block.js') > 0 && html.indexOf('src/dsp/dc-block.js') < html.indexOf('src/render/vocal-render.js'));
  assert.ok(sw.includes('./src/dsp/dc-block.js?v='));
  console.log('App leading filters (usual = split, Web Audio formulas) PASS');
})().catch((e) => { console.error(e); process.exit(1); });
