// Split full-song assembly: the song Mix, FX and Preview keep
// (assembleFullSong() with its default ceiling) for songs too long to build
// in one go within the phone memory limit.
//
// The one-go build keeps several full-length buffers at once next to the
// kept stems and vocal: the vocal + harmony mix, the treated or ducked
// instrumental, the section-balanced vocal side, the final mix and the
// limiter's window. Here the song is built a few seconds at a time with the
// segmented export's song reader (src/export/segmented-export.js) and written
// into one full-length buffer, the result itself; only short pieces are
// needed besides it.
//
// Exactness. The reader gives the samples of the one-go build (the export
// tests check that block by block), and its pieces check their seams; a
// mismatch stops with VM_SEGMENT_MISMATCH and the caller builds the song in
// one go as before. tests/split-assembly-browser.cjs compares the two builds.
//
// Used only when the one-go build would not fit the memory limit and the
// split build does (or when globalThis.VM_FORCE_SPLIT_ASSEMBLY is set, for
// tests; an object there overrides the piece settings).

const VM_SPLIT_ASSEMBLY_CEILING_DB = -0.3; // assembleFullSong's default ceiling

function vmSplitAssemblyForced() {
  return typeof globalThis !== 'undefined' ? globalThis.VM_FORCE_SPLIT_ASSEMBLY || null : null;
}

// New memory of the one-go build (the stems and the vocal side are already
// in memory). At its peak, while the final mix renders: the vocal + harmony
// mix, the treated/ducked instrumental, a section-balanced copy of the vocal
// side when it cannot be written in place, the final mix, and the limiter's
// full-length window and gain arrays (counted as one more song).
function estimateWholeAssemblyMemory(plan) {
  const songBytes = plan.lenF * 2 * 4;
  let songs = 2; // final mix + limiter window
  if (plan.harmony) songs++;
  if (plan.inst && (plan.instTreated || plan.ducking)) songs++;
  if (plan.inst && plan.section && !plan.harmony) songs++;
  return { peakBytes: Math.ceil(songBytes * songs * 1.2), songBytes, songs };
}

// New memory of the split build: the song buffer it fills, the pieces (as
// estimateSegmentedExportPeakMemory counts them) and the section balance's
// window energies.
function estimateSplitAssemblyMemory(plan) {
  const songBytes = plan.lenF * Math.max(1, plan.songChannels) * 4;
  const windowFrames = plan.seg + plan.maxPreroll;
  const workspaceBytes = 10 * windowFrames * 2 * 4 + 2 * plan.maxPreroll * 2 * 4;
  const sectionBytes = plan.section ? plan.section.numWindows * 8 * 2 : 0;
  return { peakBytes: Math.ceil((songBytes + workspaceBytes + sectionBytes) * 1.2), songBytes, workspaceBytes };
}

// The plan for a split build of the default song, or null when the one-go
// build fits, or the split one cannot reproduce it or does not fit either.
function vmPlanSplitAssembly() {
  const forced = vmSplitAssemblyForced();
  const settings = forced && typeof forced === 'object'
    ? Object.assign({}, VM_SEGMENT_DEFAULTS, forced)
    : undefined;
  const plan = vmSegmentedSongInputs({ settings });
  if (!plan) return null;
  const limit = getWavExportMemoryLimit();
  const whole = estimateWholeAssemblyMemory(plan);
  const split = estimateSplitAssemblyMemory(plan);
  if (!forced && (whole.peakBytes <= limit || split.peakBytes > limit)) return null;
  plan.wholeEstimate = whole;
  plan.estimate = split;
  return plan;
}

// The song as assembleFullSong() builds it, piece by piece into one buffer.
async function assembleFullSongSplit(plan, onProgress) {
  const sr = plan.sr;
  await vmEnsureSegmentedSectionTargets(plan, null, null);
  let song = null;
  if (typeof AudioBuffer === 'function') {
    try { song = new AudioBuffer({ numberOfChannels: plan.songChannels, length: plan.lenF, sampleRate: sr }); } catch (e) { song = null; }
  }
  if (!song) song = audioCtx.createBuffer(plan.songChannels, plan.lenF, sr);
  const out = [];
  for (let ch = 0; ch < plan.songChannels; ch++) out.push(song.getChannelData(ch));
  const reader = vmCreateSegmentedSongReader(plan, {
    mastered: true, ceilingDb: VM_SPLIT_ASSEMBLY_CEILING_DB,
    onSegment: (k, total) => { if (onProgress) onProgress(k / total); },
  });
  let pos = 0;
  for (let block = await reader.pull(); block; block = await reader.pull()) {
    if (pos + block.length > plan.lenF) throw vmSegmentError('VM_SEGMENT_MISMATCH', '分割した曲の長さが一致しませんでした');
    for (let ch = 0; ch < out.length; ch++) {
      out[ch].set(block.data[Math.min(ch, block.data.length - 1)].subarray(0, block.length), pos);
    }
    pos += block.length;
  }
  if (pos !== plan.lenF) throw vmSegmentError('VM_SEGMENT_MISMATCH', '分割した曲の長さが一致しませんでした');
  if (typeof console !== 'undefined') console.log('[split-assembly]', { frames: plan.lenF, segments: plan.segments });
  return song;
}
