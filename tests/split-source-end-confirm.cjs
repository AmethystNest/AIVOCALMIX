// The split graph stage (vmSplitGraphStage, src/render/split-mix.js, shared
// by the split Mix and the split Harmony render) renders the piece where the
// input ends a second time and keeps it only when two renders agree, because
// WebKit has been seen to render the few milliseconds after a source ends
// differently now and then. With a stand-in graph that misbehaves on chosen
// renders of that piece, the result must still be the one-go result, and a
// piece that never agrees must stop with VM_SPLIT_MIX_MISMATCH.
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const root = path.join(__dirname, '..');
const ctx = { console: { log() {}, warn() {}, error: console.error }, Math, globalThis: {} };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(root, 'src/render/split-mix.js'), 'utf8') + '\nthis.api = { vmSplitGraphStage, vmSplitBufferPrint };', ctx);
const { vmSplitGraphStage, vmSplitBufferPrint } = ctx.api;

function fakeBuffer(channels, length) {
  const data = []; for (let c = 0; c < channels; c++) data.push(new Float32Array(length));
  return { numberOfChannels: channels, length, getChannelData: (c) => data[c] };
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
function makeRender(channels, glitchAt) {
  const log = { calls: 0, lastPieceCalls: 0 };
  const render = async (sf, tf, fill) => {
    log.calls++;
    const src = fakeBuffer(channels, sf);
    await fill(src);
    const out = fakeBuffer(channels, tf);
    for (let c = 0; c < channels; c++) graph(src.getChannelData(c), sf, tf, out.getChannelData(c));
    if (sf < tf) {
      const k = log.lastPieceCalls++;
      if (glitchAt(k)) {
        // Misbehave right after the source ends, differently each time.
        for (let c = 0; c < channels; c++) {
          const d = out.getChannelData(c);
          for (let i = sf; i < Math.min(tf, sf + 7); i++) d[i] += 0.01 * (k + 1);
        }
      }
    }
    return out;
  };
  return { render, log };
}

const sr = 1000;
const settings = { segmentSec: 2, prerollSec: 0.3, retryPrerollSec: [0.5], checkSec: 0.1 };
function input(channels, n, seed) {
  let s = seed >>> 0; const r = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296 * 2 - 1; };
  const x = []; for (let c = 0; c < channels; c++) { const a = new Float32Array(n); for (let i = 0; i < n; i++) a[i] = r(); x.push(a); }
  return x;
}

async function run(channels, glitchAt, extra = {}) {
  const sourceFrames = extra.sourceFrames || 7300, totalFrames = 7300 + sr;
  const x = input(channels, sourceFrames, 11 + channels);
  const ref = x.map((a) => { const o = new Float32Array(totalFrames); graph(a, sourceFrames, totalFrames, o); return o; });
  const buf = x.map((a) => { const o = new Float32Array(totalFrames); o.set(a); return o; });
  const { render, log } = makeRender(channels, glitchAt);
  const stats = await vmSplitGraphStage({ inCh: buf, outCh: buf, sr, sourceFrames, totalFrames, settings, render, confirmSourceEnd: extra.confirmSourceEnd });
  const same = buf.every((o, c) => o.every((v, i) => v === ref[c][i]));
  return { same, stats, log };
}

(async () => {
  for (const channels of [2, 1]) {
    // 1. No misbehaviour: one extra render of the last piece, one-go result.
    let r = await run(channels, () => false);
    assert.ok(r.same, `clean ${channels}ch`);
    assert.equal(r.stats.confirmRenders, 1); assert.equal(r.stats.confirmRetries || 0, 0);
    assert.equal(r.log.calls, r.stats.pieces + 1);
    // 2. First render of the last piece misbehaves: the second and third agree.
    r = await run(channels, (k) => k === 0);
    assert.ok(r.same, `first misbehaves ${channels}ch`);
    assert.equal(r.stats.confirmRenders, 2); assert.equal(r.stats.confirmRetries, 1);
    // 3. Second render misbehaves: the first and third agree.
    r = await run(channels, (k) => k === 1);
    assert.ok(r.same, `second misbehaves ${channels}ch`);
    assert.equal(r.stats.confirmRenders, 2);
    // 4. First two misbehave differently: no two agree, the longer run-up
    //    attempt renders again and agrees.
    r = await run(channels, (k) => k < 2);
    assert.ok(r.same, `two misbehave ${channels}ch`);
    assert.equal(r.stats.retries, 1);
    // 5. Never two alike: the stage stops instead of keeping a guess.
    let code = null;
    try { await run(channels, () => true); } catch (e) { code = e && e.code; }
    assert.equal(code, 'VM_SPLIT_MIX_MISMATCH', `always misbehaves ${channels}ch`);
    // 6. Confirmation off: no extra render.
    r = await run(channels, () => false, { confirmSourceEnd: false });
    assert.ok(r.same); assert.equal(r.stats.confirmRenders || 0, 0); assert.equal(r.log.calls, r.stats.pieces);
    //    ...and then a misbehaving render goes through (what the check prevents).
    r = await run(channels, (k) => k === 0, { confirmSourceEnd: false });
    assert.ok(!r.same, `unconfirmed misbehaviour is kept ${channels}ch`);
    // 7. Input reaching the end of the stage (as after the reverb): the
    //    source never ends inside a piece, so nothing is rendered twice.
    r = await run(channels, () => true, { sourceFrames: 7300 + sr });
    assert.ok(r.same); assert.equal(r.stats.confirmRenders || 0, 0);
  }
  // The fingerprint tells apart buffers that differ in one sample bit.
  const a = fakeBuffer(2, 64), b = fakeBuffer(2, 64);
  a.getChannelData(1)[40] = 0.25; b.getChannelData(1)[40] = 0.25;
  assert.equal(vmSplitBufferPrint(a), vmSplitBufferPrint(b));
  b.getChannelData(1)[40] = Math.fround(0.25 + 2 ** -25);
  assert.notEqual(vmSplitBufferPrint(a), vmSplitBufferPrint(b));
  console.log('Split stage confirms the piece where the input ends PASS');
})().catch((e) => { console.error(e); process.exit(1); });
