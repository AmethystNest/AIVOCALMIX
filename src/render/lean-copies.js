// Fewer full-length copies kept between steps on iPhone for long songs.
//
// After Mix and FX the app normally keeps, next to the two stems:
//   - the Mix vocal before its final level (mixedBufferPreTrim) and after it
//     (mixedBuffer), and the Mix song (mixedSongBuffer);
//   - the FX vocal before its final level (finalBufferPreTrim) and after it
//     (finalBuffer), and the FX song (fxSongBuffer).
// The two "before final level" copies are only there so that a later
// volume change (Preview, btnRerenderVolume) can skip re-rendering Mix or FX,
// and the Mix song is only used after FX if the FX result goes stale or the
// Mix stage is downloaded. Each is one song length (about 132 MiB for a
// 6-minute stereo song at 48 kHz).
//
// In lean mode (iPhone with the input over the guarded-memory threshold, or
// globalThis.VM_FORCE_LEAN_COPIES for tests) those three are let go:
//   - a volume change re-renders the Mix vocal or the FX vocal first;
//   - the Mix song is rebuilt when the FX result is invalidated, and built
//     on demand for the Mix stage download.
// Every rebuild runs the same functions on the same inputs as the first
// render. Reverb impulses are random noise, so the impulses of the first
// Mix and FX vocal renders are kept (a few MB) and played back when they
// run again; with them the samples are the same (tests/lean-copies-browser.cjs).

function vmLeanKeptCopies() {
  const forced = typeof globalThis !== 'undefined' ? globalThis.VM_FORCE_LEAN_COPIES : undefined;
  if (forced != null) return !!forced;
  return !!(typeof VM_PLATFORM !== 'undefined' && VM_PLATFORM && VM_PLATFORM.isiOS && state.resourceMode === 'guarded');
}

// The Mix vocal before its final level, as the Mix button renders it
// (renderMixVocal, then the safety limiter at -0.1 dB).
async function vmRenderMixVocalPreTrim(sr) {
  const vocal = state.vocalBuffer;
  if (!vocal || !state.chain) throw new Error('先にMixタブでレンダリングしてください');
  const vocalL = vocal.getChannelData(0);
  const vocalR = vocal.numberOfChannels > 1 ? vocal.getChannelData(1) : vocalL;
  // The render marks chain steps it has already applied (the precision
  // de-esser and compressor, in WeakSets keyed by the step object) and a
  // second render of the same objects skips or swaps those steps. The Mix
  // button renders a freshly decided chain, so this renders fresh copies.
  const chain = state.chain.map((step) => ({ ...step }));
  const plan = planMixVocalRender(vocal, chain);
  const rendered = await vmWithReverbImpulseTape(state.mixReverbTape, true,
    () => renderMixVocal(vocalL, vocalR, sr, chain, plan, () => {}));
  return await applySafetyLimiterIfNeeded(rendered, -0.1);
}

// The copies a volume change starts from: the kept one, or a new render.
async function vmMixPreTrimForVolume(sr) {
  if (state.mixedBufferPreTrim) return state.mixedBufferPreTrim;
  if (state.mixedPreTrimDropped && state.mixedBuffer) return await vmRenderMixVocalPreTrim(sr);
  return null;
}
async function vmFinalPreTrimForVolume(sr, shouldCancel) {
  if (state.finalBufferPreTrim) return state.finalBufferPreTrim;
  if (state.finalPreTrimDropped && state.finalBuffer && state.mixedBuffer) {
    // The FX button renders from the Mix vocal (src: btnRenderFx), which
    // has not changed while this FX result is current.
    return await vmWithReverbImpulseTape(state.fxReverbTape, true,
      () => renderFx(state.mixedBuffer, sr, shouldCancel));
  }
  return null;
}
function vmHasVolumeSource() {
  return !!(state.mixedBufferPreTrim || state.finalBufferPreTrim ||
    (state.mixedPreTrimDropped && state.mixedBuffer) ||
    (state.finalPreTrimDropped && state.finalBuffer));
}

// Let go of the "before final level" copies when they differ from the
// result (when the level step changed nothing they are the same buffer and
// cost nothing).
function vmDropPreTrimCopiesIfLean() {
  if (!vmLeanKeptCopies()) return;
  if (state.mixedBufferPreTrim && state.mixedBuffer && state.mixedBufferPreTrim !== state.mixedBuffer) {
    state.mixedBufferPreTrim = null;
    state.mixedPreTrimDropped = true;
  }
  if (state.finalBufferPreTrim && state.finalBuffer && state.finalBufferPreTrim !== state.finalBuffer) {
    state.finalBufferPreTrim = null;
    state.finalPreTrimDropped = true;
  }
}

function vmFxSongIsCurrent() {
  return !!state.fxSongBuffer && state.fxRenderedRevision === state.fxConfigRevision;
}

function vmSyncMixDownloadButton() {
  const dl = typeof document !== 'undefined' ? document.getElementById('btnDownloadMix') : null;
  if (dl) dl.disabled = !(state.mixedSongBuffer || state.mixedSongDropped);
}

// After FX: let go of the Mix song while the FX song is the one in use.
function vmDropMixSongIfLean() {
  if (!vmLeanKeptCopies() || !vmFxSongIsCurrent()) return;
  const song = state.mixedSongBuffer;
  if (!song || song === state.fxSongBuffer) return;
  state.mixedSongBuffer = null;
  state.mixedSongDropped = true;
  if (Array.isArray(state.renderHistory) && state.renderHistory.some((item) => item && item.buffer === song)) {
    state.renderHistory = state.renderHistory.filter((item) => !item || item.buffer !== song);
    if (typeof renderHistoryList === 'function') renderHistoryList();
  }
  vmSyncMixDownloadButton();
}

let vmMixSongRestore = null;

function vmMixSongPending() {
  return !!(state.mixedSongDropped && !state.mixedSongBuffer && !vmFxSongIsCurrent());
}

// Rebuild the Mix song once the FX result no longer stands in for it.
// assembleFullSong() then reads the Mix vocal and harmony, as it did when
// Mix built the song.
function vmRestoreMixSongSoon() {
  if (vmMixSongRestore || !vmMixSongPending()) return vmMixSongRestore;
  vmMixSongRestore = (async () => {
    try {
      // Wait for a running render or export to finish first.
      for (let i = 0; i < 2400 && (state.isRendering || state.isExporting); i++) {
        await new Promise((r) => setTimeout(r, 250));
      }
      if (!vmMixSongPending() || state.finalBuffer || state.harmonyOnlyFxBuffer) return;
      const sourceRevision = state.sourceRevision;
      const renderConfigRevision = state.renderConfigRevision;
      const mixed = state.mixedBuffer;
      const harmony = state.harmonyOnlyBuffer;
      const song = await assembleFullSong();
      if (!vmMixSongPending() || state.finalBuffer || state.harmonyOnlyFxBuffer ||
          sourceRevision !== state.sourceRevision || renderConfigRevision !== state.renderConfigRevision ||
          mixed !== state.mixedBuffer || harmony !== state.harmonyOnlyBuffer) return;
      state.mixedSongBuffer = song;
      state.mixedSongDropped = false;
      vmSyncMixDownloadButton();
      if (typeof refreshPreviewWave === 'function') refreshPreviewWave();
      if (typeof updateExportPlan === 'function') updateExportPlan();
    } catch (e) {
      console.warn('[lean-copies/restore-mix-song]', e);
      const statusEl = typeof document !== 'undefined' ? document.getElementById('previewStatus') : null;
      if (statusEl) statusEl.textContent = 'MIX結果の準備に失敗しました。Mixタブで再レンダリングしてください';
    } finally {
      vmMixSongRestore = null;
    }
  })();
  return vmMixSongRestore;
}

// The Mix song for the Mix stage download while the FX song is current.
// Built from the Mix vocal and harmony with the FX ones set aside for the
// duration of the build; not kept afterwards.
async function vmMixSongForDownload() {
  if (state.mixedSongBuffer) return state.mixedSongBuffer;
  if (!state.mixedSongDropped) return null;
  if (vmMixSongRestore) await vmMixSongRestore;
  if (state.mixedSongBuffer) return state.mixedSongBuffer;
  const saved = { finalBuffer: state.finalBuffer, harmonyOnlyFxBuffer: state.harmonyOnlyFxBuffer };
  state.finalBuffer = null;
  state.harmonyOnlyFxBuffer = null;
  try {
    return await assembleFullSong();
  } finally {
    if (state.finalBuffer === null) state.finalBuffer = saved.finalBuffer;
    if (state.harmonyOnlyFxBuffer === null) state.harmonyOnlyFxBuffer = saved.harmonyOnlyFxBuffer;
  }
}

function vmLatestSongPendingMessage() {
  return vmMixSongPending() ? 'MIX結果を準備中です。少し待ってからもう一度お試しください' : null;
}
