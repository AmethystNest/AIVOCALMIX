// The segmented YouTube and premaster exports (src/export/segmented-export.js)
// must write exactly the same WAV as the one-go exports they stand in for:
//   YouTube:   assembleFullSong(-1.5, true) -> masterForYouTube -> exportBufferAsWav(finalCeilingDb -1.5)
//   Premaster: assembleFullSongUnmastered -> vmPremasterAtTargetRate -> prepareFireLitPremaster -> exportBufferAsWav
// The browser's render steps (mixTwoBuffers, the instrumental treatment) are
// replaced here by stateful stand-ins whose state settles after a fraction
// of a second, like the real compressor and filter, so the run-up, the join
// check and the retry with a longer run-up are all exercised. The browser
// test (segmented-export-browser.cjs) covers the real render steps.
// Also checks the streaming limiter and loudness against the one-go code,
// that a join that never settles stops the export, that the inputs are left
// untouched, and the song lengths the memory estimate allows on iPhone.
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
function extractConst(name) {
  const start = html.indexOf(`const ${name} = {`);
  assert.ok(start >= 0, `missing ${name}`);
  const end = html.indexOf('\n};\n', start);
  return html.slice(start, end + 3);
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

// Stand-in for mixTwoBuffers: stereo, inputs summed in order, then a gain
// that follows the level with Float32 state (settles like a compressor).
let mixCalls = 0;
async function fakeMixTwoBuffers(a, b, sr) {
  mixCalls++;
  const len = Math.max(a.length, b.length);
  const out = new FakeAudioBuffer(2, len, sr);
  const coef = Math.fround(Math.exp(-1 / (sr * 0.004)));
  for (let ch = 0; ch < 2; ch++) {
    const ia = a.getChannelData(Math.min(ch, a.numberOfChannels - 1));
    const ib = b.getChannelData(Math.min(ch, b.numberOfChannels - 1));
    const o = out.getChannelData(ch);
    let env = 0;
    for (let i = 0; i < len; i++) {
      const x = Math.fround((i < a.length ? ia[i] : 0) + (i < b.length ? ib[i] : 0));
      env = Math.fround(coef * env + (1 - coef) * Math.abs(x));
      o[i] = x / (1 + 0.6 * env);
    }
  }
  return out;
}

const ctx = {
  console, WebAssembly, atob, performance, setTimeout, Math, Blob,
  VM_PLATFORM: { isiOS: true },
  yieldToBrowser: async () => {}, yieldToBrowserIfDue: async () => {},
  audioCtx: { createBuffer: (c, l, sr) => new FakeAudioBuffer(c, l, sr) },
  crypto: { getRandomValues: (a) => { for (let i = 0; i < a.length; i++) a[i] = 0x1234567 * (i + 3); return a; } },
  OfflineAudioContext: function OfflineAudioContext() { throw new Error('not used in this test'); },
  validateWavExportMemory: () => {},
  withWavSaveLock: async (task) => task(),
  saved: [],
  refreshIosPendingSaveButton: () => {},
  runVMStage: async (op, stage, fn) => fn(),
  instTreatmentValue: 'natural',
  document: { getElementById: (id) => (id === 'instTreatment' ? { value: ctx.instTreatmentValue } : null) },
  state: {},
  mixTwoBuffers: fakeMixTwoBuffers,
};
ctx.saveBlobToDevice = async (blob, filename) => { ctx.saved.push({ blob, filename }); return { method: 'download' }; };
ctx.globalThis = ctx;
vm.createContext(ctx);
for (const f of ['src/analysis/spectrum-core.js', 'src/audio/wav-codec.js', 'src/dsp/sample-dsp.js',
  'src/audio/loudness.js', 'src/audio/hq-resampler.js', 'src/audio/true-peak.js', 'src/audio/mix-combine.js',
  'src/export/youtube-master.js', 'src/export/premaster.js', 'src/export/segmented-export.js']) {
  vm.runInContext(read(f), ctx, { filename: f });
}
vm.runInContext([
  extractConst('INST_PRESETS'),
  ...['enforcePostResampleTruePeakCeiling', 'exportBufferAsWav', 'vmSaveEncodedWav', 'vmPremasterAtTargetRate',
    'assembleFullSong', 'assembleFullSongUnmastered'].map(extract),
].join('\n\n'), ctx);
// Stand-in for applyInstrumentalTreatment: same preset check, then a Float32
// one-pole high boost per channel (settles like the real high shelf).
vm.runInContext(`
async function applyInstrumentalTreatment(buf, sr) {
  const preset = INST_PRESETS[document.getElementById('instTreatment').value] || INST_PRESETS.natural;
  if (preset.gainDb === 0 && preset.highShelfDb === 0) return buf;
  const out = audioCtx.createBuffer(buf.numberOfChannels, buf.length, sr);
  const c = Math.fround(Math.exp(-1 / (sr * 0.003)));
  const g = Math.pow(10, preset.gainDb / 20);
  for (let ch = 0; ch < buf.numberOfChannels; ch++) {
    const x = buf.getChannelData(ch), y = out.getChannelData(ch);
    let lp = 0;
    for (let i = 0; i < buf.length; i++) {
      lp = Math.fround(c * lp + (1 - c) * x[i]);
      y[i] = (x[i] + 0.4 * (x[i] - lp)) * g;
    }
  }
  return out;
}
function getBestVocalSide() { return state.vocalSide; }
this.api = {
  assembleFullSong, assembleFullSongUnmastered, masterForYouTube, exportBufferAsWav,
  vmPremasterAtTargetRate, prepareFireLitPremaster, vmPlanSegmentedExport,
  vmExportYouTubeSegmented, vmExportPremasterSegmented, vmCreateStreamingLimiter, VM_LOUDNESS_TARGETS,
  vmCreateStreamingLufs, applyFinalLookaheadLimiterToBuffer, computeIntegratedLufsCooperative,
  estimateSegmentedExportPeakMemory, vmSegmentedSongInputs, VM_SEGMENT_DEFAULTS, getWavExportMemoryLimit:
    () => 260 * 1024 * 1024,
};
`, ctx);
const api = ctx.api;

function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
function makeStem(channels, frames, sr, seed, drive, base) {
  const r = rng(seed), b = new FakeAudioBuffer(channels, frames, sr);
  for (let ch = 0; ch < channels; ch++) {
    const d = b.getChannelData(ch);
    for (let i = 0; i < frames; i++) {
      const t = i / sr;
      // Phrases with gaps (ducking moves), loud bursts (limiter and true
      // peak steps), near-Nyquist content (inter-sample peaks).
      const phrase = (t % 2.3) < 1.7 ? 1 : 0.05;
      const section = 0.5 + 0.5 * Math.sin(2 * Math.PI * t / 7.1 + seed);
      d[i] = drive * phrase * section * (0.4 * Math.sin(2 * Math.PI * (base + 37 * ch) * t + ch)
        + 0.25 * Math.sin(2 * Math.PI * (16500 + 211 * ch) * t)
        + 0.2 * (r() * 2 - 1)) * (((t % 0.53) < 0.02) ? 1.9 : 1);
    }
  }
  return b;
}
const clone = (b) => { const c = new FakeAudioBuffer(b.numberOfChannels, b.length, b.sampleRate); for (let ch = 0; ch < b.numberOfChannels; ch++) c.getChannelData(ch).set(b.getChannelData(ch)); return c; };
const bytesOf = async (blob) => new Uint8Array(await blob.arrayBuffer());
const sameSamples = (x, y) => { for (let ch = 0; ch < x.numberOfChannels; ch++) { const a = x.getChannelData(ch), b = y.getChannelData(ch); for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false; } return true; };
function quietStatus() {
  let text = '';
  return { className: '', set textContent(v) { text = String(v); }, get textContent() { return text; } };
}
async function onlyFile() {
  assert.equal(ctx.saved.length, 1, 'one file saved');
  const f = ctx.saved[0];
  ctx.saved.length = 0;
  return { name: f.filename, bytes: await bytesOf(f.blob) };
}
function assertSameFile(a, b, label) {
  assert.equal(a.name, b.name, `${label}: file name`);
  assert.equal(a.bytes.length, b.bytes.length, `${label}: WAV size`);
  for (let i = 0; i < a.bytes.length; i++) if (a.bytes[i] !== b.bytes[i]) assert.fail(`${label}: byte ${i} differs`);
}

function setProject(p) {
  ctx.state.vocalSide = p.vocal;
  ctx.state.harmonyOnlyBuffer = p.harmony || null;
  ctx.state.harmonyOnlyFxBuffer = null;
  ctx.state.instBuffer = p.inst || null;
  ctx.state.chain = p.chain || [];
  ctx.instTreatmentValue = p.treatment || 'natural';
}

async function planFor(targetSr, bitDepth) {
  return api.vmPlanSegmentedExport({ keptSong: null, bitDepth, targetSr, wholeFits: true, ignoreMemory: true });
}

(async () => {
  // 1. Streaming limiter and loudness against the one-go code.
  for (const [channels, frames] of [[2, 48000 * 2 + 777], [1, 48000 + 5], [2, 100], [1, 239]]) {
    const x = makeStem(channels, frames, 48000, frames, 1.7, 220);
    const whole = await api.applyFinalLookaheadLimiterToBuffer(clone(x), -1.5, false, false);
    const lim = api.vmCreateStreamingLimiter(channels, frames, 48000, -1.5, 5, 60);
    const got = Array.from({ length: channels }, () => []);
    for (let s = 0; s < frames; s += 9973) {
      const e = Math.min(frames, s + 9973);
      const block = lim.push(Array.from({ length: channels }, (_, ch) => x.getChannelData(ch).subarray(s, e)), e - s);
      for (let ch = 0; ch < channels; ch++) got[ch].push(...block.data[ch].subarray(0, block.length));
    }
    for (let ch = 0; ch < channels; ch++) {
      const w = whole.getChannelData(ch);
      assert.equal(got[ch].length, w.length, 'limiter output length');
      for (let i = 0; i < w.length; i++) if (!Object.is(Math.fround(got[ch][i]), w[i])) assert.fail(`limiter ch${ch} sample ${i}: ${got[ch][i]} vs ${w[i]}`);
    }
    const chans = Array.from({ length: channels }, (_, ch) => x.getChannelData(ch));
    const lufsWhole = (await api.computeIntegratedLufsCooperative(chans, 48000)).lufs;
    const lufs = api.vmCreateStreamingLufs(channels, frames, 48000);
    for (let s = 0; s < frames; s += 7001) for (let ch = 0; ch < channels; ch++) lufs.push(ch, chans[ch].subarray(s, Math.min(frames, s + 7001)), Math.min(frames, s + 7001) - s);
    assert.ok(Object.is(lufs.finish().lufs, lufsWhole), `streaming LUFS ${lufsWhole}`);
  }

  // 2. Whole exports against segmented exports.
  ctx.VM_FORCE_SEGMENTED_EXPORT = { segmentSec: 1, prerollSec: 0.05, retryPrerollSec: [0.5, 1] };
  const sr = 48000;
  const projects = [
    {
      label: 'vocal+harmony+inst, ducking+section, push',
      vocal: makeStem(2, sr * 9 + 311, sr, 1, 0.9, 220),
      harmony: makeStem(1, sr * 8 + 17, sr, 2, 0.5, 330),
      inst: makeStem(2, sr * 10 + 4099, sr, 3, 1.1, 110),
      chain: [{ name: 'ducking', params: { amount: 0.35, lowHz: 1000, highHz: 5000 } }, { name: 'sectionBalance', params: { windowSec: 2 } }],
      treatment: 'push',
    },
    {
      label: 'vocal+inst (inst shorter), ducking, natural',
      vocal: makeStem(1, sr * 8 + 1, sr, 4, 1.4, 260),
      inst: makeStem(2, sr * 5 + 900, sr, 5, 1.0, 90),
      chain: [{ name: 'ducking', params: { amount: 0.5 } }], // before D501: whole instrumental
      treatment: 'natural',
    },
    {
      label: 'vocal+inst (mono inst longer), presence-band ducking',
      vocal: makeStem(2, sr * 6 + 5, sr, 9, 1.2, 240),
      inst: makeStem(1, sr * 7 + 333, sr, 10, 1.0, 1500),
      chain: [{ name: 'ducking', params: { amount: 0.5, lowHz: 1000, highHz: 5000 } }],
      treatment: 'natural',
    },
    {
      label: 'vocal+harmony, recede (no inst)',
      vocal: makeStem(2, sr * 6 + 3, sr, 6, 1.6, 200),
      harmony: makeStem(2, sr * 7 + 1000, sr, 7, 0.8, 300),
      treatment: 'recede',
    },
    { label: 'vocal only (mono, quiet)', vocal: makeStem(1, sr * 5 + 77, sr, 8, 0.15, 240) },
  ];
  let cases = 0, retries = 0;
  for (const p of projects) {
    const before = [p.vocal, p.harmony, p.inst].filter(Boolean).map(clone);
    setProject(p);
    for (const targetSr of [44100, 48000]) {
      for (const bitDepth of [16, 24]) {
        const label = `${p.label} ${targetSr}Hz ${bitDepth}bit`;
        const opts = { bitDepth, targetSr, shouldCancel: () => false };

        // YouTube
        const base = await api.assembleFullSong(-1.5, true);
        const mastered = await api.masterForYouTube(base, quietStatus(), opts.shouldCancel);
        await api.exportBufferAsWav(mastered, 'youtube_master', quietStatus(), Object.assign({ finalCeilingDb: -1.5 }, opts));
        const wholeYt = await onlyFile();
        const plan = await planFor(targetSr, bitDepth);
        assert.ok(plan, `${label}: segmented plan`);
        await api.vmExportYouTubeSegmented(plan, quietStatus(), opts);
        retries += plan.retries || 0;
        assertSameFile(wholeYt, await onlyFile(), `${label} YouTube`);

        // D509: Spotify (-14 LUFS, -1.0 dBTP) and niconico (-15 LUFS), whole vs segmented
        for (const key of ['spotify', 'niconico']) {
          const target = api.VM_LOUDNESS_TARGETS[key];
          const tBase = await api.assembleFullSong(target.ceilingDb, true);
          const tMastered = await api.masterForYouTube(tBase, quietStatus(), opts.shouldCancel, target);
          await api.exportBufferAsWav(tMastered, target.suffix, quietStatus(), Object.assign({ finalCeilingDb: target.ceilingDb }, opts));
          const wholeT = await onlyFile();
          const tPlan = await planFor(targetSr, bitDepth);
          await api.vmExportYouTubeSegmented(tPlan, quietStatus(), Object.assign({ target }, opts));
          retries += tPlan.retries || 0;
          assertSameFile(wholeT, await onlyFile(), `${label} ${key}`);
          cases++;
        }

        // Premaster
        const raw = await api.assembleFullSongUnmastered();
        const atTarget = await api.vmPremasterAtTargetRate(raw, targetSr, opts.shouldCancel, p.vocal);
        const prepared = await api.prepareFireLitPremaster(atTarget, -4.0, opts.shouldCancel);
        await api.exportBufferAsWav(prepared.buffer, 'retsu_premaster', quietStatus(), opts);
        const wholePm = await onlyFile();
        const plan2 = await planFor(targetSr, bitDepth);
        const seg = await api.vmExportPremasterSegmented(plan2, quietStatus(), opts);
        assert.ok(Object.is(seg.finalTruePeakDb, prepared.finalTruePeakDb), `${label}: premaster final true peak`);
        assertSameFile(wholePm, await onlyFile(), `${label} premaster`);
        cases += 2;
      }
    }
    [p.vocal, p.harmony, p.inst].filter(Boolean).forEach((b, i) => assert.ok(sameSamples(b, before[i]), `${p.label}: input ${i} was modified`));
  }

  assert.ok(retries > 0, 'no segment needed a longer run-up, so the retry was never tested');

  // 3. A join that never settles within the allowed run-ups stops the export
  // before anything is saved.
  ctx.VM_FORCE_SEGMENTED_EXPORT = { segmentSec: 1, prerollSec: 0.001, retryPrerollSec: [0.002] };
  setProject(projects[0]);
  const bad = await planFor(48000, 16);
  await assert.rejects(api.vmExportYouTubeSegmented(bad, quietStatus(), { bitDepth: 16, targetSr: 48000, shouldCancel: () => false }),
    (e) => e.code === 'VM_SEGMENT_MISMATCH');
  assert.equal(ctx.saved.length, 0, 'nothing saved after a failed join');

  // 4. Plans that must fall back to the one-go build.
  ctx.VM_FORCE_SEGMENTED_EXPORT = true;
  setProject(Object.assign({}, projects[0], { inst: makeStem(2, 44100 * 3, 44100, 9, 1, 100) }));
  assert.equal(await planFor(48000, 16), null, 'instrumental at another sample rate');
  setProject(projects[0]);
  assert.equal(await api.vmPlanSegmentedExport({ keptSong: null, bitDepth: 16, targetSr: 48000, referenceCorrection: {}, ignoreMemory: true }), null, 'reference correction');

  // 5. Longest song the iPhone memory estimate allows (kept stereo song).
  const limits = [];
  const d = api.VM_SEGMENT_DEFAULTS;
  const maxPrerollSec = Math.max(d.prerollSec, ...d.retryPrerollSec);
  for (const [rate, bitDepth, min] of [[44100, 16, 6.0], [48000, 16, 6.0], [44100, 24, 5.1], [48000, 24, 5.1]]) {
    let lo = 60, hi = 900;
    while (hi - lo > 0.5) {
      const mid = (lo + hi) / 2;
      const len = Math.round(mid * rate);
      const plan = { sr: rate, lenF: len, seg: Math.round(d.segmentSec * rate), maxPreroll: Math.round(maxPrerollSec * rate) };
      const est = api.estimateSegmentedExportPeakMemory({ length: len, numberOfChannels: 2 }, plan, bitDepth, rate);
      if (est.peakBytes <= api.getWavExportMemoryLimit()) lo = mid; else hi = mid;
    }
    limits.push(`${bitDepth}bit ${rate}Hz ${(lo / 60).toFixed(2)} min`);
    assert.ok(lo / 60 >= min, `${bitDepth}bit ${rate}Hz allows ${(lo / 60).toFixed(2)} min`);
  }
  // The same with a reference correction (band EQ v1, FIR v2), printed only.
  const correctionLimits = [];
  for (const version of [1, 2]) {
    for (const [rate, bitDepth] of [[44100, 16], [48000, 16], [48000, 24]]) {
      let lo = 60, hi = 900;
      while (hi - lo > 0.5) {
        const mid = (lo + hi) / 2;
        const len = Math.round(mid * rate);
        const plan = {
          sr: rate, lenF: len, seg: Math.round(d.segmentSec * rate), maxPreroll: Math.round(maxPrerollSec * rate),
          correction: { version }, correctionPrerolls: d.correctionPrerollSec.map((sec) => Math.round(sec * rate)),
        };
        const est = api.estimateSegmentedExportPeakMemory({ length: len, numberOfChannels: 2 }, plan, bitDepth, rate);
        if (est.peakBytes <= api.getWavExportMemoryLimit()) lo = mid; else hi = mid;
      }
      correctionLimits.push(`v${version} ${bitDepth}bit ${rate}Hz ${(lo / 60).toFixed(2)} min`);
    }
  }
  console.log(`iPhone limits with a reference correction: ${correctionLimits.join(', ')}`);
  console.log(`Segmented export equivalence PASS (${cases} exports byte-identical, ${retries} segment retries with a longer run-up, limiter and LUFS streams exact, join failure stops the export; iPhone limits: ${limits.join(', ')})`);
})().catch((e) => { console.error(e); process.exit(1); });
