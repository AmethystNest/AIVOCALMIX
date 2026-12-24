// Plosive (mic pop) repair: finds the short low-frequency bursts that a "p"
// or "b" (or a breath hitting the mic) leaves in a take and lowers only the
// low band, only inside those bursts. Everything outside a detected burst is
// left sample for sample as it was, so a take without pops comes out
// unchanged.
//
// Method (published, general technique; no third-party code):
//  - detection on the mid signal, 5 ms frames: energy below ~120 Hz
//    (120-180 Hz by mode; 4th-order Linkwitz-Riley crossover after a 25 Hz high-pass that keeps
//    any DC offset out of the measure) against the whole-band energy;
//  - a burst starts where the low band jumps by several dB within 40 ms and
//    makes up most of the frame's energy, and lasts while it still dominates
//    (at most 150 ms);
//  - inside a burst the low band is computed zero-phase (forward and
//    backward filtering of a short padded segment) and partly subtracted:
//    back to about the low level just before the burst, never by more than
//    the chosen maximum, and never below a share of the rest of the frame's
//    energy, so a sung note keeps its own low end.
//
// Modes: 'light' / 'standard' / 'strong' (thresholds, crossover and maximum cut).

const VM_PLOSIVE_MODES = {
  // ratio: the low band's share of the frame energy for a burst to count;
  // jumpDb: its rise within 40 ms; maxCutDb: the most the low band is
  // lowered; keep: how far above its level before the burst it may stay
  // (energy ratio); share: the part of the rest of the frame's energy it may
  // keep (so a sung note keeps its low end).
  light: { ratio: 0.62, jumpDb: 10, maxCutDb: -8, keep: 3, share: 0.5, cutoffHz: 120 },
  standard: { ratio: 0.5, jumpDb: 9, maxCutDb: -14, keep: 2, share: 0.25, cutoffHz: 150 },
  strong: { ratio: 0.4, jumpDb: 7, maxCutDb: -22, keep: 1.4, share: 0.12, cutoffHz: 180 },
};

function vmPlosiveBiquad(type, f0, sr, q) {
  const w = 2 * Math.PI * f0 / sr, c = Math.cos(w), s = Math.sin(w), al = s / (2 * q);
  let b0, b1, b2;
  if (type === 'lowpass') { b0 = (1 - c) / 2; b1 = 1 - c; b2 = (1 - c) / 2; }
  else { b0 = (1 + c) / 2; b1 = -(1 + c); b2 = (1 + c) / 2; }
  const a0 = 1 + al;
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: -2 * c / a0, a2: (1 - al) / a0, z1: 0, z2: 0 };
}
function vmPlosiveStep(f, x) {
  const y = f.b0 * x + f.z1;
  f.z1 = f.b1 * x - f.a1 * y + f.z2;
  f.z2 = f.b2 * x - f.a2 * y;
  return y;
}
// The band the repair works on: 20 Hz high-pass, then LR4 low-pass at fc.
function vmPlosiveBand(sr, fc) {
  return [vmPlosiveBiquad('highpass', 20, sr, Math.SQRT1_2),
    vmPlosiveBiquad('lowpass', fc, sr, Math.SQRT1_2), vmPlosiveBiquad('lowpass', fc, sr, Math.SQRT1_2)];
}
// Group delay (samples) of a chain of biquads at f Hz, from its phase.
function vmPlosiveGroupDelay(chain, f, sr) {
  const phase = (hz) => {
    const w = 2 * Math.PI * hz / sr;
    let ph = 0;
    for (const q of chain) {
      const nr = q.b0 + q.b1 * Math.cos(w) + q.b2 * Math.cos(2 * w), ni = -(q.b1 * Math.sin(w) + q.b2 * Math.sin(2 * w));
      const dr = 1 + q.a1 * Math.cos(w) + q.a2 * Math.cos(2 * w), di = -(q.a1 * Math.sin(w) + q.a2 * Math.sin(2 * w));
      ph += Math.atan2(ni, nr) - Math.atan2(di, dr);
    }
    return ph;
  };
  const d = 0.5;
  let dp = phase(f + d) - phase(f - d);
  while (dp > Math.PI) dp -= 2 * Math.PI;
  while (dp < -Math.PI) dp += 2 * Math.PI;
  return -dp / (2 * Math.PI * 2 * d / sr);
}
function vmPlosiveRun(chain, x) { for (const f of chain) x = vmPlosiveStep(f, x); return x; }

// Detection. Returns { frame, regions: [{ start, end, gains: Float64Array }] }
// with start/end in frames and one gain per frame of the region.
async function vmDetectPlosives(left, right, sr, params) {
  const mode = VM_PLOSIVE_MODES[(params && params.mode) || 'standard'] || VM_PLOSIVE_MODES.standard;
  const fc = (params && params.cutoffHz) || mode.cutoffHz;
  const n = left.length;
  const frame = Math.max(1, Math.round(sr * 0.005));
  const nf = Math.floor(n / frame);
  const lowE = new Float64Array(nf), fullE = new Float64Array(nf);
  // Low and high halves of a Linkwitz-Riley crossover, so both arrive with
  // the same delay and their energies line up frame by frame.
  const hp25 = vmPlosiveBiquad('highpass', 25, sr, Math.SQRT1_2);
  const lp1 = vmPlosiveBiquad('lowpass', fc, sr, Math.SQRT1_2), lp2 = vmPlosiveBiquad('lowpass', fc, sr, Math.SQRT1_2);
  const hp1 = vmPlosiveBiquad('highpass', fc, sr, Math.SQRT1_2), hp2 = vmPlosiveBiquad('highpass', fc, sr, Math.SQRT1_2);
  const stereo = right && right !== left;
  for (let f = 0; f < nf; f++) {
    let sl = 0, sf = 0;
    const base = f * frame;
    for (let k = 0; k < frame; k++) {
      const i = base + k;
      const m = stereo ? 0.5 * (left[i] + right[i]) : left[i];
      const x = vmPlosiveStep(hp25, m);
      const low = vmPlosiveStep(lp2, vmPlosiveStep(lp1, x));
      const high = vmPlosiveStep(hp2, vmPlosiveStep(hp1, x));
      sf += low * low + high * high; sl += low * low;
    }
    lowE[f] = sl / frame; fullE[f] = sf / frame;
    if ((f & 4095) === 4095 && typeof yieldToBrowser === 'function') await yieldToBrowser();
  }
  // 20 ms windows (4 frames, centred on the frame): a 5 ms frame is shorter
  // than one period of the lowest pop frequencies, so its energy swings.
  const sm = (e) => {
    const o = new Float64Array(nf);
    for (let f = 0; f < nf; f++) {
      let s = 0, c = 0;
      for (let k = f - 2; k <= f + 1; k++) if (k >= 0 && k < nf) { s += e[k]; c++; }
      o[f] = s / c;
    }
    return o;
  };
  const lowS = sm(lowE), fullS = sm(fullE);
  lowE.set(lowS); fullE.set(fullS);
  const db = (e) => 10 * Math.log10(e + 1e-20);
  // Loud singing level: 90th percentile of the frames' whole-band level.
  const levels = [];
  for (let f = 0; f < nf; f += 4) if (fullE[f] > 1e-12) levels.push(db(fullE[f]));
  levels.sort((a, b) => a - b);
  const ref = levels.length ? levels[Math.floor(levels.length * 0.9)] : -200;
  const floorDb = ref - 24;
  const maxCut = Math.pow(10, mode.maxCutDb / 20);
  const regions = [];
  let f = 12;
  while (f < nf) {
    const lDb = db(lowE[f]);
    let prevMin = Infinity;
    for (let k = f - 12; k <= f - 4; k++) prevMin = Math.min(prevMin, db(lowE[k]));
    const jump = lDb - prevMin;
    // A pop under a sung note takes a smaller share of the frame, so a
    // much steeper rise (6 dB more) counts with half the share.
    if (lDb > floorDb && ((lowE[f] >= mode.ratio * fullE[f] && jump >= mode.jumpDb) ||
        (lowE[f] >= 0.5 * mode.ratio * fullE[f] && jump >= mode.jumpDb + 6))) {
      // The jump test fires part way up the burst: walk back to where the
      // low band started to rise (at most 40 ms), then take the level
      // before that as the one to go back to.
      let base = 0;
      for (let k = f - 12; k <= f - 4; k++) base += lowE[k];
      base /= 9;
      let start = Math.max(0, f - 1);
      while (start > 0 && f - start < 9 && lowE[start - 1] > 2 * base) start--;
      start = Math.max(0, start - 1);
      if (start >= 9) { base = 0; for (let k = start - 9; k < start; k++) base += lowE[k]; base /= 9; }
      base *= mode.keep;
      let end = f + 1;
      while (end < nf && end - start < 30) {
        const high = Math.max(0, fullE[end] - lowE[end]);
        if (lowE[end] <= 2 * Math.max(base, mode.share * high)) break;
        end++;
      }
      const gains = new Float64Array(end - start);
      let any = false;
      for (let k = start; k < end; k++) {
        const high = Math.max(0, fullE[k] - lowE[k]);
        const target = Math.max(base, mode.share * high);
        const g = lowE[k] > target ? Math.max(maxCut, Math.sqrt(target / lowE[k])) : 1;
        gains[k - start] = g;
        if (g < 0.999) any = true;
      }
      if (any) {
        const last = regions[regions.length - 1];
        if (last && start - last.end <= 4) {
          // Merge with the previous burst (gap under 20 ms).
          const merged = new Float64Array(end - last.start).fill(1);
          merged.set(last.gains, 0);
          for (let k = 0; k < gains.length; k++) merged[start - last.start + k] = Math.min(merged[start - last.start + k], gains[k]);
          last.end = end; last.gains = merged;
        } else regions.push({ start, end, gains });
      }
      f = end + 1;
      continue;
    }
    f++;
  }
  // The measure runs late by the filters' delay at a typical pop frequency
  // (50 Hz, about 7 ms at 48 kHz); move the regions back by that much,
  // rounded up to whole frames.
  const lag = Math.ceil(vmPlosiveGroupDelay([hp25, lp1, lp2], 50, sr) / frame);
  if (lag > 0) for (const r of regions) { r.start = Math.max(0, r.start - lag); r.end = Math.max(r.start + 1, r.end - lag); }
  return { frame, regions, refDb: ref, lagFrames: lag, cutoffHz: fc };
}

// Repair in place. Returns { regions, maxCutDb } (statistics only).
async function vmPlosiveRepairInPlace(left, right, sr, params) {
  const det = await vmDetectPlosives(left, right, sr, params);
  const fc = det.cutoffHz;
  const n = left.length;
  const pad = Math.round(sr * 0.2);
  const attack = Math.max(1, Math.round(sr * 0.002));
  const release = Math.max(1, Math.round(sr * 0.03));
  const chans = right && right !== left ? [left, right] : [left];
  let deepest = 1;
  for (const r of det.regions) {
    const s0 = r.start * det.frame, s1 = Math.min(n, r.end * det.frame);
    // Per-sample gain: frame gains at frame centres, linear in between, an
    // attack ramp before the burst and a release ramp after it.
    const g0 = Math.max(0, s0 - attack), g1 = Math.min(n, s1 + release);
    const gain = new Float64Array(g1 - g0).fill(1);
    for (let i = s0; i < s1; i++) {
      const pos = (i - s0) / det.frame - 0.5;
      const k = Math.max(0, Math.min(r.gains.length - 1, Math.floor(pos)));
      const k2 = Math.min(r.gains.length - 1, k + 1);
      const t = Math.max(0, Math.min(1, pos - k));
      gain[i - g0] = r.gains[k] * (1 - t) + r.gains[k2] * t;
    }
    const first = r.gains[0], lastG = r.gains[r.gains.length - 1];
    for (let i = g0; i < s0; i++) gain[i - g0] = 1 - (1 - first) * ((i - g0 + 1) / (s0 - g0 + 1));
    for (let i = s1; i < g1; i++) gain[i - g0] = lastG + (1 - lastG) * ((i - s1 + 1) / (g1 - s1 + 1));
    for (let i = 0; i < gain.length; i++) deepest = Math.min(deepest, gain[i]);
    // Zero-phase low band on a padded segment.
    const p0 = Math.max(0, g0 - pad), p1 = Math.min(n, g1 + pad);
    for (const ch of chans) {
      const seg = new Float64Array(p1 - p0);
      let band = vmPlosiveBand(sr, fc);
      for (let i = p0; i < p1; i++) seg[i - p0] = vmPlosiveRun(band, ch[i]);
      band = vmPlosiveBand(sr, fc);
      for (let i = seg.length - 1; i >= 0; i--) seg[i] = vmPlosiveRun(band, seg[i]);
      for (let i = g0; i < g1; i++) {
        const g = gain[i - g0];
        if (g < 1) ch[i] = ch[i] - (1 - g) * seg[i - p0];
      }
    }
    if (typeof yieldToBrowser === 'function') await yieldToBrowser();
  }
  const stats = { regions: det.regions.length, maxCutDb: deepest < 1 ? 20 * Math.log10(deepest) : 0 };
  if (typeof globalThis !== 'undefined') globalThis.VM_LAST_PLOSIVE_STATS = stats;
  return stats;
}

// Copying version for the usual (non in-place) preprocessing path.
async function applyPlosiveRepairStereoCooperative(left, right, sr, params) {
  const l = new Float32Array(left);
  const r = right && right !== left ? new Float32Array(right) : l;
  await vmPlosiveRepairInPlace(l, r, sr, params);
  return { left: l, right: r };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { VM_PLOSIVE_MODES, vmDetectPlosives, vmPlosiveRepairInPlace, applyPlosiveRepairStereoCooperative };
}
