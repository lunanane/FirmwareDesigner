// Editor transformations must not change the sound: Ungroup (all the way
// down), Codify, Expand and Group are applied to the Plaits drums, and every
// variant must still render bit-identically to the original classes.
//
//   node test/graph_ops.mjs [--cases N] [--show]

import path from 'node:path';
import { ROOT } from '../tools/fdc/project.mjs';
import { loadLibrary } from '../tools/fdc/library.mjs';
import { groupNodes, ungroupNode, codifyNodes, expandCode, makePortOf } from '../tools/fdc/shared/graph_ops.mjs';
import { compile } from '../tools/fdc/compiler.mjs';
import { DRUMS, drumGraph, score, compare, buildHost, renderWav } from './harness.mjs';

const N = Number(process.argv[process.argv.indexOf('--cases') + 1]) || 8;
const SHOW = process.argv.includes('--show');
const OUT = path.join(ROOT, 'build', 'test', 'graph_ops');

const lib = loadLibrary(ROOT);
if (lib.errors.length) throw new Error(lib.errors.join('\n'));
const portOf = makePortOf((t) => lib.nodes.get(t));

// Ungroup every subgraph node, repeatedly, until the graph is flat.
function flattenAll(g) {
  for (;;) {
    const id = Object.keys(g.nodes).find((k) => lib.nodes.get(g.nodes[k].type)?.kind === 'subgraph');
    if (!id) return g;
    g = ungroupNode(g, id, lib.nodes.get(g.nodes[id].type).graph).graph;
  }
}

const nonIo = (g) => Object.keys(g.nodes).filter((k) => !g.nodes[k].type.startsWith('io.'));

let failures = 0;
for (const [key, drum] of Object.entries(DRUMS)) {
  const variants = {};
  const base = drumGraph(`go_${key}`, drum.granular, drum.params);
  const flat = flattenAll(base);
  variants.ungrouped = flat;
  const rates = compile(flat, lib).info.nodeRates;
  const cod = codifyNodes(flat, nonIo(flat), { portOf, rateOf: (id) => rates[id] });
  variants.codified = cod.graph;
  let exp = cod.graph;
  for (const id of cod.created) exp = expandCode(exp, id).graph;
  variants.expanded = exp;
  // Group the codified graph's whole DSP back into one node.
  const lib2 = { ...lib, nodes: new Map(lib.nodes) };
  const grp = groupNodes(cod.graph, nonIo(cod.graph), { name: `grp_${key}`, type: `user.grp_${key}`, nodeId: 'grp', portOf });
  lib2.nodes.set(`user.grp_${key}`, { type: `user.grp_${key}`, kind: 'subgraph', subgraph: 'test', graph: grp.sub,
    inputs: [], outputs: [], props: {}, origin: 'test' });
  variants.regrouped = grp.graph;

  const codeNodes = Object.values(cod.graph.nodes).filter((n) => n.type === 'core.code');
  console.log(`${key}: flat ${Object.keys(flat.nodes).length} nodes -> codified ${Object.keys(cod.graph.nodes).length} ` +
    `(${codeNodes.length} code nodes, ${cod.skipped.length} stateful nodes kept) -> expanded ${Object.keys(exp.nodes).length}`);
  if (SHOW) for (const c of codeNodes) console.log(`--- code\n${c.props.code}\n`);

  const native = buildHost(drumGraph(`go_${key}_native`, drum.native, drum.params), OUT, lib, 'native').exe;
  const exes = {};
  for (const [v, g] of Object.entries(variants)) {
    g.name = `go_${key}_${v}`;
    exes[v] = buildHost(g, OUT, v === 'regrouped' ? lib2 : lib, `graph_ops ${v}`).exe;
  }
  // Per-sample arithmetic in the generated loop: codifying must not add any.
  const loopOps = (g, l) => {
    const src = compile(g, l).source;
    const body = src.slice(src.indexOf('for (int i = 0; i < n; ++i)'), src.indexOf('for (int k = 0; k < kNumTriggers; ++k) trig_[k] = false;'));
    // Arithmetic operators and calls; fd::min/max/clamp/... are the same
    // comparisons the node versions write as ternaries, so they don't count.
    return (body.match(/ [-+*/] |(?<!fd::)\b[A-Za-z_]\w*\(/g) || []).length;
  };
  const opsFlat = loopOps(flat, lib);
  for (const v of Object.keys(variants)) {
    const ops = loopOps(variants[v], v === 'regrouped' ? lib2 : lib);
    if (ops > opsFlat) { ++failures; console.log(`  FAIL ${v}: ${ops} ops in the sample loop, flat graph has ${opsFlat}`); }
    let pass = 0;
    for (let c = 0; c < N; ++c) {
      const sc = score(drum, c);
      const a = renderWav(native, sc, path.join(OUT, `${key}_n_${c}.wav`));
      const b = renderWav(exes[v], sc, path.join(OUT, `${key}_${v}_${c}.wav`));
      const cmp = compare(a, b);
      if (cmp.ok) ++pass;
      else console.log(`  FAIL ${key} ${v} case ${c}: ${cmp.why}`);
    }
    if (pass !== N) ++failures;
    console.log(`  ${v.padEnd(10)} ${pass}/${N} bit-identical to the original, ${ops} ops/sample (flat: ${opsFlat})`);
  }
}
process.exit(failures ? 1 : 0);
