/* VENDORED from fw/hermod/src/synth by test/hxv_sync.mjs: do not edit; the firmware file is the source of truth. */
/* HXV: the HermodX synth voice (design/SYNTH_VOICE.md). Low-cost, analog-flavoured, made for techno at 48 kHz.
 *
 *   OSC  (VA core)  saw  -> saw+square -> square -> narrow pulse (SHAPE), one formula: saw(p) - m * saw(p + w)
 *        (PM core)  sine carrier phase-modulated by a sine at OVER x pitch (SHAPE = index): metallic / industrial
 *   SUB   flip-flop square sub-octaves -1, -2, -3 stacked by one knob (derived from the master phase: almost free)
 *   OVER  VA: hard-synced overtone saw at 1x .. 8x (integer = clean harmonic, between = sync scream)
 *   SPREAD two detuned saws (VA) / a detuned carrier (PM) around the master, DRIFT = slow analog pitch wander
 *   FOLD -> DRIVE -> FILTER (LP12 / LP24 / BP / HP / LADDER, own decay envelope, velocity accent) -> WEIGHT -> CRUSH -> VCA
 *   LFO  per voice (free phase: poly pads shimmer) -> pitch, shape, cutoff
 *
 * Threading: hxv_coefs() in the main loop (plain stores), hxv_note*() publish via seq, hxv_render() per sample.
 * Single precision only, no libm calls per sample (sin, exp2, tan are polynomial approximations). */
#ifndef HXV_H
#define HXV_H
#include <stdint.h>

#define HXV_SR   48000.f
#define HXV_CTL  48                      /* control-rate period in samples (1 ms) */

enum { HXM_VA, HXM_PM, HXM_COUNT };
enum { HXF_LP12, HXF_LP24, HXF_BP, HXF_HP, HXF_LADDER, HXF_COUNT };   /* LADDER: 4 one-poles + saturated feedback */
enum { HXS_SQR, HXS_SAW, HXS_COUNT };                                  /* sub-octave wave: flip-flop squares / octave-down saws */

typedef struct {                         /* user parameters, 0..99 unless noted */
    uint8_t model, shape, over, spread;  /* model: HXM_* */
    uint8_t sub, drift, glide, level;
    uint8_t cutoff, reso, fenv, fdecay;
    uint8_t ftype, drive, fold, crush;   /* ftype: HXF_* */
    uint8_t attack, decay, sustain, release;
    uint8_t lfo_rate, lfo_pitch, lfo_shape, lfo_cut;
    uint8_t accent;                      /* velocity -> filter envelope depth */
    uint8_t grit;                        /* noise-roughened oscillator + noise layer; PM: operator self-feedback */
    uint8_t env_over, env_pitch;         /* filter envelope -> OVER ratio (sync "yow"), -> pitch (zaps, drops) */
    uint8_t keytrk;                      /* filter keytracking 0..99 (50 = half) */
    uint8_t subwave;                     /* HXS_*: SH-style square subs or Moog-style octave-down saws */
    uint8_t weight;                      /* post-filter harmonic weight: the bass reads as fat on small speakers */
} hxv_params_t;

typedef struct {                         /* derived coefficients, main loop */
    float atk_inc, dec_k, sus, rel_k, glide_k;
    float cut_oct, fenv_oct, fdec_k, res_k, accent;
    float shape, over_r, over_mix, spread_st, spread_mix;
    float sub_l[3], drift_amt, norm, amp;
    float drive_g, drive_mk, drive_hard, fold_g, crush_step, crush_q, crush_iq;
    float grit_am, grit_nz, grit_fb, env_over, env_pitch, key;
    float spread_r2, spread_r3, lad_k, lad_mk;   /* SPREAD oscillator ratios (detune, or a fifth on top); ladder */
    uint8_t sub_saw;
    float wt_g, wt_b, wt_mix, wt_lpk, wt_hp;     /* WEIGHT: drive, bias, mix, band-pass coefs */
    float lfo_inc, lfo_pitch, lfo_shape, lfo_cut;
    uint32_t flags;                      /* HXF_ON_*: which stages run (one load + bit tests per sample) */
    uint8_t model, ftype, on;
} hxv_coef_t;
enum { HXO_PULSE = 1, HXO_OVER = 2, HXO_SPREAD = 4, HXO_SUB = 8, HXO_FOLD = 16, HXO_DRIVE = 32, HXO_CRUSH = 64, HXO_BITS = 128,
       HXO_GRIT = 256, HXO_HARD = 512, HXO_WEIGHT = 1024 };

typedef struct {
    /* published by the main loop */
    volatile uint32_t seq;               /* bumped per new note (retrigger) */
    volatile float inc, vel, key_oct;    /* target phase increment, 0..1, filter keytracking */
    volatile uint8_t gate, legato;       /* legato: glide to the new pitch without retrigger */
    uint32_t seen;
    /* oscillators */
    float cur_inc, dtm, p, p2, p3, pm;
    uint32_t cnt;                        /* master wraps: the sub flip-flops are its bits */
    /* envelopes */
    float env, fenv; uint8_t stage;
    /* control-rate state */
    float m, w, r, rfrac, inc2, inc3, mod_idx;
    float a1, a2, a3, b1, b2, b3, k, g;  /* filter: stage 1 (with resonance), stage 2 (LP24); g = ladder one-pole G */
    float drift, cut_rand, lfo_ph, lfo, gain, mfb;
    uint32_t nz;                         /* audio-rate noise (GRIT) */
    uint32_t rng; int ctl;
    /* audio-rate state */
    float ic1, ic2, ic3, ic4;
    float crush_acc, crush_hold, dc_x, dc_y, dc_l;   /* dc_l: ladder stage 4 state */
    float wt_lp, wt_hs;                  /* WEIGHT: band-pass states of the generated harmonics */
} hxv_t;

/* ------------------------------------------------------------------ cheap math */
static inline float hxv_frac(float x) { return x - (float)(int)x; }          /* x >= 0 */
static inline float hxv_sin01(float p)                                         /* sin(2 pi p), p in [0,1) */
{
    float x = p < 0.5f ? p * 4.f - 1.f : 3.f - p * 4.f;
    x *= 1.5707963f;
    float x2 = x * x;
    return -x * (1.f - x2 * (0.16605f - 0.00761f * x2));
}
static inline float hxv_exp2(float x)                                          /* 2^x, ~0.1 %, x in [-20, 20] */
{
    float fi = (float)(int)x; if (fi > x) fi -= 1.f;
    float f = x - fi;
    float r = 1.f + f * (0.6951786f + f * (0.2261868f + f * 0.0781221f));
    union { float f; int32_t i; } u = { r };
    u.i += (int32_t)fi * 8388608;
    return u.f;
}
static inline float hxv_tan(float w)                                           /* tan(w), w in [0, 1.3] */
{
    float w2 = w * w;
    return w * (135135.f - w2 * (17325.f - w2 * (378.f - w2))) / (135135.f - w2 * (62370.f - w2 * (3150.f - 28.f * w2)));
}
static inline float hxv_blep(float t, float dt)                                /* polyBLEP residual of a -2 step at t = 0 */
{
    if (t >= dt && t <= 1.f - dt) return 0.f;                                  /* the common case: away from the edge */
    if (t < dt) { t /= dt; return t + t - t * t - 1.f; }
    t = (t - 1.f) / dt; return t * t + t + t + 1.f;
}
static inline float hxv_soft(float x)                                          /* cubic soft clip, |y| <= 1 */
{
    if (x > 1.5f) return 1.f;
    if (x < -1.5f) return -1.f;
    return x - (4.f / 27.f) * x * x * x;
}
static inline float hxv_saw(float p, float dt) { return 2.f * p - 1.f - hxv_blep(p, dt); }

/* ------------------------------------------------------------------ main loop */
void hxv_coefs(hxv_coef_t *c, const hxv_params_t *q);     /* hxv.c */
void hxv_init(hxv_t *v, uint32_t seed);

/* ------------------------------------------------------------------ per sample */
static inline void hxv_control(hxv_t *v, const hxv_coef_t *c)
{
    /* analog drift: smoothed random walk (~3 Hz), and the LFO (triangle) */
    v->rng = v->rng * 1664525u + 1013904223u;
    float n = (float)(int32_t)v->rng * (1.f / 2147483648.f);
    v->drift += (n - v->drift) * 0.02f;
    v->lfo_ph += c->lfo_inc; if (v->lfo_ph >= 1.f) v->lfo_ph -= 1.f;
    v->lfo = 1.f - 4.f * (v->lfo_ph < 0.5f ? 0.5f - v->lfo_ph : v->lfo_ph - 0.5f);   /* -1..1 */

    /* pitch: glide + drift + vibrato, set once per ms (inc stays smooth enough at 1 kHz) */
    float pm = (1.f + v->drift * c->drift_amt + v->lfo * c->lfo_pitch) * (c->env_pitch != 0.f ? hxv_exp2(v->fenv * c->env_pitch) : 1.f);
    v->cur_inc += (v->inc - v->cur_inc) * c->glide_k;
    float dt = v->cur_inc * pm;
    if (dt > 0.45f) dt = 0.45f;
    v->dtm = dt; v->inc2 = dt * c->spread_r2; v->inc3 = dt * c->spread_r3;
    if (v->inc3 > 0.45f) v->inc3 = 0.45f;

    /* shape: VA -> pulse mix m and width w; PM -> modulation index */
    float s = c->shape + v->lfo * c->lfo_shape;
    s = s < 0.f ? 0.f : s > 1.f ? 1.f : s;
    if (s < 0.5f) { v->m = 2.f * s; v->w = 0.5f; } else { v->m = 1.f; v->w = 0.5f - 0.9f * (s - 0.5f); }
    v->mod_idx = s * s * 2.f;
    v->r = c->over_r + v->fenv * c->env_over;                   /* OVER, pushed up by the filter envelope per note */

    /* filter */
    float fc = hxv_exp2(c->cut_oct + v->fenv * c->fenv_oct * (1.f - c->accent + c->accent * v->vel) + v->key_oct * c->key
                        + v->lfo * c->lfo_cut + v->cut_rand);
    if (fc > 16000.f) fc = 16000.f;          /* the range the cutoff knob promises (0.33 x 48 kHz: well inside the stable region) */
    if (fc < 20.f) fc = 20.f;
    float g = hxv_tan(3.14159265f * fc / HXV_SR);
    v->g = g / (1.f + g);                                       /* ladder: TPT one-pole coefficient */
    float a1 = 1.f / (1.f + g * (g + c->res_k));
    v->a1 = a1; v->a2 = g * a1; v->a3 = g * g * a1; v->k = c->res_k;
    if (c->ftype == HXF_LP24) { float b1 = 1.f / (1.f + g * (g + 1.4142f)); v->b1 = b1; v->b2 = g * b1; v->b3 = g * g * b1; }
    v->gain = (0.35f + 0.65f * v->vel) * c->amp;
    v->ctl = HXV_CTL;
}

static inline float hxv_render(hxv_t *v, const hxv_coef_t *c)
{
    if (v->seq != v->seen) {                                    /* new note: attack from the current level, no click */
        v->seen = v->seq;
        if (!v->legato || v->stage == 0) {
            v->stage = 1; v->fenv = 1.f;
            v->rng = v->rng * 1664525u + 1013904223u;
            v->cut_rand = (float)(int32_t)v->rng * (1.f / 2147483648.f) * c->drift_amt * 12.f;   /* per-note filter scatter */
            if (c->glide_k >= 1.f || v->cur_inc == 0.f) v->cur_inc = v->inc;
        }
        v->ctl = 0;
    }
    if (v->stage == 0) return 0.f;
    float e = v->env;
    if (!v->gate && v->stage < 3) v->stage = 3;
    switch (v->stage) {
    case 1: e += c->atk_inc; if (e >= 1.f) { e = 1.f; v->stage = 2; } break;
    case 2: e = c->sus + (e - c->sus) * c->dec_k; break;
    default: e *= c->rel_k; if (e < 0.0001f) { e = 0.f; v->stage = 0; v->ic1 = v->ic2 = v->ic3 = v->ic4 = v->dc_l = v->wt_lp = v->wt_hs = 0.f; return 0.f; } break;
    }
    v->env = e;
    v->fenv *= c->fdec_k;
    if (v->ctl <= 0) hxv_control(v, c);
    v->ctl--;

    /* ---- master phase */
    float dt = v->dtm;                                          /* master increment incl. glide, drift, vibrato */
    float p = v->p + dt;
    int wrap = p >= 1.f;
    if (wrap) { p -= 1.f; v->cnt++; }
    v->p = p;
    float r0 = hxv_blep(p, dt);                                 /* the master wrap's residual, shared by all its edges */
    const uint32_t fl = c->flags;
    float x;

    if (c->model == HXM_VA) {
        /* core: saw(p) - m * saw(p + w): saw, saw+square, square, narrow pulse */
        x = 2.f * p - 1.f - r0;
        if (fl & HXO_PULSE) { float q = p + v->w; if (q >= 1.f) q -= 1.f; x -= v->m * hxv_saw(q, dt); }
        /* overtone: saw at r x master phase, hard-synced at the master wrap */
        if (fl & HXO_OVER) {
            float rr = v->r;
            float sp = hxv_frac(p * rr), sdt = dt * rr;
            float o = 2.f * sp - 1.f;
            if (sdt < 0.45f) o -= hxv_blep(sp, sdt);
            o -= hxv_frac(rr) * r0;                             /* the sync step at the master wrap (0 at integer ratios) */
            x += c->over_mix * o;
        }
        /* spread: two detuned free-running saws */
        if (fl & HXO_SPREAD) {
            float p2 = v->p2 + v->inc2; if (p2 >= 1.f) p2 -= 1.f; v->p2 = p2;
            float p3 = v->p3 + v->inc3; if (p3 >= 1.f) p3 -= 1.f; v->p3 = p3;
            x += c->spread_mix * (hxv_saw(p2, v->inc2) + hxv_saw(p3, v->inc3));
        }
    } else {
        /* PM: carrier sine, modulator sine at OVER x pitch (free phase: inharmonic ratios ring like metal) */
        float pm = v->pm + dt * c->over_r; if (pm >= 1.f) pm -= (float)(int)pm; v->pm = pm;
        float mfb = hxv_sin01(hxv_frac(pm + v->mfb * c->grit_fb + 4.f));   /* GRIT: self-feedback -> noise, screech */
        v->mfb = mfb;
        float mod = mfb * v->mod_idx;
        float ph = hxv_frac(p + mod + 4.f);
        x = hxv_sin01(ph);
        if (fl & HXO_SPREAD) {                                  /* a detuned second carrier on the same modulator */
            float p2 = v->p2 + v->inc2; if (p2 >= 1.f) p2 -= 1.f; v->p2 = p2;
            x += c->spread_mix * hxv_sin01(hxv_frac(p2 + mod + 4.f));
        }
    }
    if (c->model != HXM_VA || (fl & HXO_OVER)) {                /* PM (ratio 1:1) and the synced overtone carry DC: ~12 Hz blocker at 48 kHz */
        float dcx = x;
        x = dcx - v->dc_x + 0.9984f * v->dc_y; v->dc_x = dcx; v->dc_y = x;
    }

    /* sub-octaves: bits 0..2 of the wrap counter are squares at -1, -2, -3 octaves; their edges are master wraps */
    if ((fl & HXO_SUB) && c->sub_saw) {                         /* octave-down saws from the same phase + wrap count */
        uint32_t k = v->cnt;
        float sum = 0.f, h = 0.f;
        for (int i = 0; i < 3; i++) {
            uint32_t msk = (2u << i) - 1u;                      /* 1, 3, 7: -1, -2, -3 octaves */
            float l = c->sub_l[i];
            sum += l * ((p + (float)(k & msk)) * (2.f / (float)(msk + 1u)) - 1.f);
            if (r0 != 0.f && ((p < 0.5f ? k : k + 1u) & msk) == 0u) h += l;   /* this wrap is the sub saw's reset */
        }
        x += sum - h * r0;
    } else if (fl & HXO_SUB) {
        uint32_t k = v->cnt;
        x += c->sub_l[0] * (float)(1 - (int)(k << 1 & 2u)) + c->sub_l[1] * (float)(1 - (int)(k & 2u))
           + c->sub_l[2] * (float)(1 - (int)(k >> 1 & 2u));   /* bit b set -> -l, else +l */
        if (r0 != 0.f) {                                        /* an edge within one sample: polyBLEP the steps */
            uint32_t a = p < 0.5f ? k - 1u : k, b = a + 1u;    /* counter before / after this wrap */
            float h = 0.f;
            for (int i = 0; i < 3; i++) h += c->sub_l[i] * (float)((int)(a >> i & 1u) - (int)(b >> i & 1u)) * 2.f;
            x += 0.5f * h * r0;
        }
    }
    x *= c->norm;
    if (fl & HXO_GRIT) {                                        /* noise-roughened amplitude + a noise layer */
        v->nz = v->nz * 1664525u + 1013904223u;
        float n = (float)(int32_t)v->nz * (1.f / 2147483648.f);
        x = x * (1.f + c->grit_am * n) + c->grit_nz * n;
    }

    /* ---- color: fold -> drive */
    if (fl & HXO_FOLD) {
        float t = hxv_frac(x * c->fold_g * 0.25f + 64.25f);
        x = 1.f - 4.f * (t < 0.5f ? 0.5f - t : t - 0.5f);
    }
    if (fl & HXO_DRIVE) {
        float d = x * c->drive_g, y = hxv_soft(d);
        if (fl & HXO_HARD) {                                    /* DRIVE above 60: blend into a hard clip (fuzz) */
            float h = d * 1.6f; h = h > 1.f ? 1.f : h < -1.f ? -1.f : h;
            y += c->drive_hard * (h - y);
        }
        x = y * c->drive_mk;
    }

    /* ---- filter: TPT state-variable (stage 1 resonant), LP24 = + a second Butterworth stage, LADDER */
    float y, v1, v2, v3;   /* FD vendoring: declared up here so g++ accepts the goto below */
    if (c->ftype == HXF_LADDER) {                               /* 4 TPT one-poles, unit-delay resonance, saturating input */
        float G = v->g;
        float u = hxv_soft(x - c->lad_k * v->ic4 * 0.9f);
        float t = (u - v->ic1) * G; float y1 = t + v->ic1; v->ic1 = y1 + t;
        t = (y1 - v->ic2) * G; float y2 = t + v->ic2; v->ic2 = y2 + t;
        t = (y2 - v->ic3) * G; float y3 = t + v->ic3; v->ic3 = y3 + t;
        t = (y3 - v->dc_l) * G; float y4 = t + v->dc_l; v->dc_l = y4 + t;
        v->ic4 = y4;
        y = y4 * c->lad_mk;
        goto filtered;
    }
    v3 = x - v->ic2;
    v1 = v->a1 * v->ic1 + v->a2 * v3;
    v2 = v->ic2 + v->a2 * v->ic1 + v->a3 * v3;
    v->ic1 = 2.f * v1 - v->ic1;
    v->ic2 = 2.f * v2 - v->ic2;
    switch (c->ftype) {
    case HXF_LP24: {
        float w3 = v2 - v->ic4;
        float w1 = v->b1 * v->ic3 + v->b2 * w3;
        float w2 = v->ic4 + v->b2 * v->ic3 + v->b3 * w3;
        v->ic3 = 2.f * w1 - v->ic3;
        v->ic4 = 2.f * w2 - v->ic4;
        y = w2; break; }
    case HXF_BP: y = v1 * v->k; break;
    case HXF_HP: y = x - v->k * v1 - v2; break;
    default: y = v2; break;
    }

filtered:
    /* ---- weight: saturate the filtered (low) signal asymmetrically, keep only the harmonics it generates (above
     * ~150 Hz) and add them back. The fundamental stays clean; its 2nd..10th harmonics land where small speakers
     * work, so the ear rebuilds the low note (missing fundamental) and the bass keeps its pressure on a phone. */
    if (fl & HXO_WEIGHT) {
        float h = hxv_soft(y * c->wt_g + c->wt_b);              /* driven hard: a rounded square at the note's own period */
        v->wt_lp += (h - v->wt_lp) * c->wt_lpk;                 /* band 150 Hz .. 2.2 kHz: the phone's range, no fizz */
        v->wt_hs += (v->wt_lp - v->wt_hs) * c->wt_hp;
        y += c->wt_mix * (v->wt_lp - v->wt_hs);
    }
    /* ---- crush: sample-rate reduction (hold), then bits */
    if (fl & HXO_CRUSH) {
        v->crush_acc += c->crush_step;
        if (v->crush_acc >= 1.f) { v->crush_acc -= 1.f; v->crush_hold = y; }
        y = v->crush_hold;
        if (fl & HXO_BITS) { float t = y * c->crush_q; y = (float)(int)(t + (t >= 0.f ? 0.5f : -0.5f)) * c->crush_iq; }
    }
    return y * e * v->gain;
}

/* main loop: notes */
static inline float hxv_note_inc(float note) { return 440.f * hxv_exp2((note - 69.f) / 12.f) / HXV_SR; }
static inline void hxv_note_on(hxv_t *v, float note, float vel, int legato)
{
    v->inc = hxv_note_inc(note); v->key_oct = (note - 60.f) / 12.f; v->vel = vel;
    v->legato = (uint8_t)(legato && v->gate);
    v->gate = 1;
    __asm volatile("" ::: "memory");
    v->seq++;
}
static inline void hxv_note_off(hxv_t *v) { v->gate = 0; }

#endif
