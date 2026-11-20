// Which vendored .cc files does each Plaits engine need? Compiles every .cc
// under third_party/mi_plaits once and follows undefined symbols (nm).
//   node tools/bench_plaits/deps.mjs      -> tools/bench_plaits/deps.json
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const TP = 'third_party/mi_plaits';
const OUT = path.join(ROOT, 'build', 'bench_plaits', 'deps');
fs.mkdirSync(OUT, { recursive: true });
const engines = JSON.parse(fs.readFileSync(path.join(ROOT, 'tools/bench_plaits/engines.json'), 'utf8'));

function walk(d, o = []) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p, o); else if (p.endsWith('.cc')) o.push(p);
  }
  return o;
}
const all = walk(path.join(ROOT, TP)).map((p) => path.relative(ROOT, p).split(path.sep).join('/'));
const defs = new Map(); // symbol -> file
const undef = new Map(); // file -> Set
for (const f of all) {
  const o = path.join(OUT, f.replace(/[\/]/g, '_') + '.o');
  let r = spawnSync('g++', ['-std=gnu++17', '-O1', '-DTEST', '-ffunction-sections', '-fdata-sections', '-I' + ROOT, '-I' + path.join(ROOT, 'third_party/mi_plaits'), '-c', path.join(ROOT, f), '-o', o], { encoding: 'utf8' });
  if (r.status) { console.error(f, r.stderr); process.exit(1); }
  r = spawnSync('nm', ['-g', o], { encoding: 'utf8' });
  const u = new Set();
  for (const line of r.stdout.split('\n')) {
    const m = line.trim().match(/^(?:[0-9a-f]+\s+)?([A-Za-z])\s+(\S+)$/);
    if (!m) continue;
    if (m[1] === 'U') u.add(m[2]); else if ('TDRBCWV'.includes(m[1].toUpperCase())) defs.set(m[2], f);
  }
  undef.set(f, u);
}
const result = {};
for (const e of engines) {
  const need = new Set(e.src.map((s) => `${TP}/plaits/dsp/${s}`));
  const stack = [...need];
  while (stack.length) {
    const f = stack.pop();
    for (const s of undef.get(f)) {
      const d = defs.get(s);
      if (d && !need.has(d)) { need.add(d); stack.push(d); }
    }
  }
  // rate.cc defines the sample-rate globals; always needed.
  need.add(`${TP}/plaits_fd/rate.cc`);
  result[e.id] = [...need].sort();
}
fs.writeFileSync(path.join(ROOT, 'tools/bench_plaits/deps.json'), JSON.stringify(result, null, 1) + '\n');
for (const [k, v] of Object.entries(result)) console.log(k.padEnd(18), v.map((x) => x.replace(TP + '/', '')).join(' '));
