// Measurement: how close the app-side convolver (src/dsp/app-convolver.js) is
// to the browser's ConvolverNode on the app's own room and plate impulses,
// and how long it takes. Prints, per sample rate and impulse: the largest
// difference (dBFS and dB below the reverb's own peak), the best-matching
// offset (0 means no added delay), and how many samples would change in a
// 16-bit and a 24-bit WAV. Also prints the seconds the app-side convolver
// needed per minute of stereo audio with both impulses. Fails only if the
// page errors or the segmented output of the app-side convolver is not
// identical to its one-go output.
const { chromium, webkit } = require('playwright');
const baseUrl = process.env.VM_SMOKE_BASE_URL || 'http://127.0.0.1:8765/';

(async () => {
  const name = process.env.VM_BROWSER || 'chromium';
  const browser = await ({ chromium, webkit }[name]).launch();
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(baseUrl + 'index.html');
  await page.waitForTimeout(800);

  const result = await page.evaluate(async () => {
    const out = { rows: [], speed: null, segmentedIdentical: null };
    let seed = 99;
    const rand = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 4294967296 * 2 - 1; };
    function signal(sr, seconds) {
      const n = Math.round(sr * seconds);
      const L = new Float32Array(n), R = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const t = i / sr;
        const env = (t % 3.1) < 2.2 ? 1 : 0;
        const f = 220 * (1 + 0.25 * Math.floor((t / 3.1) % 4));
        let s = 0;
        for (let h = 1; h <= 8; h++) s += Math.sin(2 * Math.PI * f * h * t) / (h * h);
        L[i] = env * (0.4 * s + 0.03 * rand());
        R[i] = env * (0.38 * s + 0.03 * rand());
      }
      return [L, R];
    }
    async function browserConvolve(L, R, sr, impulse) {
      const ctx = new OfflineAudioContext(2, L.length, sr);
      const buf = ctx.createBuffer(2, L.length, sr);
      buf.copyToChannel(L, 0); buf.copyToChannel(R, 1);
      const src = ctx.createBufferSource(); src.buffer = buf;
      const conv = ctx.createConvolver();
      const ir = ctx.createBuffer(2, impulse[0].length, sr);
      ir.copyToChannel(impulse[0], 0); ir.copyToChannel(impulse[1], 1);
      conv.buffer = ir;
      src.connect(conv); conv.connect(ctx.destination); src.start();
      const r = await ctx.startRendering();
      return [r.getChannelData(0), r.getChannelData(1)];
    }
    function compare(a, b, offset) {
      let maxDiff = 0, peak = 0, q16 = 0, q24 = 0;
      const len = a[0].length;
      for (let ch = 0; ch < 2; ch++) {
        for (let i = 0; i < len; i++) {
          const j = i + offset;
          const y = j >= 0 && j < len ? b[ch][j] : 0;
          const x = a[ch][i];
          peak = Math.max(peak, Math.abs(x));
          const d = Math.abs(x - y);
          if (d > maxDiff) maxDiff = d;
          const cx = Math.max(-1, Math.min(1, x)), cy = Math.max(-1, Math.min(1, y));
          if (Math.round(cx * 32767) !== Math.round(cy * 32767)) q16++;
          if (Math.round(cx * 8388607) !== Math.round(cy * 8388607)) q24++;
        }
      }
      return { maxDiff, peak, q16, q24 };
    }
    const db = (x) => (x > 0 ? +(20 * Math.log10(x)).toFixed(1) : null);

    for (const sr of [44100, 48000]) {
      const [L, R] = signal(sr, 20);
      const ctx = new OfflineAudioContext(2, 128, sr);
      for (const [character, decay] of [['room', 1.8 * 3], ['plate', 1.8 * 2], ['room', 0.4 * 3]]) {
        const realRandom = Math.random;
        Math.random = (() => { let s = 4242; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; })();
        const irBuf = await buildReverbImpulse(ctx, Math.max(decay, 0.3), 30, 2, character);
        Math.random = realRandom;
        const impulse = [irBuf.getChannelData(0).slice(), irBuf.getChannelData(1).slice()];
        const ref = await browserConvolve(L, R, sr, impulse);
        const prepared = vmPrepareAppImpulse(impulse, sr);
        const [mine] = await vmAppConvolveStereo(L, R, [prepared]);
        let best = null;
        const offsets = [];
        for (let o = -256; o < -16; o += 32) offsets.push(o);
        for (let o = -16; o <= 16; o++) offsets.push(o);
        for (let o = 32; o <= 256; o += 32) offsets.push(o);
        for (const off of offsets) {
          const c = compare(ref, mine, off);
          if (!best || c.maxDiff < best.c.maxDiff) best = { off, c };
        }
        const at0 = compare(ref, mine, 0);
        // Best single gain from ours to theirs, and what is left after it.
        let num = 0, den = 0;
        for (let ch = 0; ch < 2; ch++) for (let i = 0; i < L.length; i++) { num += ref[ch][i] * mine[ch][i]; den += mine[ch][i] * mine[ch][i]; }
        const gain = num / den;
        let resid = 0, residAt = 0, residSq = 0, residLate = 0;
        const half = Math.round(0.5 * sr);
        for (let ch = 0; ch < 2; ch++) for (let i = 0; i < L.length; i++) {
          const d = Math.abs(ref[ch][i] - gain * mine[ch][i]);
          residSq += d * d;
          if (d > resid) { resid = d; residAt = i; }
          if (i >= half && d > residLate) residLate = d;
        }
        // Where the largest leftover differences sit: the 5 worst 128-frame blocks.
        const blockErr = [];
        for (let i = 0; i < L.length; i += 128) {
          let m = 0;
          for (let ch = 0; ch < 2; ch++) for (let j = i; j < Math.min(L.length, i + 128); j++) m = Math.max(m, Math.abs(ref[ch][j] - gain * mine[ch][j]));
          blockErr.push([i, m]);
        }
        blockErr.sort((x, y) => y[1] - x[1]);
        const worstBlocks = blockErr.slice(0, 5).map(([i, m]) => `${(i / sr).toFixed(3)}s:${db(m)}`);
        // Same comparison per channel, to see whether only one side differs.
        const perCh = [0, 1].map((ch) => { let n2 = 0, d2 = 0; for (let i = 0; i < L.length; i++) { n2 += ref[ch][i] * mine[ch][i]; d2 += mine[ch][i] * mine[ch][i]; } return +(n2 / d2).toFixed(6); });
        out.rows.push({
          sampleRate: sr, impulse: `${character} ${(+decay).toFixed(1)} s`,
          maxDiffDb: db(at0.maxDiff), belowReverbPeakDb: at0.maxDiff > 0 ? +(20 * Math.log10(at0.peak / at0.maxDiff)).toFixed(1) : null,
          reverbPeakDb: db(at0.peak), bestOffset: best.off, bestGain: +gain.toFixed(6), gainPerChannel: perCh, maxDiffAfterGainDb: db(resid), afterGainAtSec: +(residAt / sr).toFixed(4), afterGainRmsDb: db(Math.sqrt(residSq / (2 * L.length))), afterGainPastHalfSecondDb: db(residLate), worstBlocks, changed16bit: at0.q16, changed24bit: at0.q24,
        });
      }
    }

    // Speed: 60 s of stereo audio with a room (5.4 s) and a plate (3.6 s) impulse.
    {
      const sr = 44100;
      const [L, R] = signal(sr, 60);
      const ctx = new OfflineAudioContext(2, 128, sr);
      const room = await buildReverbImpulse(ctx, 5.4, 30, 2, 'room');
      const plate = await buildReverbImpulse(ctx, 3.6, 30, 2, 'plate');
      const imps = [room, plate].map((b) => vmPrepareAppImpulse([b.getChannelData(0), b.getChannelData(1)], sr));
      const t0 = performance.now();
      const both = await vmAppConvolveStereo(L, R, imps);
      const t1 = performance.now();
      out.speed = +((t1 - t0) / 1000).toFixed(2);
      // Segmented (10 s segments) must equal one-go exactly.
      const runUp = vmAppConvolverRunUpFrames(imps);
      const block = imps[0].block;
      const seg = block * Math.round(10 * sr / block);
      let diff = 0;
      for (let s = 0; s < L.length; s += seg) {
        const e = Math.min(L.length, s + seg);
        const a = Math.max(0, s - runUp);
        const part = await vmAppConvolveStereo(L.subarray(a, e), R.subarray(a, e), imps, a);
        for (let q = 0; q < 2; q++) for (let ch = 0; ch < 2; ch++) {
          const p = part[q][ch], w = both[q][ch];
          for (let i = s; i < e; i++) if (p[i - a] !== w[i]) diff++;
        }
      }
      out.segmentedIdentical = diff === 0;
      out.segmentedDiff = diff;
      out.runUpSec = +(runUp / sr).toFixed(2);
    }
    return out;
  });

  if (errors.length) { console.error(errors); process.exit(1); }
  console.log(`App reverb vs ConvolverNode (${name}):`);
  for (const r of result.rows) console.log(JSON.stringify(r));
  console.log(`App convolver speed: ${result.speed} s per minute of stereo audio (room + plate, 44.1 kHz)`);
  console.log(`Segmented app convolver identical to one-go: ${result.segmentedIdentical} (diff ${result.segmentedDiff}, run-up ${result.runUpSec} s)`);
  await browser.close();
  if (!result.segmentedIdentical) process.exit(1);
})().catch((e) => { console.error(e); process.exit(1); });
