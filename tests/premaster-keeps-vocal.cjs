// Premaster export of a vocal-only project used to lower the kept vocal
// buffer in place (same-rate export ran the -4 dBTP headroom gain directly on
// it). vmPremasterAtTargetRate now hands prepareFireLitPremaster a copy in
// that case. Checks that the kept buffer stays untouched, that the premaster
// samples are exactly what the old in-place path produced, and that no copy
// is made when the buffer is not shared or the sample rate changes.
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const html = read('index.html');

function extract(name) {
  let start = html.indexOf(`async function ${name}(`);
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

let resampleCalls = 0;
const ctx = {
  console, WebAssembly, atob, performance, setTimeout, Math,
  yieldToBrowser: async () => {}, yieldToBrowserIfDue: async () => {},
  audioCtx: { createBuffer: (c, l, sr) => new FakeAudioBuffer(c, l, sr) },
  resampleHighQualityForExport: async (buffer, targetSr) => {
    resampleCalls++;
    if (buffer.sampleRate === targetSr) return buffer;
    const out = new FakeAudioBuffer(buffer.numberOfChannels, Math.ceil(buffer.duration * targetSr), targetSr);
    for (let ch = 0; ch < out.numberOfChannels; ch++) out.getChannelData(ch).fill(0.25);
    return out;
  },
};
ctx.globalThis = ctx;
vm.createContext(ctx);
for (const f of ['src/analysis/spectrum-core.js', 'src/audio/wav-codec.js', 'src/dsp/sample-dsp.js', 'src/audio/loudness.js', 'src/audio/true-peak.js', 'src/export/premaster.js']) {
  vm.runInContext(read(f), ctx, { filename: f });
}
vm.runInContext(extract('vmPremasterAtTargetRate'), ctx);
vm.runInContext('this.api = { vmPremasterAtTargetRate, prepareFireLitPremaster };', ctx);
const api = ctx.api;

function loudVocal(sr = 48000, seconds = 1.5) {
  const b = new FakeAudioBuffer(2, Math.round(sr * seconds), sr);
  for (let ch = 0; ch < 2; ch++) {
    const d = b.getChannelData(ch);
    for (let i = 0; i < d.length; i++) d[i] = 0.95 * Math.sin(2 * Math.PI * (220 + 110 * ch) * i / sr + 0.3 * ch);
  }
  return b;
}
const clone = (b) => {
  const c = new FakeAudioBuffer(b.numberOfChannels, b.length, b.sampleRate);
  for (let ch = 0; ch < b.numberOfChannels; ch++) c.getChannelData(ch).set(b.getChannelData(ch));
  return c;
};
const same = (a, b) => a.numberOfChannels === b.numberOfChannels && a.length === b.length &&
  Array.from({ length: a.numberOfChannels }).every((_, ch) =>
    Buffer.compare(Buffer.from(a.getChannelData(ch).buffer), Buffer.from(b.getChannelData(ch).buffer)) === 0);

(async () => {
  // Shared kept vocal, same rate: the old path lowered it in place.
  const vocal = loudVocal();
  const before = clone(vocal);
  const oldWay = await api.prepareFireLitPremaster(clone(vocal), -4.0);
  assert.ok(oldWay.gainDb < -1, 'test input must need a headroom gain');

  const atTarget = await api.vmPremasterAtTargetRate(vocal, 48000, null, vocal);
  assert.notEqual(atTarget, vocal, 'shared buffer must be copied');
  const prepared = await api.prepareFireLitPremaster(atTarget, -4.0);
  assert.ok(same(vocal, before), 'kept vocal buffer must stay unchanged');
  assert.ok(same(prepared.buffer, oldWay.buffer), 'premaster samples must match the old path exactly');
  assert.equal(prepared.gainDb, oldWay.gainDb);

  // Not shared (a fresh mix with harmony or instrumental): no extra copy.
  const fresh = loudVocal();
  assert.equal(await api.vmPremasterAtTargetRate(fresh, 48000, null, vocal), fresh);

  // Different rate: the resampler already returns a new buffer.
  const resampled = await api.vmPremasterAtTargetRate(vocal, 44100, null, vocal);
  assert.equal(resampled.sampleRate, 44100);
  assert.ok(same(vocal, before));
  assert.equal(resampleCalls, 3);

  console.log('Premaster keeps vocal PASS (shared copy, same samples, no extra copies)');
})().catch((e) => { console.error(e); process.exit(1); });
