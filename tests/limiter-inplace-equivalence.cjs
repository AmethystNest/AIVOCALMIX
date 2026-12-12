// The in-place final limiter (used to save one full-song copy on phones) must
// produce exactly the same samples as the original out-of-place limiter, on
// both the WASM path and the JS fallback, for mono and linked stereo.
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const root = path.join(__dirname, '..');
const dsp = fs.readFileSync(path.join(root, 'src/dsp/sample-dsp.js'), 'utf8');

function load(withWasm) {
  const ctx = { console, WebAssembly: withWasm ? WebAssembly : undefined, atob, performance, setTimeout, Math, yieldToBrowser: async () => {}, yieldToBrowserIfDue: async () => {} };
  vm.createContext(ctx);
  vm.runInContext(`${dsp}\nthis.api = { applyLookaheadLimiter, buildLinkedLimiterWindow, applyLookaheadLimiterInPlace, VM_WASM_DSP_CHUNK };`, ctx);
  return ctx.api;
}

function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
function signal(n, seed, gain) {
  const r = rng(seed), x = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / 48000;
    const burst = ((t % 0.37) < 0.02) ? 2.4 : 1;
    x[i] = gain * burst * (0.5 * Math.sin(2 * Math.PI * 220 * t) + 0.35 * (r() * 2 - 1));
  }
  return x;
}
function sameBits(a, b, label) {
  assert.equal(a.length, b.length, `${label}: length`);
  const ua = new Uint32Array(a.buffer, a.byteOffset, a.length), ub = new Uint32Array(b.buffer, b.byteOffset, b.length);
  for (let i = 0; i < ua.length; i++) if (ua[i] !== ub[i]) assert.fail(`${label}: sample ${i} differs (${a[i]} vs ${b[i]})`);
}

(async () => {
  for (const withWasm of [true, false]) {
    const api = load(withWasm);
    const chunk = api.VM_WASM_DSP_CHUNK;
    const sr = 48000, ceilingDb = -0.3, la = 5, rel = 60;
    // Lengths cover: shorter than the lookahead, one chunk, exact chunk
    // multiples and chunk boundaries a few samples either side.
    const lengths = [100, 5000, chunk, chunk + 7, chunk * 2, chunk * 3 - 3, chunk * 2 + 240, 400000];
    for (const n of lengths) {
      const L = signal(n, 11 + n, 0.9), R = signal(n, 97 + n, 0.7);
      const refL = await api.applyLookaheadLimiter(L, sr, ceilingDb, la, rel, undefined, R);
      const refR = await api.applyLookaheadLimiter(R, sr, ceilingDb, la, rel, undefined, L);
      const refM = await api.applyLookaheadLimiter(L, sr, ceilingDb, la, rel);

      const l2 = L.slice(), r2 = R.slice(), m2 = L.slice();
      const st = await api.buildLinkedLimiterWindow([l2, r2], sr, ceilingDb, la);
      await api.applyLookaheadLimiterInPlace(l2, sr, st.windowMin, st.lookahead, rel);
      await api.applyLookaheadLimiterInPlace(r2, sr, st.windowMin, st.lookahead, rel);
      const mo = await api.buildLinkedLimiterWindow([m2], sr, ceilingDb, la);
      await api.applyLookaheadLimiterInPlace(m2, sr, mo.windowMin, mo.lookahead, rel);

      const tag = `${withWasm ? 'wasm' : 'js'} n=${n}`;
      sameBits(l2, refL, `${tag} stereo L`);
      sameBits(r2, refR, `${tag} stereo R`);
      sameBits(m2, refM, `${tag} mono`);
    }
    console.log(`in-place limiter matches out-of-place bit for bit (${withWasm ? 'WASM' : 'JS fallback'})`);
  }
})().catch(e => { console.error(e); process.exit(1); });
