// Vendors the HXV firmware sources into third_party/hxv/ (the firmware files are the source of truth).
//
//   node test/hxv_sync.mjs          rewrite third_party/hxv/hxv.h + hxv.c from the firmware tree
//   node test/hxv_sync.mjs --check  exit 1 if the vendored copy is stale (used by test/hxv_equiv.mjs)
//
// The only change made to hxv.h is mechanical and semantics-free: the three SVF temporaries are declared before
// the `goto filtered` so that g++ accepts the file (C++ forbids a goto across an initialisation; C does not).
// hxv.c is copied verbatim (it compiles as C++ as it is).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const FIRMWARE = process.env.HXV_FW || 'E:/claude/_hermod_firmware/fw/hermod/src/synth';
const OUT = path.join(ROOT, 'third_party', 'hxv');

export function vendored() {
  const h = fs.readFileSync(path.join(FIRMWARE, 'hxv.h'), 'utf8');
  const c = fs.readFileSync(path.join(FIRMWARE, 'hxv.c'), 'utf8');
  const a = '    float y;\n    if (c->ftype == HXF_LADDER) {';
  const b = '    float v3 = x - v->ic2;\n    float v1 = v->a1 * v->ic1 + v->a2 * v3;\n    float v2 = v->ic2 + v->a2 * v->ic1 + v->a3 * v3;\n';
  if (!h.includes(a) || !h.includes(b)) throw new Error('hxv.h changed: update the C++ transform in test/hxv_sync.mjs');
  const hh = h.replace(a, '    float y, v1, v2, v3;   /* FD vendoring: declared up here so g++ accepts the goto below */\n    if (c->ftype == HXF_LADDER) {')
    .replace(b, '    v3 = x - v->ic2;\n    v1 = v->a1 * v->ic1 + v->a2 * v3;\n    v2 = v->ic2 + v->a2 * v->ic1 + v->a3 * v3;\n');
  const note = '/* VENDORED from fw/hermod/src/synth by test/hxv_sync.mjs: do not edit; the firmware file is the source of truth. */\n';
  return { 'hxv.h': note + hh, 'hxv.c': note + c };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const files = vendored();
  const check = process.argv.includes('--check');
  let stale = false;
  for (const [name, text] of Object.entries(files)) {
    const f = path.join(OUT, name);
    const cur = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null;
    if (cur !== text) {
      stale = true;
      if (!check) { fs.mkdirSync(OUT, { recursive: true }); fs.writeFileSync(f, text); console.log(`wrote ${name}`); }
      else console.log(`stale: third_party/hxv/${name}`);
    }
  }
  if (check && stale) process.exit(1);
  if (!stale) console.log('third_party/hxv is up to date');
}
