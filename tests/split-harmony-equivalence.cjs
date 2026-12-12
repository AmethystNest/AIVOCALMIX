// The in-place sample steps of the split Harmony render
// (src/render/split-harmony.js) must give exactly the samples of the usual
// steps: shiftSamplesNoStretch, applyPhraseTimingCorrection (phrases that
// overlap each other included), applyTransientBoost, and the safety limiter
// applyFinalLookaheadLimiterToBuffer(buffer, -0.1, false), on the WASM
// limiter path and the JS fallback, mono and stereo, at 44.1 and 48 kHz.
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const harmonyAnalysis = read('src/harmony/harmony-analysis.js');
const pick = (src, name) => {
  const start = src.indexOf(`function ${name}(`);
  const head = src.lastIndexOf('\n', start) + 1;
  let depth = 0, i = src.indexOf('{', start);
  for (; i < src.length; i++) { if (src[i] === '{') depth++; else if (src[i] === '}' && --depth === 0) break; }
  return src.slice(head, i + 1);
};
const timingSrc = [pick(harmonyAnalysis, 'shiftSamplesNoStretch'), pick(harmonyAnalysis, 'applyPhraseTimingCorrection')].join('\n');
const files = ['src/dsp/sample-dsp.js', 'src/audio/mix-combine.js', 'src/render/split-mix.js', 'src/render/split-harmony.js'].map(read).join('\n');

function fakeBuffer(channels) {
  return { numberOfChannels: channels.length, length: channels[0].length, sampleRate: 48000, getChannelData: (c) => channels[c] };
}

function load(withWasm) {
  const ctx = {
    console: { log() {}, warn: console.warn, error: console.error },
    WebAssembly: withWasm ? WebAssembly : undefined, atob, performance, setTimeout, Math,
    yieldToBrowser: async () => {}, yieldToBrowserIfDue: async () => {},
    audioCtx: { createBuffer: (ch, len, sr) => { const d = []; for (let c = 0; c < ch; c++) d.push(new Float32Array(len)); return Object.assign(fakeBuffer(d), { sampleRate: sr }); } },
  };
  vm.createContext(ctx);
  vm.runInContext(`${timingSrc}\n${files}\nthis.api = { shiftSamplesNoStretch, applyPhraseTimingCorrection, applyTransientBoost, applyFinalLookaheadLimiterToBuffer, vmShiftSamplesInPlace, vmPhraseTimingInPlace, vmTransientBoostInPlace, vmStreamingLinkedLimiterInPlace };`, ctx);
  return ctx.api;
}

function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
function voice(n, sr, seed, gain) {
  const r = rng(seed);
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / sr, ph = t % 1.7;
    let v = 0;
    if (ph < 1.1) {
      const f = 247 * (1 + 0.25 * Math.floor((t / 1.7) % 3));
      for (let h = 1; h <= 8; h++) v += Math.sin(2 * Math.PI * f * h * t) / h;
      v *= 0.4 * Math.min(1, ph * 30) * (1 - 0.5 * ph / 1.1);
      if (ph % 0.3 < 0.01) v += 0.6 * (r() * 2 - 1); // attacks
    } else v = 0.001 * (r() * 2 - 1);
    x[i] = gain * v;
  }
  return x;
}
function same(a, b, label) {
  assert.equal(a.length, b.length, `${label}: length`);
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i] && !(a[i] !== a[i] && b[i] !== b[i])) assert.fail(`${label}: sample ${i} ${a[i]} vs ${b[i]}`);
  }
}

(async () => {
  let cases = 0;
  for (const withWasm of [true, false]) {
    const api = load(withWasm);
    for (const sr of [44100, 48000]) {
      for (const n of [sr * 4 + 77, 300, 50]) {
        const x = voice(n, sr, n + sr, 1);
        // Shift.
        // Timing correction is at most 120 ms (analyzeHarmonyTiming), far below a song.
        for (const ms of [0, 23.4, -37.9, 120, -120, 0.004]) {
          if (Math.abs(Math.round(ms * sr / 1000)) >= n) continue;
          const ref = api.shiftSamplesNoStretch(x, ms, sr);
          const got = api.vmShiftSamplesInPlace(x.slice(), ms, sr);
          same(got, ref, `shift ${ms} n=${n}`);
          cases++;
        }
        if (n < sr) continue;
        // Phrase timing: separate, overlapping, out of range, long.
        const P = (s0, s1, ms, apply = true) => ({ startSample: Math.round(s0 * sr), endSample: Math.round(s1 * sr), correctionMs: ms, apply });
        const phraseSets = {
          separate: [P(0.1, 0.9, 12), P(1.8, 2.6, -15), P(3.0, 3.6, 30, false)],
          overlapping: [P(0.5, 1.5, 40), P(1.48, 2.2, -25), P(0.2, 0.6, 18), P(2.15, 3.0, 10)],
          outOfRange: [P(0, 1, -50), P(3.5, n / sr, 40), P(1, 2, 5)],
          long: [P(0.05, 3.9, -8)],
        };
        for (const [label, phrases] of Object.entries(phraseSets)) {
          const pt = { applicable: true, phrases };
          const ref = await api.applyPhraseTimingCorrection(x, pt, sr);
          const got = await api.vmPhraseTimingInPlace(x.slice(), pt, sr);
          same(got, ref, `phrase ${label} sr=${sr} wasm=${withWasm}`);
          cases++;
        }
        // Transient boost.
        for (const db of [3, 6]) {
          const ref = await api.applyTransientBoost(x, sr, db);
          const got = await api.vmTransientBoostInPlace(x.slice(), sr, db);
          same(got, ref, `boost ${db}`);
          cases++;
        }
      }
      // Safety limiter: stereo (linked) and mono, hot enough to work.
      for (const n of [sr * 5 + 311, sr + 5, 1000, 120, 3]) {
        for (const stereo of [true, false]) {
          for (const gain of [1.9, 3.5]) {
            const L = voice(n, sr, 11 + n, gain), R = voice(n, sr, 29 + n, gain * 0.8);
            const chans = stereo ? [L, R] : [L];
            const input = fakeBuffer(chans.map((c) => c.slice()));
            input.sampleRate = sr;
            const ref = await api.applyFinalLookaheadLimiterToBuffer(input, -0.1, false);
            const got = chans.map((c) => c.slice());
            await api.vmStreamingLinkedLimiterInPlace(got, sr, -0.1, 5, 60);
            for (let c = 0; c < chans.length; c++) same(got[c], ref.getChannelData(c), `limiter n=${n} stereo=${stereo} gain=${gain} sr=${sr} wasm=${withWasm} ch${c}`);
            let reduced = false;
            for (let i = 0; i < n && !reduced; i++) if (Math.abs(got[0][i]) < Math.abs(chans[0][i]) * 0.9 && Math.abs(chans[0][i]) > 0.5) reduced = true;
            if (n > 5000) assert.ok(reduced, 'limiter case does not reduce anything');
            cases++;
          }
        }
      }
    }
  }
  console.log(`split Harmony in-place steps identical to the usual steps: ${cases} cases`);
})().catch((e) => { console.error(e); process.exit(1); });
