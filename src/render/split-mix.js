// Split Mix render: the Vocal preprocessing and the Vocal chain for songs too
// long to render in one piece within the phone memory limit.
//
// The usual path (applyPreProcessingSteps, then renderChain) keeps the input,
// one or more full-length working copies and the rendered output at once.
// Here one full-length stereo buffer holds the song from start to finish:
// - the vocal is copied into it and every preprocessing step writes over it
//   (src/dsp/inplace-preprocess.js, same samples as the usual steps);
// - the browser-graph parts of the chain (EQ, compressor, saturation, delay,
//   limiter...) are rendered a few seconds at a time, each piece started a
//   few seconds early (run-up) so the graph's filters and compressors settle
//   to the same state, and written back over the same buffer;
// - the reverb runs over the whole buffer in place with the app convolver,
//   block by block, exactly as in renderChain.
//
// Exactness. Every piece checks the end of its run-up against the samples
// the previous piece already wrote. Any difference retries the piece with a
// longer run-up; a difference that remains stops with VM_SPLIT_MIX_MISMATCH
// and the caller starts over on the usual path (or reports it when that path
// does not fit). Nothing is kept from a piece that failed the check.
// The piece where the input ends is rendered twice and kept only when two
// renders agree (WebKit sometimes renders the moment after a source ends
// differently; see vmSplitGraphStage).
// tests/split-mix-browser.cjs checks the whole result against the usual path.
//
// Used only when the usual path would not fit the memory limit (or when
// globalThis.VM_FORCE_SPLIT_MIX is set, for tests).

const VM_SPLIT_MIX_QUANTUM = 128;
const VM_SPLIT_MIX_DEFAULTS = Object.freeze({
  segmentSec: 10,
  prerollSec: 3,
  retryPrerollSec: [6],
  checkSec: 0.25,
});

function vmSplitMixForced() {
  return !!(typeof globalThis !== 'undefined' && globalThis.VM_FORCE_SPLIT_MIX);
}

function vmSplitMixSettings() {
  const forced = typeof globalThis !== 'undefined' ? globalThis.VM_FORCE_SPLIT_MIX : null;
  return Object.assign({}, VM_SPLIT_MIX_DEFAULTS, forced && typeof forced === 'object' ? forced : {});
}

function vmSplitMixFrames(sec, sr) {
  return Math.max(VM_SPLIT_MIX_QUANTUM, VM_SPLIT_MIX_QUANTUM * Math.round(sec * sr / VM_SPLIT_MIX_QUANTUM));
}

function vmSplitMixError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

// Frames of the Mix reverb's combined impulse (vmMixReverbImpulse), from the
// same lengths buildReverbImpulse uses, without building it.
function vmSplitMixReverbFrames(sr, p) {
  const len = (decaySec) => Math.floor(decaySec * 1.06 * sr) + Math.floor((p.predelayMs / 1000) * sr) + Math.floor(sr * 0.004);
  const room = len(Math.max(p.decay, 0.3) * 3);
  const plate = len(Math.max(p.decay, 0.3) * 2);
  return Math.max(room, plate) + Math.round(sr * 0.25);
}

// Peak memory of the split Mix, counting only what it allocates (the decoded
// vocal is already in memory and stays bounded by the decode limit):
// the output buffer, plus the larger of the stage working sets.
function estimateSplitMixPeakMemory(buffer, chain, settings) {
  if (!buffer) return { peakBytes: 0, outputBytes: 0, workingBytes: 0 };
  settings = settings || vmSplitMixSettings();
  const sr = buffer.sampleRate;
  const frames = Math.max(1, buffer.length);
  const totalFrames = frames + sr * 2;
  const outputBytes = totalFrames * 2 * 4;
  const seg = vmSplitMixFrames(settings.segmentSec, sr);
  const maxPre = Math.max(vmSplitMixFrames(settings.prerollSec, sr), ...(settings.retryPrerollSec || []).map((s) => vmSplitMixFrames(s, sr)));
  // Graph pieces: the source and the rendered piece (stereo), plus the
  // run-up carry, kept twice while it is renewed. The largest piece is the
  // one where the input ends, which also takes the tail (it is rendered two
  // or three times, one render held at a time).
  const lastPiece = seg + (totalFrames - frames) + maxPre;
  const graphBytes = lastPiece * 2 * 4 * 2 + maxPre * 2 * 4 * 2;
  // Preprocessing: the chunked band filters' scratch arrays.
  const prepBytes = 8 * VM_INPLACE_CHUNK * 4;
  // Reverb: the convolver's history and impulse spectra, and while the
  // impulse is built, the room and plate impulses and their filtered sum.
  let reverbBytes = 0;
  for (const step of chain || []) {
    if (!step || step.name !== 'reverb') continue;
    const irFrames = vmSplitMixReverbFrames(sr, step.params);
    const block = VM_APP_CONVOLVER_BLOCK;
    const parts = Math.max(1, Math.ceil(irFrames / block));
    const imp = { block, parts };
    const conv = vmAppConvolverWorkingBytes([imp]);
    const build = irFrames * 2 * 4 * 4;
    reverbBytes = Math.max(reverbBytes, conv + build);
  }
  const workingBytes = Math.max(graphBytes, prepBytes, reverbBytes);
  const peakBytes = Math.ceil((outputBytes + workingBytes) * 1.15);
  return { peakBytes, outputBytes, workingBytes, frames, totalFrames };
}

function vmSplitMixCreateBuffer(totalFrames, sr) {
  if (typeof AudioBuffer === 'function') {
    try { return new AudioBuffer({ numberOfChannels: 2, length: totalFrames, sampleRate: sr }); } catch (e) { /* older engines */ }
  }
  return audioCtx.createBuffer(2, totalFrames, sr);
}

// Step 1: the output buffer with the preprocessed vocal in it.
async function prepareSplitMixVocal(vocalL, vocalR, sr, chain, onStepProgress) {
  const n = vocalL.length;
  const out = vmSplitMixCreateBuffer(n + sr * 2, sr);
  const L = out.getChannelData(0), R = out.getChannelData(1);
  L.set(vocalL.subarray(0, n));
  R.set(vocalR.subarray(0, n));
  await applyPreProcessingStepsInPlace(L.subarray(0, n), R.subarray(0, n), sr, chain, onStepProgress);
  return { buffer: out, sourceFrames: n };
}

// One browser-graph stage rendered piece by piece (shared by the split Mix
// and the split Harmony render, src/render/split-harmony.js).
// - inCh / outCh: the input and output channel arrays. The same arrays mean
//   the stage writes over its input; the input samples a piece's run-up needs
//   are then kept in a small carry before they are overwritten.
// - sourceFrames: where the input ends (the graph hears silence after it).
//   Pieces never start after it, so a graph that stops working on silence
//   behaves as in one go; the last piece takes the input's end and the tail.
// - render(sourceFrames, totalFrames, fill): renders one piece with the
//   stage's graph (fill(buffer) writes the piece's input into the source).
// Fingerprint of a rendered buffer: two independent 32-bit FNV-1a style
// hashes over the raw sample bits of every channel, and the length.
function vmSplitBufferPrint(buf) {
  let h1 = 0x811c9dc5 | 0, h2 = 0x9e3779b9 | 0;
  for (let ch = 0; ch < buf.numberOfChannels; ch++) {
    const d = buf.getChannelData(ch);
    const u = new Uint32Array(d.buffer, d.byteOffset, d.length);
    for (let i = 0; i < u.length; i++) {
      const v = u[i];
      h1 = Math.imul(h1 ^ v, 0x01000193);
      h2 = Math.imul(h2 ^ (v >>> 16 | v << 16), 0x85ebca6b) ^ (h2 >>> 13);
    }
  }
  return buf.numberOfChannels + ':' + buf.length + ':' + (h1 >>> 0).toString(16) + ':' + (h2 >>> 0).toString(16);
}

async function vmSplitGraphStage(opts) {
  const { inCh, outCh, sr, sourceFrames, totalFrames, settings, render, onProgress } = opts;
  const inPlace = inCh[0] === outCh[0];
  const seg = vmSplitMixFrames(settings.segmentSec, sr);
  const O = vmSplitMixFrames(settings.checkSec, sr);
  const prerolls = [settings.prerollSec, ...(settings.retryPrerollSec || [])].map((s) => vmSplitMixFrames(s, sr));
  const maxPre = Math.max(...prerolls);
  // In place: input samples just before the current piece (already overwritten).
  let carryStart = 0;
  let carry = inCh.map(() => new Float32Array(0));
  const stats = { pieces: 0, retries: 0 };

  for (let s = 0; s < totalFrames;) {
    let e = Math.min(totalFrames, s + seg);
    if (e >= sourceFrames) e = totalFrames;
    let accepted = null, acceptedStart = 0;
    for (let attempt = 0; attempt < prerolls.length; attempt++) {
      const a = Math.max(0, s - prerolls[attempt]);
      const srcEnd = Math.min(sourceFrames, e);
      const fill = (buf) => {
        for (let ch = 0; ch < inCh.length; ch++) {
          const d = buf.getChannelData(ch), x = inCh[ch];
          if (inPlace) {
            const c = carry[ch];
            for (let i = a; i < Math.min(s, srcEnd); i++) d[i - a] = c[i - carryStart];
            if (srcEnd > s) d.set(x.subarray(s, srcEnd), s - a);
          } else if (srcEnd > a) {
            d.set(x.subarray(a, srcEnd), 0);
          }
        }
      };
      let rendered = await render(srcEnd - a, e - a, fill);
      const seamOk = (r) => {
        if (s === 0) return true;
        for (let ch = 0; ch < outCh.length; ch++) {
          const d = r.getChannelData(ch), y = outCh[ch];
          for (let i = Math.max(a, s - O); i < s; i++) if (d[i - a] !== y[i]) return false;
        }
        return true;
      };
      let candidate = seamOk(rendered) ? rendered : null;
      if (candidate && srcEnd < e && opts.confirmSourceEnd !== false) {
        // The input ends inside this piece. WebKit has been seen to render
        // the few milliseconds right after a source ends differently now
        // and then (1 in 14 in a CI measurement; the one-go render matched
        // every time). Render the piece again and keep it only when two
        // renders agree; a third render settles a disagreement. Only a
        // fingerprint of each render is kept, so one render is held at a time.
        const prints = [vmSplitBufferPrint(candidate)];
        candidate = null; rendered = null;
        for (let k = 1; k < 3 && !candidate; k++) {
          const again = await render(srcEnd - a, e - a, fill);
          stats.confirmRenders = (stats.confirmRenders || 0) + 1;
          const fp = vmSplitBufferPrint(again);
          if (prints.includes(fp) && seamOk(again)) candidate = again;
          else {
            prints.push(fp);
            stats.confirmRetries = (stats.confirmRetries || 0) + 1;
            if (typeof console !== 'undefined') console.warn('[split-render/source-end-confirm]', { s, preroll: prerolls[attempt] });
          }
        }
      }
      if (candidate) { accepted = candidate; acceptedStart = a; break; }
      stats.retries++;
      if (typeof console !== 'undefined') console.warn('[split-render/seam-retry]', { s, preroll: prerolls[attempt] });
    }
    if (!accepted) {
      throw vmSplitMixError(opts.errorCode || 'VM_SPLIT_MIX_MISMATCH', opts.errorMessage || '分割したMixのつなぎ目が一致しませんでした');
    }
    if (inPlace) {
      // Keep the input run-up the next piece needs, then write this piece.
      const nextCarryStart = Math.max(0, e - maxPre);
      const keep = e - nextCarryStart;
      carry = inCh.map((x, ch) => {
        const c = carry[ch], n = new Float32Array(keep);
        for (let i = nextCarryStart; i < e; i++) n[i - nextCarryStart] = i < s ? c[i - carryStart] : x[i];
        return n;
      });
      carryStart = nextCarryStart;
    }
    for (let ch = 0; ch < outCh.length; ch++) {
      outCh[ch].set(accepted.getChannelData(ch).subarray(s - acceptedStart, e - acceptedStart), s);
    }
    stats.pieces++;
    s = e;
    if (onProgress) onProgress(s / totalFrames);
    if (typeof yieldToBrowserIfDue === 'function') await yieldToBrowserIfDue();
  }
  return stats;
}

// The usual (one-go) render has the same WebKit risk around the moment its
// input ends (seen in CI: the usual Mix differed by -1.3 dB right after the
// vocal ended while two split renders agreed). After a one-go stage render,
// render only its end again as one piece: a run-up before `s` (one second
// before the input ends), the input's end and the tail. The piece counts
// only when it repeats the one-go output exactly up to the input end (the
// graph has settled; a 12 s run-up). If its part after
// the input end matches too, two renders agree and nothing changes. If the part
// from `s` differs, a third render settles it: the version two renders agree
// on is kept (written over the one-go output from `s`). When the run-up never
// settles, or all three differ, the one-go output is kept as before
// (stats.unverified). Only the end piece is held besides the output.
// 12 s: the app's own Mix chain needed 12 s in Chromium (3 s and 6 s run-ups
// did not repeat the one-go output up to the input end).
const VM_ONE_GO_CONFIRM_PREROLLS_SEC = Object.freeze([12]);
const VM_ONE_GO_CONFIRM_TAIL_SEC = 3; // s to the input end (~1 s) + the 2 s tail
function vmOneGoConfirmPeakBytes(sr, totalFrames) {
  const pre = Math.max(...VM_ONE_GO_CONFIRM_PREROLLS_SEC);
  const piece = Math.min(totalFrames, Math.ceil((pre + VM_ONE_GO_CONFIRM_TAIL_SEC) * sr));
  const src = Math.min(totalFrames, Math.ceil((pre + 1) * sr));
  // One end render (its input and output) plus the kept tail, stereo float.
  return (piece + src + VM_ONE_GO_CONFIRM_TAIL_SEC * sr) * 2 * 4;
}
async function vmConfirmOneGoSourceEnd(opts) {
  const { inCh, outCh, sr, sourceFrames, totalFrames, render } = opts;
  const settings = opts.settings || vmSplitMixSettings();
  const stats = { checked: 0, renders: 0, replaced: false, unverified: false };
  if (!(sourceFrames > 0 && sourceFrames < totalFrames)) return stats;
  const O = vmSplitMixFrames(settings.checkSec, sr);
  const s = Math.max(0, VM_SPLIT_MIX_QUANTUM * Math.floor((sourceFrames - sr) / VM_SPLIT_MIX_QUANTUM));
  const prerolls = (opts.prerollsSec || VM_ONE_GO_CONFIRM_PREROLLS_SEC).map((x) => vmSplitMixFrames(x, sr));
  const sameFrom = (r, a, x, from, to) => {
    for (let ch = 0; ch < x.length; ch++) {
      const d = r.getChannelData(ch), y = x[ch];
      for (let i = from; i < to; i++) if (d[i - a] !== y[i]) return false;
    }
    return true;
  };
  for (const pre of prerolls) {
    const a = Math.max(0, s - pre);
    const fill = (buf) => {
      for (let ch = 0; ch < inCh.length; ch++) buf.getChannelData(ch).set(inCh[ch].subarray(a, sourceFrames), 0);
    };
    // Settled: the end render repeats the one-go output exactly from the
    // run-up's last checkSec up to the input end. A difference before the
    // input end is not the source-end behaviour but a run-up that has not
    // caught up with the whole song's history (seen in Chromium with the
    // app's own chain: -127 dB from 0.29 s before the end with a 6 s run-up).
    const seamOk = (r) => sameFrom(r, a, outCh, Math.max(a, s - O), sourceFrames);
    let first = await render(sourceFrames - a, totalFrames - a, fill);
    stats.renders++;
    if (!seamOk(first)) {
      if (typeof console !== 'undefined') {
        let at = -1;
        for (let ch = 0; ch < outCh.length && at < 0; ch++) {
          const d = first.getChannelData(ch), y = outCh[ch];
          for (let i = Math.max(a, s - O); i < sourceFrames; i++) if (d[i - a] !== y[i]) { at = i; break; }
        }
        console.warn('[one-go/source-end-confirm] run-up not settled ' + JSON.stringify({ s, preroll: pre, firstDiffFromSourceEnd: at - sourceFrames }));
      }
      continue;
    }
    stats.checked = 1;
    if (sameFrom(first, a, outCh, s, totalFrames)) {
      if (typeof console !== 'undefined') console.warn('[one-go/source-end-confirm] agreed ' + JSON.stringify({ s, sourceFrames, totalFrames }));
      return stats;
    }
    {
      // Where and how much the end render differs from the one-go output.
      let firstDiff = -1, maxDiff = 0;
      for (let ch = 0; ch < outCh.length; ch++) {
        const d = first.getChannelData(ch), y = outCh[ch];
        for (let i = s; i < totalFrames; i++) {
          const dv = Math.abs(d[i - a] - y[i]);
          if (dv > 0 || d[i - a] !== y[i]) { if (firstDiff < 0 || i < firstDiff) firstDiff = i; if (dv > maxDiff) maxDiff = dv; }
        }
      }
      stats.diffFromSourceEnd = firstDiff - sourceFrames;
      stats.maxDiffDb = maxDiff > 0 ? +(20 * Math.log10(maxDiff)).toFixed(1) : null;
    }
    // The one-go output and the end piece disagree after `s`: a third render
    // settles it. Only the end piece's part from `s` is kept meanwhile.
    const firstTail = outCh.map((_, ch) => first.getChannelData(ch).slice(s - a, totalFrames - a));
    first = null;
    const third = await render(sourceFrames - a, totalFrames - a, fill);
    stats.renders++;
    if (typeof console !== 'undefined') console.warn('[one-go/source-end-confirm] end differs, rendering again', { s });
    const thirdMatchesFirst = () => firstTail.every((t, ch) => {
      const d = third.getChannelData(ch);
      for (let i = 0; i < t.length; i++) if (d[s - a + i] !== t[i]) return false;
      return true;
    });
    if (seamOk(third) && thirdMatchesFirst()) {
      for (let ch = 0; ch < outCh.length; ch++) outCh[ch].set(firstTail[ch], s);
      stats.replaced = true;
      if (typeof console !== 'undefined') console.warn('[one-go/source-end-confirm] replaced ' + JSON.stringify(stats));
      return stats;
    }
    if (seamOk(third) && sameFrom(third, a, outCh, s, totalFrames)) {
      stats.keptOneGo = true;
      if (typeof console !== 'undefined') console.warn('[one-go/source-end-confirm] kept ' + JSON.stringify(stats));
      return stats;
    }
    stats.unverified = true;
    if (typeof console !== 'undefined') console.warn('[one-go/source-end-confirm] unverified ' + JSON.stringify(stats));
    return stats;
  }
  stats.unverified = true;
  return stats;
}

// One browser-graph part of the Vocal chain, rendered piece by piece over `out`.
async function vmSplitMixGraphStage(out, sr, chain, sourceFrames, settings, onProgress) {
  const ch = [out.getChannelData(0), out.getChannelData(1)];
  return vmSplitGraphStage({
    inCh: ch, outCh: ch, sr, sourceFrames, totalFrames: out.length, settings, onProgress,
    render: (sf, tf, fill) => renderChainGraph(sr, chain, sf, tf, fill),
  });
}

// Step 2: the Vocal chain over the prepared buffer, as renderChain does it
// (graph part, app reverb, graph part...). Returns the same buffer.
async function renderSplitMixChain(prepared, sr, chain, onProgress) {
  const settings = vmSplitMixSettings();
  const out = prepared.buffer;
  const totalFrames = out.length;
  const reverbAt = [];
  chain.forEach((step, i) => { if (step && step.name === 'reverb') reverbAt.push(i); });
  if (reverbAt.length && (globalThis.VM_BROWSER_REVERB === true || typeof vmAppConvolveStereoBlocks !== 'function')) {
    throw vmSplitMixError('VM_SPLIT_MIX_UNSUPPORTED', 'このブラウザでは分割Mixを使えません');
  }
  const parts = reverbAt.length + 1;
  let done = 0;
  const report = (f) => { if (onProgress) onProgress((done + f) / parts); };
  const stats = { pieces: 0, retries: 0, confirmRenders: 0, confirmRetries: 0 };
  const add = (st) => {
    stats.pieces += st.pieces; stats.retries += st.retries;
    stats.confirmRenders += st.confirmRenders || 0; stats.confirmRetries += st.confirmRetries || 0;
  };
  let sourceFrames = prepared.sourceFrames;
  // The first part's dcBlock runs in the app over the whole buffer (input,
  // then silence), exactly as the usual path does it (src/dsp/dc-block.js);
  // the rest of that part then reads the whole buffer as its input.
  const firstPart = chain.slice(0, reverbAt.length ? reverbAt[0] : chain.length);
  const dcAt = vmLeadingDcBlockIndex(firstPart);
  let skip = null;
  if (dcAt >= 0) {
    skip = firstPart[dcAt];
    for (let ch = 0; ch < 2; ch++) vmApplyDcBlockInPlace(out.getChannelData(ch), sr, skip.params.cutoffHz);
    sourceFrames = totalFrames;
  }
  const part = (a, b) => chain.slice(a, b).filter((s) => s !== skip);
  let from = 0;
  for (const at of reverbAt) {
    add(await vmSplitMixGraphStage(out, sr, part(from, at), sourceFrames, settings, report));
    const params = chain[at].params;
    const impulse = await vmMixReverbImpulse(sr, params);
    await vmApplyMixReverb(out, out, impulse, 1 - params.mix * 0.5);
    sourceFrames = totalFrames;
    from = at + 1;
    done++;
  }
  add(await vmSplitMixGraphStage(out, sr, part(from), sourceFrames, settings, report));
  if (typeof console !== 'undefined') console.log('[split-mix]', stats);
  globalThis.VM_LAST_SPLIT_MIX_STATS = stats;
  return out;
}
