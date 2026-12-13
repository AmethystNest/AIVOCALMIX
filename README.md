# AI VocalMIX D415 Modular Development
Baseline: v80-D414-STABLE (unchanged in `legacy-d414/`).

First rule: structure before behavior. Preserve UI, analysis formulas, MIX decisions, DSP order/parameters,
Preview and Export behavior while extracting modules incrementally.

First extraction: `src/navigation-guard.js` (independent of DSP initialization).
Planned boundaries: state / audio / dsp / ui / workers / wasm / styles / tests.
Worker/AudioWorklet moves require measured bottlenecks first. iPhone Safari remains primary.


## D416
Extracted independent shell/lifecycle code before touching the large application/DSP script:
- ui/hard-reset.js
- pwa/lifecycle.js
- audio/context-lifecycle.js
- ui/page-lifecycle.js
- ui/viewport-keyboard.js
- pwa/mobile-resilience.js
- audio/export-memory-preflight.js

The main application/DSP script remains intact to minimize regression risk.


## D417
Extracted pure WAV codec primitives to `src/audio/wav-codec.js`. Main DSP/render/export orchestration remains in the main app script.

## D418 development
Moved the AudioBuffer-to-WAV adapter into `src/audio/wav-codec.js` without changing its body. Added all external scripts to the versioned service worker app shell so a first online load can reopen offline. `tests/static-check.cjs` checks JavaScript syntax and duplicate IDs. `tests/smoke.cjs` exercises the browser path from upload through WAV export and offline reload against a local server on port 8765. Chrome/Chromium coverage does not establish iPhone Safari compatibility.

## D419 development
Extracted Harmony render and final export memory preflight calculations/guards to `src/audio/render-memory-preflight.js` without changing their bodies. The module is loaded before the main application script and is included in the versioned PWA app shell.

## D420 development
Extracted the upload file reader and Web Audio decode helpers to `src/audio/upload-decode.js` without changing their bodies. Upload UI/state orchestration remains in the main app script. The new helper is loaded before the main application script and cached in the versioned PWA app shell.

## iOS file picker compatibility integration
Removed `accept="audio/*"` from all four native file inputs (Vocal, Instrumental, Harmony, Reference) so iOS Files can select GarageBand WAV files. After selection, `setupDrop` checks the file extension against WAV/WAVE/MP3/M4A/AAC/AIF/AIFF/FLAC/OGG/OPUS/CAF and displays an error for unsupported files. Audio decoding still decides actual format support. Existing deferred iOS mono conversion, waveform fallback, and the upload decode helper are retained. Bumped the app shell cache to `v80-d421-ios-file-picker-shell`. Safari file selection and the complete audio pipeline require device testing.

## iOS picker click guard
Guarded bubbling native file-input clicks in `setupDrop` to avoid reopening the picker when the card delegates to `input.click()`. Added `tests/upload-picker-regression.cjs` for all four unrestricted inputs, picker delegation, and unsupported-file rejection. Updated app shell cache to `v80-d422-ios-file-picker-guard-shell`. The real iOS file picker and full audio pipeline still require device/browser testing.

## YouTube mastering distortion prevention
The YouTube export now prioritizes preserving transients over reaching -14 LUFS: limits gain using measured input true peak, avoids a second full-song lookahead limiter, and uses a -1.5 dBTP final ceiling. If the loudness target requires excessive boosting, the export remains quieter and reports that gain was limited. Added `tests/youtube-master-regression.cjs` with synthetic loud and quiet inputs. Cache bumped to `v80-d423-youtube-master-safety-shell`. Actual listening tests and browser export QA remain necessary.

## iPhone WAV preflight (D438)

PCM and WAVE_FORMAT_EXTENSIBLE WAV files are inspected from at most the first 1 MiB before the full file is read and decoded. The app estimates decoded AudioBuffer memory and rejects files that exceed the current device limits. Unknown/compressed WAV encodings continue through the existing decoder and post-decode checks. No analysis or DSP behavior was changed.

Automated Chromium coverage includes WAV preflight invocation, upload through MIX/Preview/WAV Export, Preview/Export sample comparison, and existing mastering/export regression tests. Physical iPhone Safari behavior remains unverified.

## M0-M2 (development baseline, no DSP change)

Plan: `docs/OSS_RESEARCH_TECH_SELECTION.md`.

- Service worker install no longer stalls over HTTP/1.1: each app-shell body is read before waiting on the rest (the all-or-nothing cache update is unchanged). `tests/smoke.cjs` accepts 44.1 or 48 kHz Preview renders (the AudioContext rate depends on the device).
- M0: `tests/baseline-metrics.cjs` records sizes, stage timings, heap peak, the analysis/decision snapshot and WAV hashes for a fixed synthetic input (`docs/baseline/chromium.json`). With `Math.random`/`crypto.getRandomValues` seeded in the page, output is bit-identical between runs; `--check` compares a run with the baseline.
- M1: the seven embedded WASM modules are disassembled into `wasm-src/*.wat`; `npm run wasm:verify` checks they still assemble to the embedded bytes. The original C source is not in the repository.
- M2: `tests/loudness-reference-regression.cjs` checks LUFS/True Peak against EBU Tech 3341 cases, analytic sines, libebur128 and a high-precision True Peak reference. Results: `docs/M2_LOUDNESS_REFERENCE.md`.
- K-weighting fix: the second K-weighting stage now uses the BS.1770 numerator `[1, -2, 1]` (it was normalised, so LUFS read about 0.04 LU low). Integrated LUFS matches libebur128; the YouTube master lands on -14.00 instead of about -13.95 LUFS. Cache bumped to `v80-d442-lufs-kweight-fix`.

Running the tests locally: `npm install`, serve the repository on port 8765 (e.g. `npx http-server -p 8765 -c-1 .`), then `node tests/<name>.cjs`. Browser tests need Playwright (global install). Chromium results do not establish iPhone Safari behaviour.

## M3 (structure only, no behaviour change)

- MIX decision layer (`DEFAULT_MIX_RULES` … `optimizeProcessingBudget`: presets, rules, `decideChain`, safety caps, processing budget) moved verbatim to `src/decision/mix-decision.js`, loaded before the main app script and cached in the app shell (`v80-d443-decision-module`).
- `tests/mix-decision-regression.cjs` runs the module in Node against `tests/fixtures/mix-decision.json`: analysis results from four synthetic inputs x 21 setting combinations (84 cases, 34 distinct chains), recorded from the app before the move. `--record` re-records it; do that only for intended decision changes.
- Analysis layer moved verbatim: FFT/window/spectrum/RMS/dBFS helpers (`nextPow2` … `dbfs`) to `src/analysis/spectrum-core.js`; `analyze`, `analyzeRelative`, `analyzeHarmonySummary`, the harmony analysis proxy and the peak/RMS WASM helpers to `src/analysis/vocal-analysis.js`. They still call `yieldToBrowser`, `vmDecodeBase64Bytes` and `vmWasmGlobalNumber` from the app script at call time. Cache `v80-d444-analysis-module`.
- `tests/analysis-regression.cjs` runs the analysis layer in Node on the same four inputs and compares with the analysis results recorded from Chromium (numbers within 1e-12 relative: Node and Chromium V8 differ in the last bit of Math.cos/sin/hypot). It reproduces Chromium's 16-bit decode (float32 `n/32768` for negative, `n/32767` for positive samples, measured).
- Moving code between scripts is only safe when the moved names are not declared twice (the later declaration wins inside one script). Current duplicate: `estimateAudioBufferBytes` (twice in the app script).

## M4 (structure only, no behaviour change)

Further verbatim moves out of the app script (each re-inserts to the previous `index.html` exactly, loads standalone, runs before the app script and is in the app shell; cache `v80-d448-render-export-modules`):

| File | Contents |
|---|---|
| `src/dsp/sample-dsp.js` | sample-array DSP, biquads, lookahead limiter, dither, DSP/clip-stats WASM |
| `src/dsp/cooperative-dsp.js` | reverb impulse, saturation, gain riding, yielding mono/stereo stages, precision de-esser/compressor |
| `src/audio/loudness.js`, `sample-peak.js`, `hq-resampler.js`, `true-peak.js` | LUFS, sample peak, export resampler, true peak and gain helpers (with their WASM) |
| `src/harmony/harmony-analysis.js` | harmony presets, timing analysis/correction, `decideHarmonyChain` |
| `src/render/vocal-render.js`, `harmony-render.js` | `applyPreProcessingSteps`/`renderChain`, harmony rendering, `mixTwoBuffers` |
| `src/export/youtube-master.js`, `premaster.js` | YouTube mastering, Fire Lit premaster |

The baseline now also runs the flow with a synthetic harmony stem (recorded on unchanged code before the harmony move). What remains in the app script is state, UI, preview, FX region editing and export orchestration, which reads `state` and the DOM directly.

## M5 (CSS, no visual change)

The inline `<style>` blocks moved verbatim into `styles/app.css`, `styles/patches-d4-d42.css` and `styles/patches-d46-d439.css`, linked at the original positions (cache `v80-d449-external-css`). `tests/visual-regression.cjs` compares computed styles and screenshots of every screen before and after a CSS change. Details and two open findings (an unclosed `@media` block, an unused 227 KB image on phones): `docs/M5_CSS.md`.

## Release procedure (versioned assets)

`index.html` is fetched network-first, but `src/` and `styles/` files are served cache-first by the service worker. So that a new `index.html` never runs with the previous release's scripts or styles, their URLs carry `?v=<cache version>`:

1. Bump `CACHE_NAME` in `service-worker.js`.
2. `node tools/asset-version.cjs` (stamps every `./src/` and `./styles/` URL in `index.html` and `APP_SHELL`).
3. `node tests/app-shell-consistency.cjs` checks that every loaded asset is stamped and listed in `APP_SHELL`, every `APP_SHELL` file exists and no script in `src/` is unreferenced.

Verified in Chromium: after installing one release and serving a changed `src/` file with a new cache name, the page runs the new file when the URLs are re-stamped and the old cached file when they are not.

## M6 (reference matching v2, off by default)

新方式(試験的) in the reference-matching panel switches to `src/reference/reference-match-v2.js` (loudest sections, Mid/Side, smoothed curve, linear-phase FIR). Off, the existing method is unchanged. Also fixed: loading a reference no longer marks the Mix result as stale, and an applied correction now reaches Preview and all exports. Details: `docs/M6_REFERENCE_MATCH_V2.md`.

## CI (GitHub Actions)

`.github/workflows/tests.yml` runs on every push and pull request:

- Node: static/consistency checks (`static-check`, `app-shell-consistency`, `declaration-uniqueness`, `wasm-sources`) and the logic regressions.
- Browser, Chromium and WebKit: smoke (full flow, all exports, offline start), source replacement, loudness/true peak reference, reference matching v2 evaluation and UI flow; Chromium also checks the bit-exact baseline. WebKit is the closest engine to iPhone Safari available in CI, not a substitute for a device.

Locally: `npm ci`, `npx playwright install chromium webkit`, serve on port 8765, then `VM_BROWSER=webkit node tests/smoke.cjs` (etc.). `VM_SMOKE_OFFLINE=server` makes the smoke test run and stop its own server for the offline check.

Fixed while setting it up: the page no longer reloads itself when the service worker first takes control on a first visit (updates still reload via 更新する), and reference matching v2 convolves in JS because WebKit's ConvolverNode left a ~1 % error.

## Final limiter: smooth attack, stereo link (cache v91)
The limiter lowered the gain in a single sample when a peak entered the 5 ms lookahead, a step that spreads into broadband noise on tonal material, and limited each channel on its own, so a one-sided peak shifted the stereo image. The window minimum is now averaged over the lookahead (a ramp that ends at the peak, so the ceiling still holds) and both channels are detected together. On a 1 kHz tone with about 5 dB of reduction the noise away from the tone drops from about -48 dB to -84 dB (`tests/limiter-quality.cjs`, which fails on the old code). Exports where the limiter does not engage (normal, premaster in the baseline) are unchanged; where it engages the difference is 38-54 dB below the signal and the peaks match. The bit-exact baseline in `docs/baseline/chromium.json` was re-recorded for this intended change.

## iPhone export memory: no second song build (cache v92)
Normal export used to build the whole song again (vocal + harmony + instrumental + limiter) next to the song Mix/FX had already rendered, and the iPhone memory check (260 MB) therefore refused songs longer than about two minutes. Normal export now uses the kept song when it is provably what a new build would give: each default build records its inputs (buffer identities, instrumental treatment, ducking/section-balance settings) and exact checksums of the inputs and the result, and export rechecks both. The True Peak safety gain is recorded as gain steps and applied to each chunk as it is read, the sample-rate conversion and the post-conversion True Peak check run block by block, and the blocks go straight into the WAV encoder, so the kept song is never copied or modified. The WAV is byte-identical to the old path (`tests/export-reuse-equivalence.cjs`, repeatable dither). The memory estimate for this path is the kept song plus the WAV parts, so 5-minute songs fit at 44.1/48 kHz, 16/24-bit on iPhone (7 minutes at 44.1 kHz/24-bit is still refused). YouTube, reference-corrected exports and a changed song still build the song again under the unchanged estimate.

Where the song is still built (Mix/FX render, YouTube, premaster), fewer full-length copies are made: the final limiter works in place on the freshly rendered mix and builds the stereo-linked window once (`tests/limiter-inplace-equivalence.cjs`, bit-identical in WASM and JS), ducking and section balance write into buffers rendered for that call, and same-rate stereo buffers are fed to OfflineAudioContext without an extra copy. Not measured on an iPhone yet.

## Faster long processing: yield only when due (cache v93)
Chunk loops used to wait for a frame (`yieldToBrowser()`, requestAnimationFrame + setTimeout) after every chunk, and M7 measured an export spending about 9 of 11.7 s in those waits. The 74 waits inside chunk loops (DSP, true peak, resampling, WAV encoding, combine, analysis) now call `yieldToBrowserIfDue()`, which yields only after about 32 ms of work since the last yield. Status messages are still painted, and the waits before heavy steps are unchanged. Only scheduling changes, so the output is bit-identical (the Chromium baseline is not re-recorded). Speed on an iPhone is not measured yet.

## Lighter loading on phones (cache v94)
`index.html` carried the same 185 KB home mascot image twice as inline data, and `styles/app.css` carried a 227 KB background image that a later stylesheet always overrides (it never appeared on any screen). The mascot is now one cached file, `assets/home-mascot-d472.png` (same image bytes, added to the app shell for offline use), and the unused background declaration is gone: `index.html` 645 KB → 275 KB, `styles/app.css` 259 KB → 32 KB. The page should look the same; this has not been compared on a device.

## Premaster no longer lowers the kept vocal (cache v95)
For a project with no harmony and no instrumental, the unmastered premaster is the kept vocal buffer itself. At the same sample rate the premaster export passed that buffer straight to the in-place -4 dBTP headroom gain, so every premaster export left the kept vocal quieter, and later renders and exports used the quieter vocal. `vmPremasterAtTargetRate` now copies the buffer in exactly that case (no copy when the mix was freshly built or the rate changes). The premaster WAV is unchanged (`tests/premaster-keeps-vocal.cjs`).

YouTube and premaster exports still allow about 2 minutes on iPhone. Both need the full song built again at export (YouTube with a -1.5 dBTP limiter, premaster with no limiter), which the kept -0.3 dBTP song cannot give without changing the sound, and the build itself is the memory peak.

## Segmented YouTube and premaster export (cache v96)
When a YouTube or premaster export is over the phone memory limit for the one-go build, the app now builds the song a few seconds at a time (`src/export/segmented-export.js`) and streams it straight into the measurements and the WAV encoder, so only the kept song and the WAV parts stay in memory. Every value the one-go export computes over the whole song (true peak, loudness and the gain steps that follow from them) takes its own pass over the song, so the song is built again for each pass: slower, same file.

- **Same file:** the JS steps (ducking, section balance, final limiter, gain steps, loudness, true peak, sample-rate conversion, WAV encoding) carry their state from segment to segment with the same arithmetic. The browser's render steps (the safety compressor in `mixTwoBuffers`, the instrumental high shelf) are rendered from a 0.75 s run-up before each 3 s segment. Each segment checks the end of its run-up against the samples the previous segment kept, retries with a 1 s and then 1.5 s run-up on any difference, and stops the export (`VM_SEGMENT_MISMATCH`, nothing saved) if a difference remains. `tests/segmented-export-equivalence.cjs` (Node) and `tests/segmented-export-browser.cjs` (Chromium, WebKit) compare the downloads byte for byte with the usual export.
- **When it runs:** only when the one-go build would be refused for memory and the segmented estimate fits. Not used with a reference correction, a stem at another sample rate, or without the WASM true peak and resampler kernels; the usual export runs (or reports the memory limit) as before. Normal export is unchanged.
- **Length on iPhone (app estimate, not measured on a device):** 16-bit about 6.6 min at 44.1 kHz and 6.0 min at 48 kHz; 24-bit about 5.7 and 5.2 min.
- **Still limited before export:** decoding the inputs (300 MB, about 4.7 min for three stereo stems), the Mix render (180 MB) and the harmony render (260 MB) are still built in one piece, so a 6-minute project on iPhone still stops at those steps until they are split too. Their reverbs (convolution) may not split into identical samples, so that needs a separate decision.
