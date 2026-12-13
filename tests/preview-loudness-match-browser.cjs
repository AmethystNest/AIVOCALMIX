// D494 Preview loudness matching in a real browser engine:
//  1. vmPreviewMatchFor gives the louder of Before/After a cut equal to the
//     difference measured by the app's own LUFS meter, and 0 dB to the other.
//  2. playFrom with the option on routes the louder song through a gain of
//     that size; with it off, or for the quieter song, or for a stem review
//     player, the source is connected straight to the destination as before.
//  3. An offline render through the same gain brings the louder song to the
//     quieter one's loudness within 0.05 LU.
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

  const r = await page.evaluate(async () => {
    const out = { fails: [] };
    const sr = audioCtx.sampleRate;
    function make(chs, amp, seed) {
      const n = Math.round(sr * 8);
      const b = audioCtx.createBuffer(chs, n, sr);
      let s = seed >>> 0;
      for (let ch = 0; ch < chs; ch++) {
        const x = b.getChannelData(ch);
        for (let i = 0; i < n; i++) {
          s = (s * 1664525 + 1013904223) >>> 0;
          x[i] = amp * (0.7 * Math.sin(2 * Math.PI * 220 * i / sr + ch) + 0.3 * (s / 4294967296 * 2 - 1));
        }
      }
      return b;
    }
    const lufsOf = async (b) => {
      const chs = []; for (let c = 0; c < b.numberOfChannels; c++) chs.push(b.getChannelData(c));
      if (chs.length === 1) chs.push(chs[0]);
      return (await computeIntegratedLufsCooperative(chs, b.sampleRate)).lufs;
    };
    const before = make(1, 0.2, 7);   // quiet, mono (vocal-only Before)
    const after = make(2, 0.8, 11);   // louder, stereo
    state.beforeBuffer = before;
    window.getLatestSongBuffer = () => after;
    window.ensureAudioContextReady = async () => 'running';
    const box = document.getElementById('previewLoudnessMatch');
    box.checked = true;

    const lb = await lufsOf(before), la = await lufsOf(after);
    out.lb = lb; out.la = la;
    const ma = await vmPreviewMatchFor(after), mb = await vmPreviewMatchFor(before);
    out.ma = ma.gainDb; out.mb = mb.gainDb;
    if (Math.abs(ma.gainDb - (lb - la)) > 1e-9) out.fails.push(`after gain ${ma.gainDb} vs ${lb - la}`);
    if (mb.gainDb !== 0) out.fails.push(`before gain ${mb.gainDb}`);

    const proto = AudioBufferSourceNode.prototype;
    const origConnect = proto.connect;
    let last = null;
    proto.connect = function (dest, ...rest) { last = dest; return origConnect.call(this, dest, ...rest); };
    const playAndSee = async (buf, display) => {
      last = null;
      await playFrom(buf, 0, display);
      const seen = last; stopPlayback();
      return seen;
    };
    let d = await playAndSee(after);
    if (!(d instanceof GainNode)) out.fails.push('after not through gain');
    else {
      out.gain = d.gain.value;
      const want = Math.pow(10, ma.gainDb / 20);
      if (Math.abs(d.gain.value - want) > 1e-6) out.fails.push(`gain value ${d.gain.value} vs ${want}`);
    }
    d = await playAndSee(before);
    if (d !== audioCtx.destination) out.fails.push('before not straight to destination');
    d = await playAndSee(after, STEM_REVIEW_DISPLAY);
    if (d !== audioCtx.destination) out.fails.push('stem review not straight to destination');
    box.checked = false;
    d = await playAndSee(after);
    if (d !== audioCtx.destination) out.fails.push('option off not straight to destination');
    proto.connect = origConnect;

    // 3. Offline: after through the same gain measures like before.
    const off = new OfflineAudioContext(2, after.length, sr);
    const src = off.createBufferSource(); src.buffer = after;
    const g = off.createGain(); g.gain.value = Math.pow(10, ma.gainDb / 20);
    src.connect(g); g.connect(off.destination); src.start();
    const matched = await off.startRendering();
    out.lm = await lufsOf(matched);
    if (Math.abs(out.lm - lb) > 0.05) out.fails.push(`matched ${out.lm} vs before ${lb}`);
    return out;
  });

  console.log(`[${name}] Before ${r.lb.toFixed(2)} LUFS, After ${r.la.toFixed(2)} LUFS, After cut ${r.ma.toFixed(2)} dB (gain ${r.gain}), Before cut ${r.mb} dB, After matched ${r.lm.toFixed(2)} LUFS`);
  await browser.close();
  if (errors.length) { console.error('page errors:', errors); process.exit(1); }
  if (r.fails.length) { console.error('FAIL', r.fails); process.exit(1); }
  console.log(`[${name}] preview loudness match browser: OK`);
})().catch((e) => { console.error(e); process.exit(1); });
