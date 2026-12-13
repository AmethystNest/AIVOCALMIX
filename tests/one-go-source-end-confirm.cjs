// The usual (one-go) Mix render also checks the end of its first graph part,
// the only part whose input ends inside the render, because WebKit has been
// seen to render the few milliseconds after a source ends differently now
// and then (CI: the usual Mix differed by -1.3 dB there while two split
// renders agreed). vmConfirmOneGoSourceEnd (src/render/split-mix.js) renders
// that end again as one piece with a run-up; vmRenderFirstStageConfirmed
// (src/render/vocal-render.js) calls it after the one-go render. With a
// stand-in graph that misbehaves on chosen renders, the kept result must be
// what two renders agree on, a clean run must change nothing, and a case
// that cannot be settled must keep the one-go result as before (no error).
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const root = path.join(__dirname, '..');
const ctx = { console: { log() {}, warn() {}, error: console.error }, Math, Float32Array };
ctx.globalThis = ctx;
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(root, 'src/render/split-mix.js'), 'utf8') + '\nthis.api = { vmConfirmOneGoSourceEnd, vmOneGoConfirmPeakBytes };', ctx);
const { vmConfirmOneGoSourceEnd, vmOneGoConfirmPeakBytes } = ctx.api;

const renderSrc = fs.readFileSync(path.join(root, 'src/render/vocal-render.js'), 'utf8');
function sliceFn(src, name) {
  const at = src.indexOf('async function ' + name + '(');
  assert.ok(at >= 0, name);
  const open = src.indexOf('{\n', at);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(at, i + 1);
  }
  throw new Error('unbalanced ' + name);
}

function fakeBuffer(channels, length) {
  const data = []; for (let c = 0; c < channels; c++) data.push(new Float32Array(length));
  return {
    numberOfChannels: channels, length,
    getChannelData: (c) => data[c],
    copyToChannel: (src, c) => data[c].set(src.subarray(0, length)),
  };
}
// Stand-in graph: a short causal filter; the input is silent after the source.
function graph(x, sourceFrames, totalFrames, out) {
  let x1 = 0, x2 = 0;
  for (let i = 0; i < totalFrames; i++) {
    const v = i < sourceFrames ? x[i] : 0;
    out[i] = Math.fround(0.5 * v + 0.3 * x1 - 0.1 * x2);
    x2 = x1; x1 = v;
  }
}
// k counts every render whose source ends inside it (k = 0 is the one-go
// render). misbehave(k) returns 'end' (differ right after the source ends,
// differently each time), 'runup' (differ in the run-up just before the
// checked start) or false.
function makeRender(channels, misbehave, sr) {
  const log = { calls: 0 };
  const render = async (sf, tf, fill) => {
    const k = log.calls++;
    const src = fakeBuffer(channels, sf);
    await fill(src);
    const out = fakeBuffer(channels, tf);
    for (let c = 0; c < channels; c++) graph(src.getChannelData(c), sf, tf, out.getChannelData(c));
    const how = misbehave(k);
    for (let c = 0; c < channels; c++) {
      const d = out.getChannelData(c);
      if (how === 'end') for (let i = sf; i < Math.min(tf, sf + 7); i++) d[i] += 0.01 * (k + 1);
      if (how === 'runup') for (let i = sf - sr - 60; i < sf - sr; i++) if (i >= 0) d[i] += 0.02;
      if (how === 'before') for (let i = sf - 200; i < tf; i++) d[i] += 1e-7 * (1 + (i % 3));
    }
    return out;
  };
  return { render, log };
}

const sr = 1000;
const settings = { segmentSec: 2, prerollSec: 0.3, retryPrerollSec: [0.5], checkSec: 0.1 };
const prerollsSec = [0.3, 0.5, 0.8];
function input(channels, n, seed) {
  let s = seed >>> 0; const r = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296 * 2 - 1; };
  const x = []; for (let c = 0; c < channels; c++) { const a = new Float32Array(n); for (let i = 0; i < n; i++) a[i] = r(); x.push(a); }
  return x;
}

async function run(channels, misbehave, extra = {}) {
  const sourceFrames = extra.sourceFrames || 7300, totalFrames = extra.totalFrames || 7300 + 2 * sr;
  const x = input(channels, sourceFrames, 5 + channels);
  const ref = x.map((a) => { const o = new Float32Array(totalFrames); graph(a, sourceFrames, totalFrames, o); return o; });
  const { render, log } = makeRender(channels, misbehave, sr);
  const out = await render(sourceFrames, totalFrames, (buf) => x.forEach((a, c) => buf.copyToChannel(a, c)));
  const outCh = [...Array(channels)].map((_, c) => out.getChannelData(c));
  const before = outCh.map((a) => a.slice());
  const stats = await vmConfirmOneGoSourceEnd({ inCh: x, outCh, sr, sourceFrames, totalFrames, settings, prerollsSec, render });
  const same = outCh.every((o, c) => o.every((v, i) => v === ref[c][i]));
  const unchanged = outCh.every((o, c) => o.every((v, i) => v === before[c][i]));
  return { same, unchanged, stats, log };
}

(async () => {
  for (const channels of [2, 1]) {
    // 1. Clean: one extra render of the end, nothing changes.
    let r = await run(channels, () => false);
    assert.ok(r.same && r.unchanged, `clean ${channels}ch`);
    assert.equal(r.stats.renders, 1); assert.equal(r.stats.replaced, false); assert.equal(r.stats.unverified, false);
    assert.equal(r.log.calls, 2);
    // 2. The one-go render misbehaved at the end: the two end renders agree
    //    and replace it; the result is what a clean render gives.
    r = await run(channels, (k) => (k === 0 ? 'end' : false));
    assert.ok(r.same && !r.unchanged, `one-go misbehaves ${channels}ch`);
    assert.equal(r.stats.renders, 2); assert.equal(r.stats.replaced, true);
    // 3. The first end render misbehaved: the third agrees with the one-go
    //    render, which stays.
    r = await run(channels, (k) => (k === 1 ? 'end' : false));
    assert.ok(r.same && r.unchanged, `end render misbehaves ${channels}ch`);
    assert.equal(r.stats.renders, 2); assert.equal(r.stats.replaced, false); assert.equal(r.stats.unverified, false);
    // 4. One-go and first end render misbehave differently: no two agree,
    //    the one-go result is kept as before and marked unverified.
    r = await run(channels, (k) => (k < 2 ? 'end' : false));
    assert.ok(r.unchanged && !r.same, `no agreement ${channels}ch`);
    assert.equal(r.stats.renders, 2); assert.equal(r.stats.unverified, true);
    // 5. The end render's run-up does not match: the longer run-up is tried.
    r = await run(channels, (k) => (k === 1 ? 'runup' : false));
    assert.ok(r.same && r.unchanged, `run-up retry ${channels}ch`);
    assert.equal(r.stats.renders, 2); assert.equal(r.stats.unverified, false);
    // 6. The run-up never matches: one-go result kept, unverified, no error.
    r = await run(channels, (k) => (k >= 1 ? 'runup' : false));
    assert.ok(r.unchanged, `run-up never matches ${channels}ch`);
    assert.equal(r.stats.renders, 3); assert.equal(r.stats.unverified, true);
    // 6b. The end renders always differ a little before the input end (a
    //     run-up that never catches up, as Chromium showed with the app's
    //     chain): that is no evidence about the end, so the one-go result
    //     stays exactly as it was.
    r = await run(channels, (k) => (k >= 1 ? 'before' : false));
    assert.ok(r.unchanged && r.same, `differs before the end ${channels}ch`);
    assert.equal(r.stats.renders, 3); assert.equal(r.stats.unverified, true); assert.equal(r.stats.replaced, false);
    // 7. Input reaching the end of the render: nothing to check.
    r = await run(channels, () => false, { sourceFrames: 9300, totalFrames: 9300 });
    assert.ok(r.unchanged); assert.equal(r.stats.renders, 0);
    // 8. Very short input (end check starts at frame 0).
    r = await run(channels, (k) => (k === 0 ? 'end' : false), { sourceFrames: 700, totalFrames: 2700 });
    assert.ok(r.same, `short input ${channels}ch`); assert.equal(r.stats.replaced, true);
  }

  // Wiring: vmRenderFirstStageConfirmed renders once, then checks the end.
  {
    const wctx = { console: { log() {}, warn() {}, error: console.error }, Math, Float32Array };
    wctx.globalThis = wctx;
    vm.createContext(wctx);
    vm.runInContext(fs.readFileSync(path.join(root, 'src/render/split-mix.js'), 'utf8'), wctx);
    vm.runInContext(fs.readFileSync(path.join(root, 'src/dsp/dc-block.js'), 'utf8'), wctx);
    const channels = 2, sourceFrames = 5300, totalFrames = 5300 + 2 * sr;
    const x = input(channels, sourceFrames, 3);
    const ref = x.map((a) => { const o = new Float32Array(totalFrames); graph(a, sourceFrames, totalFrames, o); return o; });
    let mode = (k) => (k === 0 ? 'end' : false);
    let made = makeRender(channels, (k) => mode(k), sr);
    wctx.renderChainGraph = (s, stage, sf, tf, fill) => made.render(sf, tf, fill);
    vm.runInContext(sliceFn(renderSrc, 'vmRenderFirstStageConfirmed') + '\nthis.first = vmRenderFirstStageConfirmed;', wctx);
    let out = await wctx.first(sr, [], x[0], x[1], totalFrames);
    assert.ok([0, 1].every((c) => out.getChannelData(c).every((v, i) => v === ref[c][i])), 'wired: misbehaving one-go replaced');
    assert.equal(wctx.VM_LAST_ONE_GO_CONFIRM.replaced, true);
    assert.equal(made.log.calls, 3);
    // Switched off: one render only (used for the timing comparison).
    wctx.VM_ONE_GO_CONFIRM = false;
    made = makeRender(channels, () => false, sr);
    out = await wctx.first(sr, [], x[0], x[1], totalFrames);
    assert.equal(made.log.calls, 1);
  }
  // Memory of the check: one end render plus the kept tail, ~12 MiB at 48 kHz
  // for a long song, less for a short one; counted in the usual Mix estimate.
  const mib = vmOneGoConfirmPeakBytes(48000, 48000 * 362) / 1048576;
  assert.ok(mib > 11 && mib < 13, 'end check memory ' + mib);
  assert.ok(vmOneGoConfirmPeakBytes(48000, 48000 * 8) < vmOneGoConfirmPeakBytes(48000, 48000 * 362));
  assert.match(fs.readFileSync(path.join(root, 'index.html'), 'utf8'), /stereoBytes \* multiplier \* 1\.15\) \+ endCheckBytes/);
  // renderChain uses it for the first graph part in both paths, and not
  // with the in-graph browser reverb.
  const chainFn = sliceFn(renderSrc, 'renderChain');
  assert.match(chainFn, /if \(!reverbAt\.length\) \{\s*return vmRenderFirstStageConfirmed\(sr, chain, sourceSamplesL, sourceSamplesR, totalFrames\);/);
  assert.match(chainFn, /from === 0\s*\? await vmRenderFirstStageConfirmed\(sr, chain\.slice\(0, at\), sourceSamplesL, sourceSamplesR, totalFrames\)/);
  assert.match(chainFn, /VM_BROWSER_REVERB === true[^}]*return \(await vmRenderWithAppDcBlock\(sr, chain,[^}]*\|\| renderChainGraph\(sr, chain,/);
  console.log('One-go Mix checks the end of its first part PASS');
})().catch((e) => { console.error(e); process.exit(1); });
