// The FX render as it was before it played the source buffer directly
// (tests/fx-render-browser.cjs compares the two). Kept verbatim apart from
// its name.
async function renderFxReference(sourceBuffer, sr, shouldCancel, reverbLabel) {
  throwIfFxCancelled(shouldCancel);
  const extra = sr * 2;
  const offlineCtx = new OfflineAudioContext(2, sourceBuffer.length + extra, sr);
  const isStereoIn = sourceBuffer.numberOfChannels > 1;
  const regions = state.fxRegions || [];
  const durationSec = sourceBuffer.length / sr;

  const driveOn = document.getElementById('fxDriveOn').checked;
  const driveAmount = parseFloat(document.getElementById('fxDriveAmount').value);
  const driveCharacter = document.getElementById('fxDriveCharacter').value;
  const hasDriveRegion = regions.some((r) => r.driveAmount != null);
  const baseDrive = driveOn ? driveAmount : 0;

  const dryStereoBuf = offlineCtx.createBuffer(2, sourceBuffer.length, sr);
  if (hasDriveRegion) {
    // D233: Driveの全曲amountCurve(Float32Array)を保持せず、131072 sample単位で
    // 同じRegion補間を作って即サチュレーションへ使用し、そのchunkを破棄する。
    await renderDriveRegionStereoChunked(
      sourceBuffer,
      dryStereoBuf,
      regions,
      baseDrive,
      sr,
      driveCharacter === 'asymmetric',
      shouldCancel
    );
  } else {
    dryStereoBuf.copyToChannel(sourceBuffer.getChannelData(0), 0);
    dryStereoBuf.copyToChannel(sourceBuffer.getChannelData(isStereoIn ? 1 : 0), 1);
  }
  const drySrc = offlineCtx.createBufferSource(); drySrc.buffer = dryStereoBuf;

  const monoBuf = offlineCtx.createBuffer(1, sourceBuffer.length, sr);
  if (isStereoIn) {
    const l = sourceBuffer.getChannelData(0), r = sourceBuffer.getChannelData(1);
    const m = monoBuf.getChannelData(0);
    for (let i = 0; i < l.length; i++) {
      m[i] = (l[i] + r[i]) / 2;
      if ((i & 131071) === 0 && i > 0) {
        await yieldToBrowser();
        throwIfFxCancelled(shouldCancel);
      }
    }
  } else {
    monoBuf.copyToChannel(sourceBuffer.getChannelData(0), 0);
  }
  const fxSrc = offlineCtx.createBufferSource(); fxSrc.buffer = monoBuf;

  const merger = offlineCtx.createChannelMerger(2);

  const reverbMix = parseFloat(document.getElementById('fxReverbMix').value);
  const reverbDecay = parseFloat(document.getElementById('fxReverbDecay').value);
  const reverbType = document.getElementById('fxReverbType').value;
  const delayTime = parseFloat(document.getElementById('fxDelayTime').value) / 1000;
  const delayFeedback = parseFloat(document.getElementById('fxDelayFeedback').value);
  const delayMix = parseFloat(document.getElementById('fxDelayMix').value);
  const doublerOn = document.getElementById('fxDoublerOn').checked;
  const doublerDepth = parseFloat(document.getElementById('fxDoublerDepth').value);

  // dry(入力の左右をそのまま)
  // 注意(バグ修正): AudioBufferSourceNodeは(ステレオバッファを持っていても)
  // 出力ポートは1つしか無い。drySrc.connect(merger, 1, 1) のように出力インデックス1を
  // 指定すると "output index (1) exceeds number of outputs (1)" エラーになる。
  // L/Rを別々のmerger入力へ振り分けるにはChannelSplitterNodeで一度分割する必要がある。
  //
  // Drive(サチュレーション)はReverb/Delay/Doublerと違い「原音に薄く足す」のではなく
  // 「原音そのものの質感を変える」処理なので、wetとして混ぜるのではなく
  // dry信号の経路上に挿入する。
  let dryChain = drySrc;
  if (!hasDriveRegion && driveOn && driveAmount > 0) {
    const shaper = offlineCtx.createWaveShaper();
    shaper.curve = buildSaturationCurve(driveAmount, driveCharacter === 'asymmetric');
    shaper.oversample = '4x'; // エイリアシング(折り返しノイズ)対策
    drySrc.connect(shaper);
    dryChain = shaper;
  }
  const drySplitter = offlineCtx.createChannelSplitter(2);
  dryChain.connect(drySplitter);
  drySplitter.connect(merger, 0, 0); drySplitter.connect(merger, 1, 1);

  // 区間指定FXがある場合は、全体設定が0でも区間内で値が入る可能性があるため
  // 処理自体は有効化しておく(実際のFX量はカーブ側で0になるので影響はない)。
  const hasReverbRegion = regions.some((r) => r.reverbMix != null);
  const hasDelayRegion = regions.some((r) => r.delayMix != null);
  const hasDoublerRegion = regions.some((r) => r.doublerDepth != null);

  // reverb (stereo-ish: 同じconvolverをL/Rに)
  if (reverbMix > 0 || hasReverbRegion) {
    const conv = offlineCtx.createConvolver();
    conv.buffer = await buildReverbImpulse(offlineCtx, Math.max(reverbDecay, 0.2), 15, 1, reverbType, reverbLabel || 'fx-vocal');
    const wet = offlineCtx.createGain();
    applyFxParamCurve(wet.gain, regions, 'reverbMix', reverbMix, durationSec, sr);
    fxSrc.connect(conv); conv.connect(wet);
    wet.connect(merger, 0, 0); wet.connect(merger, 0, 1);
  }

  // delay
  if (delayMix > 0 || hasDelayRegion) {
    const delay = offlineCtx.createDelay(1.0); delay.delayTime.value = delayTime;
    const fb = offlineCtx.createGain(); fb.gain.value = delayFeedback;
    const wet = offlineCtx.createGain();
    applyFxParamCurve(wet.gain, regions, 'delayMix', delayMix, durationSec, sr);
    fxSrc.connect(delay); delay.connect(fb); fb.connect(delay);
    delay.connect(wet); wet.connect(merger, 0, 0); wet.connect(merger, 0, 1);
  }

  // doubler: 区間指定にも対応。全体OFFでも区間側に値があれば、その区間だけ有効になる。
  if (doublerOn || hasDoublerRegion) {
    const baseDepth = doublerOn ? doublerDepth : 0;
    const dL = offlineCtx.createDelay(0.05);
    const dR = offlineCtx.createDelay(0.05);
    const gL = offlineCtx.createGain();
    const gR = offlineCtx.createGain();

    applyFxMappedParamCurve(dL.delayTime, regions, 'doublerDepth', baseDepth, durationSec, sr, (v) => 0.006 + 0.015 * v);
    applyFxMappedParamCurve(dR.delayTime, regions, 'doublerDepth', baseDepth, durationSec, sr, (v) => 0.011 + 0.020 * v);
    applyFxMappedParamCurve(gL.gain, regions, 'doublerDepth', baseDepth, durationSec, sr, (v) => 0.35 * v);
    applyFxMappedParamCurve(gR.gain, regions, 'doublerDepth', baseDepth, durationSec, sr, (v) => 0.35 * v);

    fxSrc.connect(dL); dL.connect(gL); gL.connect(merger, 0, 0);
    fxSrc.connect(dR); dR.connect(gR); gR.connect(merger, 0, 1);
  }

  // 中間段の安全策(強いリミットはExport時の最終段だけに残す。理由はmixTwoBuffers参照)
  const limiter = offlineCtx.createDynamicsCompressor();
  limiter.threshold.value = -1.0; limiter.ratio.value = 4; limiter.attack.value = 0.01; limiter.release.value = 0.15;
  merger.connect(limiter); limiter.connect(offlineCtx.destination);

  drySrc.start(); fxSrc.start();
  throwIfFxCancelled(shouldCancel);
  const rendered = await offlineCtx.startRendering();
  throwIfFxCancelled(shouldCancel);
  return rendered;
}
