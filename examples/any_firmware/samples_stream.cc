// Portable implementation of fd/samples.h that streams WAV files from a card
// through board.h. This is the part of a grid app that most needs care: the
// sample.player node (nodes/sample/player.h) reads frames in the AUDIO context
// and must never wait for the card, while the card is read in the MAIN loop.
//
// ---------------------------------------------------------------------------
// What is in RAM per voice (one static block of (RING + 2 * SPAN) int16 frames)
//
//   RING   FD_SMP_RING frames around the playhead, in the play direction.
//          Forward: [p - BACK, p - BACK + RING), backward: (p + 1 + BACK - RING,
//          p + 1 + BACK]. p = where the player says it is (seek()). Refilled by
//          samples_service(); restarted at p when the playhead leaves the window
//          (a jump to somewhere that was not cued).
//   SPAN 0 the start of the loop in the play direction (forward: from lo;
//          backward: the frames ending at hi, plus one, because the player
//          interpolates over the loop end). Reloaded when loop() changes the
//          region, so a loop wrap never waits for the card.
//   SPAN 1 from a cued jump target (cue()), loaded the moment the key is pressed,
//          up to a 16th before the jump happens.
//
// A frame that is in none of them is "not readable" and the player reads 0 for
// it: that is an underrun, counted in the stats, never a stall.
//
// ---------------------------------------------------------------------------
// Threads (exactly two, and they may interleave at any instruction)
//
//   producer = MAIN:  select / cue / loop / catalog / samples_service
//   consumer = AUDIO: view / seek
//
// The producer owns every file and every buffer; the consumer only READS the
// buffers and the published record. Between them:
//
//   * A small record (gen, length, rate, span {first, n} x 2, ring window
//     lo / hi) is published under a sequence counter (a "seqlock"): the producer
//     makes seq odd, writes the words, makes seq even again (release). The
//     consumer reads seq (acquire), the words, seq again, and accepts the copy
//     only if both reads are equal and even. If it cut into a publish, it uses
//     its previous consistent copy (`last`), which is always a state the
//     producer had published and is still honouring (rule 1 below). It never
//     waits.
//   * The consumer hands the playhead to the producer in ONE word
//     (seekw = frame << 1 | backward), so there is nothing to tear.
//
// Rules the producer follows so a reader of ANY published record never sees data
// change under it (this is what the self-review in the README checks):
//
//   1. Data first, record second: frames are written into a buffer region that
//      the PUBLISHED record does not claim, then the record is published (release).
//   2. A ring window is trimmed (published) BEFORE the frames it drops are
//      overwritten, and extended (published) AFTER the new frames are written.
//      The window never covers more than FD_SMP_RING frames, so a frame and the
//      one a ring length before it never both claim the same slot.
//   3. A span is unpublished (n = 0) before it is rewritten, and published again
//      when complete. A span is only unpublished when the playhead does not depend
//      on it, or when the ring already covers the playhead (see plan()): the
//      ring is allowed to hold the same frames as a span. The player looks in
//      the spans first, then the ring, and both hold identical data.
//   3b. Span 0 is where the ACTIVE loop wraps, but loop() announces the COMMANDED loop, which the player adopts
//      only when its quantised jump lands. So a reload of span 0 waits while the old loop is about to wrap
//      (FD_SMP_LOOP_HOLD_MS), see Plan().
//   3c. A backward ring window reaches BACK frames ABOVE the playhead, because the player interpolates
//      between frame p and p + 1 in both directions.
//   4. gen is bumped (with length = 0, no spans, no window) BEFORE a voice is
//      rebound. A consumer that saw the new gen with length 0 plays silence and
//      restarts when the new file shows up, exactly like the preview backend.
//
// One honest limit: on a single core, an interrupt runs to completion inside
// a main-loop pass, so a consumer that holds a snapshot while the producer
// runs is impossible, and the rules above are enough. On two cores a consumer
// block could still be reading a frame the producer starts to overwrite right
// after rule 2's trim; the result is one glitchy block, never a crash (every index
// is bounded by the snapshot). The ring keeps BACK frames of margin behind the
// playhead to make that practically unreachable.
// ---------------------------------------------------------------------------

#include <stdint.h>
#ifdef FD_SMP_TRACE_MISS
#include <stdio.h>
#endif
#include <string.h>

#include "board.h"
#include "fd/samples.h"
#include "fd_app.h"
#include "fd_config.h"

static_assert((FD_SMP_RING & (FD_SMP_RING - 1)) == 0, "FD_SMP_RING must be a power of two");
static_assert(FD_SMP_SPAN >= 16 && FD_SMP_BACK + FD_SMP_MINFILL < FD_SMP_RING, "ring too small for its margins");
static_assert(FD_SMP_VOICES >= 1 && FD_SMP_VOICES <= fd::samples::kVoices, "FD_SMP_VOICES must be 1..8");

namespace fd {
namespace samples {
namespace {

constexpr uint32_t kRing = FD_SMP_RING;
constexpr uint32_t kSpan = FD_SMP_SPAN;
constexpr uint32_t kBufFrames = kRing + 2 * kSpan;
constexpr uint32_t kNameLen = FD_SMP_NAME_LEN;
constexpr uint32_t kMaxFrames = 0x0FFFFFFFu;     // files are cut here (keeps all frame arithmetic far from 2^32)

// ---------------------------------------------------------------- atomics (portable GCC / clang builtins)

inline uint32_t Rd(const uint32_t& x) { return __atomic_load_n(&x, __ATOMIC_RELAXED); }
inline void Wr(uint32_t& x, uint32_t v) { __atomic_store_n(&x, v, __ATOMIC_RELAXED); }

// ---------------------------------------------------------------- the published record

struct Rec {
  uint32_t gen = 0, length = 0, lo = 0, hi = 0;
  uint32_t sf[2] = {0, 0}, sn[2] = {0, 0};
  float rate = 48000.0f;
};
constexpr int kWords = 9;

enum State : uint8_t { kIdle, kHdr, kRun, kFail };
enum Fmt : uint8_t { kPcm16, kPcm24, kPcm32, kFloat32 };

struct Voice {
  // ---- published: producer writes, consumer reads (through seq)
  uint32_t seq = 0;
  uint32_t words[kWords] = {};
  // ---- consumer
  uint32_t seekw = 0;                 // playhead << 1 | backward. Consumer writes, producer reads.
  uint32_t underruns = 0;             // consumer writes, producer reads (stats)
  Rec last;                           // the previous consistent snapshot (view / seek only)
  uint8_t missing = 0;
  // ---- producer
  Rec m;                              // what is published (the producer's own mirror)
  State state = kIdle;
  int h = -1;                         // open handle or -1
  char path[FD_SMP_PATH_LEN] = {};
  uint32_t fsize = 0, retryUntil = 0;
  // the file
  uint32_t dataOff = 0, frames = 0;
  float rate = 48000.0f;
  Fmt fmt = kPcm16;
  uint8_t ch = 1, bytesPerSample = 2;
  // what the player asked for
  bool loopSet = false, cueSet = false;
  int8_t loopBwd = 0, cueBwd = 0;
  uint32_t loopLo = 0, loopHi = 0, cueFrame = 0;
  // span load in progress: the target and frames loaded so far
  uint32_t tf[2] = {0, 0}, tn[2] = {0, 0}, done[2] = {0, 0};
  // the loop region span 0 was loaded for, and when a reload of it was first put off (see Plan)
  uint32_t spanLo = 0, spanHi = 0, holdSince = 0;
  bool holding = false;
};

Voice g_v[FD_SMP_VOICES];
alignas(4) int16_t g_buf[FD_SMP_VOICES][kBufFrames];
alignas(4) uint8_t g_scratch[FD_SMP_READ_BYTES];
fd_smp_stats_t g_st;

inline int16_t* RingBuf(int i) { return g_buf[i]; }
inline int16_t* SpanBuf(int i, int k) { return g_buf[i] + kRing + size_t(k) * kSpan; }

uint32_t FrameBytes(const Voice& v) { return uint32_t(v.ch) * v.bytesPerSample; }

// ---------------------------------------------------------------- publish (producer) / snapshot (consumer)

// The record is published whole. Odd seq = being written.
void Publish(Voice& v) {
  const uint32_t s = Rd(v.seq);
  Wr(v.seq, s + 1u);
  __atomic_thread_fence(__ATOMIC_RELEASE);          // the odd seq is visible before any word changes
  uint32_t rb;
  memcpy(&rb, &v.m.rate, 4);
  const uint32_t w[kWords] = {v.m.gen, v.m.length, v.m.lo, v.m.hi, v.m.sf[0], v.m.sf[1], v.m.sn[0], v.m.sn[1], rb};
  for (int i = 0; i < kWords; ++i) Wr(v.words[i], w[i]);
  __atomic_store_n(&v.seq, s + 2u, __ATOMIC_RELEASE);   // the words are visible before the even seq
}

bool ReadRec(Voice& v, Rec& r) {
  const uint32_t a = __atomic_load_n(&v.seq, __ATOMIC_ACQUIRE);
  if (a & 1u) return false;                          // cut into a publish
  uint32_t w[kWords];
  for (int i = 0; i < kWords; ++i) w[i] = Rd(v.words[i]);
  __atomic_thread_fence(__ATOMIC_ACQUIRE);
  if (Rd(v.seq) != a) return false;                  // a publish started while reading
  r.gen = w[0]; r.length = w[1]; r.lo = w[2]; r.hi = w[3];
  r.sf[0] = w[4]; r.sf[1] = w[5]; r.sn[0] = w[6]; r.sn[1] = w[7];
  memcpy(&r.rate, &w[8], 4);
  return true;
}

// Consumer: the current record, else the previous consistent one.
void Snapshot(Voice& v, Rec& r) {
  if (ReadRec(v, r)) v.last = r;
  else r = v.last;
}

inline bool Has(const Rec& s, uint32_t f) {
  return (f - s.sf[0] < s.sn[0]) || (f - s.sf[1] < s.sn[1]) || (f >= s.lo && f < s.hi);
}

// ---------------------------------------------------------------- the catalog

struct Catalog {
  bool valid = false;
  int nFolders = 0;
  char name[FD_SMP_MAX_FOLDERS][kNameLen] = {};
  uint8_t count[FD_SMP_MAX_FOLDERS] = {};            // wav files per folder (capped at FD_SMP_MAX_FILES)
  int cachedFolder = -1;                             // the folder whose file names are in `files`
  int nCached = 0;
  char files[FD_SMP_MAX_FILES][kNameLen] = {};
} g_cat;

int Lc(int c) { return c >= 'A' && c <= 'Z' ? c + 32 : c; }

// Case-insensitive; ties broken bytewise so the order is strict and stable.
int NameCmp(const char* a, const char* b) {
  for (; *a && *b; ++a, ++b) {
    const int d = Lc(uint8_t(*a)) - Lc(uint8_t(*b));
    if (d) return d;
  }
  const int d = Lc(uint8_t(*a)) - Lc(uint8_t(*b));
  return d ? d : strcmp(a, b);
}

bool IsWav(const char* n, size_t len) {
  return len >= 5 && len < kNameLen && n[0] != '.' && n[len - 4] == '.' && Lc(uint8_t(n[len - 3])) == 'w' &&
         Lc(uint8_t(n[len - 2])) == 'a' && Lc(uint8_t(n[len - 1])) == 'v';
}

// Keeps the `max` smallest names seen, sorted: a bounded insertion sort, so a card with
// thousands of files costs no more RAM than FD_SMP_MAX_FILES names.
struct TopN {
  char (*out)[kNameLen];
  int max, n;
};
void TopAdd(TopN* t, const char* name) {
  int i = t->n;
  if (i == t->max) {
    if (NameCmp(name, t->out[i - 1]) >= 0) return;
    --i;
  } else {
    ++t->n;
  }
  while (i > 0 && NameCmp(t->out[i - 1], name) > 0) {
    memcpy(t->out[i], t->out[i - 1], kNameLen);
    --i;
  }
  memcpy(t->out[i], name, strlen(name) + 1);
}

int CbDirs(const char* name, int isDir, void* ctx) {
  const size_t l = strlen(name);
  if (isDir && l && l < kNameLen && name[0] != '.') TopAdd(static_cast<TopN*>(ctx), name);
  return 0;
}
int CbWavs(const char* name, int isDir, void* ctx) {
  if (!isDir && IsWav(name, strlen(name))) TopAdd(static_cast<TopN*>(ctx), name);
  return 0;
}
int CbCount(const char* name, int isDir, void* ctx) {
  if (!isDir && IsWav(name, strlen(name))) ++*static_cast<int*>(ctx);
  return 0;
}

// dst = a + "/" + b [+ "/" + c]; false if it does not fit.
bool Join(char* dst, size_t cap, const char* a, const char* b, const char* c = nullptr) {
  size_t n = 0;
  auto put = [&](const char* s, bool sep) {
    if (sep && n + 1 < cap) dst[n++] = '/';
    while (*s && n + 1 < cap) dst[n++] = *s++;
    return *s == 0;
  };
  bool ok = put(a, false) && put(b, true) && (!c || put(c, true));
  dst[n < cap ? n : cap - 1] = 0;
  return ok;
}

void Log(const char* a, const char* b = "") {
  char line[FD_SMP_PATH_LEN + 40];
  size_t n = 0;
  while (*a && n + 1 < sizeof line) line[n++] = *a++;
  while (*b && n + 1 < sizeof line) line[n++] = *b++;
  line[n] = 0;
  board_log(line);
}

// Folders = the sub-directories of the root that hold at least one .wav (as the preview
// backend). Costs one directory pass per folder, once, on first use.
void Scan() {
  g_cat.valid = true;
  g_cat.nFolders = 0;
  g_cat.cachedFolder = -1;
  char dirs[FD_SMP_MAX_FOLDERS][kNameLen];
  TopN t = {dirs, FD_SMP_MAX_FOLDERS, 0};
  if (board_fs_list(board_sample_root(), CbDirs, &t) < 0) return;
  for (int i = 0; i < t.n; ++i) {
    char p[FD_SMP_PATH_LEN];
    int n = 0;
    if (!Join(p, sizeof p, board_sample_root(), dirs[i])) continue;
    if (board_fs_list(p, CbCount, &n) < 0 || n == 0) continue;
    memcpy(g_cat.name[g_cat.nFolders], dirs[i], kNameLen);
    g_cat.count[g_cat.nFolders] = uint8_t(n > FD_SMP_MAX_FILES ? FD_SMP_MAX_FILES : n);
    ++g_cat.nFolders;
  }
}
inline void Ensure() { if (!g_cat.valid) Scan(); }

// The names of one folder, cached; the next folder asked for replaces them.
bool LoadFolder(int folder) {
  Ensure();
  if (folder < 0 || folder >= g_cat.nFolders) return false;
  if (g_cat.cachedFolder == folder) return true;
  char p[FD_SMP_PATH_LEN];
  TopN t = {g_cat.files, FD_SMP_MAX_FILES, 0};
  g_cat.cachedFolder = -1;
  if (!Join(p, sizeof p, board_sample_root(), g_cat.name[folder]) || board_fs_list(p, CbWavs, &t) < 0) return false;
  g_cat.nCached = t.n;
  g_cat.cachedFolder = folder;
  return true;
}

// ---------------------------------------------------------------- WAV header and sample conversion

uint32_t U32(const uint8_t* p) { return p[0] | p[1] << 8 | p[2] << 16 | uint32_t(p[3]) << 24; }
uint16_t U16(const uint8_t* p) { return uint16_t(p[0] | p[1] << 8); }

bool Due(const Voice& v) { return int32_t(board_millis() - v.retryUntil) >= 0; }

void CloseHandle(Voice& v) {
  if (v.h >= 0) board_fs_close(v.h);
  v.h = -1;
}

// 0 ok, -1 could not open.
int EnsureHandle(Voice& v) {
  if (v.h >= 0) return 0;
  uint32_t size = 0;
  const int h = board_fs_open(v.path, &size);
  if (h < 0) return -1;
  v.h = h;
  v.fsize = size;
  return 0;
}

// Exactly n bytes at `off`: 0 ok, -1 card error, -2 short (the file is shorter than its header says).
int ReadAt(Voice& v, uint32_t off, void* buf, uint32_t n, uint32_t* got = nullptr) {
  int rc = EnsureHandle(v);
  if (rc) return rc;
  const int32_t r = board_fs_read(v.h, off, buf, n);
  if (!FD_SMP_KEEP_HANDLES) CloseHandle(v);
  ++g_st.reads;
  if (r < 0) return -1;
  g_st.read_bytes += uint32_t(r);
  if (got) *got = uint32_t(r);
  return uint32_t(r) == n || got ? 0 : -2;
}

// 0 ok, 1 not a usable WAV, < 0 a read failed. Chunk lengths are never trusted: every offset is
// checked in 64 bits against the file size. PCM 16 / 24 / 32, float 32, plain or extensible.
int ParseHeader(Voice& v) {
  uint8_t b[48];
  uint32_t got = 0;
  if (EnsureHandle(v)) return -1;
  const uint32_t fsz = v.fsize;
  if (fsz < 44) return 1;
  int rc = ReadAt(v, 0, b, 12);
  if (rc) return rc == -2 ? 1 : rc;
  if (memcmp(b, "RIFF", 4) || memcmp(b + 8, "WAVE", 4)) return 1;
  uint64_t off = 12, dataOff = 0, dataLen = 0;
  uint32_t fmt = 0, ch = 0, bits = 0, rate = 0;
  for (int chunks = 0; off + 8 <= fsz && chunks < 64; ++chunks) {
    const uint32_t n = fsz - uint32_t(off) < sizeof b ? fsz - uint32_t(off) : uint32_t(sizeof b);
    rc = ReadAt(v, uint32_t(off), b, n, &got);
    if (rc) return rc;
    if (got < 8) return 1;
    const uint64_t len = U32(b + 4);
    if (!memcmp(b, "fmt ", 4)) {
      if (len < 16 || got < 24) return 1;
      fmt = U16(b + 8); ch = U16(b + 10); rate = U32(b + 12); bits = U16(b + 22);
      if (fmt == 0xFFFE) {                                // extensible: the sub-format's first word
        if (len < 40 || got < 34) return 1;
        fmt = U16(b + 32);
      }
    } else if (!memcmp(b, "data", 4)) {
      dataOff = off + 8;
      dataLen = len;
      break;
    }
    off += 8 + len + (len & 1);
  }
  if (!dataOff || !rate || ch < 1 || ch > FD_SMP_MAX_CH) return 1;
  const bool ok = (fmt == 1 && (bits == 16 || bits == 24 || bits == 32)) || (fmt == 3 && bits == 32);
  if (!ok || dataOff >= fsz || rate < 1000 || rate > 768000) return 1;
  const uint32_t frameBytes = bits / 8u * ch;
  if (dataLen > fsz - dataOff) dataLen = fsz - dataOff;   // streaming encoders write 0xFFFFFFFF
  uint64_t frames = dataLen / frameBytes;
  if (frames > kMaxFrames) frames = kMaxFrames;
  if (frames < 2) return 1;
  v.dataOff = uint32_t(dataOff);
  v.frames = uint32_t(frames);
  v.rate = float(rate);
  v.ch = uint8_t(ch);
  v.bytesPerSample = uint8_t(bits / 8u);
  v.fmt = fmt == 3 ? kFloat32 : bits == 16 ? kPcm16 : bits == 24 ? kPcm24 : kPcm32;
  return 0;
}

// float -> int16 exactly as the desktop preview backend does it (NaN -> 0, clamp, truncate).
inline int16_t ToI16(float v) {
  v = !(v >= -1.0f) ? (v != v ? 0.0f : -1.0f) : v > 1.0f ? 1.0f : v;
  return int16_t(v * 32767.0f);
}

// n frames of raw file data -> channel 0 as int16. The other channels are skipped.
void Convert(const Voice& v, const uint8_t* raw, int16_t* dst, uint32_t n) {
  const uint32_t fb = FrameBytes(v);
  switch (v.fmt) {
    case kPcm16:
      for (uint32_t i = 0; i < n; ++i) {
        const int16_t s = int16_t(U16(raw + i * fb));
        dst[i] = FD_SMP_PREVIEW_EXACT ? ToI16(s / 32768.0f) : s;
      }
      break;
    case kPcm24:
      for (uint32_t i = 0; i < n; ++i) {
        const uint8_t* s = raw + i * fb;
        dst[i] = ToI16(float(int32_t(uint32_t(s[0]) << 8 | uint32_t(s[1]) << 16 | uint32_t(s[2]) << 24)) / 2147483648.0f);
      }
      break;
    case kPcm32:
      for (uint32_t i = 0; i < n; ++i) dst[i] = ToI16(float(int32_t(U32(raw + i * fb))) / 2147483648.0f);
      break;
    case kFloat32:
      for (uint32_t i = 0; i < n; ++i) {
        const uint32_t u = U32(raw + i * fb);
        float f;
        memcpy(&f, &u, 4);
        dst[i] = ToI16(f);
      }
      break;
  }
}

// Read n frames from file frame `first` into dst; with wrapMask the destination is the ring (frame f
// lives at f & mask: at most two pieces).
int ReadConv(Voice& v, uint32_t first, uint32_t n, int16_t* dst, uint32_t wrapMask) {
  const uint32_t fb = FrameBytes(v);
  const int rc = ReadAt(v, v.dataOff + first * fb, g_scratch, n * fb);
  if (rc) return rc;
  if (!wrapMask) {
    Convert(v, g_scratch, dst, n);
  } else {
    const uint32_t i0 = first & wrapMask;
    uint32_t p1 = wrapMask + 1u - i0;
    if (p1 > n) p1 = n;
    Convert(v, g_scratch, dst + i0, p1);
    if (p1 < n) Convert(v, g_scratch + size_t(p1) * fb, dst, n - p1);
  }
  return 0;
}

uint32_t ChunkFrames(const Voice& v) {
  const uint32_t c = FD_SMP_READ_BYTES / FrameBytes(v);
  return c ? c : 1;
}

// ---------------------------------------------------------------- producer helpers

// Nothing readable, a new gen. The audio side plays silence until the file is up again.
void Unpublish(Voice& v, bool bumpGen) {
  v.m.length = 0;
  v.m.sn[0] = v.m.sn[1] = 0;
  v.m.lo = v.m.hi = 0;
  if (bumpGen) ++v.m.gen;
  Publish(v);
  v.tn[0] = v.tn[1] = 0;
  v.done[0] = v.done[1] = 0;
}

void Unbind(Voice& v) {
  Unpublish(v, true);
  CloseHandle(v);
  v.state = kIdle;
  v.holding = false;
  Wr(v.seekw, 0);
  v.missing = 0;
}

// The loop region the player asked for, as the stream sees it (clamped to the file; a bad one = the whole file).
void EffLoop(const Voice& v, uint32_t* lo, uint32_t* hi, bool* bwd) {
  const uint32_t len = v.frames;
  uint32_t l = v.loopLo, h = v.loopHi;
  if (!v.loopSet) { *lo = 0; *hi = len; *bwd = false; return; }
  if (h > len) h = len;
  if (h < l || h - l < 2) { l = 0; h = len; }
  *lo = l; *hi = h; *bwd = v.loopBwd != 0;
}

// The frames span k should hold: [*first, *first + *n), n = 0 means nothing is wanted.
void SpanTarget(const Voice& v, int k, uint32_t* first, uint32_t* n) {
  const uint32_t len = v.frames;
  *first = 0;
  *n = 0;
  if (k == 0) {
    uint32_t lo, hi;
    bool bwd;
    EffLoop(v, &lo, &hi, &bwd);
    if (!bwd) {
      *first = lo;
      *n = hi - lo < kSpan ? hi - lo : kSpan;
    } else {                                           // backward: the frames ending at hi, plus one
      const uint32_t e = hi + 1u < len ? hi + 1u : len;
      *n = e - lo < kSpan ? e - lo : kSpan;
      *first = e - *n;
    }
  } else if (v.cueSet) {
    // The player may change the direction between cue() and the jump (the second key of a two-key
    // loop does exactly that), so the span STRADDLES the target instead of following cue()'s dir.
    const uint32_t f = v.cueFrame < len ? v.cueFrame : len - 1u;
    uint32_t first0 = f > kSpan / 2 ? f - kSpan / 2 : 0;
    if (len - first0 < kSpan && len > kSpan) first0 = len - kSpan;   // near the end: the last kSpan frames
    *first = first0;
    *n = len - first0 < kSpan ? len - first0 : kSpan;
  }
}

bool SpanNeeded(const Voice& v, int k) {
  uint32_t f, n;
  SpanTarget(v, k, &f, &n);
  return n && !(v.m.sn[k] == n && v.m.sf[k] == f);
}

// Does the playhead (this frame or the next one, which the player interpolates with) sit in the span now published?
bool PlayheadInSpan(const Voice& v, int k) {
  const uint32_t p = Rd(v.seekw) >> 1;
  return p - v.m.sf[k] < v.m.sn[k] || p + 1u - v.m.sf[k] < v.m.sn[k];
}

// Will the old loop (the region span 0 was loaded for) wrap within FD_SMP_LOOP_HOLD_MS? Its wrap lands on span 0.
bool OldLoopWrapsSoon(const Voice& v) {
  const uint32_t w = Rd(v.seekw), p = w >> 1;
  if (p - v.spanLo > v.spanHi - v.spanLo) return false;   // not inside [lo, hi]: no wrap of that loop is coming
  const uint32_t dist = (w & 1u) ? p - v.spanLo : v.spanHi - p;
  return dist < uint32_t(v.rate * float(FD_SMP_LOOP_HOLD_MS) * 0.001f);
}

// Is the frame run the player is about to read (BACK frames in the play direction) in the ring?
bool RingCovers(const Voice& v) {
  const uint32_t w = Rd(v.seekw), p = w >> 1, len = v.frames;
  if (p >= len) return true;
  if (!(w & 1u)) {
    const uint32_t need = p + FD_SMP_BACK < len ? p + FD_SMP_BACK : len;
    return v.m.lo <= p && v.m.hi >= need;
  }
  const uint32_t needLo = p > FD_SMP_BACK ? p - FD_SMP_BACK : 0;
  const uint32_t needHi = p + 2u < len ? p + 2u : len;
  return v.m.lo <= needLo && v.m.hi >= needHi;
}

// ---------------------------------------------------------------- jobs (producer)

enum Kind { kNone, kJobHdr, kJobSpan0, kJobSpan1, kJobRing };
struct Job {
  Kind kind = kNone;
  int vo = 0, prio = 99;
  uint32_t key = 0xFFFFFFFFu, a = 0, n = 0;
  bool bwd = false;
};

// The ring: decide restart / trim (published at once, no data is touched yet), then the next read.
// The ring always covers the PLAYHEAD, whatever the spans hold: that is what makes it safe to
// reload a span the playhead is currently inside. Returns the priority, -1 = nothing to read.
int RingPlan(Voice& v, Job& j) {
  const uint32_t w = Rd(v.seekw), len = v.frames;
  uint32_t q = w >> 1;
  const bool bwd = (w & 1u) != 0;
  if (q >= len) {
    if (!bwd) return -1;                               // past the end going forward: nothing more to read
    q = len - 1u;
  }
  const uint32_t lo = v.m.lo, hi = v.m.hi;
  // Backward, the window must reach ABOVE the playhead: the player interpolates between frame p and p + 1,
  // so a restart starts the (still empty) window BACK frames above it, and the first read fills downwards.
  uint32_t top = q + 1u + FD_SMP_BACK;
  if (top > len) top = len;
  const bool usable = !bwd ? (lo <= q && q <= hi)
                           : ((lo <= q + 1u && q + 1u <= hi) || (lo == hi && hi >= q + 1u && hi <= top));
  if (!usable) {                                       // the playhead left the window: restart the ring at it
    v.m.lo = v.m.hi = bwd ? top : q;
    Publish(v);
    ++g_st.ring_restarts;
  }
  uint32_t ld, hd;                                     // the window we want: [ld, hd)
  if (!bwd) {
    ld = q > FD_SMP_BACK ? q - FD_SMP_BACK : 0;
    hd = ld + kRing;
    if (hd > len) hd = len;
  } else {
    hd = q + 1u + FD_SMP_BACK;
    if (hd > len) hd = len;
    ld = hd > kRing ? hd - kRing : 0;
  }
  const bool clipped = hd - ld < kRing;
  const uint32_t nlo = v.m.lo > ld ? v.m.lo : ld;
  uint32_t nhi = v.m.hi < hd ? v.m.hi : hd;
  const uint32_t tlo = nlo > nhi ? nhi : nlo;
  if (tlo != v.m.lo || nhi != v.m.hi) {                // trim to the wanted window BEFORE any frame is overwritten (rule 2)
    v.m.lo = tlo;
    v.m.hi = nhi;
    Publish(v);
  }
  const uint32_t room = !bwd ? hd - v.m.hi : v.m.lo - ld;
  const uint32_t ahead = !bwd ? v.m.hi - q : q + 1u - v.m.lo;
  if (!room || (room < FD_SMP_MINFILL && !clipped)) return -1;
  const uint32_t chunk = ChunkFrames(v);
  const uint32_t n = room < chunk ? room : chunk;
  j.n = n;
  j.a = !bwd ? v.m.hi : v.m.lo - n;
  j.key = ahead;
  j.bwd = bwd;
  return ahead < FD_SMP_URGENT ? 0 : 3;
}

void Cand(Job& best, Kind kind, int i, int prio, const Job& j) {
  if (prio < best.prio || (prio == best.prio && j.key < best.key)) {
    best = j;
    best.kind = kind;
    best.vo = i;
    best.prio = prio;
  }
}

void Plan(int i, Job& best) {
  Voice& v = g_v[i];
  Job j, sj;
  j.vo = sj.vo = i;
  if ((v.state != kHdr && v.state != kRun) || !Due(v)) return;
  if (v.state == kHdr) {
    Cand(best, kJobHdr, i, 1, j);
    return;
  }
  // The ring first (it may publish a restart), then the spans: a published span is only dropped for a
  // new target when the playhead does not need it, or when the ring already holds the playhead (rule 3).
  const int pr = v.m.length ? RingPlan(v, j) : -1;
  const bool covered = RingCovers(v);
  for (int k = 0; k < 2; ++k) {
    if (!SpanNeeded(v, k)) {
      if (k == 0) v.holding = false;
      continue;
    }
    bool go = v.m.sn[k] == 0 || covered || !PlayheadInSpan(v, k);
    // Span 0 is the landing place of the ACTIVE loop's wraps, but loop() announces the COMMANDED loop, which
    // the player only adopts when its quantised jump lands (up to a 16th later). Until then the old loop keeps
    // wrapping onto the old span, so the reload waits while that wrap is less than FD_SMP_LOOP_HOLD_MS away
    // (after the wrap the next one is far off and the reload goes ahead), and never longer than that in time.
    if (go && k == 0 && v.m.sn[0] != 0 && OldLoopWrapsSoon(v)) {
      const uint32_t now = board_millis();
      if (!v.holding) { v.holding = true; v.holdSince = now; }
      go = uint32_t(now - v.holdSince) >= FD_SMP_LOOP_HOLD_MS;
    }
    if (go) Cand(best, k ? kJobSpan1 : kJobSpan0, i, 1, sj);
  }
  if (pr >= 0) Cand(best, kJobRing, i, pr, j);
}

void Fail(Voice& v) {
  ++g_st.io_errors;
  CloseHandle(v);
  v.retryUntil = board_millis() + FD_SMP_RETRY_MS;
}

void JobHdr(Voice& v) {
  const int rc = ParseHeader(v);
  if (rc < 0) { Fail(v); return; }                     // the card: try again later
  if (rc) {                                            // not a usable WAV
    Unpublish(v, true);
    CloseHandle(v);
    v.state = kFail;
    Log("samples: unusable WAV ", v.path);
    return;
  }
  v.state = kRun;
  v.tn[0] = v.tn[1] = 0;
  v.done[0] = v.done[1] = 0;
}

// One read of the span being (re)loaded.
void JobSpan(int i, int k) {
  Voice& v = g_v[i];
  uint32_t f, n;
  SpanTarget(v, k, &f, &n);
  if (v.tn[k] != n || v.tf[k] != f || v.done[k] > n) {   // a new target: drop the old content first (rule 3), then rewrite
    if (v.m.sn[k]) {
      v.m.sn[k] = 0;
      Publish(v);
    }
    v.tf[k] = f;
    v.tn[k] = n;
    v.done[k] = 0;
  }
  const uint32_t chunk = ChunkFrames(v);
  const uint32_t c = n - v.done[k] < chunk ? n - v.done[k] : chunk;
  if (ReadConv(v, f + v.done[k], c, SpanBuf(i, k) + v.done[k], 0)) { Fail(v); return; }
  ++g_st.span_reads;
  v.done[k] += c;
  if (v.done[k] == n) {                                // complete: publish (data first, record second: rule 1)
    v.m.sf[k] = f;
    v.m.sn[k] = n;
    if (k == 0) {
      bool bwd;
      EffLoop(v, &v.spanLo, &v.spanHi, &bwd);
      v.holding = false;
      if (!v.m.length) {                               // the first loop start makes the file "loaded"
        v.m.length = v.frames;
        v.m.rate = v.rate;
      }
    }
    Publish(v);
  }
}

void JobRing(int i, const Job& j) {
  Voice& v = g_v[i];
  if (ReadConv(v, j.a, j.n, RingBuf(i), kRing - 1u)) { Fail(v); return; }
  ++g_st.ring_reads;
  if (!j.bwd) v.m.hi = j.a + j.n;                      // extend AFTER the frames are written (rule 2)
  else v.m.lo = j.a;
  Publish(v);
}

}  // namespace

// ================================================================== fd/samples.h: catalog

int folders() {
  Ensure();
  return g_cat.nFolders;
}

const char* folderName(int f) {
  Ensure();
  return f >= 0 && f < g_cat.nFolders ? g_cat.name[f] : "";
}

int files(int f) {
  Ensure();
  return f >= 0 && f < g_cat.nFolders ? g_cat.count[f] : 0;
}

// The pointer stays valid until another folder's names are asked for (scripts copy it at once).
const char* fileName(int f, int i) {
  if (i < 0 || !LoadFolder(f) || i >= g_cat.nCached) return "";
  return g_cat.files[i];
}

// ================================================================== fd/samples.h: voices, MAIN side

void select(int voice, int folder, int file) {
  if (voice < 0 || voice >= FD_SMP_VOICES) {
    if (voice >= FD_SMP_VOICES && file >= 0) Log("samples: voice number above FD_SMP_VOICES, ignored", "");
    return;
  }
  Voice& v = g_v[voice];
  ++g_st.selects;
  Unbind(v);                                           // publishes a new gen with length 0
  if (folder < 0 || file < 0) return;
  const char* name = fileName(folder, file);
  if (!*name) {
    Log("samples: no such file", "");
    return;
  }
  if (!Join(v.path, sizeof v.path, board_sample_root(), g_cat.name[folder], name)) {
    Log("samples: path too long: ", name);
    return;
  }
  v.retryUntil = board_millis();
  v.state = kHdr;
}

void cue(int voice, uint32_t frame, int dir) {
  if (voice < 0 || voice >= FD_SMP_VOICES) return;
  Voice& v = g_v[voice];
  v.cueFrame = frame;
  v.cueBwd = dir < 0;
  v.cueSet = true;
}

// Not reset by select(): the player resends the region only when it changes, and a new file of the
// same length keeps it. A region that does not fit the new file is clamped (EffLoop).
void loop(int voice, uint32_t lo, uint32_t hi, int dir) {
  if (voice < 0 || voice >= FD_SMP_VOICES) return;
  Voice& v = g_v[voice];
  v.loopLo = lo;
  v.loopHi = hi;
  v.loopBwd = dir < 0;
  v.loopSet = true;
}

// ================================================================== fd/samples.h: AUDIO side (never blocks)

void view(int voice, SampleView& out) {
  out = SampleView();
  if (voice < 0 || voice >= FD_SMP_VOICES) return;
  Voice& v = g_v[voice];
  Rec s;
  Snapshot(v, s);
  out.gen = s.gen;
  if (!s.length) return;                               // nothing bound, still loading
  out.ring = RingBuf(voice);
  out.mask = kRing - 1u;
  out.lo = s.lo;
  out.hi = s.hi;
  for (int k = 0; k < 2; ++k) {
    out.span[k].p = SpanBuf(voice, k);
    out.span[k].first = s.sf[k];
    out.span[k].n = s.sn[k];
  }
  out.length = s.length;
  out.rate = s.rate;
}

void seek(int voice, uint32_t frame, int dir) {
  if (voice < 0 || voice >= FD_SMP_VOICES) return;
  Voice& v = g_v[voice];
  if (frame > 0x7FFFFFFFu) frame = 0x7FFFFFFFu;
  Wr(v.seekw, frame << 1 | (dir < 0 ? 1u : 0u));
  Rec s;
  Snapshot(v, s);
  if (s.length && frame < s.length) {                  // count one underrun per episode of a missing playhead frame
    const bool miss = !Has(s, frame);
    if (miss && !v.missing) {
      Wr(v.underruns, Rd(v.underruns) + 1u);
#ifdef FD_SMP_TRACE_MISS                               // desktop debugging aid only: stdio in the audio context
      fprintf(stderr, "miss: voice %d frame %u dir %d length %u ring [%u,%u) span0 %u+%u span1 %u+%u\n", voice, frame, dir, s.length,
              s.lo, s.hi, s.sf[0], s.sn[0], s.sf[1], s.sn[1]);
#endif
    }
    v.missing = miss;
  }
}

}  // namespace samples
}  // namespace fd

// ================================================================== the shell's entry points (MAIN)

using namespace fd::samples;

extern "C" {

void samples_service(void) {
  ++g_st.service_calls;
  bool any = false;
  for (int i = 0; i < FD_SMP_VOICES; ++i) any |= g_v[i].state == kHdr || g_v[i].state == kRun;
  if (!any) return;
  for (int budget = FD_SMP_IO_PER_PASS; budget > 0; --budget) {
    Job best;
    for (int i = 0; i < FD_SMP_VOICES; ++i) Plan(i, best);
    if (best.kind == kNone) break;
    Voice& v = g_v[best.vo];
#ifdef FD_SMP_TRACE_MISS
    fprintf(stderr, "job t=%u kind %d voice %d prio %d a=%u n=%u p=%u/%u\n", board_millis(), int(best.kind), best.vo, best.prio, best.a, best.n, Rd(v.seekw) >> 1, Rd(v.seekw) & 1u);
#endif
    switch (best.kind) {
      case kJobHdr: JobHdr(v); break;
      case kJobSpan0: JobSpan(best.vo, 0); break;
      case kJobSpan1: JobSpan(best.vo, 1); break;
      default: JobRing(best.vo, best); break;
    }
  }
}

void samples_shutdown(void) {
  for (int i = 0; i < FD_SMP_VOICES; ++i) Unbind(g_v[i]);
}

uint32_t fd_smp_ram_bytes(void) { return uint32_t(sizeof g_v + sizeof g_buf + sizeof g_scratch + sizeof g_cat); }

void fd_smp_rescan(void) {
  g_cat.valid = false;
  g_cat.cachedFolder = -1;
}

void fd_smp_get_stats(fd_smp_stats_t* s) {
  *s = g_st;
  s->underruns = 0;
  for (int i = 0; i < FD_SMP_VOICES; ++i) s->underruns += Rd(g_v[i].underruns);
}

void fd_smp_reset_stats(void) {
  memset(&g_st, 0, sizeof g_st);
  for (int i = 0; i < FD_SMP_VOICES; ++i) Wr(g_v[i].underruns, 0);
}

}  // extern "C"
