// Section-aware space (D507): the reverb and the tempo delay come back a
// little more in the dense parts of the song (where a chorus usually is)
// and a little less in the sparse ones (where a verse or a quiet last
// chorus usually is). The same section estimate as the section balance
// (instrumental energy per 6 s window against the song's own 30th and 60th
// percentiles: -1 / 0 / +1), with the same 1.5 s smoothing, so the vocal's
// level and its space move together. An approximation from energy, not a
// song-structure analysis.
//
// sectionWet: { windowSec, targets: [-1|0|1, ...], amount } (amount 0..1:
// the return is (1 + amount * s(t)) times its usual level).

function vmSectionWindowTargets(mono, sr, windowSec) {
  const windowSize = Math.max(1, Math.round(sr * (windowSec || 6)));
  const n = mono.length;
  const numWindows = Math.max(1, Math.ceil(n / windowSize));
  const rms = new Float64Array(numWindows);
  for (let w = 0; w < numWindows; w++) {
    const start = w * windowSize, end = Math.min(n, start + windowSize);
    let sum = 0;
    for (let i = start; i < end; i++) sum += mono[i] * mono[i];
    rms[w] = Math.sqrt(sum / Math.max(1, end - start));
  }
  const sorted = Array.from(rms).sort((a, b) => a - b);
  const p60 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.6))];
  const p30 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.3))];
  const targets = [];
  for (let w = 0; w < numWindows; w++) targets.push(rms[w] >= p60 ? 1 : rms[w] <= p30 ? -1 : 0);
  return targets;
}

// Reads the wet multiplier sample by sample, in order (frames 0, 1, 2, ...).
function vmSectionWetReader(sectionWet, sr) {
  if (!sectionWet || !sectionWet.targets || !sectionWet.targets.length || !(sectionWet.amount > 0)) return null;
  const windowSize = Math.max(1, Math.round(sr * (sectionWet.windowSec || 6)));
  const targets = sectionWet.targets, last = targets.length - 1;
  const amount = Math.min(1, sectionWet.amount);
  const coef = Math.exp(-1 / (sr * 1.5));
  let pos = 0, s = 0;
  return {
    // Multiplier for the next frame.
    next() {
      const w = Math.min(last, Math.floor(pos / windowSize));
      s = coef * s + (1 - coef) * targets[w];
      pos++;
      return 1 + amount * s;
    },
    get position() { return pos; },
  };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { vmSectionWindowTargets, vmSectionWetReader };
}
