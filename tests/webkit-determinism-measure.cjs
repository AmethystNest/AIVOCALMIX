// Measurement only (not a pass/fail test): how often the same render gives
// different samples, per stage of the short-reverb Mix chain, in this engine.
const { chromium, webkit } = require('playwright');
const baseUrl = process.env.VM_SMOKE_BASE_URL || 'http://127.0.0.1:8765/';
(async () => {
  const name = process.env.VM_BROWSER || 'chromium';
  const browser = await ({ chromium, webkit }[name]).launch();
  const page = await browser.newPage();
  await page.goto(baseUrl + 'index.html');
  await page.waitForTimeout(800);
  const result = await page.evaluate(async () => {
    const out = {};
    let noise = 3;
    const rand = () => { noise = (noise * 1103515245 + 12345) >>> 0; return noise / 4294967296 * 2 - 1; };
    const sr = 48000, n = sr * 40;
    const L = new Float32Array(n), R = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const t = i / sr, env = (t % 3.1) < 2.2 ? 1 : 0, f = 220 * (1 + 0.25 * Math.floor((t / 3.1) % 4));
      let s = 0; for (let h = 1; h <= 8; h++) s += Math.sin(2 * Math.PI * f * h * t) / (h * h);
      L[i] = env * (0.5 * s + 0.03 * rand()); R[i] = env * (0.48 * s + 0.03 * rand());
    }
    const total = n + 2 * sr;
    const cmp = (a, b) => {
      let diff = 0, first = -1, last = -1, max = 0;
      for (let ch = 0; ch < 2; ch++) { const x = a.getChannelData(ch), y = b.getChannelData(ch);
        for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) { diff++; if (first < 0 || i < first) first = i; last = Math.max(last, i); max = Math.max(max, Math.abs(x[i] - y[i])); } }
      return diff ? { diff, firstSec: +(first / sr).toFixed(3), lastSec: +(last / sr).toFixed(3), maxDb: +(20 * Math.log10(max)).toFixed(1) } : null;
    };
    async function repeat(label, fn, times) {
      const ref = await fn(); const rows = [];
      for (let k = 1; k < times; k++) { const c = cmp(ref, await fn()); if (c) rows.push(Object.assign({ run: k }, c)); }
      out[label] = { times, differing: rows.length, rows };
    }
    const comp = [{ name: 'compressor', params: { thresholdDb: -18, ratio: 3, attackMs: 10, releaseMs: 100 } }];
    const lim = [{ name: 'limiter', params: { ceilingDb: -1 } }];
    const fill = (buf) => { buf.copyToChannel(L, 0); buf.copyToChannel(R, 1); };
    const loud = (buf) => { const a = buf.getChannelData(0), b = buf.getChannelData(1); for (let i = 0; i < n; i++) { a[i] = L[i] * 2; b[i] = R[i] * 2; } };
    const full = (buf) => { const a = buf.getChannelData(0), b = buf.getChannelData(1); for (let i = 0; i < n; i++) { a[i] = L[i] * 2; b[i] = R[i] * 2; } };
    await repeat('compressor, input ends', () => renderChainGraph(sr, comp, n, total, fill), 15);
    await repeat('limiter, full-length input', () => renderChainGraph(sr, lim, total, total, full), 15);
    await repeat('limiter, input ends', () => renderChainGraph(sr, lim, n, total, loud), 15);
    const chain = [
      { name: 'highpass', params: { cutoffHz: 100 } },
      { name: 'compressor', params: { thresholdDb: -18, ratio: 3, attackMs: 10, releaseMs: 100 } },
      { name: 'reverb', params: { decay: 0.12, predelayMs: 3, mix: 0.03 } },
      { name: 'limiter', params: { ceilingDb: -1 } },
    ];
    const fresh = () => chain.map((s) => ({ name: s.name, params: Object.assign({}, s.params) }));
    await repeat('renderChain shortReverb', () => renderChain(L, R, sr, fresh()), 12);
    return out;
  });
  for (const [k, v] of Object.entries(result)) console.log(name, k, JSON.stringify(v));
  await browser.close();
})().catch((e) => { console.error(e); process.exit(0); });
