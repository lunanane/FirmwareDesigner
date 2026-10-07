// fdc: graph -> C++ compiler.
//
// Pipeline (see docs/ARCHITECTURE.md, "Compiler"):
//   1. flatten   inline subgraphs; inlets/outlets become pass-through nodes
//   2. items     one schedulable item per node method (or per pure node)
//   3. deps      data edges + "methods of one node run in declaration order"
//   4. liveness  keep only what reaches an output
//   5. order     topological sort; a cycle is an error (use core.delay1)
//   6. rates     init < control < audio, inferred per item ("auto" = max of
//                its inputs); a block method runs once per block
//   7. segments  audio items fused into per-sample loops; a loop is split
//                only where a block method sits between producers and
//                consumers
//   8. emit      Patch struct (.h) + implementation (.cpp)

import { subgraphPorts } from './library.mjs';
import { parseProgram, toCpp, isBool, functionsUsed, FUNCS } from './shared/expr_lang.mjs';

const R = { init: 0, control: 1, audio: 2 };
const RATE_NAMES = ['init', 'control', 'audio'];

export class CompileError extends Error {
  constructor(msg, where) {
    super(where ? `${where}: ${msg}` : msg);
    this.where = where;
  }
}

const sanitize = (s) => String(s).replace(/[^A-Za-z0-9_]/g, '_');

function splitEnd(s, where) {
  const k = String(s).lastIndexOf('.');
  if (k <= 0) throw new CompileError(`bad edge endpoint "${s}" (want "node.port")`, where);
  return [s.slice(0, k), s.slice(k + 1)];
}

const cType = (t) => (t === 'float' ? 'float' : t === 'int' ? 'int' : 'bool');

export function fmtFloat(v) {
  const x = Number(v);
  if (!Number.isFinite(x)) throw new CompileError(`not a finite number: ${v}`);
  let s = String(x);
  if (!/[.eE]/.test(s)) s += '.0';
  s += 'f';
  return x < 0 || Object.is(x, -0) ? `(${s})` : s;
}

function fmtLiteral(v, type, where) {
  if (type === 'bool' || type === 'trig') return v === true || v === 1 || v === 'true' ? 'true' : 'false';
  if (type === 'int') {
    const x = Math.trunc(Number(v));
    if (!Number.isFinite(x)) throw new CompileError(`not an integer: ${v}`, where);
    return x < 0 ? `(${x})` : String(x);
  }
  try {
    return fmtFloat(v);
  } catch (e) {
    throw new CompileError(e.message, where);
  }
}

function subst(template, lookup, where) {
  return template.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, k) => {
    const v = lookup(k);
    if (v === undefined) throw new CompileError(`template refers to unknown "{${k}}"`, where);
    return v;
  });
}

// ---------------------------------------------------------------- flatten

function portsOf(node) {
  const d = node.def;
  if (d.kind === 'inlet' || d.kind === 'outlet' || d.kind === 'send') {
    const t = node.props.type || 'float';
    return {
      inputs: [{ name: 'value', type: t, default: node.props.default ?? 0 }],
      outputs: [{ name: 'out', type: t, expr: '{value}' }],
    };
  }
  return { inputs: d.inputs, outputs: d.outputs };
}

// A Code node becomes a subgraph: an inlet per input, one pure node per line
// (expression from expr_lang.toCpp), an outlet per "out" line. Everything
// downstream (rates, hoisting, liveness) then treats code lines like nodes.
function codeSubgraph(fid, code, where, defs) {
  let prog;
  try {
    prog = parseProgram(code);
  } catch (e) {
    throw new CompileError(`Code node ${fid.split('__').pop()}: ${e.message}`, where);
  }
  const g = { nodes: {}, edges: [] };
  const isLocal = new Set(prog.statements.map((s) => s.name));
  prog.inputs.forEach((inp, k) => {
    g.nodes[`in_${inp.name}`] = { type: 'graph.inlet', props: { name: inp.name, default: inp.default, order: k } };
  });
  for (const s of prog.statements) {
    const type = `__code:${fid}:${s.name}`;
    const fns = functionsUsed(s.ast).map((f) => FUNCS[f]);
    defs.set(type, {
      type, kind: 'pure', origin: where, props: {},
      inputs: s.uses.map((v) => ({ name: `v_${v}`, type: 'float', default: 0 })),
      outputs: [{ name: 'result', type: isBool(s.ast) ? 'bool' : 'float', expr: toCpp(s.ast) }],
      include: 'fd/math.h',
      includes: fns.map((f) => f.include).filter(Boolean),
      sources: fns.flatMap((f) => f.sources || []),
    });
    g.nodes[`s_${s.name}`] = { type };
    for (const v of s.uses) {
      g.edges.push([isLocal.has(v) ? `s_${v}.result` : `in_${v}.out`, `s_${s.name}.v_${v}`]);
    }
    if (s.out) {
      g.nodes[`out_${s.name}`] = { type: 'graph.outlet', props: { name: s.name } };
      g.edges.push([`s_${s.name}.result`, `out_${s.name}.value`]);
    }
  }
  return g;
}

// Public variables: a Send is a pass-through node (like an inlet); every edge
// out of a Receive is re-pointed at its Send once the whole graph is
// flattened, so the order of definition does not matter. Scope: the top
// level is global; inside a subgraph instance names are local unless public.
const scopeOf = (prefix, isPublic) => (isPublic || !prefix ? '' : prefix);

export function flatten(graph, lib) {
  const out = { nodes: [], edges: [], byId: new Map(), subgraphDefs: new Set() };
  const extra = new Map();  // synthetic node types (Code lines)
  const lookup = (type) => extra.get(type) || lib.nodes.get(type);
  const sends = new Map();     // scope + "\0" + name -> send node id
  const receives = new Map();  // receive node id -> {key, name, where}

  function rec(g, prefix, stack, where) {
    const subs = new Map();
    for (const [id, n] of Object.entries(g.nodes || {})) {
      if (!/^[A-Za-z0-9_-]+$/.test(id) || id.includes('__')) {
        throw new CompileError(`node id "${id}" may only use letters, digits, "-" and single "_"`, where);
      }
      const def = lookup(n.type);
      if (!def) throw new CompileError(`unknown node type "${n.type}" (node ${id})`, where);
      const fid = prefix + id;
      if (def.kind === 'code') {
        const cg = codeSubgraph(fid, n.props && n.props.code, where, extra);
        rec(cg, fid + '__', stack, where);
        const map = { inlets: new Map(), outlets: new Map() };
        for (const [cid, cn] of Object.entries(cg.nodes)) {
          if (cn.type === 'graph.inlet') {
            map.inlets.set(cn.props.name, fid + '__' + cid);
            if (n.values && n.values[cn.props.name] !== undefined) out.byId.get(fid + '__' + cid).values.value = n.values[cn.props.name];
          } else if (cn.type === 'graph.outlet') map.outlets.set(cn.props.name, fid + '__' + cid);
        }
        subs.set(id, map);
        continue;
      }
      if (def.kind === 'subgraph') {
        if (stack.includes(n.type)) throw new CompileError(`subgraph ${n.type} contains itself`, where);
        out.subgraphDefs.add(def);
        rec(def.graph, fid + '__', [...stack, n.type], def.subgraph);
        const { inlets, outlets } = subgraphPorts(def.graph);
        const map = { inlets: new Map(), outlets: new Map() };
        for (const i of inlets) {
          const innerId = fid + '__' + i.id;
          map.inlets.set(i.port.name, innerId);
          if (n.values && n.values[i.port.name] !== undefined) {
            out.byId.get(innerId).values.value = n.values[i.port.name];
          }
        }
        for (const o of outlets) map.outlets.set(o.port.name, fid + '__' + o.id);
        subs.set(id, map);
      } else {
        const props = {};
        for (const [k, p] of Object.entries(def.props || {})) {
          props[k] = n.props && n.props[k] !== undefined ? n.props[k] : p.default;
        }
        if (def.kind === 'receive') {
          receives.set(fid, { key: `${scopeOf(prefix, props.public)}\0${props.name}`, name: props.name, where });
          continue;
        }
        if (def.kind === 'send') {
          const key = `${scopeOf(prefix, props.public)}\0${props.name}`;
          if (sends.has(key)) throw new CompileError(`two Sends named "${props.name}" (nodes ${sends.get(key)} and ${fid})`, where);
          sends.set(key, fid);
        }
        const node = { id: fid, type: n.type, def, props, values: { ...(n.values || {}) }, where };
        if ((def.kind === 'inlet' || def.kind === 'send') && node.values.value === undefined) node.values.value = props.default ?? 0;
        out.nodes.push(node);
        out.byId.set(fid, node);
      }
    }
    for (const e of g.edges || []) {
      let [a, ap] = splitEnd(e[0], where);
      let [b, bp] = splitEnd(e[1], where);
      if (subs.has(a)) {
        const t = subs.get(a).outlets.get(ap);
        if (!t) throw new CompileError(`subgraph node ${a} has no output "${ap}"`, where);
        a = t;
        ap = 'out';
      } else a = prefix + a;
      if (subs.has(b)) {
        const t = subs.get(b).inlets.get(bp);
        if (!t) throw new CompileError(`subgraph node ${b} has no input "${bp}"`, where);
        b = t;
        bp = 'value';
      } else b = prefix + b;
      out.edges.push({ from: [a, ap], to: [b, bp], where });
    }
  }

  rec(graph, '', [], graph.name || 'graph');
  out.receiveOf = new Map();   // receive id -> its send's id (for rates on screen)
  for (const [id, r] of receives) if (sends.has(r.key)) out.receiveOf.set(id, sends.get(r.key));
  for (const e of out.edges) {
    const r = receives.get(e.from[0]);
    if (!r) continue;
    if (!sends.has(r.key)) throw new CompileError(`Receive "${r.name}" (node ${e.from[0]}) has no Send of that name`, r.where);
    e.from = [sends.get(r.key), 'out'];
  }
  return out;
}

// ---------------------------------------------------------------- audition

// The editor previews a library subgraph (inlets/outlets, no Audio Out) in
// place: inlets become Trigger In / Param, outlets Audio Outs, keeping every
// node id, so compiled rates and probes map 1:1 onto what is on screen.
export function wrapForAudition(graph) {
  const nodes = Object.values(graph.nodes || {});
  const hasIo = nodes.some((n) => n.type && n.type.startsWith('io.'));
  const { inlets, outlets } = subgraphPorts(graph);
  if (hasIo || !outlets.length) return { graph, audition: false };
  const g = JSON.parse(JSON.stringify(graph));
  delete g.export;
  const rename = new Map();
  for (const { id, port } of inlets) {
    const pos = g.nodes[id].pos;
    if (port.type === 'trig') {
      g.nodes[id] = { type: 'io.trigger', props: { name: port.name }, pos };
      rename.set(`${id}.out`, `${id}.trig`);
    } else {
      const def = Number(port.default ?? 0);
      const min = port.min ?? Math.min(0, def), max = port.max ?? Math.max(1, def);
      g.nodes[id] = { type: 'io.param', props: { name: port.name, min, max, default: def, decimals: 3 }, pos };
      rename.set(`${id}.out`, `${id}.value`);
    }
  }
  outlets.forEach(({ id }, k) => {
    g.nodes[id] = { type: 'io.audio_out', props: { channel: k }, pos: g.nodes[id].pos };
    rename.set(`${id}.value`, `${id}.in`);
  });
  g.edges = (g.edges || []).map(([a, b]) => [rename.get(a) || a, rename.get(b) || b]);
  return { graph: g, audition: true };
}

// Output port names of a placed node, for validating probe sources.
function outputNames(n, lib) {
  const def = lib.nodes.get(n.type);
  if (!def) return [];
  if (def.kind === 'code') {
    try { return parseProgram(n.props && n.props.code).outputs; } catch { return []; }
  }
  if (def.kind === 'inlet') return ['out'];
  return (def.outputs || []).map((o) => o.name);
}

// Probes: one extra Audio Out per probed source ("node.port"), on the
// channels after the patch's own. Unknown sources are skipped.
// Returns {graph, probes: [{source, channel}]}.
export function addProbes(graph, sources, lib) {
  if (!sources || !sources.length) return { graph, probes: [] };
  const g = JSON.parse(JSON.stringify(graph));
  const outs = Object.values(g.nodes).filter((n) => n.type === 'io.audio_out').map((n) => (n.props && n.props.channel) | 0);
  let channel = outs.length ? Math.max(...outs) + 1 : 0;
  const probes = [];
  sources.forEach((source, k) => {
    const [n, p] = String(source).split(/\.(?=[^.]*$)/);
    if (!g.nodes[n] || !outputNames(g.nodes[n], lib).includes(p)) return;
    const id = `fdprobe${k}`;
    g.nodes[id] = { type: 'io.audio_out', props: { channel } };
    g.edges.push([source, `${id}.in`]);
    probes.push({ source, channel: channel++ });
  });
  return { graph: g, probes };
}

// Preview only: each CV In with a test signal (props.sim) becomes that
// sim.stimulus node under the same id, so rates and probes keep mapping onto
// the CV In on screen. Device builds keep io.cv_in and read the real jack.
export function simulateCvIns(graph, lib) {
  if (!Object.values(graph.nodes || {}).some((n) => n.type === 'io.cv_in')) return { graph, rename: new Map() };
  const g = JSON.parse(JSON.stringify(graph));
  const def = lib.nodes.get('io.cv_in');
  const rename = new Map();
  for (const [id, n] of Object.entries(g.nodes)) {
    if (n.type !== 'io.cv_in') continue;
    const p = (k) => (n.props && n.props[k] !== undefined ? n.props[k] : def.props[k].default);
    if (p('sim') === 'none') continue;
    g.nodes[id] = { type: 'sim.stimulus', props: { kind: p('sim') }, pos: n.pos,
      values: { rate: p('sim_rate'), level: p('sim_level'), offset: p('sim_offset'), shape: p('sim_shape'), seed: p('sim_seed') } };
    rename.set(`${id}.volts`, `${id}.out`);
  }
  g.edges = (g.edges || []).map(([a, b]) => [rename.get(a) || a, b]);
  return { graph: g, rename };
}

// Compile for the editor: audition in place, simulate CV inputs, add probes,
// report what the preview build needs (r.preview: the graph to build).
export function compileForEditor(graph, lib, opts = {}) {
  const a = wrapForAudition(graph);
  const s = simulateCvIns(a.graph, lib);
  const asked = opts.probes || [];
  const p = addProbes(s.graph, asked.map((src) => s.rename.get(src) || src), lib);
  // Report probes under the names the editor used.
  const back = new Map([...s.rename].map(([k, v]) => [v, k]));
  p.probes = p.probes.map((pr) => ({ ...pr, source: back.get(pr.source) || pr.source }));
  const r = compile(p.graph, lib, opts);
  r.info.audition = a.audition;
  r.info.probes = p.probes;
  r.info.outChannels = p.probes.length ? p.probes[0].channel : r.info.audioOut;
  for (const k of Object.keys(r.info.nodeRates)) if (k.startsWith('fdprobe')) delete r.info.nodeRates[k];
  r.preview = p.graph;
  return r;
}

// licence -> node types, for every licensed definition a build uses.
function licensesOf(defs) {
  const out = {};
  for (const d of defs) {
    if (!d.license) continue;
    const list = (out[d.license] = out[d.license] || []);
    if (!list.includes(d.type)) list.push(d.type);
  }
  for (const k of Object.keys(out)) out[k].sort();
  return out;
}

// ---------------------------------------------------------------- compile

// Patch-level IO roles (control rate) and the outputs each provides.
const PATCH_IO_OUTS = { param: ['value'], trigger: ['trig', 'velocity'], cv: ['volts'] };
const isPatchIo = (role) => Object.hasOwn(PATCH_IO_OUTS, role || '');
// io.cv_in modes, in fd::CvInfo::mode order (runtime/include/fd/fd.h).
const CV_MODES = ['bipolar5', 'unipolar5', 'unipolar10', 'voct', 'gate'];

export function compile(graph, lib, opts = {}) {
  const name = sanitize(opts.name || graph.name || 'patch');
  const flat = flatten(graph, lib);

  for (const n of flat.nodes) {
    n.ports = portsOf(n);
    n.cid = 'n_' + sanitize(n.id);
    n.top = n.id.split('__')[0];
  }

  // Edges -> per-input source.
  const incoming = new Map();
  for (const e of flat.edges) {
    const a = flat.byId.get(e.from[0]);
    const b = flat.byId.get(e.to[0]);
    if (!a) throw new CompileError(`edge from unknown node "${e.from[0]}"`, e.where);
    if (!b) throw new CompileError(`edge to unknown node "${e.to[0]}"`, e.where);
    if (!a.ports.outputs.some((p) => p.name === e.from[1])) {
      throw new CompileError(`${a.type} has no output "${e.from[1]}" (node ${a.id})`, e.where);
    }
    if (!b.ports.inputs.some((p) => p.name === e.to[1])) {
      throw new CompileError(`${b.type} has no input "${e.to[1]}" (node ${b.id})`, e.where);
    }
    const key = `${b.id}.${e.to[1]}`;
    if (incoming.has(key)) throw new CompileError(`input ${key} has more than one connection`, e.where);
    incoming.set(key, { node: a, port: e.from[1] });
  }

  // Items.
  const items = [];
  const producer = new Map();
  const mk = (node, spec) => {
    const it = { idx: items.length, node, deps: new Set(), consumers: [], ...spec };
    items.push(it);
    node.items.push(it);
    for (const p of it.outs) producer.set(`${node.id}.${p}`, it);
    return it;
  };
  for (const n of flat.nodes) {
    n.items = [];
    const k = n.def.kind;
    if (k === 'cpp') {
      for (const m of n.def.methods) {
        mk(n, { kind: m.rate === 'block' ? 'block' : 'method', method: m, ins: m.in || [], outs: m.out || [],
          rateSpec: m.rate || 'auto' });
      }
    } else if (k === 'pure' || k === 'inlet' || k === 'outlet' || k === 'send') {
      mk(n, { kind: 'pure', ins: n.ports.inputs.map((p) => p.name), outs: n.ports.outputs.map((p) => p.name),
        rateSpec: n.def.rate || 'auto' });
    } else if (k === 'io') {
      const t = n.type;
      if (isPatchIo(n.def.role)) mk(n, { kind: 'io', ins: [], outs: PATCH_IO_OUTS[n.def.role], rateSpec: 'control' });
      else if (t === 'io.audio_in') mk(n, { kind: 'io', ins: [], outs: ['out'], rateSpec: 'audio' });
      else if (t === 'io.audio_out') mk(n, { kind: 'io', ins: ['in'], outs: [], rateSpec: 'audio', sink: true });
      else throw new CompileError(`builtin ${t} is not supported by this compiler`, n.where);
    } else {
      throw new CompileError(`node kind ${k} cannot be compiled`, n.where);
    }
  }

  const portDef = (node, port, dir) =>
    node.ports[dir === 'in' ? 'inputs' : 'outputs'].find((p) => p.name === port);

  // Sources and dependencies.
  for (const it of items) {
    const n = it.node;
    it.src = it.ins.map((p) => {
      const pd = portDef(n, p, 'in');
      if (!pd) throw new CompileError(`${n.type}: method uses unknown input "${p}"`, n.def.origin);
      const s = incoming.get(`${n.id}.${p}`);
      if (s) {
        const pi = producer.get(`${s.node.id}.${s.port}`);
        if (!pi) throw new CompileError(`output ${s.node.id}.${s.port} is not produced by any method`, n.def.origin);
        it.deps.add(pi);
        pi.consumers.push(it);
        return { item: pi, node: s.node, port: s.port, type: portDef(s.node, s.port, 'out').type, dstType: pd.type };
      }
      let v = n.values[p] !== undefined ? n.values[p] : pd.default ?? 0;
      if (pd.options && typeof v === 'string') v = Math.max(0, pd.options.indexOf(v));
      return { literal: v, dstType: pd.type };
    });
    const k = n.items.indexOf(it);
    if (k > 0) it.deps.add(n.items[k - 1]);
  }

  // Liveness: everything an output depends on, plus whole nodes.
  const live = new Set();
  const stack = items.filter((i) => i.sink);
  while (stack.length) {
    const it = stack.pop();
    if (live.has(it)) continue;
    live.add(it);
    for (const d of it.deps) stack.push(d);
    for (const s of it.node.items) stack.push(s);
  }
  const L = items.filter((i) => live.has(i));
  for (const it of L) it.consumers = it.consumers.filter((c) => live.has(c));

  // Topological order (stable).
  const indeg = new Map(L.map((i) => [i, 0]));
  for (const it of L) for (const d of it.deps) if (live.has(d)) indeg.set(it, indeg.get(it) + 1);
  const users = new Map(L.map((i) => [i, []]));
  for (const it of L) for (const d of it.deps) if (live.has(d)) users.get(d).push(it);
  const order = [];
  const ready = L.filter((i) => indeg.get(i) === 0);
  while (ready.length) {
    ready.sort((a, b) => a.idx - b.idx);
    const it = ready.shift();
    order.push(it);
    for (const u of users.get(it)) {
      indeg.set(u, indeg.get(u) - 1);
      if (indeg.get(u) === 0) ready.push(u);
    }
  }
  if (order.length !== L.length) {
    const stuck = [...new Set(L.filter((i) => !order.includes(i)).map((i) => i.node.id))];
    throw new CompileError(`feedback loop without a delay through: ${stuck.join(', ')} ` +
      `(insert a core.delay1 node in the loop)`);
  }

  // Rates.
  const outRate = (it) => (it.kind === 'block' ? R.audio : it.rate);
  for (const it of order) {
    const rs = it.src.map((s) => (s.literal !== undefined ? R.init : outRate(s.item)));
    const maxIn = rs.length ? Math.max(...rs) : R.init;
    if (it.rateSpec === 'auto') it.rate = maxIn;
    else if (it.rateSpec === 'block') it.rate = R.control;
    else if (R[it.rateSpec] !== undefined) it.rate = R[it.rateSpec];
    else throw new CompileError(`unknown rate "${it.rateSpec}"`, it.node.def.origin);
    rs.forEach((r, k) => {
      // A block method samples audio-rate inputs once per block (see ref()).
      if (r > it.rate && it.kind !== 'block') {
        const s = it.src[k];
        throw new CompileError(`${s.node.id}.${s.port} is audio-rate but ${it.node.id}.${it.ins[k]} ` +
          `only accepts ${RATE_NAMES[it.rate]}-rate values`);
      }
    });
  }

  // Segments: audio item -> loop index; block item -> runs after loop `stage`.
  for (const it of order) {
    if (it.kind === 'block') {
      let st = -1;
      for (const d of it.deps) {
        if (!live.has(d)) continue;
        if (d.kind === 'block') st = Math.max(st, d.stage);
        else if (d.rate === R.audio) st = Math.max(st, d.seg);
      }
      it.stage = st;
    } else if (it.rate === R.audio) {
      let sg = 0;
      for (const d of it.deps) {
        if (!live.has(d)) continue;
        if (d.kind === 'block') sg = Math.max(sg, d.stage + 1);
        else if (d.rate === R.audio) sg = Math.max(sg, d.seg);
      }
      it.seg = sg;
    }
  }
  const nSeg = Math.max(0, ...order.filter((i) => i.seg !== undefined).map((i) => i.seg + 1));

  // Value names and buffer needs.
  const vname = (node, port) => `v_${sanitize(node.id)}_${sanitize(port)}`;
  const bname = (node, port) => `b_${sanitize(node.id)}_${sanitize(port)}`;
  const buffers = [];
  for (const it of order) {
    it.needsBuf = new Set();
    if (it.kind === 'block') {
      for (const p of it.outs) {
        it.needsBuf.add(p);
        buffers.push(bname(it.node, p));
      }
    } else if (it.rate === R.audio) {
      for (const c of it.consumers) {
        if (c.kind === 'block' || c.seg !== it.seg) {
          c.src.forEach((s) => {
            if (s.item === it && !it.needsBuf.has(s.port)) {
              it.needsBuf.add(s.port);
              buffers.push(bname(it.node, s.port));
            }
          });
        }
      }
    }
  }

  const ref = (s, consumer, where) => {
    if (s.literal !== undefined) return fmtLiteral(s.literal, s.dstType, where);
    const p = s.item;
    const r = outRate(p);
    let e;
    if (consumer.kind === 'block' && r === R.audio) {
      // Audio into a block method's scalar input, sampled once per block: a
      // trigger counts if it fired anywhere in the block, a value is the
      // block's last sample.
      const buf = bname(s.node, s.port);
      e = s.type === 'trig' || s.type === 'bool' ? `fd::AnyTrue(${buf}, n)` : `${buf}[n - 1]`;
    } else if (p.kind === 'block') e = `${bname(s.node, s.port)}[i]`;
    else if (r === R.audio) {
      e = consumer.kind !== 'block' && consumer.seg === p.seg ? vname(s.node, s.port) : `${bname(s.node, s.port)}[i]`;
    } else e = vname(s.node, s.port);
    const consumerAudio = consumer.kind !== 'block' && consumer.rate === R.audio;
    if (s.type === 'trig' && r < R.audio && consumerAudio) e = `(${e} && i == 0)`;
    if ((s.type === 'trig' || s.type === 'bool') && (s.dstType === 'float' || s.dstType === 'int')) {
      e = `(${e} ? 1.0f : 0.0f)`;
    } else if (s.type === 'float' && (s.dstType === 'bool' || s.dstType === 'trig')) e = `(${e} >= 0.5f)`;
    return e;
  };

  // Patch-level IO.
  const params = [], triggers = [], cvIns = [];
  let nAudioIn = 0, nAudioOut = 0;
  const outChannels = new Map();
  for (const n of flat.nodes) {
    const role = n.def.role;
    // Params, triggers and CV ins stay in the interface even when unused.
    if (!n.items.some((i) => live.has(i)) && !isPatchIo(role)) continue;
    if (role === 'param') params.push(n);
    else if (role === 'trigger') triggers.push(n);
    else if (role === 'cv') cvIns.push(n);
    else if (n.type === 'io.audio_in') nAudioIn = Math.max(nAudioIn, (n.props.channel | 0) + 1);
    else if (n.type === 'io.audio_out') {
      const ch = n.props.channel | 0;
      if (outChannels.has(ch)) {
        throw new CompileError(`two Audio Out nodes write channel ${ch} (${outChannels.get(ch)}, ${n.id}); mix them first`);
      }
      outChannels.set(ch, n.id);
      nAudioOut = Math.max(nAudioOut, ch + 1);
    }
  }
  params.forEach((n, k) => (n.ioIndex = k));
  triggers.forEach((n, k) => (n.ioIndex = k));
  cvIns.forEach((n, k) => (n.ioIndex = k));

  // Emit one item.
  const emitItem = (it, member) => {
    const n = it.node;
    const where = `${n.where} node ${n.id.split('__').pop()}`;
    const lines = [];
    const decl = (t, nm) => (member ? '' : `${cType(t)} `) + nm;
    if (it.kind === 'io') {
      if (n.def.role === 'param') lines.push(`const float ${vname(n, 'value')} = p_[${n.ioIndex}];`);
      else if (n.def.role === 'trigger') {
        lines.push(`const bool ${vname(n, 'trig')} = trig_[${n.ioIndex}];`);
        lines.push(`const float ${vname(n, 'velocity')} = vel_[${n.ioIndex}];`);
      } else if (n.def.role === 'cv') lines.push(`const float ${vname(n, 'volts')} = cv_[${n.ioIndex}];`);
      else if (n.type === 'io.audio_in') lines.push(`const float ${vname(n, 'out')} = in[${n.props.channel | 0}][i];`);
      else if (n.type === 'io.audio_out') lines.push(`out[${n.props.channel | 0}][i] = ${ref(it.src[0], it, where)};`);
    } else if (it.kind === 'pure') {
      const used = new Set();
      for (const c of it.consumers) c.src.forEach((s) => s.item === it && used.add(s.port));
      for (const o of n.ports.outputs) {
        if (!used.has(o.name)) continue;
        const expr = subst(o.expr, (k) => {
          const ix = it.ins.indexOf(k);
          if (ix >= 0) return ref(it.src[ix], it, where);
          if (n.props[k] !== undefined) return String(n.props[k]);
          return undefined;
        }, where);
        lines.push(member ? `${vname(n, o.name)} = ${expr};` : `const ${cType(o.type)} ${vname(n, o.name)} = ${expr};`);
      }
    } else {
      const outsDecl = [];
      const outArgs = it.outs.map((p) => {
        if (it.kind === 'block') return bname(n, p);
        const t = portDef(n, p, 'out').type;
        if (!member) outsDecl.push(decl(t, vname(n, p)) + ';');
        return vname(n, p);
      });
      const args = [...it.src.map((s) => ref(s, it, where)), ...outArgs];
      if (it.kind === 'block') args.push('n');
      const tmpl = it.method.call || '{self}.{method}({args})';
      const call = subst(tmpl, (k) => {
        if (k === 'self') return n.cid;
        if (k === 'method') return it.method.name;
        if (k === 'args') return args.join(', ');
        if (n.props[k] !== undefined) return String(n.props[k]);
        return undefined;
      }, where);
      lines.push(...outsDecl, `${call};`);
    }
    if (it.rate === R.audio && it.kind !== 'block') {
      for (const p of it.needsBuf) lines.push(`${bname(n, p)}[i] = ${vname(n, p)};`);
    }
    return lines;
  };

  // Collect includes, globals, sources, onInit from live nodes.
  const liveNodes = flat.nodes.filter((n) => n.items.some((i) => live.has(i)));
  const includes = new Set(), globals = new Set(), sources = new Set(), onInit = new Set();
  for (const n of liveNodes) {
    const d = n.def;
    if (d.include) includes.add(d.include);
    (d.includes || []).forEach((i) => includes.add(i));
    (d.globals || []).forEach((g) => globals.add(g));
    (d.sources || []).forEach((s) => sources.add(s));
    (d.onInit || []).forEach((s) => onInit.add(s));
  }

  // Phases.
  const initItems = order.filter((i) => i.rate === R.init);
  const ctlItems = order.filter((i) => i.rate === R.control && i.kind !== 'block');
  const blockAt = (st) => order.filter((i) => i.kind === 'block' && i.stage === st);
  const segItems = (sg) => order.filter((i) => i.rate === R.audio && i.kind !== 'block' && i.seg === sg);

  // Member declarations.
  const nodeMembers = [];
  for (const n of liveNodes) {
    if (n.def.kind !== 'cpp') continue;
    const cls = subst(n.def.cpp, (k) => (n.props[k] !== undefined ? String(n.props[k]) : undefined), n.where);
    nodeMembers.push(`  ${cls} ${n.cid};  // ${n.id.split('__').join(' / ')}`);
  }
  const initMembers = [];
  for (const it of initItems) {
    const n = it.node;
    if (it.kind === 'pure') {
      const used = new Set();
      for (const c of it.consumers) c.src.forEach((s) => s.item === it && used.add(s.port));
      for (const o of n.ports.outputs) if (used.has(o.name)) initMembers.push(`  ${cType(o.type)} ${vname(n, o.name)};`);
    } else if (it.kind === 'method') {
      for (const p of it.outs) initMembers.push(`  ${cType(portDef(n, p, 'out').type)} ${vname(n, p)};`);
    }
  }

  const P = params.length, T = triggers.length;
  const guard = `FDGEN_${name.toUpperCase()}_H_`;
  const unitMap = { none: 'fd::kUnitNone', percent: 'fd::kUnitPercent', hz: 'fd::kUnitHz', semitones: 'fd::kUnitSemitones',
    db: 'fd::kUnitDb', ms: 'fd::kUnitMs', seconds: 'fd::kUnitSeconds', volts: 'fd::kUnitVolts' };
  const cstr = (s) => JSON.stringify(String(s));

  const h = [];
  h.push(`// Generated by FirmwareDesigner (tools/fdc) from ${opts.source || name}.`);
  h.push(`// Do not edit: change the graph and recompile.`);
  h.push(`#ifndef ${guard}`, `#define ${guard}`, '');
  h.push('#include <math.h>', '#include "fd/fd.h"');
  for (const inc of [...includes].sort()) if (inc !== 'fd/fd.h') h.push(`#include "${inc}"`);
  h.push('', `namespace fdgen {`, `namespace ${name} {`, '');
  h.push('struct Patch {');
  h.push(`  static const int kNumParams = ${P};`);
  h.push(`  static const int kNumTriggers = ${T};`);
  h.push(`  static const int kNumCvIn = ${cvIns.length};`);
  h.push(`  static const int kNumAudioIn = ${nAudioIn};`);
  h.push(`  static const int kNumAudioOut = ${nAudioOut};`);
  h.push(`  static const fd::ParamInfo kParams[${Math.max(P, 1)}];`);
  h.push(`  static const fd::TriggerInfo kTriggers[${Math.max(T, 1)}];`);
  h.push(`  static const fd::CvInfo kCvIns[${Math.max(cvIns.length, 1)}];`, '');
  h.push('  void init(float sampleRate);');
  h.push('  void setParam(int i, float v) { if (i >= 0 && i < kNumParams) p_[i] = v; }');
  h.push('  float param(int i) const { return i >= 0 && i < kNumParams ? p_[i] : 0.0f; }');
  h.push('  void trigger(int i, float velocity) {');
  h.push('    if (i >= 0 && i < kNumTriggers) { trig_[i] = true; vel_[i] = velocity; }');
  h.push('  }');
  h.push('  // A CV input jack, in volts (held until the next call).');
  h.push('  void setCv(int i, float volts) { if (i >= 0 && i < kNumCvIn) cv_[i] = volts; }');
  h.push('  // n <= FD_MAX_BLOCK. in[kNumAudioIn][n], out[kNumAudioOut][n].');
  h.push('  void process(const float* const* in, float* const* out, int n);', '');
  h.push('  fd::Context ctx_;');
  h.push(`  float p_[${Math.max(P, 1)}];`);
  h.push(`  bool trig_[${Math.max(T, 1)}];`);
  h.push(`  float vel_[${Math.max(T, 1)}];`);
  h.push(`  float cv_[${Math.max(cvIns.length, 1)}];`);
  if (nodeMembers.length) h.push('', '  // Node state', ...nodeMembers);
  if (initMembers.length) h.push('', '  // Values computed once at init', ...initMembers);
  h.push('};', '', `}  // namespace ${name}`, '}  // namespace fdgen', '', `#endif  // ${guard}`, '');

  const c = [];
  c.push(`// Generated by FirmwareDesigner (tools/fdc) from ${opts.source || name}.`);
  c.push(`// Unity build: compile this one file (target shells #include it).`, '');
  c.push(`#include "${name}.h"`, '');
  if (globals.size) c.push('// Globals required by vendored code', ...[...globals], '');
  if (sources.size) c.push('// Vendored sources', ...[...sources].sort().map((s) => `#include "${s}"`), '');
  c.push(`namespace fdgen {`, `namespace ${name} {`, '');
  c.push(`const fd::ParamInfo Patch::kParams[${Math.max(P, 1)}] = {`);
  if (!P) c.push('  {"", 0.0f, 1.0f, 0.0f, fd::kUnitNone, 2, 0},');
  for (const n of params) {
    const p = n.props;
    c.push(`  {${cstr(p.name)}, ${fmtFloat(p.min)}, ${fmtFloat(p.max)}, ${fmtFloat(p.default)}, ` +
      `${unitMap[p.unit] || 'fd::kUnitNone'}, ${p.decimals | 0}, 0},`);
  }
  c.push('};');
  c.push(`const fd::TriggerInfo Patch::kTriggers[${Math.max(T, 1)}] = {`);
  if (!T) c.push('  {""},');
  for (const n of triggers) c.push(`  {${cstr(n.props.name)}},`);
  c.push('};');
  c.push(`const fd::CvInfo Patch::kCvIns[${Math.max(cvIns.length, 1)}] = {`);
  if (!cvIns.length) c.push('  {"", 0},');
  for (const n of cvIns) c.push(`  {${cstr(n.props.name)}, ${Math.max(0, CV_MODES.indexOf(n.props.mode))}},`);
  c.push('};', '');

  c.push('void Patch::init(float sampleRate) {');
  c.push('  ctx_.sampleRate = sampleRate;', '  ctx_.maxBlock = FD_MAX_BLOCK;');
  for (const s of onInit) c.push(`  ${s}`);
  c.push('  for (int k = 0; k < kNumParams; ++k) p_[k] = kParams[k].def;');
  c.push('  for (int k = 0; k < kNumTriggers; ++k) { trig_[k] = false; vel_[k] = 0.0f; }');
  c.push('  for (int k = 0; k < kNumCvIn; ++k) cv_[k] = 0.0f;');
  for (const n of liveNodes) if (n.def.kind === 'cpp') c.push(`  ${n.cid}.init(ctx_);`);
  if (initItems.length) {
    c.push('  // init-rate values');
    for (const it of initItems) for (const l of emitItem(it, true)) c.push(`  ${l}`);
  }
  c.push('}', '');

  c.push('void Patch::process(const float* const* in, float* const* out, int n) {');
  c.push('  (void)in; (void)out;');
  if (ctlItems.length) {
    c.push('  // control rate: once per block');
    for (const it of ctlItems) for (const l of emitItem(it, false)) c.push(`  ${l}`);
  }
  if (buffers.length) c.push(`  float ${buffers.map((b) => `${b}[FD_MAX_BLOCK]`).join(', ')};`);
  const emitBlocks = (st) => {
    for (const it of blockAt(st)) {
      c.push('  {', '    const int i = 0; (void)i;');
      for (const l of emitItem(it, false)) c.push(`    ${l}`);
      c.push('  }');
    }
  };
  emitBlocks(-1);
  for (let sg = 0; sg < nSeg; ++sg) {
    const its = segItems(sg);
    if (its.length) {
      c.push(`  // audio rate: fused sample loop ${sg}`);
      c.push('  for (int i = 0; i < n; ++i) {');
      for (const it of its) for (const l of emitItem(it, false)) c.push(`    ${l}`);
      c.push('  }');
    }
    emitBlocks(sg);
  }
  c.push('  for (int k = 0; k < kNumTriggers; ++k) trig_[k] = false;');
  c.push('}', '', `}  // namespace ${name}`, '}  // namespace fdgen', '');

  // Per node (top-level and flattened id): the fastest rate any of its live
  // parts runs at.
  const nodeRates = {}, flatRates = {};
  const rank = { init: 0, control: 1, block: 2, audio: 3 };
  const bump = (map, k, r) => {
    if (!map[k] || rank[r] > rank[map[k]]) map[k] = r;
  };
  for (const it of order) {
    const r = it.kind === 'block' ? 'block' : RATE_NAMES[it.rate];
    bump(nodeRates, it.node.top, r);
    const parts = it.node.id.split('__');
    for (let k = 1; k <= parts.length; ++k) bump(flatRates, parts.slice(0, k).join('__'), r);
  }
  // A Receive runs at its Send's rate.
  for (const [rid, sid] of flat.receiveOf) {
    if (!flatRates[sid]) continue;
    flatRates[rid] = flatRates[sid];
    if (!rid.includes('__')) bump(nodeRates, rid, flatRates[sid]);
  }

  return {
    name,
    header: h.join('\n'),
    source: c.join('\n'),
    info: {
      name,
      params: params.map((n) => ({ ...n.props, id: n.id, widget: n.def.widget || 'param' })),
      triggers: triggers.map((n) => ({ name: n.props.name, id: n.id, widget: n.def.widget || 'trigger' })),
      cvIns: cvIns.map((n) => ({ name: n.props.name, id: n.id, mode: n.props.mode })),
      audioIn: nAudioIn,
      audioOut: nAudioOut,
      nodeRates,
      flatRates,
      stats: {
        flatNodes: flat.nodes.length,
        liveNodes: liveNodes.length,
        initItems: initItems.length,
        controlItems: ctlItems.length,
        audioItems: order.filter((i) => i.rate === R.audio && i.kind !== 'block').length,
        blockItems: order.filter((i) => i.kind === 'block').length,
        sampleLoops: nSeg,
      },
      sources: [...sources],
      licenses: licensesOf([...liveNodes.map((n) => n.def), ...flat.subgraphDefs]),
    },
  };
}
