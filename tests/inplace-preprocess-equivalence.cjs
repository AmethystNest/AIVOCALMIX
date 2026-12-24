// The in-place preprocessing used by the split Mix render
// (src/dsp/inplace-preprocess.js) must give exactly the samples of the usual
// applyPreProcessingSteps, step by step and for a whole chain, on the WASM
// filter path and the JS fallback, for stereo and mono sources, at 44.1 and
// 48 kHz, with lengths across the chunk boundaries.
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const spectrum = read('src/analysis/spectrum-core.js');
const dbfsSrc = spectrum.match(/function dbfs\(linear\)[^\n]*\n/)[0];
const files = ['src/dsp/sample-dsp.js', 'src/dsp/cooperative-dsp.js', 'src/dsp/noise-reduction.js', 'src/render/vocal-render.js', 'src/dsp/plosive.js', 'src/dsp/inplace-preprocess.js'].map(read).join('\n');

function load(withWasm) {
  const ctx = {
    console: { log() {}, warn: console.warn, error: console.error },
    WebAssembly: withWasm ? WebAssembly : undefined, atob, performance, setTimeout, Math,
    yieldToBrowser: async () => {}, yieldToBrowserIfDue: async () => {},
  };
  vm.createContext(ctx);
  // The whole of spectrum-core for fft() (noise reduction); it defines dbfs too.
  vm.runInContext(`${spectrum}\n${files}\nthis.api = { applyPreProcessingSteps, applyPreProcessingStepsInPlace, VM_INPLACE_CHUNK, VM_WASM_DSP_CHUNK };`, ctx);
  return ctx.api;
}

function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }

// A test vocal with phrases, quiet tails, breaths (noisy, -25 dB), sibilant
// bursts, mic pops, clicks, a resonance and clipped runs (some right after another).
function vocal(n, sr, seed, gain) {
  const r = rng(seed);
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const ph = t % 2.3;
    let v = 0;
    if (ph < 1.5) {
      const f = 196 * (1 + 0.2 * Math.floor((t / 2.3) % 3));
      for (let h = 1; h <= 10; h++) v += Math.sin(2 * Math.PI * f * h * t) / h;
      v *= 0.35 * Math.min(1, ph * 8) * (1 - 0.6 * ph / 1.5);
      v += 0.08 * Math.sin(2 * Math.PI * 2500 * t);
      if (ph % 0.4 < 0.05) v += 0.25 * (r() * 2 - 1); // sibilance
    } else if (ph < 1.75) {
      v = 0.05 * (r() * 2 - 1); // breath
    } else {
      v = 0.002 * (r() * 2 - 1);
    }
    x[i] = gain * v;
  }
  // mic pops (D505) at each phrase start: 45 + 80 Hz bursts, 50 ms
  for (let t0 = 0.01; t0 < n / sr - 0.06; t0 += 2.3) {
    const i0 = Math.round(t0 * sr), len = Math.round(0.05 * sr);
    for (let k = 0; k < len; k++) {
      const t = k / sr;
      x[i0 + k] += gain * 0.5 * Math.sin(Math.PI * k / len) ** 2 * (Math.sin(2 * Math.PI * 45 * t) + 0.5 * Math.sin(2 * Math.PI * 80 * t + 1)) * Math.exp(-t / 0.03);
    }
  }
  // clicks
  for (let c = 0; c < 40; c++) {
    const i = Math.floor(r() * (n - 10)) + 5;
    x[i] += (r() < 0.5 ? -1 : 1) * 0.7;
  }
  // clipped runs, some back to back (one sample apart)
  for (let c = 0; c < 30; c++) {
    let i = Math.floor(r() * (n - 300)) + 10;
    for (let rep = 0; rep < 3; rep++) {
      const len = 3 + Math.floor(r() * 12);
      const sign = r() < 0.5 ? -1 : 1;
      for (let k = 0; k < len && i + k < n; k++) x[i + k] = sign * 0.995;
      i += len + 1;
      if (i < n) x[i - 1] = sign * 0.5;
    }
  }
  return x;
}

const STEPS = {
  noiseReduction: { name: 'noiseReduction', params: { reduceDb: 12 } },
  gainRider: { name: 'gainRider', params: { targetDb: -20, gateDb: -42, maxBoostDb: 2.5 } },
  sibilanceAwareExciter: { name: 'sibilanceAwareExciter', params: { freqHz: 10000, driveDb: 4, mix: 0.16 } },
  clipRepair: { name: 'clipRepair', params: { threshold: 0.985, minRun: 3, maxRunSamples: 220 } },
  reverbTailGate: { name: 'reverbTailGate', params: { thresholdDropDb: 14, reduceTo: 0.35, attackMs: 3, releaseMs: 120 } },
  expander: { name: 'expander', params: { thresholdDb: -45, ratio: 1.6, attackMs: 3, releaseMs: 80 } },
  clickReduction: { name: 'clickReduction', params: {} },
  dynamicEQ: { name: 'dynamicEQ', params: { freqHz: 2500, q: 8, thresholdRatio: 0.35, maxCutDb: 3 } },
  deEsser: { name: 'deEsser', params: { freqHz: 6500, thresholdDb: -26, ratio: 4 } },
  compressor: { name: 'compressor', params: { thresholdDb: -20, ratio: 3, attackMs: 8, releaseMs: 120 } },
  breathControl: { name: 'breathControl', params: { tooLoudDb: -32, reduceTo: 0.45 } },
  plosiveRepair: { name: 'plosiveRepair', params: { mode: 'strong' } },
};
const clone = (s) => ({ name: s.name, params: Object.assign({}, s.params) });

function sameBits(a, b, label) {
  assert.equal(a.length, b.length, `${label}: length`);
  const ua = new Uint32Array(a.buffer, a.byteOffset, a.length), ub = new Uint32Array(b.buffer, b.byteOffset, b.length);
  for (let i = 0; i < ua.length; i++) if (ua[i] !== ub[i]) assert.fail(`${label}: sample ${i} differs (${a[i]} vs ${b[i]})`);
}

(async () => {
  let checks = 0, noiseReductionActed = 0;
  for (const withWasm of [true, false]) {
    const api = load(withWasm);
    const C = api.VM_INPLACE_CHUNK, W = api.VM_WASM_DSP_CHUNK;
    for (const sr of [44100, 48000]) {
      const lengths = withWasm ? [50, 3000, C - 1, C + 3, W + 17, 3 * C + 5, sr * 3 + 123] : [3000, C + 3, 3 * C + 5];
      for (const n of lengths) {
        for (const mono of [false, true]) {
          const L = vocal(n, sr, 5 + n, 1.0);
          const R = mono ? L : vocal(n, sr, 77 + n, 0.85);
          const cases = Object.keys(STEPS).map((k) => [k, [STEPS[k]]]);
          cases.push(['whole chain', Object.values(STEPS)]);
          cases.push(['hot chain', Object.values(STEPS).map((s) => s.name === 'gainRider' ? { name: s.name, params: { targetDb: -14, maxBoostDb: 4 } } : s)]);
          for (const [label, steps] of cases) {
            // Fresh step objects for each path: the precision compressor is
            // skipped for a step object that was already applied once.
            const refRes = await api.applyPreProcessingSteps(L, mono ? L : R, sr, steps.map(clone), null);
            const l2 = L.slice(), r2 = (mono ? L : R).slice();
            await api.applyPreProcessingStepsInPlace(l2, r2, sr, steps.map(clone), null);
            const tag = `${withWasm ? 'wasm' : 'js'} ${sr} n=${n} ${mono ? 'mono' : 'stereo'} ${label}`;
            sameBits(l2, refRes.left, tag + ' L');
            sameBits(r2, refRes.right, tag + ' R');
            // Noise reduction learns its noise from the quiet parts and leaves
            // a take alone when it finds too few (these short test takes with
            // clicks in their pauses often qualify), so it is counted over
            // all cases instead.
            if (steps.length === 1 && steps[0].name === 'noiseReduction') {
              for (let i = 0; i < n; i++) if (l2[i] !== L[i]) { noiseReductionActed++; break; }
            } else if (n === lengths[lengths.length - 1] && steps.length === 1) {
            // Each step must really act on this signal, or the check proves little.
              let changed = 0;
              for (let i = 0; i < n; i++) if (l2[i] !== L[i]) changed++;
              assert.ok(changed > 0, `${tag}: step left the signal unchanged`);
            }
            checks++;
          }
        }
      }
    }
  }
  assert.ok(noiseReductionActed > 0, "noise reduction never acted on the test takes");
  console.log(`inplace-preprocess-equivalence: ${checks} cases identical (noise reduction acted in ${noiseReductionActed})`);
})().catch((e) => { console.error(e); process.exit(1); });
