// Prints sizeof(engine) and BufferAllocator bytes used by Engine::Init for
// every engine, on the host (pointer = 8 bytes) -> sizes.json (allocator bytes
// are pointer-size independent unless an engine allocates pointers).
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const engines = JSON.parse(fs.readFileSync(path.join(ROOT, 'tools/bench_plaits/engines.json'), 'utf8'));
const dir = path.join(ROOT, 'build', 'bench_plaits'); fs.mkdirSync(dir, { recursive: true });
const hdrs = [...new Set(engines.map((e) => e.hdr))];
const src = [
  '#include <iostream>',
  ...hdrs.map((h) => `#include "plaits/dsp/${h}"`),
  'using namespace plaits;',
  'template<class E> void probe(const char* id) {',
  '  static uint8_t buf[1 << 20]; stmlib::BufferAllocator a(buf, sizeof buf);',
  '  E* e = new E; e->Init(&a);',
  '  std::cout << id << " " << sizeof(E) << " " << (sizeof buf - a.free()) << std::endl; }',
  'int main() {',
  ...engines.map((e) => `  probe<${e.cls}>("${e.id}");`), '}',
].join('\n');
fs.writeFileSync(path.join(dir, 'probe.cpp'), src);
const deps = JSON.parse(fs.readFileSync(path.join(ROOT, 'tools/bench_plaits/deps.json'), 'utf8'));
const files = [...new Set(Object.values(deps).flat())];
const r = spawnSync('g++', ['-std=gnu++17', '-O1', '-DTEST', '-I' + ROOT, '-I' + path.join(ROOT, 'third_party/mi_plaits'), path.join(dir, 'probe.cpp'), ...files.map((f) => path.join(ROOT, f)), '-o', path.join(dir, 'probe.exe')], { encoding: 'utf8' });
if (r.status) { console.error(r.stderr); process.exit(1); }
const o = spawnSync(path.join(dir, 'probe.exe'), { encoding: 'utf8' }).stdout;
const out = {};
for (const l of o.trim().split('\n')) { const [id, sz, al] = l.split(' '); out[id] = { sizeof_host: +sz, alloc: +al }; console.log(l); }
fs.writeFileSync(path.join(ROOT, 'tools/bench_plaits/sizes.json'), JSON.stringify(out, null, 1) + '\n');
