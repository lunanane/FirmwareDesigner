// Graph transformations shared by the editor and the tests (no DOM).
//
// Both are meant to be behaviour-preserving: compiling the result produces
// the same samples as compiling the input (test/graph_ops.mjs).

const splitEnd = (s) => { const k = s.lastIndexOf('.'); return [s.slice(0, k), s.slice(k + 1)]; };
const NODE_H = 50;

// Turn `sel` (node ids of graph) into a subgraph node of type `type`.
// portOf(node, port, 'in' | 'out') -> port definition (type, default, min, max).
// Returns {sub, graph}: the new library graph and the rewired parent graph
// (a copy). Throws on selections that cannot be grouped.
export function groupNodes(graph, sel, { name, type, nodeId, portOf }) {
  if (sel.length < 1) throw new Error('select the nodes to group');
  if (sel.some((id) => graph.nodes[id].type.startsWith('io.'))) {
    throw new Error('IO nodes (params, triggers, audio in/out) stay at the top level');
  }
  const inside = new Set(sel);
  const nodes = sel.map((id) => graph.nodes[id]);
  const pos = (n) => n.pos || [0, 0];
  const x0 = Math.min(...nodes.map((n) => pos(n)[0])), y0 = Math.min(...nodes.map((n) => pos(n)[1]));
  const y1 = Math.max(...nodes.map((n) => pos(n)[1] + NODE_H));
  const sub = { format: 'fd-graph/1', name, doc: '',
    export: { type, label: name.replace(/_/g, ' '), category: 'User', doc: '' }, nodes: {}, edges: [] };
  for (const id of sel) {
    const n = JSON.parse(JSON.stringify(graph.nodes[id]));
    n.pos = [pos(n)[0] - x0 + 40, pos(n)[1] - y0 + 130];
    sub.nodes[id] = n;
  }
  const used = new Set(sel);
  const freshId = (base) => { let id = base, k = 1; while (used.has(id)) id = `${base}${++k}`; used.add(id); return id; };
  const portNames = new Set();
  const freshPort = (base) => { let p = base, k = 1; while (portNames.has(p)) p = `${base}${++k}`; portNames.add(p); return p; };
  const parentEdges = [];
  const inlets = new Map();   // outside source -> inlet port name
  const outlets = new Map();  // inside source -> outlet port name
  for (const [a, b] of graph.edges) {
    const [na, pa] = splitEnd(a), [nb, pb] = splitEnd(b);
    const ia = inside.has(na), ib = inside.has(nb);
    if (ia && ib) sub.edges.push([a, b]);
    else if (!ia && ib) {
      if (!inlets.has(a)) {
        const pd = portOf(graph.nodes[nb], pb, 'in') || {};
        const pname = freshPort(pb);
        const id = freshId(`in_${pname}`);
        inlets.set(a, id);
        sub.nodes[id] = { type: 'graph.inlet', props: { name: pname, type: pd.type || 'float',
          default: typeof pd.default === 'number' ? pd.default : 0, min: pd.min ?? 0, max: pd.max ?? 1,
          order: inlets.size - 1 }, pos: [sub.nodes[nb].pos[0], 30] };
        parentEdges.push([a, `${nodeId}.${pname}`]);
      }
      sub.edges.push([`${inlets.get(a)}.out`, b]);
    } else if (ia && !ib) {
      if (!outlets.has(a)) {
        const pd = portOf(graph.nodes[na], pa, 'out') || {};
        const pname = freshPort(pa === 'out' ? na : pa);
        const id = freshId(`out_${pname}`);
        outlets.set(a, pname);
        sub.nodes[id] = { type: 'graph.outlet', props: { name: pname, type: pd.type || 'float',
          order: outlets.size - 1 }, pos: [sub.nodes[na].pos[0], y1 - y0 + 240] };
        sub.edges.push([a, `${id}.value`]);
      }
      parentEdges.push([`${nodeId}.${outlets.get(a)}`, b]);
    }
  }
  if (!outlets.size) throw new Error('nothing leaves the selection: a group needs at least one output wire');
  const out = JSON.parse(JSON.stringify(graph));
  for (const id of sel) delete out.nodes[id];
  out.edges = out.edges.filter(([a, b]) => !inside.has(splitEnd(a)[0]) && !inside.has(splitEnd(b)[0]));
  out.nodes[nodeId] = { type, pos: [x0, y0] };
  out.edges.push(...parentEdges);
  return { sub, graph: out };
}

// Replace subgraph node `id` of graph by the contents of `sub` (its graph).
// uniqueId(base) must return an id not used in the graph being built.
// Returns {graph, ids}: a rewired copy and the ids of the inserted nodes.
export function ungroupNode(graph, id, sub, { uniqueId } = {}) {
  const g = JSON.parse(JSON.stringify(graph));
  const n = g.nodes[id];
  const fresh = uniqueId || ((base) => { let k = base, i = 1; while (g.nodes[k]) k = `${base}${++i}`; return k; });
  const map = {}, inletName = {}, outletName = {};
  const ipos = Object.values(sub.nodes).filter((m) => m.pos);
  const ox = ipos.length ? Math.min(...ipos.map((m) => m.pos[0])) : 0;
  const oy = ipos.length ? Math.min(...ipos.map((m) => m.pos[1])) : 0;
  const npos = n.pos || [0, 0];
  let k = 0;
  for (const [iid, m] of Object.entries(sub.nodes)) {
    if (m.type === 'graph.inlet') { inletName[iid] = m.props?.name ?? iid; continue; }
    if (m.type === 'graph.outlet') { outletName[iid] = m.props?.name ?? iid; continue; }
    const nid = fresh(`${id}_${iid}`);
    map[iid] = nid;
    const c = JSON.parse(JSON.stringify(m));
    c.pos = m.pos ? [npos[0] + m.pos[0] - ox, npos[1] + m.pos[1] - oy]
      : [npos[0] + (k % 4) * 150, npos[1] + Math.floor(k / 4) * 95];
    ++k;
    g.nodes[nid] = c;
  }
  const outerSource = (name) => {
    const e = g.edges.find(([, b]) => b === `${id}.${name}`);
    return e ? e[0] : null;
  };
  // An unconnected subgraph input keeps its value: the instance's literal,
  // else the inlet's default.
  const inletLiteral = (iid) => {
    const name = inletName[iid];
    if (n.values && n.values[name] !== undefined) return n.values[name];
    return sub.nodes[iid].props?.default ?? 0;
  };
  const edges = [], outletSrc = {};
  for (const [a, b] of sub.edges) {
    const [na, pa] = splitEnd(a), [nb, pb] = splitEnd(b);
    let src = null, lit;
    if (inletName[na] !== undefined) {
      src = outerSource(inletName[na]);
      if (!src) lit = inletLiteral(na);
    } else src = `${map[na]}.${pa}`;
    if (outletName[nb] !== undefined) outletSrc[outletName[nb]] = src ? { src } : { lit };
    else if (src) edges.push([src, `${map[nb]}.${pb}`]);
    else {
      const t = g.nodes[map[nb]];
      t.values = { ...(t.values || {}), [pb]: lit };
    }
  }
  for (const [a, b] of g.edges) {
    const [na, pa] = splitEnd(a);
    if (na !== id || !outletSrc[pa]) continue;
    if (outletSrc[pa].src) edges.push([outletSrc[pa].src, b]);
    else {
      const [nb, pb] = splitEnd(b);
      g.nodes[nb].values = { ...(g.nodes[nb].values || {}), [pb]: outletSrc[pa].lit };
    }
  }
  delete g.nodes[id];
  g.edges = g.edges.filter(([a, b]) => splitEnd(a)[0] !== id && splitEnd(b)[0] !== id).concat(edges);
  return { graph: g, ids: Object.values(map) };
}

// ------------------------------------------------------------------ codify

import { parseProgram, print, FUNCS, CONSTS } from './expr_lang.mjs';

const num = (v) => ({ k: 'num', v: typeof v === 'boolean' ? (v ? 1 : 0) : Number(v) });
const vr = (v) => ({ k: 'var', v });
const bin = (op, l, r) => ({ k: 'bin', op, l, r });
const call = (f, ...args) => ({ k: 'call', f, args });

// Node type -> expression, from its inputs' expressions. Exactly the node's
// own arithmetic, in the same order, so codifying is bit-exact.
export const CODIFY = {
  'math.add': (i) => bin('+', i.a, i.b),
  'math.sub': (i) => bin('-', i.a, i.b),
  'math.mul': (i) => bin('*', i.a, i.b),
  'math.div': (i) => bin('/', i.a, i.b),
  'math.madd': (i) => bin('+', bin('*', i.a, i.b), i.c),
  'math.min': (i) => call('min', i.a, i.b),
  'math.max': (i) => call('max', i.a, i.b),
  'math.clamp': (i) => call('clamp', i.x, i.lo, i.hi),
  'math.rectify': (i) => call('rectify', i.x),
  'math.crossfade': (i) => call('xfade', i.a, i.b, i.t),
  'math.neg': (i) => ({ k: 'neg', x: i.a }),
  'math.abs': (i) => call('abs', i.a),
  'math.const': (i) => i.value,
  'math.select': (i) => ({ k: 'sel', c: i.cond, a: i.a, b: i.b }),
  'math.less': (i) => bin('<', i.a, i.b),
  'math.greater': (i) => bin('>', i.a, i.b),
  'math.less_eq': (i) => bin('<=', i.a, i.b),
  'math.greater_eq': (i) => bin('>=', i.a, i.b),
  'math.equal': (i) => bin('==', i.a, i.b),
  'math.not_equal': (i) => bin('!=', i.a, i.b),
  'math.semitones_to_ratio': (i) => call('st2r', i.x),
  'math.hz_to_f0': (i) => bin('/', i.hz, vr('sr')),
  'math.note_to_f0': (i) => bin('/', bin('*', num(440), call('st2r', bin('-', i.note, num(69)))), vr('sr')),
  'core.sample_rate': () => vr('sr'),
  'conv.to_float': (i) => ({ k: 'sel', c: i.x, a: num(1), b: num(0) }),
  'shaper.soft_clip': (i) => call('softclip', i.x),
  'shaper.tanh': (i) => call('tanh', i.x),
  'plaits.diode': (i) => call('diode', i.in),
  'osc.sine_shape': (i) => call('sine', i.phase),
};

// Expression -> node type and input ports (the inverse, for Expand).
const OP_NODE = { '+': 'math.add', '-': 'math.sub', '*': 'math.mul', '/': 'math.div', '<': 'math.less',
  '>': 'math.greater', '<=': 'math.less_eq', '>=': 'math.greater_eq', '==': 'math.equal', '!=': 'math.not_equal' };
const CALL_NODE = { min: ['math.min', ['a', 'b']], max: ['math.max', ['a', 'b']], clamp: ['math.clamp', ['x', 'lo', 'hi']],
  rectify: ['math.rectify', ['x']], xfade: ['math.crossfade', ['a', 'b', 't']], abs: ['math.abs', ['a']],
  tanh: ['shaper.tanh', ['x']], st2r: ['math.semitones_to_ratio', ['x']], softclip: ['shaper.soft_clip', ['x']],
  diode: ['plaits.diode', ['in']], sine: ['osc.sine_shape', ['phase']] };

const RESERVED = new Set([...Object.keys(FUNCS), ...Object.keys(CONSTS), 'in', 'out']);
const ident = (s) => {
  let v = String(s).replace(/[^A-Za-z0-9_]/g, '_').replace(/^(\d)/, '_$1');
  if (RESERVED.has(v)) v += '_v';
  return v;
};

// Replace every maths chain inside `sel` by one Code node per connected
// cluster. portOf(node, port, dir) gives port definitions (types).
// Returns {graph, created: [code node ids], skipped: [ids not codifiable]}.
// rateOf(id) (optional) gives each node's compiled rate; a term slower than
// the line that consumes it gets its own line, so it stays hoisted out of
// the sample loop.
export function codifyNodes(graph, sel, { portOf, uniqueId, rateOf }) {
  const RANK = { init: 0, control: 1, block: 2, audio: 3 };
  const rank = (id) => (rateOf && rateOf(id) !== undefined ? RANK[rateOf(id)] : 3);
  const g = JSON.parse(JSON.stringify(graph));
  const fresh = uniqueId || ((base) => { let k = base, i = 1; while (g.nodes[k]) k = `${base}${++i}`; return k; });
  const C = sel.filter((id) => g.nodes[id] && CODIFY[g.nodes[id].type]);
  const skipped = sel.filter((id) => !C.includes(id));
  // Clusters connected through codifiable nodes only.
  const parent = Object.fromEntries(C.map((id) => [id, id]));
  const find = (x) => (parent[x] === x ? x : (parent[x] = find(parent[x])));
  for (const [a, b] of g.edges) {
    const na = splitEnd(a)[0], nb = splitEnd(b)[0];
    if (parent[na] !== undefined && parent[nb] !== undefined) parent[find(na)] = find(nb);
  }
  const clusters = {};
  for (const id of C) (clusters[find(id)] = clusters[find(id)] || []).push(id);
  const created = [];
  for (const K of Object.values(clusters)) {
    if (K.length < 2 && C.length > 1) { skipped.push(...K); continue; }
    const inK = new Set(K);
    const incoming = (id) => g.edges.filter(([, b]) => splitEnd(b)[0] === id);
    // Topological order inside the cluster.
    const order = [], done = new Set();
    const visit = (id, stack = new Set()) => {
      if (done.has(id)) return;
      if (stack.has(id)) throw new Error(`cycle through ${id}`);
      stack.add(id);
      for (const [a] of incoming(id)) if (inK.has(splitEnd(a)[0])) visit(splitEnd(a)[0], stack);
      done.add(id);
      order.push(id);
    };
    K.forEach((id) => visit(id));
    const usesIn = {}, usesOut = {}, slower = {};
    for (const [a, b] of g.edges) {
      const na = splitEnd(a)[0], nb = splitEnd(b)[0];
      if (!inK.has(na)) continue;
      if (inK.has(nb)) {
        usesIn[na] = (usesIn[na] || 0) + 1;
        if (rank(na) < rank(nb)) slower[na] = true;
      } else usesOut[na] = (usesOut[na] || 0) + 1;
    }
    // Constants (literal-only terms) can stay inline: they fold at compile time.
    const literalOnly = (id) => !g.edges.some(([, b]) => splitEnd(b)[0] === id);
    const named = (id) => (usesIn[id] || 0) > 1 || (usesOut[id] || 0) > 0 ||
      (slower[id] && !literalOnly(id) && g.nodes[id].type !== 'core.sample_rate');
    const names = new Set(), varOf = {}, inputVar = {};
    const unique = (base) => { let v = ident(base), k = 1; const b = v; while (names.has(v)) v = `${b}${++k}`; names.add(v); return v; };
    for (const id of order) if (named(id)) varOf[id] = unique(id);
    const asts = {};
    for (const id of order) {
      const n = g.nodes[id];
      const def = (p) => portOf(n, p, 'in') || {};
      const ports = {};
      for (const p of CODIFY_PORTS(n, portOf)) {
        const e = g.edges.find(([, b]) => b === `${id}.${p}`);
        const pd = def(p);
        if (!e) {
          const v = n.values && n.values[p] !== undefined ? n.values[p] : pd.default ?? 0;
          ports[p] = num(v);
          continue;
        }
        const [sa, sp] = splitEnd(e[0]);
        if (inK.has(sa)) ports[p] = varOf[sa] ? vr(varOf[sa]) : asts[sa];
        else {
          if (!inputVar[e[0]]) inputVar[e[0]] = unique(sp === 'out' || sp === 'value' ? sa : `${sa}_${sp}`);
          ports[p] = vr(inputVar[e[0]]);
          // Outside value into a bool input: same test the compiler applies.
          if (pd.type === 'bool' || pd.type === 'trig') {
            const st = portOf(g.nodes[sa], sp, 'out') || {};
            if (st.type !== 'bool' && st.type !== 'trig') ports[p] = bin('>=', ports[p], num(0.5));
          }
        }
      }
      asts[id] = CODIFY[n.type](ports);
    }
    const lines = [];
    for (const id of order) {
      if (!varOf[id]) continue;
      lines.push(`${usesOut[id] ? 'out ' : ''}${varOf[id]} = ${print(asts[id])}`);
    }
    const xs = K.map((id) => (g.nodes[id].pos || [0, 0])[0]), ys = K.map((id) => (g.nodes[id].pos || [0, 0])[1]);
    const cid = fresh('code');
    g.nodes[cid] = { type: 'core.code', props: { code: lines.join('\n') }, pos: [Math.min(...xs), Math.min(...ys)] };
    const kept = [], added = new Set();
    for (const [a, b] of g.edges) {
      const na = splitEnd(a)[0], nb = splitEnd(b)[0];
      if (!inK.has(na) && !inK.has(nb)) kept.push([a, b]);
      else if (!inK.has(na) && inK.has(nb)) {
        const k = `${a}->${inputVar[a]}`;
        if (!added.has(k)) { added.add(k); kept.push([a, `${cid}.${inputVar[a]}`]); }
      } else if (inK.has(na) && !inK.has(nb)) kept.push([`${cid}.${varOf[na]}`, b]);
    }
    g.edges = kept;
    for (const id of K) delete g.nodes[id];
    created.push(cid);
  }
  return { graph: g, created, skipped };
}

function CODIFY_PORTS(n, portOf) {
  // Input port names of a codifiable node, from a probe of its builder.
  const probe = new Set();
  const proxy = new Proxy({}, { get: (_, k) => { probe.add(k); return num(0); } });
  CODIFY[n.type](proxy);
  return [...probe];
}

// Replace Code node `id` by the maths nodes its code describes.
export function expandCode(graph, id, { uniqueId } = {}) {
  const g = JSON.parse(JSON.stringify(graph));
  const n = g.nodes[id];
  const prog = parseProgram(n.props && n.props.code);
  const fresh = uniqueId || ((base) => { let k = base, i = 1; while (g.nodes[k]) k = `${base}${++i}`; return k; });
  const [px, py] = n.pos || [0, 0];
  const ids = [];
  let k = 0;
  const place = (type, values) => {
    const nid = fresh(type.split('.').pop());
    g.nodes[nid] = { type, pos: [px + (k % 4) * 150, py + Math.floor(k / 4) * 95] };
    if (values) g.nodes[nid].values = values;
    ++k;
    ids.push(nid);
    return nid;
  };
  const edges = [];
  const inputRef = {};
  for (const inp of prog.inputs) {
    const e = g.edges.find(([, b]) => b === `${id}.${inp.name}`);
    const lit = n.values && n.values[inp.name] !== undefined ? n.values[inp.name] : inp.default;
    inputRef[inp.name] = e ? { src: e[0] } : { lit };
  }
  const local = {};
  let srNode = null;
  const connect = (ref, target) => {
    const [tn, tp] = splitEnd(target);
    if (ref.src) edges.push([ref.src, target]);
    else g.nodes[tn].values = { ...(g.nodes[tn].values || {}), [tp]: ref.lit };
  };
  const build = (a) => {
    if (a.k === 'num') return { lit: a.v };
    if (a.k === 'var') {
      if (a.v === 'sr') return { src: `${srNode || (srNode = place('core.sample_rate'))}.sr` };
      if (a.v === 'pi') return { lit: 3.14159265 };
      return local[a.v] || inputRef[a.v];
    }
    let type, ports, args;
    if (a.k === 'bin') { type = OP_NODE[a.op]; ports = ['a', 'b']; args = [a.l, a.r]; }
    else if (a.k === 'neg') { type = 'math.neg'; ports = ['a']; args = [a.x]; }
    else if (a.k === 'sel') { type = 'math.select'; ports = ['cond', 'a', 'b']; args = [a.c, a.a, a.b]; }
    else if (a.k === 'call') { [type, ports] = CALL_NODE[a.f]; args = a.args; }
    const refs = args.map(build);
    const nid = place(type);
    refs.forEach((r, i) => connect(r, `${nid}.${ports[i]}`));
    const out = type === 'plaits.diode' || type.startsWith('math.') || type.startsWith('shaper.') || type === 'osc.sine_shape' ? 'out' : 'out';
    return { src: `${nid}.${out}` };
  };
  for (const s of prog.statements) {
    let ref = build(s.ast);
    if (ref.lit !== undefined && s.out) ref = { src: `${place('math.const', { value: ref.lit })}.out` };
    local[s.name] = ref;
  }
  for (const [a, b] of g.edges) {
    const [na, pa] = splitEnd(a);
    if (na === id && local[pa]) connect(local[pa], b);
  }
  delete g.nodes[id];
  g.edges = g.edges.filter(([a, b]) => splitEnd(a)[0] !== id && splitEnd(b)[0] !== id).concat(edges);
  return { graph: g, ids };
}

// Ports of a placed node: from its definition, except Code nodes (from their
// code) and inlets/outlets (from their type prop).
export function portsOfNode(n, def) {
  if (!def) return { inputs: [], outputs: [] };
  if (def.kind === 'code') {
    try {
      const p = parseProgram(n.props && n.props.code !== undefined ? n.props.code : def.props.code.default);
      return { inputs: p.inputs.map((i) => ({ name: i.name, type: 'float', default: i.default })),
        outputs: p.outputs.map((o) => ({ name: o, type: 'float' })) };
    } catch (e) {
      return { inputs: [], outputs: [], error: e.message };
    }
  }
  const t = (n.props && n.props.type) || 'float';
  if (def.kind === 'inlet') return { inputs: [], outputs: [{ name: 'out', type: t }] };
  if (def.kind === 'outlet') return { inputs: [{ name: 'value', type: t }], outputs: [] };
  return { inputs: def.inputs || [], outputs: def.outputs || [] };
}

export const makePortOf = (getDef) => (n, port, dir) => {
  const ps = portsOfNode(n, getDef(n.type));
  return (dir === 'in' ? ps.inputs : ps.outputs).find((p) => p.name === port);
};
