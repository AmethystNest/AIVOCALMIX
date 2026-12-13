// End check of the usual Harmony render (renderHarmonyMonoChain), in a real
// browser engine. The graph part whose input ends inside the render is
// rendered again from a run-up before the input end; the check keeps the
// one-go samples unless two renders agree on a different end (WebKit's
// source-end behaviour). Checks:
//  1. With the check, the samples equal the same render without it, unless
//     the check replaced the end (then only from its start point on), for
//     the usual, transient-boost and no-reverb chains at 44.1k and 48k.
//  2. Every check settles (no "unverified").
//  3. Prints the extra time for a 60 s Harmony and the counted memory.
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
    const out = { rows: [], fails: [], timing: [] };
    function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
    function voice(sr, seconds, seed, gain) {
      const r = rng(seed);
      const n = Math.round(sr * seconds);
      const x = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const t = i / sr, ph = t % 2.1;
        let v = 0;
        if (ph < 1.4) {
          const f = 262 * (1 + 0.25 * Math.floor((t / 2.1) % 3));
          for (let h = 1; h <= 8; h++) v += Math.sin(2 * Math.PI * f * h * t) / h;
          v *= 0.3 * Math.min(1, ph * 20) * (1 - 0.5 * ph / 1.4);
          if (ph % 0.35 < 0.01) v += 0.4 * (r() * 2 - 1);
        } else v = 0.001 * (r() * 2 - 1);
        x[i] = gain * v;
      }
      return x;
    }
    const base = [
      { name: 'highpass', params: { cutoffHz: 180 } },
      { name: 'peakingEq', params: { freqHz: 2200, gainDb: -2.5, q: 1.3 } },
      { name: 'peakingEq', params: { freqHz: 9000, gainDb: -2, q: 0.8 } },
      { name: 'compressor', params: { thresholdDb: -24, ratio: 7, attackMs: 4, releaseMs: 80 } },
    ];
    const reverb = { name: 'reverb', params: { mix: 0.35, decay: 0.6, predelayMs: 25, character: 'hall' } };
    const chains = {
      usual: [...base, reverb],
      boost: [...base, { name: 'transientBoost', params: { boostDb: 4 } }, reverb],
      noReverb: base,
    };
    const fresh = (chain) => chain.map((s) => ({ name: s.name, params: Object.assign({}, s.params) }));
    async function render(x, sr, chain, check) {
      globalThis.VM_ONE_GO_CONFIRM = check ? undefined : false;
      globalThis.VM_HARMONY_ONE_GO_CONFIRMS = [];
      try {
        const t0 = performance.now();
        const b = await renderHarmonyMonoChain(x, sr, fresh(chain));
        return { data: b.getChannelData(0), sec: (performance.now() - t0) / 1000, confirms: globalThis.VM_HARMONY_ONE_GO_CONFIRMS };
      } finally { globalThis.VM_ONE_GO_CONFIRM = undefined; globalThis.VM_HARMONY_ONE_GO_CONFIRMS = undefined; }
    }
    function cmp(a, b) {
      if (a.length !== b.length) return { diff: -1 };
      let diff = 0, first = -1, max = 0;
      for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) { diff++; if (first < 0) first = i; max = Math.max(max, Math.abs(a[i] - b[i])); }
      return { diff, first, maxDb: max > 0 ? +(20 * Math.log10(max)).toFixed(1) : null };
    }
    for (const sr of [44100, 48000]) {
      const x = voice(sr, 20, 3 + sr % 7, 1);
      for (const [label, chain] of Object.entries(chains)) {
        const ref = await render(x, sr, chain, false);
        const got = await render(x, sr, chain, true);
        let c = cmp(ref.data, got.data);
        // The render without the check can itself hit the source-end
        // behaviour; then compare with a second render without the check.
        if (c.diff !== 0 && !got.confirms.some((s) => s.replaced)) {
          const again = cmp((await render(x, sr, chain, false)).data, got.data);
          if (again.diff === 0) c = Object.assign(again, { refVaried: true, firstRef: c });
        }
        const replaced = got.confirms.some((s) => s.replaced);
        const unverified = got.confirms.filter((s) => s.unverified).length;
        const row = { sampleRate: sr, chain: label, frames: ref.data.length, checks: got.confirms.length,
          checked: got.confirms.filter((s) => s.checked).length, replaced, unverified, renders: got.confirms.reduce((n, s) => n + s.renders, 0), ...c };
        out.rows.push(row);
        const expectedChecks = label === 'boost' ? 2 : 1;
        if (got.confirms.length !== expectedChecks) out.fails.push(`${sr} ${label}: ${got.confirms.length} checks`);
        if (unverified) out.fails.push(`${sr} ${label}: unverified`);
        if (c.diff !== 0 && !replaced) out.fails.push(`${sr} ${label}: samples changed without a replaced end`);
        // A replaced end starts no earlier than one second before the input end.
        if (c.diff > 0 && replaced && c.first < x.length - sr - 128) out.fails.push(`${sr} ${label}: changed before the end piece`);
      }
    }
    // 3. Cost for a 60 s Harmony (usual chain), and the counted memory.
    const sr = 48000;
    const long = voice(sr, 60, 11, 1);
    const off = await render(long, sr, chains.usual, false);
    const on = await render(long, sr, chains.usual, true);
    out.timing.push({ sampleRate: sr, seconds: 60, withoutCheckSec: +off.sec.toFixed(2), withCheckSec: +on.sec.toFixed(2),
      extraPct: +((on.sec / off.sec - 1) * 100).toFixed(1), renders: on.confirms.reduce((n, s) => n + s.renders, 0) });
    const fake = { sampleRate: sr, length: sr * 360, duration: 360, numberOfChannels: 2 };
    const est = estimateHarmonyRenderPeakMemory(fake, sr);
    out.memory = { minutes: 6, sampleRate: sr, peakMiB: +(est.peakBytes / 1048576).toFixed(1), endCheckMiB: +(est.endCheckBytes / 1048576).toFixed(1) };
    if (!(est.endCheckBytes > 0)) out.fails.push('end check not counted');
    return out;
  });

  console.log(`Usual Harmony render with and without the end check (${name}):`);
  result.rows.forEach((r) => console.log(JSON.stringify(r)));
  result.timing.forEach((t) => console.log('timing:', JSON.stringify(t)));
  console.log('memory:', JSON.stringify(result.memory));
  await browser.close();
  if (errors.length) { console.error('page errors:', errors); process.exit(1); }
  if (result.fails.length) { console.error('FAIL:', result.fails.join(', ')); process.exit(1); }
  console.log('Harmony end check keeps the samples');
})().catch((e) => { console.error(e); process.exit(1); });
