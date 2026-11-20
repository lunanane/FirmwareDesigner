// Builds every plaits_<engine> example for the Hermod and runs the Unicorn
// plugin test (tools/hermod_plugtest.py): flash, RAM, instructions per sample.
//   node tools/bench_plaits/hermod_all.mjs [engine ...]   -> tools/bench_plaits/hermod.json
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const engines = JSON.parse(fs.readFileSync(path.join(ROOT, 'tools/bench_plaits/engines.json'), 'utf8'));
const want = process.argv.slice(2);
const outFile = path.join(ROOT, 'tools/bench_plaits/hermod.json');
const res = fs.existsSync(outFile) ? JSON.parse(fs.readFileSync(outFile, 'utf8')) : {};
for (const e of engines) {
  if (want.length && !want.includes(e.id)) continue;
  const g = `graphs/examples/plaits_${e.id}.fdg.json`;
  const b = spawnSync('node', ['tools/fdc/cli.mjs', 'build', g, '--target', 'hermod'], { cwd: ROOT, encoding: 'utf8' });
  const log = b.stdout + b.stderr;
  if (b.status) { console.log(`${e.id}: BUILD FAILED\n${log.split('\n').filter((l) => !l.startsWith('$')).join('\n').slice(0, 1500)}`); res[e.id] = { error: true }; continue; }
  const flash = +(log.match(/flash \(text (\d+) \+ rodata (\d+)\)/) || [])[1] + +(log.match(/flash \(text (\d+) \+ rodata (\d+)\)/) || [])[2];
  const file = fs.readdirSync(path.join(ROOT, 'build/hermod', `plaits_${e.id}`)).find((f) => f.endsWith('.HXP'));
  const hxp = path.join(ROOT, 'build/hermod', `plaits_${e.id}`, file);
  const undef = (log.match(/undefined symbols[^\n]*: ([^\n]*)/) || [])[1] || '';
  const r = spawnSync('py', ['-3', '-I', 'tools/hermod_plugtest.py', hxp, '--note', '48', '--hold', '0.4', '--samples', '48000', '--json', '--wav', path.join(ROOT, 'build/hermod', `plaits_${e.id}`, 'out.wav')], { cwd: ROOT, encoding: 'utf8' });
  let pt = {};
  try { pt = JSON.parse(r.stdout.trim().split('\n').filter((l) => l.startsWith('{')).pop()); } catch { pt = { raw: (r.stdout + r.stderr).slice(-600) }; }
  const bl = spawnSync('py', ['-3', '-I', 'tools/bench_plaits/plugtest_blocks.py', hxp, '--blocks', '128'], { cwd: ROOT, encoding: 'utf8' });
  let blocks = {};
  try { blocks = JSON.parse(bl.stdout.trim().split(String.fromCharCode(10)).pop()); } catch { blocks = { raw: (bl.stdout + bl.stderr).slice(-400) }; }
  delete pt.params; delete pt.group_names; delete pt.relocs;
  res[e.id] = { flash, undef, hxp: fs.statSync(hxp).size, ...pt, blocks };
  console.log(e.id, JSON.stringify(res[e.id]));
}
fs.writeFileSync(outFile, JSON.stringify(res, null, 1) + '\n');
