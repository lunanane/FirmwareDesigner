// Checks that no engine writes outside what its Init() asked the allocator
// for (canary bytes after the used part of the shared buffer).
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const engines = JSON.parse(fs.readFileSync(path.join(ROOT, 'tools/bench_plaits/engines.json'), 'utf8'));
const dir = path.join(ROOT, 'build', 'bench_plaits'); fs.mkdirSync(dir, { recursive: true });
const hdrs = [...new Set(engines.map((e) => e.hdr))];
const src = [
  '#include <iostream>', '#include <stdlib.h>', '#include <string.h>',
  '#include "plaits/resources.h"',
  ...hdrs.map((h) => `#include "plaits/dsp/${h}"`),
  'using namespace plaits;',
  'template<class E> void probe(const char* id, int bank) {',
  '  static uint8_t buf[1 << 18]; memset(buf, 0xA5, sizeof buf); stmlib::BufferAllocator a(buf, sizeof buf);',
  '  E* e = new E; e->Init(&a); size_t used = sizeof buf - a.free();',
  '  e->LoadUserData(bank >= 0 ? fm_patches_table[bank] : NULL); e->Reset();',
  '  float out[24], aux[24]; bool env = false;',
  '  for (int i = 0; i < 400; ++i) { EngineParameters p; p.trigger = (i % 40 == 0 ? 1 : 0) | (i % 40 < 20 ? 4 : 0); p.note = 30 + (i * 7) % 50; p.harmonics = ((i * 37) % 101) / 100.0f; p.timbre = ((i * 53) % 101) / 100.0f; p.morph = ((i * 71) % 101) / 100.0f; p.accent = 0.8f; e->Render(p, out, aux, 12, &env); }',
  '  size_t bad = 0, first = 0; for (size_t i = used; i < sizeof buf; ++i) if (buf[i] != 0xA5) { if (!bad) first = i; ++bad; }',
  '  std::cout << id << " used " << used << " bytes beyond: " << bad << " (first at " << first << ")" << std::endl; }',
  'int main() {',
  ...engines.map((e) => `  probe<${e.cls}>("${e.id}", ${e.bank ?? -1});`), '}',
].join('\n');
fs.writeFileSync(path.join(dir, 'overrun.cpp'), src);
const deps = JSON.parse(fs.readFileSync(path.join(ROOT, 'tools/bench_plaits/deps.json'), 'utf8'));
const files = [...new Set(Object.values(deps).flat())];
const r = spawnSync('g++', ['-std=gnu++17', '-O1', '-DTEST', '-I' + ROOT, '-I' + path.join(ROOT, 'third_party/mi_plaits'), path.join(dir, 'overrun.cpp'), ...files.map((f) => path.join(ROOT, f)), '-o', path.join(dir, 'overrun.exe')], { encoding: 'utf8' });
if (r.status) { console.error(r.stderr); process.exit(1); }
console.log(spawnSync(path.join(dir, 'overrun.exe'), { encoding: 'utf8' }).stdout);
