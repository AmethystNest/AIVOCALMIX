// Diagnostic: where do pieces of the Harmony widen graph stop matching the one-go render?
const { chromium, webkit } = require('playwright');
const baseUrl = process.env.VM_SMOKE_BASE_URL || 'http://127.0.0.1:8765/';
(async () => {
  const name = process.env.VM_BROWSER || 'chromium';
  const browser = await ({ chromium, webkit }[name]).launch();
  const page = await browser.newPage();
  await page.goto(baseUrl + 'index.html');
  await page.waitForTimeout(800);
  const res = await page.evaluate(async () => {
    function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
    function voice(sr, seconds, seed, gain) {
      const r = rng(seed); const n = Math.round(sr * seconds); const x = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const t = i / sr, ph = t % 2.1; let v = 0;
        if (ph < 1.4) { const f = 262 * (1 + 0.25 * Math.floor((t / 2.1) % 3));
          for (let h = 1; h <= 8; h++) v += Math.sin(2 * Math.PI * f * h * t) / h;
          v *= 0.3 * Math.min(1, ph * 20) * (1 - 0.5 * ph / 1.4);
          if (ph % 0.35 < 0.01) v += 0.4 * (r() * 2 - 1);
        } else v = 0.001 * (r() * 2 - 1);
        x[i] = gain * v;
      }
      return x;
    }
    async function graph(sr, x, a, srcEnd, total, variant, gainLin) {
      const ctx = new OfflineAudioContext(2, total, sr);
      const sb = ctx.createBuffer(1, Math.max(1, srcEnd - a), sr);
      sb.getChannelData(0).set(x.subarray(a, srcEnd));
      const src = ctx.createBufferSource(); src.buffer = sb;
      let inp = src;
      if (gainLin !== 1) { const g = ctx.createGain(); g.gain.value = gainLin; src.connect(g); inp = g; }
      const merger = ctx.createChannelMerger(2);
      const wet = 0.65 * 0.5;
      const mk = (f1, f2, dt, ch) => {
        const dry = ctx.createGain(); dry.gain.value = 1 - wet; inp.connect(dry); dry.connect(merger, 0, ch);
        if (variant === 'dryOnly') return;
        const ap1 = ctx.createBiquadFilter(); ap1.type = 'allpass'; ap1.frequency.value = f1; ap1.Q.value = 0.7;
        const ap2 = ctx.createBiquadFilter(); ap2.type = 'allpass'; ap2.frequency.value = f2; ap2.Q.value = 0.7;
        const d = ctx.createDelay(0.05); d.delayTime.value = dt;
        const w = ctx.createGain(); w.gain.value = wet;
        inp.connect(ap1); ap1.connect(ap2); ap2.connect(d); d.connect(w); w.connect(merger, 0, ch);
      };
      mk(700, 1800, 0.009, 0); mk(950, 2400, 0.016, 1);
      if (variant !== 'dryOnly' && variant !== 'noDoubler') {
        for (const [t, ch] of [[0.023, 1], [0.031, 0]]) {
          const d = ctx.createDelay(0.1); d.delayTime.value = t;
          const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 5000; lp.Q.value = 0.7;
          const g = ctx.createGain(); g.gain.value = 0.18;
          inp.connect(d); d.connect(lp); lp.connect(g); g.connect(merger, 0, ch);
        }
      }
      if (variant === 'full' || variant === 'dryOnly' || variant === 'noDoubler') {
        const lim = ctx.createDynamicsCompressor();
        lim.threshold.value = -1.0; lim.ratio.value = 4; lim.attack.value = 0.01; lim.release.value = 0.15;
        merger.connect(lim); lim.connect(ctx.destination);
      } else merger.connect(ctx.destination);
      src.start();
      return ctx.startRendering();
    }
    const out = [];
    const sr = 44100;
    for (const gainLin of [0.8, 6]) {
      const x = voice(sr, 20, 3, 1);
      const n = x.length, total = n + Math.floor(0.08 * sr);
      for (const variant of ['full', 'noLimiter', 'noDoubler', 'dryOnly']) {
        const whole = await graph(sr, x, 0, n, total, variant, gainLin);
        const W = [whole.getChannelData(0), whole.getChannelData(1)];
        let peak = 0; for (const c of W) for (let i = 0; i < c.length; i++) peak = Math.max(peak, Math.abs(c[i]));
        for (const sSec of [2, 4.5, 10]) {
          const s = Math.round(sSec * sr / 128) * 128;
          for (const P of [0.5, 3, 6, 12]) {
            const pre = Math.round(P * sr / 128) * 128;
            const a = Math.max(0, s - pre);
            if (a === 0 && P > sSec) continue;
            const e = Math.min(total, s + 2 * sr);
            const r = await graph(sr, x, a, Math.min(n, e), e - a, variant, gainLin);
            let diff = 0, first = -1, max = 0;
            for (let ch = 0; ch < 2; ch++) {
              const rc = r.getChannelData(ch);
              for (let i = s - Math.round(0.25 * sr); i < e; i++) {
                const dv = rc[i - a] - W[ch][i];
                if (dv !== 0) { diff++; if (first < 0 || i < first) first = i; max = Math.max(max, Math.abs(dv)); }
              }
            }
            out.push({ gainLin, variant, peak: +peak.toFixed(3), sSec, P, diff, firstSec: first < 0 ? null : +(first / sr).toFixed(4), maxDb: max ? +(20 * Math.log10(max)).toFixed(1) : null });
          }
        }
      }
    }
    return out;
  });
  for (const r of res) console.log(JSON.stringify(r));
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
