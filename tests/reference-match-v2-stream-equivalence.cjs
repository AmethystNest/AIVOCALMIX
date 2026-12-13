// The v2 reference correction now runs through a stream
// (vmCreateReferenceMatchV2Stream) so Export can correct a long song a few
// seconds at a time. Checks, against the previous one-go code
// (tests/fixtures/reference-match-v2-reference.js), that
//  1. the one-go correction gives the same samples, and
//  2. the stream fed in uneven pieces gives the same samples, in order,
// for stereo and mono, lengths on and off the 4096-frame block grid, and a
// song shorter than one block.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const root = path.join(__dirname, '..');

class FakeBuffer {
  constructor(channels, length, sampleRate) {
    this.numberOfChannels = channels; this.length = length; this.sampleRate = sampleRate;
    this.data = Array.from({ length: channels }, () => new Float32Array(length));
  }
  getChannelData(ch) { return this.data[ch]; }
}

const ctx = { Math, Float32Array, Float64Array, Array, Object, Number, console, FakeBuffer };
ctx.audioCtx = { createBuffer: (c, l, sr) => new FakeBuffer(c, l, sr) };
ctx.yieldToBrowserIfDue = async () => {};
vm.createContext(ctx);
for (const f of ['src/analysis/spectrum-core.js', 'src/reference/reference-match-v2.js', 'tests/fixtures/reference-match-v2-reference.js']) {
  vm.runInContext(fs.readFileSync(path.join(root, f), 'utf8'), ctx, { filename: f });
}

let seed = 1;
const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296 * 2 - 1; };
function song(ch, len, sr, s0) {
  const b = new FakeBuffer(ch, len, sr);
  for (let c = 0; c < ch; c++) {
    seed = s0 + c * 17;
    const d = b.getChannelData(c);
    let lp = 0;
    for (let i = 0; i < len; i++) { lp += 0.2 * (rnd() - lp); d[i] = 0.6 * lp + 0.3 * Math.sin(i * 0.013 * (c + 1)); }
  }
  return b;
}

(async () => {
  let fails = 0;
  const cases = [
    [48000, 4096 * 9, 2, 0.8], [44100, 61111, 2, 1], [48000, 30000, 1, 0.5],
    [44100, 4096 * 3 + 1, 1, 0.8], [48000, 200, 2, 0.8], [44100, 50000, 2, 0],
  ];
  for (const [sr, len, ch, amount] of cases) {
    const grid = ctx.vmRef2GridHz(sr);
    const match = {
      gridHz: grid,
      midDb: Float64Array.from(grid, (f, i) => 5 * Math.sin(i * 0.7)),
      sideDb: Float64Array.from(grid, (f, i) => -4 * Math.cos(i * 0.45)),
    };
    const old = await ctx.applyReferenceMatchV2Reference(song(ch, len, sr, 5), match, amount);
    const now = await ctx.applyReferenceMatchV2(song(ch, len, sr, 5), match, amount);
    let oneGo = 0;
    for (let c = 0; c < ch; c++) for (let i = 0; i < len; i++) if (old.getChannelData(c)[i] !== now.getChannelData(c)[i]) oneGo++;

    const src = song(ch, len, sr, 5);
    const stream = ctx.vmCreateReferenceMatchV2Stream(match, amount, sr, ch, len);
    const chans = Array.from({ length: ch }, (_, c) => src.getChannelData(c));
    const pieces = [1, 777, 4096, 12000, 5, 4095];
    const parts = [];
    for (let pos = 0, k = 0; pos < len; k++) {
      const n = Math.min(len - pos, pieces[k % pieces.length]);
      parts.push(stream.push(chans, n, pos));
      pos += n;
    }
    parts.push(stream.finish());
    let streamed = 0, next = 0;
    for (const p of parts) {
      if (p.length === 0) continue;
      if (p.start !== next) streamed += 1e9;
      for (let c = 0; c < ch; c++) for (let i = 0; i < p.length; i++) if (p.data[c][i] !== old.getChannelData(c)[p.start + i]) streamed++;
      next += p.length;
    }
    if (next !== len) streamed += 1e6;
    const ok = oneGo === 0 && streamed === 0;
    if (!ok) fails++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${sr} Hz, ${len} frames, ${ch} ch, amount ${amount}: one-go differs in ${oneGo}, stream differs in ${streamed}`);
  }
  if (fails) { console.error(`reference-match-v2 stream equivalence FAIL (${fails})`); process.exit(1); }
  console.log('reference-match-v2 stream equivalence PASS: one-go and stream give the previous samples');
})().catch((e) => { console.error(e); process.exit(1); });
