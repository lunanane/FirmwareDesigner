// Host preview backend of fd/samples.h: the catalog is a directory on disk
// (each subfolder is a folder, its *.wav files the samples, both sorted by
// name), and select() loads the whole file into RAM. Like the Hermod stream
// engine it keeps channel 0 only, as int16.
//
// The root is fd::host::sampleRoot (set by the host shell from the score's
// "samples <dir>" line), else $FD_SAMPLES, else "samples".

#include <dirent.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>

#include <algorithm>
#include <string>
#include <vector>

#include "fd/samples.h"

namespace fd {
namespace host {
extern const char* sampleRoot;            // defined by the host shell (render_main.cpp)
}

namespace samples {
namespace {

struct Folder {
  std::string name;
  std::vector<std::string> files;
};

struct Voice {
  std::vector<int16_t> data;
  float rate = 48000.0f;
  uint32_t gen = 0;
  int folder = -1, file = -1;
};

std::vector<Folder> g_folders;
bool g_scanned = false;
Voice g_voice[kVoices];

std::string Root() {
  if (host::sampleRoot && *host::sampleRoot) return host::sampleRoot;
  const char* e = getenv("FD_SAMPLES");
  return e && *e ? e : "samples";
}

bool IsDir(const std::string& p) {
  struct stat st;
  return stat(p.c_str(), &st) == 0 && S_ISDIR(st.st_mode);
}

bool IsWav(const char* n) {
  size_t k = strlen(n);
  if (k < 5) return false;
  const char* e = n + k - 4;
  return e[0] == '.' && (e[1] | 32) == 'w' && (e[2] | 32) == 'a' && (e[3] | 32) == 'v';
}

std::vector<std::string> List(const std::string& dir, bool dirs) {
  std::vector<std::string> out;
  DIR* d = opendir(dir.c_str());
  if (!d) return out;
  while (dirent* e = readdir(d)) {
    if (e->d_name[0] == '.') continue;
    std::string p = dir + "/" + e->d_name;
    if (dirs ? IsDir(p) : (!IsDir(p) && IsWav(e->d_name))) out.push_back(e->d_name);
  }
  closedir(d);
  std::sort(out.begin(), out.end());
  return out;
}

void Scan() {
  if (g_scanned) return;
  g_scanned = true;
  const std::string root = Root();
  for (const std::string& f : List(root, true)) {
    Folder fo;
    fo.name = f;
    fo.files = List(root + "/" + f, false);
    if (!fo.files.empty()) g_folders.push_back(fo);
  }
}

uint32_t U32(const uint8_t* p) { return p[0] | p[1] << 8 | p[2] << 16 | uint32_t(p[3]) << 24; }
uint16_t U16(const uint8_t* p) { return uint16_t(p[0] | p[1] << 8); }

// WAV (PCM 16 / 24 / 32, float 32, plain or extensible) -> channel 0 as int16.
bool LoadWav(const std::string& path, std::vector<int16_t>& out, float& rate) {
  FILE* f = fopen(path.c_str(), "rb");
  if (!f) return false;
  std::vector<uint8_t> b;
  uint8_t buf[65536];
  size_t k;
  while ((k = fread(buf, 1, sizeof buf, f)) > 0) b.insert(b.end(), buf, buf + k);
  fclose(f);
  if (b.size() < 12 || memcmp(&b[0], "RIFF", 4) || memcmp(&b[8], "WAVE", 4)) return false;
  int fmt = 0, ch = 0, bits = 0;
  rate = 0.0f;
  size_t o = 12;
  while (o + 8 <= b.size()) {
    const uint32_t n = U32(&b[o + 4]);
    const size_t body = o + 8;
    if (!memcmp(&b[o], "fmt ", 4) && n >= 16 && body + 16 <= b.size()) {
      fmt = U16(&b[body]);
      ch = U16(&b[body + 2]);
      rate = float(U32(&b[body + 4]));
      bits = U16(&b[body + 14]);
      if (fmt == 0xFFFE && n >= 26) fmt = U16(&b[body + 24]);   // extensible: the sub-format's first word
    } else if (!memcmp(&b[o], "data", 4)) {
      const bool known = (fmt == 1 && (bits == 16 || bits == 24 || bits == 32)) || (fmt == 3 && bits == 32);
      if (!known || ch < 1 || ch > 32 || !(rate >= 1000.0f && rate <= 768000.0f)) return false;
      const size_t bytes = std::min<size_t>(n, b.size() - body);
      const int fb = ch * bits / 8;
      const size_t frames = bytes / size_t(fb);
      out.resize(frames);
      for (size_t i = 0; i < frames; ++i) {
        const uint8_t* s = &b[body + i * size_t(fb)];
        float v = 0.0f;
        if (fmt == 1 && bits == 16) v = int16_t(U16(s)) / 32768.0f;
        else if (fmt == 1 && bits == 24) v = float(int32_t(uint32_t(s[0]) << 8 | uint32_t(s[1]) << 16 | uint32_t(s[2]) << 24)) / 2147483648.0f;
        else if (fmt == 1 && bits == 32) v = float(int32_t(U32(s))) / 2147483648.0f;
        else { uint32_t u = U32(s); memcpy(&v, &u, 4); }
        v = !(v >= -1.0f) ? (v != v ? 0.0f : -1.0f) : v > 1.0f ? 1.0f : v;   // NaN -> 0
        out[i] = int16_t(v * 32767.0f);
      }
      return true;
    }
    o = body + n + (n & 1);
  }
  return false;
}

}  // namespace

int folders() { Scan(); return int(g_folders.size()); }
const char* folderName(int f) { Scan(); return f >= 0 && f < int(g_folders.size()) ? g_folders[size_t(f)].name.c_str() : ""; }
int files(int f) { Scan(); return f >= 0 && f < int(g_folders.size()) ? int(g_folders[size_t(f)].files.size()) : 0; }
const char* fileName(int f, int i) {
  return i >= 0 && i < files(f) ? g_folders[size_t(f)].files[size_t(i)].c_str() : "";
}

void select(int v, int folder, int file) {
  if (v < 0 || v >= kVoices) return;
  Voice& vo = g_voice[v];
  if (vo.folder == folder && vo.file == file) return;
  vo.folder = folder;
  vo.file = file;
  vo.data.clear();
  ++vo.gen;
  if (file < 0 || file >= files(folder)) return;
  const std::string p = Root() + "/" + g_folders[size_t(folder)].name + "/" + g_folders[size_t(folder)].files[size_t(file)];
  if (!LoadWav(p, vo.data, vo.rate)) {
    fprintf(stderr, "samples: cannot read %s\n", p.c_str());
    vo.data.clear();
  }
}

void cue(int, uint32_t, int) {}           // the whole file is in RAM
void loop(int, uint32_t, uint32_t, int) {}
void seek(int, uint32_t, int) {}

void view(int v, SampleView& out) {
  out = SampleView();
  if (v < 0 || v >= kVoices) return;
  const Voice& vo = g_voice[v];
  out.span[0].p = vo.data.data();
  out.span[0].n = uint32_t(vo.data.size());
  out.length = out.span[0].n;
  out.rate = vo.rate;
  out.gen = vo.gen;
}

}  // namespace samples
}  // namespace fd
