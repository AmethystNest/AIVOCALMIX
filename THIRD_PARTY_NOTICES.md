# Third-party notices

No third-party library code is bundled in AIVOCALMIX. The app's JavaScript and CSS were written for this project. The embedded WebAssembly modules were compiled from C whose source is not in the repository and whose origin is unconfirmed; their disassembly is in `wasm-src/` (see `wasm-src/README.md`). The items below are used by the app at runtime, only for development, or as references for algorithms.

## Loaded at runtime (not bundled)

| Item | Source | License |
|---|---|---|
| Shippori Mincho (font) | Google Fonts (`fonts.googleapis.com`) | SIL Open Font License 1.1 |
| JetBrains Mono (font) | Google Fonts | SIL Open Font License 1.1 |
| Inter (font) | Google Fonts | SIL Open Font License 1.1 |

The fonts are requested from Google Fonts by `index.html`; when offline or blocked, the browser falls back to system fonts.

## Development and test tools (not shipped)

| Item | Use | License |
|---|---|---|
| wabt 1.0.37 (npm) | `tools/wasm-sources.cjs`: disassemble / assemble the WebAssembly modules | Apache-2.0 |
| Playwright | browser tests in `tests/` | Apache-2.0 |
| http-server | local server for browser tests | MIT |
| libebur128 67b33ab | measured once to produce the loudness reference values recorded in `tests/loudness-reference-regression.cjs`; not included | MIT |

## Algorithm references (no code taken)

- **ITU-R BS.1770 / EBU R 128 and EBU Tech 3341**: K-weighting filter design, gating and loudness test signals. The K-weighting constants in `src/audio/loudness.js` are the standard design values, which libebur128 (MIT) also uses.
- **Matchering** (GPL-3.0): the ideas behind reference matching v2 (loudest sections, Mid/Side, smoothed spectral difference). `src/reference/reference-match-v2.js` was written independently and contains no Matchering code.
- **Plosive repair** (`src/dsp/plosive.js`): band-split detection and repair of low-frequency pops, a general technique used by de-plosive processors. Built from published methods only: the Linkwitz-Riley crossover (S. Linkwitz, R. Riley, 1976), biquad formulas from R. Bristow-Johnson's Audio EQ Cookbook, and forward-backward (zero-phase) filtering. No third-party code.
- **Tempo estimate** (`src/analysis/tempo.js`): onset strength from band-wise energy rises and its autocorrelation weighted toward 120 BPM on a log scale, after D. P. W. Ellis, "Beat Tracking by Dynamic Programming" (J. New Music Research, 2007), tempo-estimation part only. Written independently; no code from Ellis's or any other implementation.
- **Tempo-synced delay** (`src/dsp/tempo-delay.js`): ping-pong feedback delay with filtered repeats and envelope ducking, a general studio technique; biquads from the Audio EQ Cookbook. No third-party code.
- **Section-aware space** (`src/dsp/section-space.js`): reverb and delay returns scaled by the same energy-based section estimate as the existing section balance. No third-party code.
- **J. A. Moorer, "About This Reverberation Business" (Computer Music Journal, 1979)** and **J.-M. Jot, frequency-dependent reverberation time (1991-92)**: reverb impulses as exponentially decaying noise whose high band dies away faster than its low band. `buildReverbImpulse` in `src/dsp/cooperative-dsp.js` (D497) implements these published methods; no code taken.
- **Linkwitz-Riley crossover** and **R. Bristow-Johnson's Audio EQ Cookbook** biquad formulas: the band split inside the reverb impulse builder.
- **Y. Ephraim and D. Malah, "Speech enhancement using a minimum mean-square error short-time spectral amplitude estimator" (1984)**: the decision-directed signal-to-noise estimate and Wiener gain in the optional background noise reduction, `src/dsp/noise-reduction.js` (D498). The idea of learning the noise from the quiet parts of the take follows spectral gating as in **noisereduce** (MIT) and **speexdsp** (BSD); no code taken from either.
