/* VENDORED from fw/hermod/src/synth by test/hxv_sync.mjs: do not edit; the firmware file is the source of truth. */
/* HXV synth voice: parameter -> coefficient mapping (main loop; libm is fine here). See hxv.h. */
#include "hxv.h"
#include <math.h>
#include <string.h>

static float pct(int v) { return (float)(v < 0 ? 0 : v > 99 ? 99 : v) / 99.f; }
static float t60(float s, float rate) { return expf(-6.9078f / (s * rate)); }
static float clamp01(float x) { return x < 0.f ? 0.f : x > 1.f ? 1.f : x; }

void hxv_coefs(hxv_coef_t *c, const hxv_params_t *q)
{
    c->model = q->model < HXM_COUNT ? q->model : HXM_VA;
    c->ftype = q->ftype < HXF_COUNT ? q->ftype : HXF_LP12;
    c->on = 1;

    /* amp envelope: attack 1 ms .. 3 s (linear), decay / release 10 ms .. 4 s to -60 dB */
    c->atk_inc = 1.f / (0.001f * powf(3000.f, pct(q->attack)) * HXV_SR);
    c->dec_k = t60(0.01f * powf(400.f, pct(q->decay)), HXV_SR);
    c->rel_k = t60(0.01f * powf(400.f, pct(q->release)), HXV_SR);
    c->sus = pct(q->sustain);
    /* glide runs at the 1 kHz control rate: 2 ms .. 1 s */
    c->glide_k = q->glide ? 1.f - t60(0.002f * powf(500.f, pct(q->glide)), HXV_SR / HXV_CTL) : 1.f;

    /* filter: 32 Hz .. 16 kHz, envelope up to +7 octaves with its own decay (5 ms .. 2 s), resonance to self-oscillation */
    c->cut_oct = 5.f + 9.f * pct(q->cutoff);
    c->fenv_oct = 7.f * pct(q->fenv);
    c->fdec_k = t60(0.005f * powf(400.f, pct(q->fdecay)), HXV_SR);
    c->res_k = 2.f - 1.98f * pct(q->reso);
    c->lad_k = 4.2f * pct(q->reso);                           /* ladder feedback (self-oscillates near the top) */
    c->lad_mk = 1.f + 0.6f * c->lad_k / 4.2f;                 /* partial make-up for the ladder's bass loss */
    c->accent = pct(q->accent);

    /* oscillator */
    float ov = pct(q->over), sp = pct(q->spread), sb = pct(q->sub);
    c->shape = pct(q->shape);
    if (c->model == HXM_VA) {
        c->over_r = 1.f + 7.f * ov * sqrtf(ov);                /* 1x .. 8x, fine steps near the bottom */
        c->over_mix = ov > 0.f || q->env_over ? 0.8f * (q->env_over ? 1.f : clamp01(ov * 8.f)) : 0.f;
    } else {
        /* PM ratio: snaps to musical ratios (60 % of each step), glides through inharmonic metal in between */
        static const float R[10] = { 0.5f, 1.f, 1.5f, 2.f, 3.f, 4.f, 5.f, 6.f, 7.f, 8.f };
        float pos = ov * 9.f; int i = (int)pos; if (i > 8) i = 8;
        float f = pos - (float)i, g = f < 0.6f ? 0.f : (f - 0.6f) / 0.4f;
        g = g * g * (3.f - 2.f * g);
        c->over_r = R[i] + (R[i + 1] - R[i]) * g;
        c->over_mix = 0.f;
    }
    c->spread_st = powf(2.f, sp * sp * 0.6f / 12.f);         /* up to +-60 cents */
    if (sp < 0.85f) { c->spread_r2 = c->spread_st; c->spread_r3 = 1.f / c->spread_st; }
    else {                                                     /* top of SPREAD: osc 3 a fifth up (Moog-style stack) */
        float st = powf(2.f, 0.08f / 12.f);
        c->spread_r2 = st; c->spread_r3 = 1.4983f / st;
    }
    c->sub_saw = q->subwave == HXS_SAW;
    c->spread_mix = sp > 0.f ? 0.75f * clamp01(sp * 4.f) : 0.f;
    for (int b = 0; b < 3; b++) c->sub_l[b] = 0.8f * clamp01(sb * 3.f - (float)b);   /* -1, then -2, then -3 octaves */
    c->drift_amt = pct(q->drift) * 0.008f;
    c->norm = 1.f / (1.f + c->over_mix + 1.4f * c->spread_mix + c->sub_l[0] + c->sub_l[1] + c->sub_l[2]);

    /* color */
    float d = pct(q->drive);
    c->drive_g = 1.f + 15.f * d * d;
    c->drive_mk = 1.f - 0.25f * d;
    c->drive_hard = d > 0.6f ? (d - 0.6f) / 0.4f : 0.f;
    float gr = pct(q->grit);
    c->grit_am = 0.9f * gr;                                   /* raspy: the waveform's amplitude shakes with noise */
    c->grit_nz = 0.6f * gr * gr;                              /* then raw noise on top */
    c->grit_fb = 0.9f * gr;                                   /* PM: modulator self-feedback (cycles) */
    float eo = pct(q->env_over), ep = pct(q->env_pitch);
    c->env_over = (c->model == HXM_VA ? 7.f : 4.f) * eo * eo;   /* + up to 7x (VA) / 4 (PM) at the envelope peak */
    c->env_pitch = 4.f * ep * ep;                             /* up to +4 octaves at the peak */
    c->key = pct(q->keytrk);
    c->fold_g = 1.f + 6.f * pct(q->fold);
    float wt = pct(q->weight);                                /* WEIGHT: drive 4 .. 24, harmonics band mixed up to 0.5 */
    c->wt_g = 4.f + 20.f * wt;
    c->wt_b = 0.25f;                                          /* bias: even harmonics too (warm push, not only buzz) */
    c->wt_mix = 0.5f * wt;
    c->wt_lpk = 1.f - expf(-6.2831853f * 2200.f / HXV_SR);
    c->wt_hp = 1.f - expf(-6.2831853f * 150.f / HXV_SR);
    float cr = pct(q->crush);
    c->crush_step = cr > 0.f ? 1.f / (1.f + 40.f * cr * cr) : 1.f;   /* hold 1 .. 41 samples: down to ~1170 Hz at 48 kHz */
    c->crush_q = cr > 0.5f ? powf(2.f, 8.f - 10.f * (cr - 0.5f)) : 0.f;   /* then 8 -> 3 bits */
    c->crush_iq = c->crush_q > 0.f ? 1.f / c->crush_q : 0.f;

    /* LFO 0.05 .. 30 Hz -> pitch (+-1 semitone), shape, cutoff (+-3 octaves) */
    c->lfo_inc = 0.05f * powf(600.f, pct(q->lfo_rate)) * (float)HXV_CTL / HXV_SR;
    float lp = pct(q->lfo_pitch);
    c->lfo_pitch = lp * lp * 0.06f;
    c->lfo_shape = pct(q->lfo_shape) * 0.5f;
    float lc = pct(q->lfo_cut);
    c->lfo_cut = lc * lc * 3.f;

    float lv = pct(q->level);
    c->amp = lv * lv;

    c->flags = (c->shape > 0.f || c->lfo_shape > 0.f ? HXO_PULSE : 0) | (c->over_mix > 0.f ? HXO_OVER : 0)
             | (c->spread_mix > 0.f ? HXO_SPREAD : 0) | (c->sub_l[0] > 0.f ? HXO_SUB : 0) | (c->fold_g > 1.f ? HXO_FOLD : 0)
             | (c->drive_g > 1.f ? HXO_DRIVE : 0) | (c->crush_step < 1.f ? HXO_CRUSH : 0) | (c->crush_q > 0.f ? HXO_BITS : 0)
             | (gr > 0.f ? HXO_GRIT : 0) | (c->drive_hard > 0.f ? HXO_HARD : 0) | (wt > 0.f ? HXO_WEIGHT : 0);
}

void hxv_init(hxv_t *v, uint32_t seed)
{
    memset(v, 0, sizeof *v);
    v->rng = seed * 2654435761u + 1u;
    v->nz = seed * 747796405u + 2891336453u;
    for (int i = 0; i < 3; i++) v->rng = v->rng * 1664525u + 1013904223u;
    v->p2 = (float)(v->rng >> 8) / 16777216.f;
    v->rng = v->rng * 1664525u + 1013904223u;
    v->p3 = (float)(v->rng >> 8) / 16777216.f;
    v->rng = v->rng * 1664525u + 1013904223u;
    v->lfo_ph = (float)(v->rng >> 8) / 16777216.f;
    v->crush_hold = 0.f;
}
