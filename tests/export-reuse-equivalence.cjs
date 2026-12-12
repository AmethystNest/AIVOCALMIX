// Normal export from the kept song (exportSongBufferAsWavStreaming with the
// recorded True Peak gain steps) must write exactly the same WAV as the old
// path, which built the song again with assembleFullSong(-0.3, true) and ran
// exportBufferAsWav on it. Dither is made repeatable here so the bytes can be
// compared. Covers resampling and same-rate export, 16/24-bit, stereo/mono,
// and inputs loud enough that the gain steps are actually taken. Also checks
// that the kept song is never modified.
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const html = read('index.html');

function extract(name) {
  const marker = `async function ${name}(`;
  let start = html.indexOf(marker);
  if (start < 0) start = html.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `missing ${name}`);
  const end = html.indexOf('\n}\n', start);
  return html.slice(start, end + 2);
}

class FakeAudioBuffer {
  constructor(numberOfChannels, length, sampleRate) {
    this.numberOfChannels = numberOfChannels;
    this.length = length;
    this.sampleRate = sampleRate;
    this.duration = length / sampleRate;
    this._data = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
  }
  getChannelData(ch) { return this._data[ch]; }
}

const saved = [];
const ctx = {
  console, WebAssembly, atob, performance, setTimeout, Math, Blob,
  VM_PLATFORM: { isiOS: true },
  yieldToBrowser: async () => {}, yieldToBrowserIfDue: async () => {},
  audioCtx: { createBuffer: (c, l, sr) => new FakeAudioBuffer(c, l, sr) },
  crypto: { getRandomValues: (a) => { for (let i = 0; i < a.length; i++) a[i] = 0x1234567 * (i + 3); return a; } },
  validateWavExportMemory: () => {},
  withWavSaveLock: async (task) => task(),
  saveBlobToDevice: async (blob, filename) => { saved.push({ blob, filename }); return { method: 'download' }; },
  refreshIosPendingSaveButton: () => {},
  state: {},
};
ctx.globalThis = ctx;
vm.createContext(ctx);
for (const f of ['src/analysis/spectrum-core.js', 'src/audio/wav-codec.js', 'src/dsp/sample-dsp.js',
  'src/audio/loudness.js', 'src/audio/hq-resampler.js', 'src/audio/true-peak.js', 'src/audio/mix-combine.js']) {
  vm.runInContext(read(f), ctx, { filename: f });
}
vm.runInContext([
  'enforcePostResampleTruePeakCeiling', 'exportBufferAsWav', 'vmSaveEncodedWav',
  'exportSongBufferAsWavStreaming', 'vmTruePeakSafeGainSteps'
].map(extract).join('\n\n'), ctx);
vm.runInContext('this.api = { applyFinalLookaheadLimiterToBuffer, vmTruePeakSafeGainSteps, exportBufferAsWav, exportSongBufferAsWavStreaming };', ctx);
const api = ctx.api;

function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
function makeMix(channels, frames, sr, seed, drive) {
  const r = rng(seed), b = new FakeAudioBuffer(channels, frames, sr);
  for (let ch = 0; ch < channels; ch++) {
    const d = b.getChannelData(ch);
    for (let i = 0; i < frames; i++) {
      const t = i / sr;
      // Near-Nyquist content makes inter-sample peaks exceed the sample peak.
      d[i] = drive * (0.45 * Math.sin(2 * Math.PI * (17000 + 300 * ch) * t + ch)
        + 0.35 * Math.sin(2 * Math.PI * 180 * t) + 0.25 * (r() * 2 - 1))
        * (((t % 0.41) < 0.03) ? 1.8 : 1);
    }
  }
  return b;
}
const clone = (b) => { const c = new FakeAudioBuffer(b.numberOfChannels, b.length, b.sampleRate); for (let ch = 0; ch < b.numberOfChannels; ch++) c.getChannelData(ch).set(b.getChannelData(ch)); return c; };
const bytesOf = async (blob) => new Uint8Array(await blob.arrayBuffer());

(async () => {
  let cases = 0, withSongGain = 0, withPostGain = 0;
  for (const channels of [2, 1]) {
    for (const drive of [1.6, 0.4]) {
      const mix = makeMix(channels, 48000 * 3 + 4321, 48000, channels * 100 + Math.round(drive * 10), drive);
      // What Mix/FX keep, and what the old export built again.
      const kept = await api.applyFinalLookaheadLimiterToBuffer(clone(mix), -0.3, false, true);
      const rebuilt = await api.applyFinalLookaheadLimiterToBuffer(clone(mix), -0.3, true, true);
      const keptBefore = clone(kept);
      const gains = await api.vmTruePeakSafeGainSteps(kept, -0.3);
      if (gains.length) withSongGain++;

      for (const targetSr of [44100, 48000]) {
        for (const bitDepth of [16, 24]) {
          let sawPostGain = false;
          const status = { className: '', set textContent(v) { if (String(v).includes('補正しました')) sawPostGain = true; }, get textContent() { return ''; } };
          const opts = { bitDepth, targetSr, finalCeilingDb: -0.3 };
          saved.length = 0;
          await api.exportBufferAsWav(clone(rebuilt), 'final', status, opts);
          await api.exportSongBufferAsWavStreaming(kept, gains, 'final', status, opts);
          assert.equal(saved.length, 2);
          assert.equal(saved[0].filename, saved[1].filename);
          const a = await bytesOf(saved[0].blob), b = await bytesOf(saved[1].blob);
          assert.equal(a.length, b.length, 'WAV size');
          for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) assert.fail(`ch=${channels} drive=${drive} ${targetSr}Hz ${bitDepth}bit: byte ${i} differs`);
          cases++;
          if (sawPostGain) withPostGain++;
        }
      }
      for (let ch = 0; ch < channels; ch++) {
        const x = kept.getChannelData(ch), y = keptBefore.getChannelData(ch);
        for (let i = 0; i < x.length; i++) if (!Object.is(x[i], y[i])) assert.fail('kept song was modified');
      }
    }
  }
  assert.ok(withSongGain > 0, 'test inputs never took the True Peak gain step');

  // Gain steps in the True Peak estimate: WASM chunks and the JS fallback
  // both measure exactly what a gained copy measures.
  for (const withWasm of [true, false]) {
    const c2 = { console, WebAssembly: withWasm ? WebAssembly : undefined, atob, performance, Math, VM_PLATFORM: { isiOS: true }, yieldToBrowser: async () => {}, yieldToBrowserIfDue: async () => {} };
    vm.createContext(c2);
    for (const f of ['src/dsp/sample-dsp.js', 'src/audio/loudness.js', 'src/audio/true-peak.js']) vm.runInContext(read(f), c2, { filename: f });
    vm.runInContext('this.tp = { estimateTruePeakCooperative, vmApplyGainStepsToArray };', c2);
    const x = makeMix(1, 100003, 48000, 7, 1.2).getChannelData(0);
    const steps = [0.8912509381337456, 0.9988493699365052];
    const gained = c2.tp.vmApplyGainStepsToArray(x.slice(), 0, x.length, steps);
    const a = await c2.tp.estimateTruePeakCooperative(x, 8, 16, undefined, steps);
    const b = await c2.tp.estimateTruePeakCooperative(gained, 8, 16);
    assert.ok(Object.is(a, b), `true peak with gain steps (${withWasm ? 'WASM' : 'JS'}): ${a} vs ${b}`);
  }
  console.log(`Export reuse equivalence PASS (${cases} exports byte-identical, ${withSongGain} inputs with song gain steps, ${withPostGain} exports with a post-conversion gain, kept song untouched)`);
})().catch((e) => { console.error(e); process.exit(1); });
