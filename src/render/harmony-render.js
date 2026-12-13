// Harmony stem rendering (mono chain, segmented chain, stereo widening) and
// mixTwoBuffers. No DOM or app state. Moved verbatim from the main app script
// in index.html; loaded before it. Uses src/dsp/*.js and, at call time,
// applySafetyLimiterIfNeeded, measureLevels and VM_RENDER_DEBUG from the app
// script.
// harmonyの主処理(highpass/EQ/compressor/reverb)をモノで実際にレンダリング。
// stereoWidenと最終レベルトリムはここでは行わない
// (Python版と同じ理由: コンプ/リバーブ後にレベルが変わるため、トリムは全処理の後で行う)。
//
// 'transientBoost'はサンプル配列への直接処理(applyTransientBoost)であり
// WebAudioノードのグラフには挿入できない。そのためチェーンを'transientBoost'の
// 前後で2区間に分割し、それぞれを個別にWebAudioでレンダリングした上で、
// 間でJS側の処理を挟む(コンプ直後・リバーブ前にアタックを持ち上げたいため)。
async function renderHarmonyMonoChain(samples, sr, chain) {
  const splitIdx = chain.findIndex((s) => s.name === 'transientBoost');
  if (splitIdx === -1) {
    return await renderHarmonyMonoChainSegment(samples, sr, chain);
  }
  const before = chain.slice(0, splitIdx);
  const boostStep = chain[splitIdx];
  const after = chain.slice(splitIdx + 1);
  const rendered1 = await renderHarmonyMonoChainSegment(samples, sr, before);
  const boosted = await applyTransientBoost(rendered1.getChannelData(0), sr, boostStep.params.boostDb);
  return await renderHarmonyMonoChainSegment(boosted, sr, after);
}

// When the part has a reverb, the reverb is calculated by the app
// (src/dsp/app-convolver.js), as in the Mix render: the steps before it are
// rendered, the reverb is applied, and the remaining steps are rendered from
// there, all at the length the single graph had. VM_BROWSER_REVERB = true
// keeps the single graph with ConvolverNode.
async function renderHarmonyMonoChainSegment(samples, sr, chain) {
  const totalFrames = samples.length + sr;
  const at = chain.findIndex((s) => s && s.name === 'reverb');
  const copyIn = (buf) => buf.copyToChannel(samples, 0);
  if (at === -1 || globalThis.VM_BROWSER_REVERB === true || typeof vmAppConvolveStereoBlocks !== 'function') {
    return vmRenderHarmonyGraphConfirmed(sr, chain, samples, totalFrames);
  }
  const held = { before: await vmRenderHarmonyGraphConfirmed(sr, chain.slice(0, at), samples, totalFrames) };
  const p = chain[at].params;
  const impulse = await vmHarmonyReverbImpulse(sr, p);
  const dryGain = 1 - p.mix;
  return renderHarmonyMonoGraph(sr, chain.slice(at + 1), totalFrames, totalFrames, async (buf) => {
    const x = held.before.getChannelData(0);
    const out = buf.getChannelData(0);
    await vmAppConvolveStereoBlocks(x, x, [impulse], 0, (q, base, wet, _wetR, count) => {
      for (let i = 0; i < count; i++) out[base + i] = Math.fround(x[base + i] * dryGain) + wet[i];
    });
    held.before = null;
  });
}

// D493: the graph part whose input (the Harmony) ends inside the render.
// WebKit has been seen to render the few milliseconds right after the input
// ends differently now and then (also in the Mix; see vmRenderFirstStageConfirmed
// in vocal-render.js), so the end is rendered again and checked with
// vmConfirmOneGoSourceEnd (split-mix.js): when two renders agree on a
// different end, that end is kept. The samples are otherwise unchanged.
// The Harmony graph settles within the split Harmony's run-ups (3 s, then
// 6 s); 12 s as the Mix uses is the last try.
// globalThis.VM_ONE_GO_CONFIRM = false skips the check (timing comparison).
const VM_HARMONY_CONFIRM_PREROLLS_SEC = Object.freeze([3, 6, 12]);
async function vmRenderHarmonyGraphConfirmed(sr, chain, samples, totalFrames) {
  const out = await renderHarmonyMonoGraph(sr, chain, samples.length, totalFrames, (buf) => buf.copyToChannel(samples, 0));
  if (globalThis.VM_ONE_GO_CONFIRM === false || typeof vmConfirmOneGoSourceEnd !== 'function') return out;
  const stats = await vmConfirmOneGoSourceEnd({
    inCh: [samples],
    outCh: [out.getChannelData(0)],
    sr,
    sourceFrames: samples.length,
    totalFrames,
    prerollsSec: VM_HARMONY_CONFIRM_PREROLLS_SEC,
    render: (src, tot, fill) => renderHarmonyMonoGraph(sr, chain, src, tot, fill),
  });
  const log = globalThis.VM_HARMONY_ONE_GO_CONFIRMS;
  if (Array.isArray(log)) log.push(stats);
  if (stats.unverified && typeof console !== 'undefined') console.warn('[harmony/one-go-end-confirm] end not confirmed', stats);
  return out;
}

// Extra memory of that check: one end render (input and output) and the kept
// tail, mono (vmOneGoConfirmPeakBytes counts stereo).
function vmHarmonyConfirmPeakBytes(sr, totalFrames) {
  const pre = Math.max(...VM_HARMONY_CONFIRM_PREROLLS_SEC);
  const piece = Math.min(totalFrames, Math.ceil((pre + 3) * sr));
  const src = Math.min(totalFrames, Math.ceil((pre + 1) * sr));
  return (piece + src + 3 * sr) * 4;
}

// The Harmony reverb's impulse for the app convolver (wet level included).
async function vmHarmonyReverbImpulse(sr, p) {
  const irCtx = new OfflineAudioContext(1, 128, sr);
  const ir = await buildReverbImpulse(irCtx, Math.max(p.decay, 0.2), p.predelayMs, 1, p.character, 'harmony');
  const irData = ir.getChannelData(0);
  return vmPrepareAppImpulse([irData], sr, VM_APP_CONVOLVER_BLOCK, vmConvolverNormalizationScale([irData], sr) * p.mix);
}

async function renderHarmonyMonoGraph(sr, chain, sourceFrames, totalFrames, fillSource) {
  const offlineCtx = new OfflineAudioContext(1, totalFrames, sr);
  const srcBuffer = offlineCtx.createBuffer(1, sourceFrames, sr);
  await fillSource(srcBuffer);
  const src = offlineCtx.createBufferSource();
  src.buffer = srcBuffer;
  let node = src;
  for (const step of chain) {
    if (step.name === 'highpass') {
      const f = offlineCtx.createBiquadFilter(); f.type = 'highpass'; f.frequency.value = step.params.cutoffHz;
      node.connect(f); node = f;
    } else if (step.name === 'peakingEq') {
      const f = offlineCtx.createBiquadFilter(); f.type = 'peaking';
      f.frequency.value = step.params.freqHz; f.Q.value = step.params.q; f.gain.value = step.params.gainDb;
      node.connect(f); node = f;
    } else if (step.name === 'compressor') {
      // Mainのコンプ(renderChain)と同じ2段シリアル構成に統一。
      // ハモリは「支え」の役割として、均一に潰すことを優先しstage1の
      // アタックも速め(2ms)に設定する(方針転換: アタック感より均一さ優先)。
      const stage1 = offlineCtx.createDynamicsCompressor();
      stage1.threshold.value = step.params.thresholdDb + 4; stage1.ratio.value = Math.min(3.5, step.params.ratio);
      stage1.attack.value = 0.002; stage1.release.value = Math.max(0.04, step.params.releaseMs / 1000 * 0.5);
      stage1.knee.value = 5;
      node.connect(stage1);

      const stage2 = offlineCtx.createDynamicsCompressor();
      stage2.threshold.value = step.params.thresholdDb; stage2.ratio.value = step.params.ratio;
      stage2.attack.value = step.params.attackMs / 1000; stage2.release.value = step.params.releaseMs / 1000;
      stage2.knee.value = 6;
      stage1.connect(stage2);
      node = stage2;
    } else if (step.name === 'reverb') {
      const conv = offlineCtx.createConvolver();
      conv.buffer = await buildReverbImpulse(offlineCtx, Math.max(step.params.decay, 0.2), step.params.predelayMs, 1, step.params.character, 'harmony');
      const wet = offlineCtx.createGain(); wet.gain.value = step.params.mix;
      const dry = offlineCtx.createGain(); dry.gain.value = 1 - step.params.mix;
      const merge = offlineCtx.createGain();
      node.connect(dry); dry.connect(merge);
      node.connect(conv); conv.connect(wet); wet.connect(merge);
      node = merge;
    }
    // 'stereoWiden'/'transientBoost' はここではスキップ(前者は後段の別関数、
    // 後者は上のrenderHarmonyMonoChainで区間分割して処理)
  }
  node.connect(offlineCtx.destination);
  src.start();
  return await offlineCtx.startRendering();
}

// トリム後のモノ信号をステレオへ広げる。Python版 dsp.stereo_widen の移植
// (allpass 2段 + 短いHaas遅延)。BiquadFilterNodeのtype='allpass'はゲインを
// ほぼ変えず位相だけ回すため、Python版のSchroeder allpassと近い性質を持つ。
// モノのハモリをステレオへ広げる。「包み込むように」という要望に応え、
// 以前はL=常に素の音(dry)固定・Rだけを位相分散させる非対称設計だったが
// (片側だけが広がる感じになっていた)、L/Rそれぞれ独立したallpass経路+
// 異なるHaas遅延で対称に位相分散させる設計に変更した。両チャンネルとも
// dry+wetを織り交ぜることで、左右どちらからも包まれるような質感になる。
async function renderHarmonyStereoWiden(monoSamples, sr, width, doublerBehind, inputGainLin = 1) {
  // Processed Harmony from the split render sits in a mono AudioBuffer, which
  // the graph can play as is (Preview's volume changes widen it again).
  const kept = typeof VM_SPLIT_HARMONY_SOURCES !== 'undefined' && VM_SPLIT_HARMONY_SOURCES
    ? VM_SPLIT_HARMONY_SOURCES.get(monoSamples) : null;
  const rendered = await renderHarmonyWidenGraph(
    sr, width, doublerBehind, inputGainLin,
    monoSamples.length, monoSamples.length + Math.floor(sr * 0.08),
    kept || ((buf) => buf.copyToChannel(monoSamples, 0))
  );
  const safeRendered = await applySafetyLimiterIfNeeded(rendered, -0.1);
  if (VM_RENDER_DEBUG) console.log('[renderHarmonyStereoWiden] harmony単体:', measureLevels(safeRendered));
  return safeRendered;
}

// The widening graph alone (the split Harmony render uses it without the copies).
async function renderHarmonyWidenGraph(sr, width, doublerBehind, inputGainLin, sourceFrames, totalFrames, fillSource) {
  const offlineCtx = new OfflineAudioContext(2, totalFrames, sr);
  // fillSource may be a mono AudioBuffer of exactly sourceFrames at `sr`
  // (the split Harmony render keeps its processed Harmony in one): it is then
  // played as is, the same samples without a full-length copy.
  let srcBuffer;
  if (fillSource && typeof fillSource.getChannelData === 'function' && fillSource.numberOfChannels === 1 &&
      fillSource.length === sourceFrames && fillSource.sampleRate === sr) {
    srcBuffer = fillSource;
  } else {
    srcBuffer = offlineCtx.createBuffer(1, sourceFrames, sr);
    await fillSource(srcBuffer);
  }
  const src = offlineCtx.createBufferSource(); src.buffer = srcBuffer;

  // D281: Harmony trimを全長Float32Arrayへ焼き込まず、定数GainNodeで適用。
  let inputNode = src;
  if (Math.abs(inputGainLin - 1) > 1e-12) {
    const inputGain = offlineCtx.createGain();
    inputGain.gain.value = inputGainLin;
    src.connect(inputGain);
    inputNode = inputGain;
  }

  const merger = offlineCtx.createChannelMerger(2);
  const wetAmount = width * 0.5; // 対称化に伴い、片側集中だった分を両側に振り分ける

  // Lチャンネル: dry + 独自の位相分散経路(遅延が短め=やや先行)
  const dryL = offlineCtx.createGain(); dryL.gain.value = 1 - wetAmount;
  inputNode.connect(dryL); dryL.connect(merger, 0, 0);
  const ap1L = offlineCtx.createBiquadFilter(); ap1L.type = 'allpass'; ap1L.frequency.value = 700; ap1L.Q.value = 0.7;
  const ap2L = offlineCtx.createBiquadFilter(); ap2L.type = 'allpass'; ap2L.frequency.value = 1800; ap2L.Q.value = 0.7;
  const haasL = offlineCtx.createDelay(0.05); haasL.delayTime.value = 0.009;
  const wetL = offlineCtx.createGain(); wetL.gain.value = wetAmount;
  inputNode.connect(ap1L); ap1L.connect(ap2L); ap2L.connect(haasL); haasL.connect(wetL); wetL.connect(merger, 0, 0);

  // Rチャンネル: dry + Lとは異なる位相分散経路(周波数・遅延をずらして独立させる)
  const dryR = offlineCtx.createGain(); dryR.gain.value = 1 - wetAmount;
  inputNode.connect(dryR); dryR.connect(merger, 0, 1);
  const ap1R = offlineCtx.createBiquadFilter(); ap1R.type = 'allpass'; ap1R.frequency.value = 950; ap1R.Q.value = 0.7;
  const ap2R = offlineCtx.createBiquadFilter(); ap2R.type = 'allpass'; ap2R.frequency.value = 2400; ap2R.Q.value = 0.7;
  const haasR = offlineCtx.createDelay(0.05); haasR.delayTime.value = 0.016;
  const wetR = offlineCtx.createGain(); wetR.gain.value = wetAmount;
  inputNode.connect(ap1R); ap1R.connect(ap2R); ap2R.connect(haasR); haasR.connect(wetR); wetR.connect(merger, 0, 1);

  // ダブラー効果(「左右+斜め後ろ」の空間表現)。上のL/R独立位相分散だけでは
  // 「横に広い」印象止まりなので、それより長めの遅延+ローパス(こもらせる)を
  // かけたタップを"交差"させて足す(左経路の遠めのタップを右へ、その逆も)。
  // 実際の後方定位はステレオ2chでは再現できないが、直接音より遅れて・
  // 高域が削れて・逆側からも薄く聞こえる、という組み合わせは「斜め後方の
  // 反射音」に近い聴感的手がかりを与える定番の手法。
  if (doublerBehind && doublerBehind.enabled) {
    const behindDelayL = offlineCtx.createDelay(0.1); behindDelayL.delayTime.value = doublerBehind.timeLMs / 1000;
    const behindLpL = offlineCtx.createBiquadFilter(); behindLpL.type = 'lowpass'; behindLpL.frequency.value = 5000; behindLpL.Q.value = 0.7;
    const behindGainL = offlineCtx.createGain(); behindGainL.gain.value = doublerBehind.mix;
    inputNode.connect(behindDelayL); behindDelayL.connect(behindLpL); behindLpL.connect(behindGainL);
    behindGainL.connect(merger, 0, 1); // Lの遅い反射をRへ交差させる(斜め後方の印象)

    const behindDelayR = offlineCtx.createDelay(0.1); behindDelayR.delayTime.value = doublerBehind.timeRMs / 1000;
    const behindLpR = offlineCtx.createBiquadFilter(); behindLpR.type = 'lowpass'; behindLpR.frequency.value = 5000; behindLpR.Q.value = 0.7;
    const behindGainR = offlineCtx.createGain(); behindGainR.gain.value = doublerBehind.mix;
    inputNode.connect(behindDelayR); behindDelayR.connect(behindLpR); behindLpR.connect(behindGainR);
    behindGainR.connect(merger, 0, 0); // Rの遅い反射をLへ交差させる
  }

  // 中間段の安全策(強いリミットはExport時の最終段だけに残す、という設計だった。
  // ただしこれはWebAudioのDynamicsCompressorNode(反応型・先読みなし、
  // attack=10ms)で、Vocal側で見つかったのと同じ理由により、手動トリム
  // (Previewタブのスライダー、最大+6dB)が大きくなった場合等に確実な
  // クリップ防止にはならないことが判明。ここでも先読みリミッターを
  // 最終段として追加し、確実に安全な範囲に収める。
  const limiter = offlineCtx.createDynamicsCompressor();
  limiter.threshold.value = -1.0; limiter.ratio.value = 4; limiter.attack.value = 0.01; limiter.release.value = 0.15;
  merger.connect(limiter); limiter.connect(offlineCtx.destination);

  src.start();
  return await offlineCtx.startRendering();
}

// 2つのAudioBufferを(モノ/ステレオ混在OK)実際に加算合成する。
// 別のAudioContextで作られたAudioBufferを新しいOfflineAudioContext上で
// そのまま使うと環境によって問題が起きうるため、必ずcreateBuffer+copyToChannelで
// 現在のcontext用に作り直してから使う。
//
// 注意(見直した点): 以前はここに強いリミッター(threshold -0.3dB, ratio 20:1)を
// 毎回かけていた。Vocal+Harmony→さらに+Instrumentalと合成段階が2回あるため、
// リミッターが二重にかかり、後から足すHarmonyのように相対的に小さい成分が
// ダッキングで一層聴こえにくくなる可能性があった。ここでは「クリッピング防止の
// 最終安全策」に留め、ラウドネスを積極的に潰さないよう緩めた
// (本当のブリックウォールリミットはExport時の最終段だけに残す)。
async function mixTwoBuffers(bufferA, bufferB, sr) {
  const len = Math.max(bufferA.length, bufferB.length);
  const offlineCtx = new OfflineAudioContext(2, len, sr);
  function connectSource(buf) {
    // A same-rate stereo AudioBuffer is played as is: copying it would add a
    // full-song copy per input (the main cause of export running out of
    // memory on iPhone). The copy only remains for mono or other-rate inputs.
    // resampleIfNeeded already passes buffers to an OfflineAudioContext the
    // same way, and the samples read are identical either way.
    if (buf.numberOfChannels === 2 && buf.sampleRate === sr) {
      const direct = offlineCtx.createBufferSource();
      direct.buffer = buf; direct.connect(safety); direct.start();
      return;
    }
    const stereoBuf = offlineCtx.createBuffer(2, buf.length, sr);
    if (buf.numberOfChannels === 1) {
      stereoBuf.copyToChannel(buf.getChannelData(0), 0);
      stereoBuf.copyToChannel(buf.getChannelData(0), 1);
    } else {
      stereoBuf.copyToChannel(buf.getChannelData(0), 0);
      stereoBuf.copyToChannel(buf.getChannelData(1), 1);
    }
    const src = offlineCtx.createBufferSource();
    src.buffer = stereoBuf; src.connect(safety); src.start();
  }
  // 純粋な安全策: -1dBFSを超えた分だけ穏やかに(ratio 4:1)抑える。
  // 恒常的にかかりっぱなしにならないよう、通常の音量では実質無music。
  const safety = offlineCtx.createDynamicsCompressor();
  safety.threshold.value = -1.0; safety.ratio.value = 4; safety.attack.value = 0.01; safety.release.value = 0.15;
  safety.connect(offlineCtx.destination);
  connectSource(bufferA);
  connectSource(bufferB);
  const rendered = await offlineCtx.startRendering();
  if (VM_RENDER_DEBUG) console.log('[mixTwoBuffers] combined:', measureLevels(rendered));
  return rendered;
}
