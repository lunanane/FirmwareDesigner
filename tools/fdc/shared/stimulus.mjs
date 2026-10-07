// The CV test signals of sim.stimulus (nodes/sim/stimulus.h), in JS: the
// editor draws a CV In's signal the moment it is edited, without waiting for
// a render. Same float32 arithmetic and the same xorshift sequence as the
// C++, so the drawing is what the preview plays (test/stimulus.mjs checks it).

const f = Math.fround;

export const STIM_KINDS = ['gates', 'clock', 'voct_arp', 'voct_pent', 'voct_octaves', 'voct_random',
  'random', 'envelope', 'lfo', 'constant'];

const NOTES = {
  voct_arp: [0, 4, 7, 12, 7, 4],
  voct_pent: [0, 3, 5, 7, 10, 12, 15, 12, 10, 7, 5, 3],
  voct_octaves: [0, 12, 24, 12],
};
const PENT = NOTES.voct_pent;
const RNG_INIT = 0x6a09e667;

// -> Float32Array of `frames` samples in volts.
export function simulateStimulus(kind, { rate = 2, level = 5, offset = 0, shape = 0.5, seed = 1 }, sr, frames) {
  rate = f(rate); level = f(level); offset = f(offset); shape = f(shape); sr = f(sr);
  const out = new Float32Array(frames);
  const s = (Math.trunc(seed) + 1) >>> 0;  // a new seed restarts the random sequence
  let rng = (RNG_INIT ^ Math.imul(s, 0x9e3779b9)) >>> 0;
  const uniform = () => {  // xorshift32 -> [0, 1)
    rng = (rng ^ (rng << 13)) >>> 0;
    rng = (rng ^ (rng >>> 17)) >>> 0;
    rng = (rng ^ (rng << 5)) >>> 0;
    return f((rng >>> 8) * (1 / 16777216));
  };
  const noteOf = (step) => (NOTES[kind] ? NOTES[kind][step % NOTES[kind].length] : PENT[Math.trunc(f(uniform() * 12)) % 12]);
  const inc = f(rate / sr);
  const clockWidth = f(f(0.005) * rate);
  const glide = f(shape * shape);
  const glideCoef = glide > 0 ? f(f(1 - glide) * f(0.002)) : 1;
  const attack = f((shape < f(0.01) ? f(0.01) : shape) * 0.25);
  let phase = 0, held = 0, smooth = 0, step = 0;
  for (let i = 0; i < frames; ++i) {
    phase = f(phase + inc);
    let wrap = phase >= 1;
    if (wrap) {
      phase = f(phase - Math.trunc(phase));
      ++step;
    }
    if (i === 0) wrap = true;  // the first sample starts a step too
    let v;
    switch (kind) {
      case 'gates': v = phase < shape ? level : 0; break;
      case 'clock': v = phase < clockWidth ? level : 0; break;
      case 'voct_arp': case 'voct_pent': case 'voct_octaves': case 'voct_random':
        if (wrap) held = f(noteOf(step) * f(1 / 12));
        v = f(offset + held);
        break;
      case 'random':
        if (wrap) held = uniform();
        smooth = f(smooth + f(f(held - smooth) * glideCoef));
        v = f(offset + f(level * smooth));
        break;
      case 'envelope': {
        const env = phase < attack ? f(phase / attack) : f(Math.exp(f(-6 * f(phase - attack))));
        v = f(offset + f(level * env));
        break;
      }
      case 'lfo': {
        const sine = f(Math.sin(f(f(6.2831853) * phase)));
        const tri = phase < 0.5 ? f(f(4 * phase) - 1) : f(3 - f(4 * phase));
        v = f(offset + f(level * f(sine + f(f(tri - sine) * shape))));
        break;
      }
      default: v = offset;
    }
    out[i] = v;
  }
  return out;
}
