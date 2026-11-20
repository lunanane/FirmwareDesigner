// Vendored include trees that clash.
//
// third_party/ holds more than one copy of the Plaits / stmlib headers under
// the same include paths ("plaits/dsp/dsp.h", "stmlib/dsp/filter.h"): a small
// adapted subset in mi_drums (what the drum nodes and a few core nodes use)
// and the complete upstream tree in mi_plaits. Upstream's own #include lines
// are kept verbatim, so a copy is selected by -I order, not by rewriting them.
//
// A node declares   "includeDirs": ["third_party/mi_plaits"]   (repo-relative
// directories that must come BEFORE the default INCLUDE_DIRS for any graph that
// uses it). This module
//   - collects those directories from the live nodes (order of appearance),
//   - checks every other live node that includes a "plaits/..." or "stmlib/..."
//     header (directly or in its own node header) or lists a vendored source:
//     if the front directory has a file of that name it shadows the default one,
//     which is fine when the two are byte-identical (units.h, random.h,
//     units.cc ...) and an error when not (sine_oscillator.h, filter.h,
//     dsp.h: different contents, same include guards, same symbols),
//   - maps default-tree sources onto the shadowing copy so one definition is
//     compiled, not two.
// Graphs that use no node with includeDirs get the unchanged include path.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
// Default vendored roots, i.e. the INCLUDE_DIRS that can be shadowed.
const DEFAULT_TREES = ['third_party/mi_drums', 'third_party/mi_elements', 'third_party/mi_peaks', 'third_party/mi_braids'];
const VENDOR_INC = /^(plaits|stmlib)\//;

const read = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8').replace(/\r/g, '') : null);

// The headers (relative include names) a node pulls from vendored trees.
function vendoredIncludes(def) {
  const names = new Set();
  const add = (n) => { if (VENDOR_INC.test(n)) names.add(n); };
  const scan = (rel) => {
    for (const base of ['nodes', 'gpl/nodes']) {
      const src = read(path.join(ROOT, base, rel));
      if (src == null) continue;
      for (const m of src.matchAll(/^\s*#\s*include\s+"([^"]+)"/gm)) add(m[1]);
    }
  };
  for (const inc of [def.include, ...(def.includes || [])]) {
    if (!inc) continue;
    add(inc);
    scan(inc);
  }
  return names;
}

// -> { includeDirs: [repo-relative dir], sourceMap: Map(old -> new) }
export function resolveVendorTrees(defs, fail) {
  const front = [];
  for (const d of defs) for (const dir of d.includeDirs || []) if (!front.includes(dir)) front.push(dir);
  const sourceMap = new Map();
  if (!front.length) return { includeDirs: front, sourceMap };
  const owners = defs.filter((d) => d.includeDirs && d.includeDirs.length).map((d) => d.type);

  // The file `name` (include-relative) as the compiler will see it, from the
  // front directories, and as it would be seen without them.
  const frontFile = (name) => front.map((f) => path.join(ROOT, f, name)).find((p) => fs.existsSync(p));
  const defaultFile = (name) => DEFAULT_TREES.map((f) => path.join(ROOT, f, name)).find((p) => fs.existsSync(p));
  const clash = (d, name, a, b) => fail(
    `node ${d.type} uses ${name} from ${path.relative(ROOT, b).split(path.sep).join('/')}, but ${owners[0]} puts ` +
    `${front[0]} first on the include path, where ${name} is a different file (${path.relative(ROOT, a).split(path.sep).join('/')}). ` +
    `The two vendored copies share include guards and symbols and cannot be mixed in one patch`);

  for (const d of defs) {
    if (d.includeDirs && d.includeDirs.length) continue;
    for (const name of vendoredIncludes(d)) {
      const f = frontFile(name), g = defaultFile(name);
      if (f && g && read(f) !== read(g)) clash(d, name, f, g);
    }
    for (const s of d.sources || []) {
      const m = DEFAULT_TREES.map((t) => [t, s.startsWith(t + '/') ? s.slice(t.length + 1) : null]).find(([, r]) => r);
      if (!m) continue;
      const f = frontFile(m[1]);
      if (!f) continue;
      const g = path.join(ROOT, s);
      if (read(f) !== read(g)) clash(d, m[1], f, g);
      sourceMap.set(s, path.relative(ROOT, f).split(path.sep).join('/'));
    }
  }
  return { includeDirs: front, sourceMap };
}
