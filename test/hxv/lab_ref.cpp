// Reference renders of the HXV voicelab demos, straight through hxv.h (no FirmwareDesigner involved).
//
// The patches, note events and automation are copied from
//   _hermod_firmware/fw/hermod/tools/voicelab/lab.c
// (same parameter values, same note routing / legato flags, same per-block automation), minus the context drums.
// Every voice is rendered on its own (raw hxv_render output, no gain) to build/hxv/ref/<demo>.<voice>.f32 and the
// parameter / note stream it was fed is written to <demo>.sched, which test/hxv_equiv.mjs turns into FD scores for
// the hxv.voice node and the granular graph. So all three renders are driven by one schedule.
//
//   lab_ref <out dir>
//
// Schedule text (one voice per "voice" section):
//   demo <name> / blocks <n>                 (48 samples at 48 kHz per block)
//   voice <name> <seed> <gain>
//   <block> set <field> <value>             parameter change, applied before that block
//   <block> on <note> <vel> <legato>        hxv_note_on at the start of the block
//   <block> off                             hxv_note_off

#include <math.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include <string>
#include <vector>

#include "third_party/hxv/hxv.h"
#include "third_party/hxv/hxv.c"

#define SR 48000
#define BLK 48

struct Field { const char* name; size_t off; };
#define F(n) {#n, offsetof(hxv_params_t, n)}
static const Field kFields[] = {
  F(model), F(shape), F(over), F(spread), F(sub), F(subwave), F(drift), F(glide), F(level), F(cutoff), F(reso), F(fenv),
  F(fdecay), F(ftype), F(accent), F(keytrk), F(fold), F(drive), F(crush), F(grit), F(attack), F(decay), F(sustain),
  F(release), F(lfo_rate), F(lfo_pitch), F(lfo_shape), F(lfo_cut), F(env_over), F(env_pitch), F(weight)};
static const int kNumFields = sizeof kFields / sizeof kFields[0];

static int nsamp, nblocks;
struct Voice {
  hxv_t v;
  int held;
  std::string name;
  uint32_t seed;
  std::vector<float> out;
  std::string sched;
  uint8_t last[64];
  bool first;
};
struct Track {
  hxv_params_t p;
  hxv_coef_t c;
  int nv, rr;
  float gain;
  Voice vs[4];
  std::string name;
};

static void track_init(Track* t, const char* name, int nv, const hxv_params_t* p, float gain) {
  t->p = *p; t->nv = nv; t->gain = gain; t->rr = 0; t->name = name;
  for (int i = 0; i < nv; i++) {
    Voice& v = t->vs[i];
    v.seed = 17u + (uint32_t)i * 101u;
    hxv_init(&v.v, v.seed);
    v.held = -1; v.first = true; v.out.clear(); v.sched.clear();
    v.name = nv == 1 ? name : std::string(name) + std::to_string(i);
  }
  hxv_coefs(&t->c, &t->p);
}
static void sched_event(Voice* v, int blk, const char* fmt, double a = 0, double b = 0, double c = 0) {
  char buf[128];
  snprintf(buf, sizeof buf, fmt, blk, a, b, c);
  v->sched += buf;
}
static void t_on(Track* t, int blk, int note, float vel, int legato) {
  if (t->nv == 1) {
    hxv_note_on(&t->vs[0].v, (float)note, vel, legato); t->vs[0].held = note;
    sched_event(&t->vs[0], blk, "%d on %g %g %g\n", note, vel, legato);
    return;
  }
  int k = -1;
  for (int i = 0; i < t->nv; i++) if (t->vs[i].v.stage == 0 && t->vs[i].held < 0) { k = i; break; }
  if (k < 0) { k = t->rr; t->rr = (t->rr + 1) % t->nv; }
  hxv_note_on(&t->vs[k].v, (float)note, vel, 0); t->vs[k].held = note;
  sched_event(&t->vs[k], blk, "%d on %g %g %g\n", note, vel, 0);
}
static void t_off(Track* t, int blk, int note) {
  for (int i = 0; i < t->nv; i++) if (t->vs[i].held == note) {
    hxv_note_off(&t->vs[i].v); t->vs[i].held = -1;
    sched_event(&t->vs[i], blk, "%d off\n");
  }
}
static void t_render(Track* t, int blk) {
  hxv_coefs(&t->c, &t->p);
  for (int i = 0; i < t->nv; i++) {
    Voice& v = t->vs[i];
    const uint8_t* cur = (const uint8_t*)&t->p;
    for (int f = 0; f < kNumFields; f++) {
      uint8_t x = cur[kFields[f].off];
      if (v.first || x != v.last[f]) {
        char buf[96]; snprintf(buf, sizeof buf, "%d set %s %d\n", blk, kFields[f].name, (int)x);
        v.sched += buf; v.last[f] = x;
      }
    }
    v.first = false;
    for (int s = 0; s < BLK; s++) v.out.push_back(hxv_render(&v.v, &t->c));
  }
}

struct Ev { int s, track, note, on; float vel; int legato; };
static std::vector<Ev> evs;
static void ev(int s, int track, int note, int on, float vel, int legato) { evs.push_back({s, track, note, on, vel, legato}); }
typedef void (*automate_fn)(Track* tr, int ntr, float sec);

static void render(Track* tr, int ntr, automate_fn au) {
  // stable sort by time, offs before ons at the same time (as qsort with ev_cmp in lab.c; ties have no other order)
  std::vector<Ev> e2 = evs;
  for (size_t i = 1; i < e2.size(); i++) {
    Ev x = e2[i]; size_t j = i;
    while (j > 0 && (e2[j - 1].s > x.s || (e2[j - 1].s == x.s && e2[j - 1].on > x.on))) { e2[j] = e2[j - 1]; j--; }
    e2[j] = x;
  }
  size_t e = 0;
  for (int blk = 0, s = 0; s < nsamp; s += BLK, blk++) {
    if (au) au(tr, ntr, (float)s / SR);
    while (e < e2.size() && e2[e].s < s + BLK) {
      Ev* x = &e2[e++];
      if (x->on) t_on(&tr[x->track], blk, x->note, x->vel, x->legato); else t_off(&tr[x->track], blk, x->note);
    }
    for (int t = 0; t < ntr; t++) t_render(&tr[t], blk);
  }
}
static void begin(float seconds) { nsamp = (int)(seconds * SR); nblocks = (nsamp + BLK - 1) / BLK; nsamp = nblocks * BLK; evs.clear(); }
static int step_s(float bpm, int step) { return (int)((double)step * 60.0 / bpm / 4.0 * SR); }
static float lerp(float a, float b, float x) { return a + (b - a) * (x < 0.f ? 0.f : x > 1.f ? 1.f : x); }
static hxv_params_t base(void) {
  hxv_params_t p; memset(&p, 0, sizeof p);
  p.model = HXM_VA; p.cutoff = 60; p.reso = 20; p.fdecay = 40; p.level = 80; p.ftype = HXF_LP12;
  p.attack = 0; p.decay = 50; p.sustain = 80; p.release = 30; p.lfo_rate = 40; p.accent = 50; p.drift = 25; p.keytrk = 50;
  return p;
}

static const char* gOut;
static void write_demo(const char* demo, Track* tr, int ntr) {
  char path[512];
  snprintf(path, sizeof path, "%s/%s.sched", gOut, demo);
  FILE* f = fopen(path, "wb");
  if (!f) { fprintf(stderr, "cannot write %s\n", path); exit(1); }
  fprintf(f, "demo %s\nblocks %d\n", demo, nblocks);
  for (int t = 0; t < ntr; t++) for (int i = 0; i < tr[t].nv; i++) {
    Voice& v = tr[t].vs[i];
    fprintf(f, "voice %s %u %g\n%s", v.name.c_str(), v.seed, tr[t].gain, v.sched.c_str());
    snprintf(path, sizeof path, "%s/%s.%s.f32", gOut, demo, v.name.c_str());
    FILE* g = fopen(path, "wb");
    fwrite(v.out.data(), 4, v.out.size(), g);
    fclose(g);
  }
  fclose(f);
}

// ---- 1: fat bass (round 4)
static void au_bass(Track* tr, int n, float s) {
  (void)n;
  float bar = s * 128.f / 240.f;
  float x = bar < 2.f ? 0.f : (bar - 2.f) / 6.f;
  tr[0].p.weight = (uint8_t)(bar < 2.f ? 0 : lerp(55, 85, x));
  tr[0].p.drive = (uint8_t)lerp(40, 58, x);
  tr[0].p.cutoff = (uint8_t)lerp(28, 38, x);
  tr[0].p.fenv = (uint8_t)lerp(38, 50, x);
}
static void demo_bass() {
  const float bpm = 128.f; const int bars = 8;
  begin(bars * 4 * 60.f / bpm + 0.5f);
  hxv_params_t p = base();
  p.shape = 34; p.sub = 33; p.subwave = HXS_SQR; p.spread = 10; p.ftype = HXF_LP24; p.cutoff = 28; p.reso = 22;
  p.fenv = 38; p.fdecay = 30; p.keytrk = 60; p.drive = 40; p.weight = 55; p.decay = 45; p.sustain = 60;
  p.release = 12; p.accent = 60; p.drift = 20;
  Track tr[1]; track_init(&tr[0], "bass", 1, &p, 1.0f);
  static const int8_t pat[16] = {-1, -1, 0, 0, -1, -1, 0, 12, -1, -1, 0, 0, -1, 3, 0, -1};
  for (int b = 0; b < bars; b++) for (int i = 0; i < 16; i++) {
    if (pat[i] < 0) continue;
    int root = (b % 4 == 3) ? 29 + 3 : 29;
    int s = step_s(bpm, b * 16 + i);
    ev(s, 0, root + pat[i], 1, i % 4 == 2 ? 1.f : 0.7f, 0);
    ev(s + step_s(bpm, 1) * 7 / 10, 0, root + pat[i], 0, 0, 0);
  }
  render(tr, 1, au_bass);
  write_demo("fat_bass", tr, 1);
}

// ---- 2: SH-style sequence
static void au_seq(Track* tr, int n, float s) {
  (void)n;
  float x = s / 15.5f;
  tr[0].p.cutoff = (uint8_t)lerp(30, 52, x < 0.6f ? x / 0.6f : (1.f - x) / 0.4f);
  tr[0].p.fenv = (uint8_t)lerp(40, 62, x);
  tr[0].p.spread = (uint8_t)(s > 7.7f ? 14 : 0);
  tr[0].p.drive = (uint8_t)(s > 7.7f ? 35 : 15);
}
static void demo_seq() {
  const float bpm = 124.f; const int bars = 8;
  begin(bars * 4 * 60.f / bpm + 0.6f);
  hxv_params_t p = base();
  p.shape = 30; p.sub = 25; p.subwave = HXS_SQR; p.ftype = HXF_LADDER; p.cutoff = 32; p.reso = 48; p.fenv = 45; p.fdecay = 24;
  p.accent = 55; p.keytrk = 60; p.decay = 30; p.sustain = 25; p.release = 14; p.lfo_rate = 35; p.lfo_shape = 40; p.drift = 20;
  p.glide = 10;
  Track tr[1]; track_init(&tr[0], "seq", 1, &p, 0.9f);
  static const int seq[][3] = {{0, 41, 1}, {2, 53, 1}, {3, 48, 1}, {5, 51, 2}, {7, 41, 1}, {8, 56, 1},
                               {10, 53, 1}, {11, 55, 1}, {13, 60, 1}, {14, 58, 2}};
  static const int tr_of[4] = {0, 0, 5, 3};
  const int ns = (int)(sizeof seq / sizeof seq[0]);
  for (int b = 0; b < bars; b++) for (int i = 0; i < ns; i++) {
    int s0 = step_s(bpm, b * 16 + seq[i][0]), note = seq[i][1] + tr_of[(b / 2) % 4];
    int tie = seq[i][2] >= 2;
    ev(s0, 0, note, 1, (seq[i][0] % 4 == 0 || seq[i][0] == 13) ? 1.f : 0.6f, 1);
    ev(s0 + step_s(bpm, seq[i][2]) + (tie ? 250 : -900), 0, note, 0, 0, 0);
  }
  render(tr, 1, au_seq);
  write_demo("sh_sequence", tr, 1);
}

// ---- 3: quad lead
static void au_lead(Track* tr, int n, float s) {
  (void)n;
  int half = s > 7.5f;
  tr[0].p.spread = (uint8_t)(half ? 92 : 45);
  tr[0].p.drive = (uint8_t)(half ? 62 : 45);
  tr[0].p.cutoff = (uint8_t)lerp(46, 60, s / 15.f);
}
static void demo_lead() {
  const float bpm = 126.f; const int bars = 8;
  begin(bars * 4 * 60.f / bpm + 1.0f);
  hxv_params_t p = base();
  p.shape = 0; p.spread = 45; p.sub = 33; p.subwave = HXS_SAW; p.ftype = HXF_LADDER; p.cutoff = 50; p.reso = 40;
  p.fenv = 40; p.fdecay = 50; p.keytrk = 70; p.drive = 45; p.glide = 22; p.attack = 2; p.decay = 60; p.sustain = 70;
  p.release = 30; p.lfo_rate = 52; p.lfo_pitch = 10; p.accent = 50; p.drift = 30;
  Track tr[1]; track_init(&tr[0], "lead", 1, &p, 0.8f);
  static const int mel[][3] = {{0, 65, 3}, {3, 68, 3}, {6, 72, 2}, {8, 70, 4}, {12, 68, 2}, {14, 67, 2},
                               {16, 65, 6}, {22, 72, 2}, {24, 75, 4}, {28, 72, 4}};
  const int nm = (int)(sizeof mel / sizeof mel[0]);
  for (int b = 0; b < bars; b += 2) for (int i = 0; i < nm; i++) {
    int s0 = step_s(bpm, b * 16 + mel[i][0]);
    int tie = mel[i][2] >= 3 && i + 1 < nm;
    ev(s0, 0, mel[i][1], 1, (mel[i][0] % 8 == 0) ? 1.f : 0.75f, 1);
    ev(s0 + step_s(bpm, mel[i][2]) + (tie ? 300 : -500), 0, mel[i][1], 0, 0, 0);
  }
  render(tr, 1, au_lead);
  write_demo("quad_lead", tr, 1);
}

// ---- 3b: fast arp
static void au_arp(Track* tr, int n, float s) {
  (void)n;
  float bar = s * 128.f / 240.f, x = bar / 8.f;
  tr[0].p.cutoff = (uint8_t)(x < 0.5f ? lerp(30, 58, x / 0.5f) : lerp(58, 34, (x - 0.5f) / 0.5f));
  tr[0].p.spread = (uint8_t)(bar < 4.f ? 45 : 92);
  tr[0].p.reso = (uint8_t)lerp(40, 62, x);
}
static void demo_arp() {
  const float bpm = 128.f; const int bars = 8;
  begin(bars * 4 * 60.f / bpm + 0.6f);
  hxv_params_t p = base();
  p.shape = 0; p.spread = 45; p.sub = 33; p.subwave = HXS_SAW; p.ftype = HXF_LADDER; p.cutoff = 30; p.reso = 40;
  p.fenv = 58; p.fdecay = 14; p.keytrk = 70; p.drive = 50; p.attack = 0; p.decay = 20; p.sustain = 0; p.release = 8;
  p.accent = 70; p.drift = 25;
  Track tr[1]; track_init(&tr[0], "arp", 1, &p, 0.8f);
  static const int chords[4][3] = {{53, 56, 60}, {49, 53, 56}, {51, 55, 58}, {48, 51, 55}};
  static const int walk[16] = {0, 1, 2, 3, 4, 5, 4, 3, 2, 1, 0, 1, 2, 3, 4, 5};
  double st32 = 60.0 / bpm / 8.0 * SR;
  for (int b = 0; b < bars; b++) for (int i = 0; i < 32; i++) {
    const int* c = chords[b % 4];
    int w = walk[i % 16], note = c[w % 3] + 12 * (w / 3);
    int s0 = (int)((b * 32 + i) * st32);
    ev(s0, 0, note, 1, (i % 8 == 0) ? 1.f : (i % 2 == 0 ? 0.7f : 0.5f), 0);
    ev(s0 + (int)(st32 * 0.5), 0, note, 0, 0, 0);
  }
  render(tr, 1, au_arp);
  write_demo("fast_arp", tr, 1);
}

// ---- 4: lush pad (4 voices)
static void au_pad(Track* tr, int n, float s) {
  (void)n;
  tr[0].p.cutoff = (uint8_t)lerp(48, 70, 0.5f - 0.5f * cosf(s / 16.f * 6.2831853f));
}
static void demo_pad() {
  const float bpm = 124.f; const int bars = 8;
  begin(bars * 4 * 60.f / bpm + 3.0f);
  hxv_params_t p = base();
  p.shape = 62; p.spread = 72; p.sub = 14; p.drift = 55; p.cutoff = 55; p.reso = 18; p.fenv = 10; p.fdecay = 60;
  p.attack = 62; p.decay = 70; p.sustain = 85; p.release = 70; p.lfo_rate = 30; p.lfo_shape = 60; p.lfo_cut = 25; p.level = 70;
  Track tr[1]; track_init(&tr[0], "pad", 4, &p, 0.5f);
  static const int ch[4][4] = {{53, 56, 60, 63}, {49, 53, 56, 60}, {51, 55, 58, 62}, {48, 51, 55, 58}};
  for (int c = 0; c < 4; c++) for (int k = 0; k < 4; k++) {
    int s = step_s(bpm, c * 32) + k * 90;
    ev(s, 0, ch[c][k], 1, 0.8f, 0);
    ev(step_s(bpm, c * 32 + 30), 0, ch[c][k], 0, 0, 0);
  }
  render(tr, 1, au_pad);
  write_demo("pad", tr, 1);
}

// ---- 5: industrial (3 tracks)
static void au_ind(Track* tr, int n, float s) {
  (void)n;
  float x = s / 15.f;
  tr[0].p.grit = (uint8_t)lerp(20, 60, x);
  tr[0].p.crush = (uint8_t)lerp(10, 45, x);
  tr[1].p.shape = (uint8_t)lerp(60, 95, x);
  tr[1].p.grit = (uint8_t)lerp(40, 80, x);
  tr[2].p.cutoff = (uint8_t)lerp(40, 80, 0.5f - 0.5f * cosf(s * 6.2831853f / 3.5f));
}
static void demo_industrial() {
  const float bpm = 138.f; const int bars = 8;
  begin(bars * 4 * 60.f / bpm + 0.8f);
  hxv_params_t a = base();
  a.shape = 55; a.sub = 66; a.drive = 92; a.grit = 20; a.fold = 25; a.ftype = HXF_LP24; a.cutoff = 32; a.reso = 35;
  a.fenv = 55; a.fdecay = 22; a.crush = 10; a.env_pitch = 14; a.accent = 85; a.decay = 30; a.sustain = 35; a.release = 8;
  hxv_params_t b = base();
  b.model = HXM_PM; b.over = 52; b.shape = 60; b.grit = 40; b.drive = 88; b.ftype = HXF_HP; b.cutoff = 42; b.reso = 30;
  b.fenv = 30; b.fdecay = 18; b.env_pitch = 35; b.crush = 50; b.decay = 25; b.sustain = 0; b.release = 15;
  hxv_params_t c = base();
  c.model = HXM_PM; c.over = 30; c.shape = 70; c.grit = 92; c.drive = 99; c.ftype = HXF_BP; c.cutoff = 60; c.reso = 70;
  c.attack = 45; c.decay = 70; c.sustain = 80; c.release = 50; c.crush = 35; c.level = 60;
  Track tr[3];
  track_init(&tr[0], "grinder", 1, &a, 0.9f); track_init(&tr[1], "metal", 1, &b, 0.55f); track_init(&tr[2], "screech", 1, &c, 0.35f);
  static const int8_t bs[16] = {-1, 0, 0, 0, -1, 0, 0, 1, -1, 0, 0, 0, -1, 0, 3, 1};
  static const int8_t st[16] = {-1, -1, -1, 0, -1, -1, 0, -1, -1, -1, -1, 1, -1, 0, -1, -1};
  for (int bar = 0; bar < bars; bar++) {
    for (int i = 0; i < 16; i++) {
      int s0 = step_s(bpm, bar * 16 + i);
      if (bs[i] >= 0) { int nn = 29 + bs[i]; ev(s0, 0, nn, 1, i % 4 == 2 ? 1.f : 0.55f, 0); ev(s0 + step_s(bpm, 1) * 3 / 4, 0, nn, 0, 0, 0); }
      if (st[i] >= 0) { int nn = 62 + st[i] * 5; ev(s0, 1, nn, 1, 1.f, 0); ev(s0 + step_s(bpm, 1) / 2, 1, nn, 0, 0, 0); }
    }
    if (bar >= 4 && bar % 2 == 0) { int s0 = step_s(bpm, bar * 16); ev(s0, 2, 53, 1, 0.9f, 0); ev(s0 + step_s(bpm, 28), 2, 53, 0, 0, 0); }
  }
  render(tr, 3, au_ind);
  write_demo("industrial", tr, 3);
}

// ---- 6: knob tour on one held note (covers SUB, OVER, SPREAD, SHAPE, FOLD, CRUSH sweeps)
static void au_tour(Track* tr, int n, float s) {
  (void)n;
  hxv_params_t* p = &tr[0].p;
  p->sub = (uint8_t)lerp(0, 99, s / 5.f);
  p->over = (uint8_t)(s < 5.f ? 0 : lerp(0, 99, (s - 5.f) / 5.f));
  if (s >= 10.f) p->over = 0;
  p->spread = (uint8_t)(s < 10.f ? 0 : lerp(0, 99, (s - 10.f) / 5.f));
  if (s >= 15.f) p->spread = 30;
  p->shape = (uint8_t)(s < 15.f ? 0 : lerp(0, 99, (s - 15.f) / 5.f));
  p->fold = (uint8_t)(s < 20.f ? 0 : lerp(0, 80, (s - 20.f) / 4.f));
  p->crush = (uint8_t)(s < 24.f ? 0 : lerp(0, 90, (s - 24.f) / 4.f));
}
static void demo_tour() {
  begin(28.5f);
  hxv_params_t p = base();
  p.cutoff = 80; p.reso = 10; p.sustain = 99; p.release = 20; p.drift = 20;
  Track tr[1]; track_init(&tr[0], "tour", 1, &p, 0.8f);
  ev(0, 0, 41, 1, 0.9f, 0); ev(28 * SR, 0, 41, 0, 0, 0);
  render(tr, 1, au_tour);
  write_demo("knob_tour", tr, 1);
}

// ---- 7..: randomized fuzz (all 31 params incl. both models, all five filters, both sub waves, endpoints and mid values,
// random param changes between blocks, random notes with legato / retrigger / steals). Fixed seeds, 1 and 3 voices.
static uint32_t fz;
static uint32_t frnd() { fz = fz * 1664525u + 1013904223u; return fz >> 8; }
static int fpick(int hi) {                               // 0..hi, endpoints half of the time
  uint32_t r = frnd() % 8;
  if (r == 0) return 0;
  if (r == 1) return hi;
  return (int)(frnd() % (uint32_t)(hi + 1));
}
static int field_hi(const char* n) {
  if (!strcmp(n, "model") || !strcmp(n, "subwave")) return 1;
  if (!strcmp(n, "ftype")) return 4;
  return 99;
}
static bool frozen(const char* n) {   // debugging aid: FUZZ_FREEZE=a,b,c holds those fields at their base value
  const char* e = getenv("FUZZ_FREEZE"); if (!e) return false;
  std::string l = std::string(",") + e + ",", k = std::string(",") + n + ",";
  return l.find(k) != std::string::npos;
}
static void fuzz_params(hxv_params_t* p) {
  hxv_params_t b = base();
  for (int f = 0; f < kNumFields; f++) {
    int v = fpick(field_hi(kFields[f].name));
    ((uint8_t*)p)[kFields[f].off] = (uint8_t)(frozen(kFields[f].name) ? ((uint8_t*)&b)[kFields[f].off] : v);
  }
}
static void au_fuzz(Track* tr, int ntr, float s) {
  static int lastblk = -1;
  int blk = (int)(s * SR / BLK + 0.5f);
  if (blk <= lastblk) lastblk = -1;
  if (blk == lastblk) return;
  lastblk = blk;
  for (int t = 0; t < ntr; t++) {
    if (blk == 0) { fuzz_params(&tr[t].p); continue; }
    uint8_t ft0 = tr[t].p.ftype, md0 = tr[t].p.model;
    uint32_t r = frnd() % 64;
    if (r < 3) fuzz_params(&tr[t].p);
    else if (r < 14) {
      int f = (int)(frnd() % (uint32_t)kNumFields);
      { int v = fpick(field_hi(kFields[f].name)); if (!frozen(kFields[f].name)) ((uint8_t*)&tr[t].p)[kFields[f].off] = (uint8_t)v; }
    }
    // hxv.h keeps ONE set of states for what the granular graph has as separate nodes: the SVF and the LADDER share
    // ic1..ic4 (zeroed between notes), the VA SPREAD and the PM spread carrier share p2 (never zeroed). A switch of ftype
    // while sounding, or of model at all, differs by the other branch's stale state (an inaudible transient; documented
    // in docs/HXV_NODES.md), so the fuzz keeps ftype fixed while a voice sounds and model fixed per run.
    for (int i = 0; i < tr[t].nv; i++) if (tr[t].vs[i].v.stage != 0) tr[t].p.ftype = ft0;
    tr[t].p.model = md0;   // the VA / PM spread carriers share p2 in hxv.h (free running, kept across notes): model is fixed per fuzz run
  }
}
static void demo_fuzz(int idx, uint32_t seed, int nv) {
  char name[32]; snprintf(name, sizeof name, "fuzz%d", idx);
  fz = seed;
  begin(12.f);
  hxv_params_t p = base();
  Track tr[1]; track_init(&tr[0], name, nv, &p, 0.5f);
  int held = -1;
  for (int blk = 1; blk < nblocks - 2;) {
    int note = 24 + (int)(frnd() % 60);
    float vel = (float)(1 + frnd() % 8) / 8.f;   // exact in %g
    int legato = frnd() % 3 == 0;
    if (held >= 0 && frnd() % 3 == 0) { ev(blk * BLK + 3, 0, held, 0, 0, 0); held = -1; }
    else {
      if (nv > 1 && held >= 0) { ev(blk * BLK + 3, 0, held, 0, 0, 0); blk++; }
      ev(blk * BLK + 3, 0, note, 1, vel, nv == 1 ? legato : 0); held = note;
    }
    blk += 1 + (int)(frnd() % 40);
  }
  render(tr, 1, au_fuzz);
  write_demo(name, tr, 1);
}

int main(int argc, char** argv) {
  if (argc < 2) { fprintf(stderr, "usage: lab_ref <out dir>\n"); return 2; }
  gOut = argv[1];
  demo_bass(); demo_seq(); demo_lead(); demo_arp(); demo_pad(); demo_industrial(); demo_tour();
  demo_fuzz(0, 1u, 1); demo_fuzz(1, 77u, 1); demo_fuzz(2, 4242u, 1); demo_fuzz(3, 9001u, 3); demo_fuzz(4, 31337u, 1);
  demo_fuzz(5, 5u, 1); demo_fuzz(6, 123456u, 1); demo_fuzz(7, 99u, 3);
  return 0;
}
