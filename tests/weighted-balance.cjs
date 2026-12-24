// D503: the Mix sets the vocal against the instrumental by hearing-weighted
// (K-weighted, as the LUFS meter) gated RMS. Against a bass-heavy
// instrumental the vocal is no longer pushed up by bass the ear hardly
// counts, against a bright one it is no longer held down; a balanced one
// gives about the same result as the flat measure did.
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const ctx = { Math, console, yieldToBrowserIfDue: async () => {}, yieldToBrowser: async () => {}, state: {}, VM_PLATFORM: null };
vm.createContext(ctx);
vm.runInContext(read('src/analysis/spectrum-core.js') + read('src/audio/loudness.js') + read('src/audio/mix-combine.js') +
  '\nthis.api = { flat: gatedRmsDbFromAudioBufferCooperative, kw: vmKWeightedGatedRmsDbCooperative };', ctx);
const { flat, kw } = ctx.api;

const sr = 44100;
function tone(sec, parts, gate) {
  const n = sr * sec, x = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let v = 0; for (const [f, amp] of parts) v += amp * Math.sin(2 * Math.PI * f * i / sr);
    x[i] = gate && (i / sr) % 2 > 1.4 ? 0 : v;
  }
  return { length: n, sampleRate: sr, numberOfChannels: 1, getChannelData: () => x };
}
(async () => {
  const vocal = tone(10, [[220, 0.2], [440, 0.1], [880, 0.06], [1760, 0.04], [3520, 0.02]], true);
  const insts = {
    bassHeavy: tone(10, [[50, 0.4], [100, 0.2], [1000, 0.05], [5000, 0.02]]),
    bright: tone(10, [[100, 0.1], [1000, 0.1], [4000, 0.1], [8000, 0.08]]),
    balanced: tone(10, [[80, 0.15], [250, 0.12], [1000, 0.08], [3000, 0.05], [8000, 0.03]]),
  };
  const shift = {};
  for (const [k, inst] of Object.entries(insts)) {
    const f = (await flat(vocal, sr)) - (await flat(inst, sr));
    const w = (await kw(vocal, sr)) - (await kw(inst, sr));
    shift[k] = +(w - f).toFixed(2);
  }
  assert.ok(shift.bassHeavy > 2, `bass-heavy instrumental: vocal reads louder (${shift.bassHeavy})`);
  assert.ok(shift.bright < -1, `bright instrumental: vocal reads quieter (${shift.bright})`);
  assert.ok(Math.abs(shift.balanced) < 0.5, `balanced instrumental: about the same (${shift.balanced})`);

  // The gate treats pauses as the flat measure did (silent frames left out).
  const sung = tone(10, [[440, 0.2]], false), paused = tone(10, [[440, 0.2]], true);
  const gw = (await kw(sung, sr)) - (await kw(paused, sr)), gf = (await flat(sung, sr)) - (await flat(paused, sr));
  // (The weighting filters ring briefly after the hard cuts of this test tone.)
  assert.ok(Math.abs(gw - gf) < 0.5 && Math.abs(gw) < 1, `pauses gated out (${gw.toFixed(2)} vs flat ${gf.toFixed(2)})`);
  // A 1 kHz tone reads about its own level (K-weighting is ~0.7 dB up there).
  const k1 = tone(5, [[1000, 0.5]]);
  const d = (await kw(k1, sr)) - (await flat(k1, sr));
  assert.ok(d > 0 && d < 1.2, `1 kHz weighting ${d.toFixed(2)} dB`);
  console.log('Weighted vocal/instrumental balance PASS', JSON.stringify(shift));
})().catch((e) => { console.error(e); process.exit(1); });
