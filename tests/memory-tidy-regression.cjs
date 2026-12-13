// D488 memory tidy: phones do not keep full-rate mono analysis copies, the
// review players drop stale seek buffers, the FX stem review's own
// instrumental copy is let go off the FX tab, and the Home decoration does
// not paint on other tabs. Runs real function bodies from the app in a VM.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const core = fs.readFileSync(path.join(root, 'src/app/core-state.js'), 'utf8');

function sliceFn(src, header) {
  const start = src.indexOf(header);
  assert.ok(start >= 0, `missing ${header}`);
  let depth = 0, i = src.indexOf('{\n', start); // body brace (skips `= {}` defaults)
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`unterminated ${header}`);
}

// 1. Policy: phones and guarded mode release, desktop normal mode keeps.
const policySrc = sliceFn(core, 'function vmReleaseAnalysisMono()');
const policy = (platform, mode) => vm.runInNewContext(`${policySrc}; vmReleaseAnalysisMono();`,
  { VM_PLATFORM: platform, state: { resourceMode: mode } });
assert.equal(policy({ isiOS: true, isAndroid: false }, 'normal'), true);
assert.equal(policy({ isiOS: false, isAndroid: true }, 'normal'), true);
assert.equal(policy({ isiOS: false, isAndroid: false }, 'guarded'), true);
assert.equal(policy({ isiOS: false, isAndroid: false }, 'normal'), false);

// 2. Analyze start and Mix/FX render start drop the review seek buffers.
const seekSrc = sliceFn(core, 'function vmReleaseReviewSeekBuffers()');
const seekState = { stemReviewCurrentBuffer: {}, stemReviewCurrentLabel: 'x', harmonyDiagCurrentBuffer: {}, harmonyDiagCurrentLabel: 'y' };
vm.runInNewContext(`${seekSrc}; vmReleaseReviewSeekBuffers();`, { state: seekState });
assert.deepEqual(seekState, { stemReviewCurrentBuffer: null, stemReviewCurrentLabel: '', harmonyDiagCurrentBuffer: null, harmonyDiagCurrentLabel: '' });
assert.match(sliceFn(html, 'function withRenderGuard('), /prepareForHeavyOperation\(\);\s*vmReleaseReviewSeekBuffers\(\);/);
const analyzeAt = html.indexOf("document.getElementById('btnAnalyze').addEventListener('click'");
assert.match(html.slice(analyzeAt, analyzeAt + 400), /prepareForHeavyOperation\(\);\s*vmReleaseReviewSeekBuffers\(\);/);

// 3. The instrumental review copy is released (and stops if it is playing);
//    review buffers that only point at kept results are left alone.
const instStart = html.indexOf('var vmStemReviewHoldsInstCopy');
const instSrc = html.slice(instStart, html.indexOf('function showScreen(', instStart));
function runInst(holds, playingSame) {
  const buf = { duration: 1 };
  const ctx = { stops: 0, state: { stemReviewCurrentBuffer: buf, stemReviewCurrentLabel: 'inst', playingSource: playingSame ? { buffer: buf } : { buffer: {} } } };
  ctx.stopPlayback = () => { ctx.stops++; };
  const released = vm.runInNewContext(`${instSrc}; vmStemReviewHoldsInstCopy = ${holds}; vmReleaseStemReviewInstCopy();`, ctx);
  return { released, ctx };
}
let r = runInst(true, true);
assert.equal(r.released, true); assert.equal(r.ctx.stops, 1);
assert.equal(r.ctx.state.stemReviewCurrentBuffer, null); assert.equal(r.ctx.state.stemReviewCurrentLabel, '');
r = runInst(true, false);
assert.equal(r.released, true); assert.equal(r.ctx.stops, 0); assert.equal(r.ctx.state.stemReviewCurrentBuffer, null);
r = runInst(false, true);
assert.equal(r.released, false); assert.equal(r.ctx.stops, 0); assert.ok(r.ctx.state.stemReviewCurrentBuffer);
assert.match(sliceFn(html, 'function showScreen('), /vmReleaseAnalysisMono\(\) && currentName === 'fx' && name !== 'fx'\) vmReleaseStemReviewInstCopy\(\)/);
assert.equal((html.match(/vmStemReviewHoldsInstCopy = true;/g) || []).length, 1, 'only the instrumental review marks its own copy');

// 4. Harmony chain display: the rebuilt mono is used for the proxy but is not
//    put back into state on phones; desktop normal mode keeps it as before.
const harmonySrc = sliceFn(html, 'async function updateHarmonyChainDisplay(');
const monoSrc = sliceFn(html, 'function monoFromAudioBuffer(');
async function runHarmony(lean) {
  const n = 64;
  const L = new Float32Array(n).map((_, i) => Math.sin(i)), R = new Float32Array(n).map((_, i) => Math.cos(i));
  const vocalBuffer = { sampleRate: 48000, length: n, numberOfChannels: 2, getChannelData: (c) => (c ? R : L) };
  const el = () => ({ value: 'natural', textContent: '', innerHTML: '', style: {} });
  const els = {};
  const seen = [];
  const ctx = {
    console, Math, Number,
    document: { getElementById: (id) => (els[id] ||= el()) },
    HARMONY_PRESETS: { natural: { desc: 'n', label: 'N' } },
    VM_PROGRESS_STATE: new Map(),
    state: { vocalBuffer, harmonyBuffer: { length: n }, vocalAnalysis: { rmsDbfs: -20 }, sourceRevision: 3, vocalSamples: null, _harmonyAnalysisCache: null },
    vmReleaseAnalysisMono: () => lean,
    resampleIfNeeded: async (b) => b,
    vmResampleToMono: async (b) => b,
    buildHarmonyAnalysisProxyFromBuffer: async (mono) => { seen.push(mono); return { main: mono, harmony: mono, sr: 16000 }; },
    analyzeHarmonySummary: async () => ({ rmsDbfs: -24 }),
    analyzeHarmonyRelationship: async () => ({ presenceRatio: 1, timing: null, phraseTiming: null }),
    yieldToBrowser: async () => {},
    refreshTaskProgressMeta() {},
    resolveHarmonyPresetFromAnalysis: () => ({ key: 'natural', reason: '' }),
    getHarmonyRulesForPreset: () => ({}),
    decideHarmonyChain: () => [],
    formatStepParams: () => '',
    updateMixRenderPlan() {}
  };
  vm.runInNewContext(`${monoSrc}\n${harmonySrc}\nthis.run = updateHarmonyChainDisplay;`, ctx);
  await ctx.run();
  const expected = new Float32Array(n).map((_, i) => (L[i] + R[i]) / 2);
  assert.equal(seen.length, 1, 'proxy built once');
  assert.deepEqual(Array.from(seen[0]), Array.from(expected), 'proxy got the same mono as before');
  assert.ok(ctx.state._harmonyComputed, 'chain computed');
  return ctx.state;
}

// 5. Home decoration paints nothing off the Home screen.
const scopeStart = html.indexOf('(function scopeAnimD357(){');
const scopeDraw = sliceFn(html.slice(scopeStart), 'function draw(now){');
assert.match(scopeDraw, /if\(!home\)\{\s*last=0;\s*setTimeout\(\(\)=>requestAnimationFrame\(draw\),250\);\s*return;\s*\}/);
assert.ok(scopeDraw.indexOf('if(!home){') < scopeDraw.indexOf('ctx.clearRect'), 'off-Home check comes before any painting');

// 6. Upload no longer builds the mono copy on phones; analyze always releases on phones.
assert.match(html, /const deferMonoUntilAnalyze = !!\(needsMono && vmReleaseAnalysisMono\(\)\);/);
assert.match(html, /if \(vmReleaseAnalysisMono\(\)\) \{\s*state\.instSamples = null;\s*state\.vocalSamples = null;/);
assert.match(html, /harmonyDisplayReady = !!\(state\.vocalAnalysis && \(state\._harmonyAnalysisCache \|\| state\.vocalSamples \|\| state\.vocalBuffer\)\)/);

(async () => {
  const lean = await runHarmony(true);
  assert.equal(lean.vocalSamples, null, 'phone kept the full-rate mono after the harmony display');
  const desk = await runHarmony(false);
  assert.ok(desk.vocalSamples && desk.vocalSamples.constructor.name === 'Float32Array' && desk.vocalSamples.length === 64, 'desktop normal mode keeps the mono as before');
  console.log('memory tidy regression PASS (policy 4, seek release, inst copy 3, harmony mono 2, home scope, upload/analyze)');
})().catch((e) => { console.error(e); process.exit(1); });
