// Node library: every node type the editor can place and the compiler can
// build. Three sources, all producing the same definition shape:
//
//   nodes/**/*.h            C++ nodes, metadata in /*@fd-node {json} @*/ blocks
//   nodes/**/*.nodes.json   pure (stateless) expression nodes and builtins
//   graphs/lib/**/*.fdg.json  graphs with an "export" block (subgraph nodes)

import fs from 'node:fs';
import path from 'node:path';

export const RATES = ['init', 'control', 'audio'];

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

const posix = (p) => p.split(path.sep).join('/');

function normalise(def, origin) {
  def.inputs = def.inputs || [];
  def.outputs = def.outputs || [];
  def.props = def.props || {};
  def.category = def.category || 'Misc';
  def.label = def.label || def.type;
  def.origin = origin;
  if (def.builtin) def.kind = def.type === 'core.code' ? 'code' : def.type.startsWith('graph.') ? def.type.slice(6) : 'io';
  else if (def.subgraph) def.kind = 'subgraph';
  else if (def.cpp) def.kind = 'cpp';
  else def.kind = 'pure';
  if (def.kind === 'cpp' && !def.methods) throw new Error(`${origin}: ${def.type} has "cpp" but no "methods"`);
  if (def.kind === 'pure') {
    for (const o of def.outputs) {
      if (o.expr === undefined) throw new Error(`${origin}: pure node ${def.type} output ${o.name} has no "expr"`);
    }
  }
  const names = new Set();
  for (const p of [...def.inputs, ...def.outputs]) {
    if (names.has(p.name)) throw new Error(`${origin}: ${def.type} port name "${p.name}" used twice`);
    names.add(p.name);
  }
  return def;
}

// Ports of a subgraph node = its inlets / outlets, ordered by "order" then id.
export function subgraphPorts(graph) {
  const inlets = [], outlets = [];
  for (const [id, n] of Object.entries(graph.nodes)) {
    const p = n.props || {};
    if (n.type === 'graph.inlet') {
      inlets.push({ id, order: p.order ?? 0, port: {
        name: p.name ?? id, type: p.type ?? 'float', default: p.default ?? 0,
        min: p.min, max: p.max, doc: p.doc } });
    } else if (n.type === 'graph.outlet') {
      outlets.push({ id, order: p.order ?? 0, port: { name: p.name ?? id, type: p.type ?? 'float', doc: p.doc } });
    }
  }
  const byOrder = (a, b) => a.order - b.order || (a.id < b.id ? -1 : 1);
  inlets.sort(byOrder);
  outlets.sort(byOrder);
  return { inlets, outlets };
}

// Library roots: the main tree, and gpl/ (opt-in GPL-3.0 nodes kept apart so
// the tool itself stays free of them; see gpl/README.md). Every node from a
// root with a licence is tagged with it, and builds report it.
export const LIBRARY_ROOTS = [
  { dir: '.', license: null },
  { dir: 'gpl', license: 'GPL-3.0-only' },
];

export function loadLibrary(root) {
  const lib = { root, nodes: new Map(), errors: [] };
  const add = (def) => {
    if (lib.nodes.has(def.type)) {
      lib.errors.push(`duplicate node type ${def.type} (${def.origin} and ${lib.nodes.get(def.type).origin})`);
      return;
    }
    lib.nodes.set(def.type, def);
  };
  for (const { dir, license } of LIBRARY_ROOTS) {
    const base = path.join(root, dir);
    const at = (rel) => posix(path.join(dir, rel)).replace(/^\.\//, '');
    const tag = (def) => {
      if (license) def.license = license;
      return def;
    };
    const nodesDir = path.join(base, 'nodes');
    for (const file of walk(nodesDir)) {
      const rel = posix(path.relative(nodesDir, file));
      try {
        if (file.endsWith('.h')) {
          const src = fs.readFileSync(file, 'utf8');
          const re = /\/\*@fd-node([\s\S]*?)@\*\//g;
          let m;
          while ((m = re.exec(src))) {
            let def;
            try { def = JSON.parse(m[1]); } catch (e) { throw new Error(`bad @fd-node JSON: ${e.message}`); }
            def.include = def.include || rel;
            add(tag(normalise(def, at(`nodes/${rel}`))));
          }
        } else if (file.endsWith('.nodes.json')) {
          const pack = JSON.parse(fs.readFileSync(file, 'utf8'));
          for (const def of pack.nodes) {
            if (!def.include && pack.include) def.include = pack.include;
            add(tag(normalise(def, at(`nodes/${rel}`))));
          }
        }
      } catch (e) {
        lib.errors.push(`${at(`nodes/${rel}`)}: ${e.message}`);
      }
    }
    for (const file of walk(path.join(base, 'graphs', 'lib'))) {
      if (!file.endsWith('.fdg.json')) continue;
      const rel = posix(path.relative(root, file));
      try {
        const graph = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!graph.export) continue;
        const { inlets, outlets } = subgraphPorts(graph);
        add(tag(normalise({
          type: graph.export.type,
          label: graph.export.label,
          category: graph.export.category,
          doc: graph.export.doc,
          subgraph: rel,
          graph,
          inputs: inlets.map((i) => i.port),
          outputs: outlets.map((o) => o.port),
        }, rel)));
      } catch (e) {
        lib.errors.push(`${rel}: ${e.message}`);
      }
    }
  }
  return lib;
}
// What the editor needs: everything except the embedded subgraph bodies.
export function libraryForEditor(lib) {
  const out = [];
  for (const def of lib.nodes.values()) {
    const { graph, ...rest } = def;
    out.push(rest);
  }
  out.sort((a, b) => (a.category + a.label).localeCompare(b.category + b.label));
  return { nodes: out, errors: lib.errors };
}
