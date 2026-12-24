// D501: the ducking lowers only the instrumental's presence band.
// With a constant gain g the ducked signal x + (g - 1) * band(x) is a dip of
// depth g at the band centre that boosts no frequency; the bass and the top
// keep their level. Chains without lowHz/highHz keep the old whole-band duck.
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const ctx = { Math, console };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'src/dsp/sample-dsp.js'), 'utf8') + '\nthis.api = { vmCreateDuckBand, vmDuckBandStep };', ctx);
const { vmCreateDuckBand, vmDuckBandStep } = ctx.api;

const sr = 48000, g = 0.5, params = { lowHz: 1000, highHz: 5000 };
function response(f) {
  const band = vmCreateDuckBand(2, sr, params);
  let e = 0, ei = 0;
  for (let i = 0; i < sr; i++) {
    const x = Math.sin(2 * Math.PI * f * i / sr);
    const yL = x + (g - 1) * vmDuckBandStep(band, 0, x);
    vmDuckBandStep(band, 1, -x); // the other channel has its own state
    if (i >= sr / 2) { e += yL * yL; ei += x * x; }
  }
  return 10 * Math.log10(e / ei);
}
const rows = [40, 100, 250, 500, 1000, 1500, 2236, 3000, 5000, 8000, 12000, 18000].map((f) => [f, response(f)]);
for (const [f, db] of rows) assert.ok(db <= 0.01, `no boost at ${f} Hz (${db.toFixed(3)} dB)`);
const at = (f) => rows.find((r) => r[0] === f)[1];
assert.ok(Math.abs(at(2236) - 20 * Math.log10(g)) < 0.05, `full depth at the centre (${at(2236).toFixed(2)} dB)`);
assert.ok(at(100) > -0.1 && at(40) > -0.05, 'bass keeps its level');
assert.ok(at(18000) > -0.2, 'top keeps its level');
assert.equal(vmCreateDuckBand(2, sr, { amount: 0.35 }), null, 'no band params: whole-band duck as before');
assert.equal(vmCreateDuckBand(2, 8000, params), null, 'band above Nyquist: whole-band duck');
console.log('Presence-band ducking PASS (' + rows.map(([f, d]) => `${f}Hz ${d.toFixed(2)}`).join(', ') + ')');
