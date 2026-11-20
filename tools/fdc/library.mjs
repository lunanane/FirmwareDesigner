// Node library: every node type the editor can place and the compiler can
// build. Three sources, all producing the same definition shape:
//
//   nodes/**/*.h            C++ nodes, metadata in /*@fd-node {json} @*/ blocks
//   nodes/**/*.nodes.json   pure (stateless) expression nodes and builtins
//   graphs/lib/**/*.fdg.json  graphs with an "export" block (subgraph nodes)
//   scripts/**/*.lua        Lua script nodes, ports in a --[[@fd-node {json} @]] header
//                           (runtime: fd/lua_node.h, docs/GRID_APPS.md)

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

// A C string literal of any text (octal escapes for control characters, so no
// universal-character-names), split into lines for a readable generated file.
function cString(text) {
  const esc = (ch) => {
    const c = ch.charCodeAt(0);
    if (ch === '\\') return '\\\\';
    if (ch === '"') return '\\"';
    if (ch === '\n') return '\\n';
    if (ch === '\t') return '\\t';
    if (ch === '?') return '\\?';       // no trigraphs
    if (c < 32 || c === 127) return '\\' + c.toString(8).padStart(3, '0');
    return ch;
  };
  const lines = text.split(/(?<=\n)/);
  return lines.map((l) => `"${[...l].map(esc).join('')}"`).join('\n    ') || '""';
}

const SCRIPT_TYPES = ['float', 'int', 'bool', 'trig', 'keys', 'leds', 'playcmd'];

// A script file -> a C++ node running fd::LuaScript: an init-rate load() with
// the embedded text and a ui-rate tick() taking every input, then every output.
export function scriptDef(src, rel) {
  src = src.replace(/^\uFEFF/, '');                    // a BOM would be a Lua syntax error
  const m = /--\[\[@fd-node([\s\S]*?)@\]\]/.exec(src);
  if (!m) return null;
  let def;
  try { def = JSON.parse(m[1]); } catch (e) { throw new Error(`bad @fd-node JSON: ${e.message}`); }
  if (!def.type) throw new Error('script node without "type"');
  def.inputs = def.inputs || [];
  def.outputs = def.outputs || [];
  const all = [...def.inputs, ...def.outputs];
  if (all.length > 32) throw new Error(`${all.length} ports (a script node has at most 32)`);
  const seen = new Set();
  for (const p of all) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,22}$/.test(p.name || '')) throw new Error(`port name "${p.name}": letters, digits and _, at most 23 characters`);
    if (seen.has(p.name)) throw new Error(`port name "${p.name}" used twice`);
    seen.add(p.name);
  }
  for (const p of all) {
    p.type = p.type || 'float';
    if (!SCRIPT_TYPES.includes(p.type)) throw new Error(`port ${p.name}: type "${p.type}" (want ${SCRIPT_TYPES.join(' / ')})`);
  }
  if (def.inputs.filter((p) => p.type === 'keys').length > 1) throw new Error('a script takes at most one keys input');
  if (def.outputs.filter((p) => p.type === 'leds').length > 1) throw new Error('a script has at most one leds output');
  if (def.inputs.some((p) => p.type === 'leds' || p.type === 'playcmd') || def.outputs.some((p) => p.type === 'keys')) {
    throw new Error('scripts take keys and give leds / playcmd, not the other way round');
  }
  const id = def.type.replace(/[^A-Za-z0-9_]/g, '_');
  const file = rel.split('/').pop();
  const ports = def.inputs.map((p) => `${p.name}:${p.type}`).join(',') + '|' + def.outputs.map((p) => `${p.name}:${p.type}`).join(',');
  def.cpp = 'fd::LuaScript';
  def.include = 'fd/lua_node.h';
  def.script = rel;
  def.scriptSource = src;
  def.includeDirs = ['third_party/lua'];
  def.targetSources = {
    host: ['runtime/src/lua_node.cc', 'runtime/src/host/lua_shim.cc', 'runtime/src/host/samples.cc', 'third_party/lua/lua_all.c'],
    hermod: ['runtime/src/lua_node.cc', 'runtime/src/hermod/lua_shim.cc', 'runtime/src/hermod/samples.cc'],   // Lua comes from the firmware
  };
  def.globals = [`// ${rel}
static const char kLuaSrc_${id}[] =
    ${cString(src)};`];
  def.methods = [
    { name: 'load', rate: 'init', in: [], out: [],
      call: `{self}.load(kLuaSrc_${id}, sizeof kLuaSrc_${id} - 1, ${JSON.stringify(file)}, ${JSON.stringify(ports)})` },
    { name: 'tick', rate: 'ui', in: def.inputs.map((p) => p.name), out: def.outputs.map((p) => p.name),
      call: `{self}.tick<${def.inputs.length}>(uiMs_, {args})` },
  ];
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
    for (const file of walk(path.join(base, 'scripts'))) {
      if (!file.endsWith('.lua')) continue;
      const rel = posix(path.relative(root, file));
      try {
        const def = scriptDef(fs.readFileSync(file, 'utf8'), rel);
        if (def) add(tag(normalise(def, rel)));
      } catch (e) {
        lib.errors.push(`${rel}: ${e.message}`);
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
