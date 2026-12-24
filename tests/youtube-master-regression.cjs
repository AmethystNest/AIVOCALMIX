const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const moduleSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'export', 'youtube-master.js'), 'utf8');
const start = moduleSource.indexOf('const VM_LOUDNESS_TARGETS');
const end = moduleSource.length;
assert.ok(start > 0 && end > start);
assert.match(moduleSource.slice(start, end), /True Peak \$\{ceilingDb\.toFixed\(1\)\}dBTPへ調整中/);
const gains = [];
const context = {
  yieldToBrowser: async () => {}, yieldToBrowserIfDue: async () => {},
  dbfs: value => 20 * Math.log10(Math.max(value, 1e-12)),
  computeIntegratedLufsCooperative: async channels => ({ lufs: -20 + 20 * Math.log10(channels[0][0] / context.originalPeak) }),
  measureTruePeakBuffer: async buffer => Math.max(...buffer.getChannelData(0).map(Math.abs)),
  applyBufferGainInPlaceCooperative: async (buffer, gainDb) => {
    gains.push(gainDb);
    const samples = buffer.getChannelData(0);
    for (let i = 0; i < samples.length; i++) samples[i] *= 10 ** (gainDb / 20);
    return buffer;
  },
  enforcePostResampleTruePeakCeiling: async (buffer, ceilingDb) => {
    const peak = Math.max(...buffer.getChannelData(0).map(Math.abs));
    const limit = 10 ** (ceilingDb / 20);
    if (peak > limit) await context.applyBufferGainInPlaceCooperative(buffer, 20 * Math.log10(limit / peak));
    return { buffer };
  }
};
vm.runInNewContext(moduleSource.slice(start, end), context);
async function test(peak, expectedBoostLimit, target) {
  gains.length = 0;
  context.originalPeak = peak;
  const data = new Float32Array([peak, -peak / 2]);
  const buffer = { sampleRate: 44100, numberOfChannels: 1, getChannelData: () => data };
  const status = { textContent: '', className: '' };
  await context.masterForYouTube(buffer, status, () => false, target);
  assert.ok(gains[0] <= expectedBoostLimit + 0.02, `excessive gain: ${gains[0]}`);
  assert.ok(Math.max(...data.map(Math.abs)) <= 10 ** (((target && target.ceilingDb) || -1.5) / 20) + 1e-6);
  return status.textContent;
}
(async () => {
  const loud = await test(10 ** (-1 / 20), 1);
  assert.match(loud, /音割れ防止/);
  const quiet = await test(10 ** (-12 / 20), 6.01);
  assert.doesNotMatch(quiet, /音割れ防止/);
  assert.match(quiet, /^YouTube用マスタリング完了/);
  // D509: other targets. niconico -15 LUFS: a -20 LUFS input at -12 dBTP is
  // raised by 5 dB (under the safe boost); Spotify keeps -1.0 dBTP.
  const T = vm.runInNewContext('VM_LOUDNESS_TARGETS', context);
  const nico = await test(10 ** (-12 / 20), 5.01, T.niconico);
  assert.ok(Math.abs(gains[0] - 5) < 0.02, 'niconico gain ' + gains[0]);
  assert.match(nico, /^ニコニコ動画用マスタリング完了/);
  const spot = await test(10 ** (-1 / 20), 1, T.spotify);
  assert.match(spot, /True Peak ≤ -1\.0 dBTP/);
  console.log('YouTube mastering regression PASS (loud/quiet inputs, gain cap, peak ceiling; Spotify and niconico targets)');
})().catch(err => { console.error(err); process.exitCode = 1; });
