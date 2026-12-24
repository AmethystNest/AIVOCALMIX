// YouTube mastering for export (-14 LUFS target capped by true peak,
// -1.5 dBTP ceiling). Moved verbatim from the main app script in index.html;
// loaded before it. Uses src/audio/*.js and yieldToBrowser at call time.
// YouTube向け最終マスタリング。
// 目標はIntegrated -14 LUFS / True Peak -1.0 dBTP。
// MIXそのもののEQ/コンプ/FXは変えず、最終ラウドネスと天井だけを調整する。
// D509: the same mastering for other posting targets. Only targets with a
// published loudness reference:
//  - YouTube: -14 LUFS (the app's long-standing target), -1.5 dBTP.
//  - Spotify: -14 LUFS (ITU-R BS.1770) and true peak below -1 dBTP, from
//    Spotify for Artists, "Loudness normalization on Spotify".
//  - niconico: -15 LUFS (EBU R 128 / ITU-R BS.1770-3), from niconico's
//    announcement of its loudness normalization (Jan 2020, as reported by
//    AV Watch); niconico said the value may change. -1.5 dBTP as YouTube.
// A target only lowers a louder master to its level; quieter mixes are raised
// only as far as the true peak allows (+1 dB of extra limiting at most).
const VM_LOUDNESS_TARGETS = Object.freeze({
  youtube: Object.freeze({ lufs: -14, ceilingDb: -1.5, label: 'YouTube', suffix: 'youtube_master', stage: 'Export YouTube' }),
  spotify: Object.freeze({ lufs: -14, ceilingDb: -1.0, label: 'Spotify・音楽配信', suffix: 'spotify_master', stage: 'Export Spotify' }),
  niconico: Object.freeze({ lufs: -15, ceilingDb: -1.5, label: 'ニコニコ動画', suffix: 'niconico_master', stage: 'Export niconico' }),
});

async function masterForYouTube(buffer, statusEl, shouldCancel, target) {
  target = target || VM_LOUDNESS_TARGETS.youtube;
  const targetLufs = target.lufs;
  // Keep additional mastering limiting shallow: forcing -14 LUFS on an already
  // peak-limited mix can produce audible distortion despite a safe true peak.
  const ceilingDb = target.ceilingDb;
  const maxAdditionalLimitingDb = 1.0;
  const channels = [];
  for (let ch = 0; ch < buffer.numberOfChannels; ch++) channels.push(buffer.getChannelData(ch));

  if (statusEl) {
    statusEl.textContent = `${target.label}用マスタリング: LUFSを測定中...`;
    statusEl.className = 'status-line busy';
  }
  await yieldToBrowser();

  if (typeof shouldCancel === 'function' && shouldCancel()) {
    const err = new Error('export cancelled');
    err.code = 'VM_EXPORT_CANCELLED';
    throw err;
  }

  const before = await computeIntegratedLufsCooperative(channels, buffer.sampleRate, shouldCancel);
  if (!isFinite(before.lufs)) return await enforcePostResampleTruePeakCeiling(buffer, ceilingDb, shouldCancel).then(result => result.buffer);

  // 過度なブーストは避ける。通常の歌ってみたMIXならこの範囲で十分。
  let gainDb = targetLufs - before.lufs;
  gainDb = Math.max(-18, Math.min(10, gainDb));
  // Do not trade large amounts of transient reduction for an arbitrary LUFS
  // target. YouTube can normalize quieter masters at playback.
  const inputTruePeak = await measureTruePeakBuffer(buffer, shouldCancel);
  const inputTruePeakDb = dbfs(inputTruePeak);
  const maxSafeBoostDb = Math.max(0, ceilingDb - inputTruePeakDb + maxAdditionalLimitingDb);
  const loudnessLimited = gainDb > maxSafeBoostDb;
  gainDb = Math.min(gainDb, maxSafeBoostDb);

  if (statusEl) statusEl.textContent = `${target.label}用マスタリング: ${gainDb >= 0 ? '+' : ''}${gainDb.toFixed(1)}dB調整中...`;
  let gained = await applyBufferGainInPlaceCooperative(buffer, gainDb, shouldCancel);

  if (typeof shouldCancel === 'function' && shouldCancel()) {
    const err = new Error('export cancelled');
    err.code = 'VM_EXPORT_CANCELLED';
    throw err;
  }

  if (statusEl) statusEl.textContent = `${target.label}用マスタリング: True Peak ${ceilingDb.toFixed(1)}dBTPへ調整中...`;
  // The full mix was already lookahead-limited at assembly. Avoid another
  // full-song limiter pass; correct only any remaining true-peak overshoot.
  let mastered = (await enforcePostResampleTruePeakCeiling(gained, ceilingDb, shouldCancel)).buffer;

  if (typeof shouldCancel === 'function' && shouldCancel()) {
    const err = new Error('export cancelled');
    err.code = 'VM_EXPORT_CANCELLED';
    throw err;
  }

  // リミッター後の実LUFSを再確認し、音圧が高すぎる場合だけ安全側へ微調整。
  const afterChannels = [];
  for (let ch = 0; ch < mastered.numberOfChannels; ch++) afterChannels.push(mastered.getChannelData(ch));
  const after = await computeIntegratedLufsCooperative(afterChannels, mastered.sampleRate, shouldCancel);
  if (isFinite(after.lufs) && after.lufs > targetLufs + 0.15) {
    mastered = await applyBufferGainInPlaceCooperative(mastered, targetLufs - after.lufs, shouldCancel);
  }

  const finalChannels = [];
  for (let ch = 0; ch < mastered.numberOfChannels; ch++) finalChannels.push(mastered.getChannelData(ch));
  const finalLufs = (await computeIntegratedLufsCooperative(finalChannels, mastered.sampleRate, shouldCancel)).lufs;

  if (statusEl) {
    statusEl.textContent = isFinite(finalLufs)
      ? `${target.label}用マスタリング完了: 約 ${finalLufs.toFixed(1)} LUFS / True Peak ≤ ${ceilingDb.toFixed(1)} dBTP${loudnessLimited ? '（音割れ防止のため音圧上昇を制限）' : ''}`
      : `${target.label}用マスタリング完了`;
    statusEl.className = 'status-line';
  }
  return mastered;
}
