// D494: the Preview player can match Before and After by integrated loudness.
// Checks the gain rule (the louder one is turned down to the quieter one,
// never up), that a mono buffer is measured as the dual-mono sound it plays as,
// the meter on known sines, the Before/After-only scope, and that playback
// without a gain keeps the old graph (source straight to the speakers).
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const html = read('index.html');

function extract(header) {
  const start = html.indexOf(header);
  assert.ok(start >= 0, `missing ${header}`);
  const end = html.indexOf('\n}\n', start);
  return html.slice(start, end + 2);
}

class FakeAudioBuffer {
  constructor(channels, sampleRate) {
    this._data = channels;
    this.numberOfChannels = channels.length;
    this.length = channels[0].length;
    this.sampleRate = sampleRate;
    this.duration = this.length / sampleRate;
  }
  getChannelData(ch) { return this._data[ch]; }
}
function sine(sr, sec, amp, hz = 997) {
  const out = new Float32Array(Math.round(sr * sec));
  for (let i = 0; i < out.length; i++) out[i] = amp * Math.sin(2 * Math.PI * hz * i / sr);
  return out;
}

const ctx = {
  console, WebAssembly, atob, performance, setTimeout, Math, WeakMap, Number,
  yieldToBrowser: async () => {}, yieldToBrowserIfDue: async () => {},
  checked: true,
  document: { getElementById: (id) => (id === 'previewLoudnessMatch' ? { checked: ctx.checked } : null) },
  state: { beforeBuffer: null, isRendering: false, isAnalyzing: false, isExporting: false },
  latest: null,
  ensureCalls: 0,
};
ctx.getLatestSongBuffer = () => ctx.latest;
ctx.ensureBeforeBuffer = async () => { ctx.ensureCalls++; ctx.state.beforeBuffer = ctx.builtBefore; };
ctx.globalThis = ctx;
vm.createContext(ctx);
for (const f of ['src/analysis/spectrum-core.js', 'src/audio/wav-codec.js', 'src/dsp/sample-dsp.js', 'src/audio/loudness.js']) {
  vm.runInContext(read(f), ctx, { filename: f });
}
const helpersStart = html.indexOf('// D494: loudness-matched Before/After listening');
const helpersEnd = html.indexOf('// buffer: 再生するAudioBuffer。', helpersStart);
assert.ok(helpersStart > 0 && helpersEnd > helpersStart);
vm.runInContext(html.slice(helpersStart, helpersEnd), ctx);
vm.runInContext('this.api = { vmPreviewMatchGainDb, vmPreviewBufferLufs, vmPreviewMatchFor };', ctx);
const { vmPreviewMatchGainDb, vmPreviewBufferLufs, vmPreviewMatchFor } = ctx.api;

(async () => {
  // 1. Gain rule.
  assert.equal(vmPreviewMatchGainDb(-10, -16, -10), -6); // After louder: down 6 dB
  assert.equal(vmPreviewMatchGainDb(-16, -16, -10), 0);  // Before quieter: unchanged
  assert.equal(vmPreviewMatchGainDb(-16, -10, -16), 0);
  assert.equal(vmPreviewMatchGainDb(-10, -10, -16), -6);
  assert.equal(vmPreviewMatchGainDb(-12, -12, -12), 0);
  assert.equal(vmPreviewMatchGainDb(-Infinity, -Infinity, -10), 0); // silence: no change
  for (let k = 0; k < 200; k++) {
    const b = -40 + Math.random() * 40, a = -40 + Math.random() * 40;
    assert.ok(vmPreviewMatchGainDb(b, b, a) <= 0 && vmPreviewMatchGainDb(a, b, a) <= 0);
    assert.ok(Math.abs((b + vmPreviewMatchGainDb(b, b, a)) - (a + vmPreviewMatchGainDb(a, b, a))) < 1e-9);
  }

  // 2. Meter: 997 Hz full-scale sine in both channels is 0 LUFS (BS.1770);
  //    a mono buffer measures like its dual-mono stereo version.
  const sr = 48000;
  const full = sine(sr, 5, 1);
  const stereo = new FakeAudioBuffer([full, full.slice()], sr);
  const lStereo = await vmPreviewBufferLufs(stereo);
  assert.ok(Math.abs(lStereo - 0) < 0.1, `stereo full-scale sine ${lStereo}`);
  const half = sine(sr, 5, 0.5);
  const mono = new FakeAudioBuffer([half], sr);
  const dual = new FakeAudioBuffer([half, half.slice()], sr);
  const lMono = await vmPreviewBufferLufs(mono);
  const lDual = await vmPreviewBufferLufs(dual);
  assert.equal(lMono, lDual);
  assert.ok(Math.abs(lMono - 20 * Math.log10(0.5)) < 0.1, `mono half sine ${lMono}`);
  assert.equal(await vmPreviewBufferLufs(stereo), lStereo); // cached

  // 3. Scope: Before/After only; Before made on request; off means no match.
  const after = stereo, before = dual; // After 0 LUFS, Before about -6 LUFS
  ctx.latest = after; ctx.builtBefore = before; ctx.state.beforeBuffer = null;
  let m = await vmPreviewMatchFor(after);
  assert.equal(ctx.ensureCalls, 1);
  assert.ok(Math.abs(m.gainDb - (lDual - lStereo)) < 1e-9 && m.gainDb < -5.9);
  m = await vmPreviewMatchFor(before);
  assert.equal(m.gainDb, 0);
  assert.equal(await vmPreviewMatchFor(new FakeAudioBuffer([half], sr)), null); // a history item
  ctx.checked = false;
  assert.equal(await vmPreviewMatchFor(after), null);
  ctx.checked = true;
  ctx.state.beforeBuffer = null; ctx.state.isRendering = true;
  m = await vmPreviewMatchFor(after);
  assert.equal(m.gainDb, 0); assert.equal(ctx.ensureCalls, 1);
  ctx.state.isRendering = false;
  ctx.ensureBeforeBuffer = async () => { throw new Error('limit'); };
  m = await vmPreviewMatchFor(after);
  assert.equal(m.gainDb, 0); assert.match(m.note, /limit/);

  // 4. playFrom: Preview player only, and without a gain the source goes
  //    straight to the destination as before.
  const play = extract('async function playFrom(');
  assert.match(play, /if \(display === DEFAULT_PLAYER_DISPLAY && vmPreviewLoudnessMatchOn\(\)\)/);
  assert.match(play, /src\.connect\(match && match\.gainDb < 0 \? vmPreviewGainInput\(match\.gainDb\) : audioCtx\.destination\);/);
  assert.match(html, /id="previewLoudnessMatch"/);
  assert.match(html, /'exportFinishMode','previewLoudnessMatch'\n\]\);/);

  console.log(`preview loudness match: OK (stereo sine ${lStereo.toFixed(3)} LUFS, mono half sine ${lMono.toFixed(3)} LUFS)`);
})().catch((e) => { console.error(e); process.exit(1); });
