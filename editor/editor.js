// FirmwareDesigner editor: top-down dataflow graph editing over the fdc API
// (tools/serve.mjs). No dependencies.
//
// Data model = the graph file format (fd-graph/1): nodes {id: {type, props,
// values, pos}}, edges [["a.out", "b.in"]], plus editor-only data the
// compiler ignores: probes (probed wire sources), frames (visual groups).
// Every edit snapshots the graph for undo, re-renders the SVG and (debounced)
// recompiles; the compiler's per-node rates colour the nodes and wires.
//
// Look and feel follows vvvv: compact nodes with a left-aligned outline and
// pins packed from the left, so nodes aligned on their left edge get straight
// wires. Pin names appear when the pointer comes near a node (labels.js).

import { groupNodes, ungroupNode, codifyNodes, expandCode, makePortOf, portsOfNode } from '/shared/graph_ops.mjs';
import { FUNCS } from '/shared/expr_lang.mjs';
import { createCodeEditor, tokens } from './code_editor.js';
import { layoutRows, boxDistance, TYPE_SYMBOL, ROW_H } from './labels.js';
import { SCOPE_W, SCOPE_H, summarize, layoutColumn, wavePath } from './probes.js';
import { WIDGET_SIZE, CV_CHIPS, DIVISIONS, PAGE_PAD, PAGE_HEAD, SCREEN_PX, drawWidget, dragValue, fmt as fmtWidget, fmtCv, noteName, pageSize } from './widgets.js';
import { simulateStimulus } from '/shared/stimulus.mjs';

const $ = (id) => document.getElementById(id);
const SVGNS = 'http://www.w3.org/2000/svg';

const GRID = 8;                       // snap grid (hold Alt to move freely)
const NODE_H = 26, PIN_PAD = 7, PIN_STEP = 18, PIN_W = 9, PIN_H = 4;
const CODE_LINE_H = 14;
const LABEL_RADIUS = 36;              // pointer distance that shows pin names
const STEPS = 16;
const FRAME_COLORS = ['#4fa3ff', '#ff9b3d', '#8ce99a', '#b07cff', '#ffd24f', '#ff6b9d'];

const S = {
  lib: new Map(),
  graph: null,
  path: null,
  stack: [],          // [{path, graph, view}] when inside a subgraph
  view: { x: 40, y: 30, k: 1 },
  sel: new Set(),
  selEdge: -1,
  selFrame: null,
  info: null,
  error: null,
  undo: [],
  redo: [],
  dirty: false,
  pattern: {},        // trigger name -> [0 | 1 | 2] per step (2 = accent)
  values: {},         // param name -> preview value
  audio: null,
  hover: null,        // node id whose pin labels are shown
  listen: null,       // probed source currently played instead of the outputs
  render: null,       // last preview render {data, channels, sr, probes, outChannels}
  probeData: {},      // source -> waveform summary
  screens: null,      // screen frames of the last preview render
  uiEvents: [],       // virtual encoder / button events (screen preview)
  pressed: null,      // button widget being held
  codeEditor: null,   // {id, editor}
};

// ------------------------------------------------------------------ API

async function api(url, body) {
  const r = await fetch(url, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return r.json();
}

function log(text, cls) {
  $('tab-log').textContent = text;
  setStatus(text.split('\n').filter(Boolean).pop() || '', cls);
}

function setStatus(text, cls) {
  const s = $('status');
  s.textContent = text.length > 140 ? text.slice(0, 140) + '…' : text;
  s.className = cls || '';
}

// ------------------------------------------------------------------ graph helpers

const defOf = (n) => S.lib.get(n.type);
// Ports come from the definition, except for Code nodes (parsed from their
// code, cached by text) and inlets/outlets.
const portCache = new Map();
function portsOf(n) {
  const d = defOf(n);
  if (!d || d.kind !== 'code') return portsOfNode(n, d);
  const code = n.props && n.props.code !== undefined ? n.props.code : d.props.code.default;
  if (!portCache.has(code)) portCache.set(code, portsOfNode(n, d));
  return portCache.get(code);
}
const ins = (n) => portsOf(n).inputs;
const outs = (n) => portsOf(n).outputs;
const splitEnd = (s) => { const k = s.lastIndexOf('.'); return [s.slice(0, k), s.slice(k + 1)]; };
const isCode = (n) => defOf(n)?.kind === 'code';
const codeLines = (n) => String(n.props?.code ?? defOf(n).props.code.default).split('\n');
const widgetOf = (n) => (WIDGET_SIZE[defOf(n)?.widget] ? defOf(n).widget : null);
const snap = (v) => Math.round(v / GRID) * GRID;
const propOf = (n, k) => (n.props && n.props[k] !== undefined ? n.props[k] : defOf(n)?.props?.[k]?.default);

function titleOf(n) {
  const d = defOf(n);
  if (!d) return `? ${n.type}`;
  const p = n.props || {};
  if (d.role === 'param' || d.role === 'trigger') return `${d.label}: ${p.name ?? d.props.name.default}`;
  if (n.type === 'io.audio_out' && p.name) return `${d.label}: ${p.name}`;
  if (n.type === 'io.audio_out' || n.type === 'io.audio_in') return `${d.label} ${(p.channel ?? 0) + 1}`;
  if (d.kind === 'inlet' || d.kind === 'outlet') return `${d.label}: ${p.name ?? ''}`;
  if (d.kind === 'send' || d.kind === 'receive') return `${d.kind === 'send' ? '▸' : '◂'} ${p.name ?? d.props.name.default}${p.public ? ' ⁎' : ''}`;
  if (n.type === 'math.const') return String(n.values?.value ?? 1);
  return d.label;
}

function nodeWidth(n) {
  const wk = widgetOf(n);
  if (wk === 'page') return pageSize(propOf(n, 'screen'))[0];
  if (wk) return WIDGET_SIZE[wk][0];
  const pins = Math.max(ins(n).length, outs(n).length);
  const pinSpan = PIN_PAD * 2 + Math.max(0, pins - 1) * PIN_STEP + PIN_W;
  const label = titleOf(n).length * 6.4 + 22;
  const code = isCode(n) ? Math.min(900, Math.max(...codeLines(n).map((l) => l.length)) * 6.6 + 26) : 0;
  return snap(Math.max(56, pinSpan, label, code) + GRID / 2);
}

function nodeH(n) {
  const wk = widgetOf(n);
  if (wk === 'page') return pageSize(propOf(n, 'screen'))[1];
  if (wk) return WIDGET_SIZE[wk][1];
  return isCode(n) ? 16 + codeLines(n).length * CODE_LINE_H : NODE_H;
}

// Pins are packed from the left edge (vvvv): pin i is at the same x on every
// node, so left-aligned nodes connect with straight vertical wires.
function pinX(n, i) {
  return n.pos[0] + PIN_PAD + i * PIN_STEP + PIN_W / 2;
}

function pinPos(n, port, dir) {
  const list = dir === 'in' ? ins(n) : outs(n);
  const i = Math.max(0, list.findIndex((p) => p.name === port));
  return [pinX(n, i), dir === 'in' ? n.pos[1] : n.pos[1] + nodeH(n)];
}

function uniqueId(base) {
  base = base.replace(/[^A-Za-z0-9_-]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '') || 'n';
  let id = base, k = 1;
  while (S.graph.nodes[id]) id = `${base}${++k}`;
  return id;
}

function snapshot() {
  S.undo.push(JSON.stringify(S.graph));
  if (S.undo.length > 200) S.undo.shift();
  S.redo = [];
  S.dirty = true;
}

function changed({ recompile = true } = {}) {
  render();
  inspect();
  renderPalette();
  if (recompile) scheduleCompile();
}

const fmtVal = (v) => (typeof v === 'number' ? String(+v.toPrecision(4)) : String(v));
const isConnected = (id, port) => S.graph.edges.some(([, b]) => b === `${id}.${port}`);
// Public variables: the Send nodes of this graph, by name.
const sendsOf = () => Object.entries(S.graph.nodes).filter(([, n]) => n.type === 'graph.send');
const sendNamed = (name) => sendsOf().find(([, n]) => propOf(n, 'name') === name);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// ------------------------------------------------------------------ layout

// Longest-path layering, top-down; nodes in a chain share their left edge.
function arrange(onlyMissing) {
  const ids = Object.keys(S.graph.nodes);
  const depth = Object.fromEntries(ids.map((id) => [id, 0]));
  // Drop back edges (feedback through z^-1) so layering terminates.
  const adj = Object.fromEntries(ids.map((id) => [id, []]));
  S.graph.edges.forEach(([a, b], i) => {
    const na = splitEnd(a)[0], nb = splitEnd(b)[0];
    if (adj[na] && adj[nb]) adj[na].push([nb, i]);
  });
  const state = {}, back = new Set();
  const dfs = (id) => {
    state[id] = 1;
    for (const [nb, i] of adj[id]) {
      if (state[nb] === 1) back.add(i);
      else if (!state[nb]) dfs(nb);
    }
    state[id] = 2;
  };
  for (const id of ids) if (!state[id]) dfs(id);
  const edges = S.graph.edges.filter((_, i) => !back.has(i));
  for (let pass = 0; pass < ids.length; ++pass) {
    let moved = false;
    for (const [a, b] of edges) {
      const [na] = splitEnd(a), [nb] = splitEnd(b);
      if (depth[na] === undefined || depth[nb] === undefined) continue;
      if (depth[nb] < depth[na] + 1) { depth[nb] = depth[na] + 1; moved = true; }
    }
    if (!moved) break;
  }
  // Sources are pulled down next to their first consumer.
  for (let pass = 0; pass < ids.length; ++pass) {
    let moved = false;
    for (const id of ids) {
      const succ = edges.filter(([a]) => splitEnd(a)[0] === id).map(([, b]) => depth[splitEnd(b)[0]]);
      if (succ.length && depth[id] < Math.min(...succ) - 1) { depth[id] = Math.min(...succ) - 1; moved = true; }
    }
    if (!moved) break;
  }
  const nLayers = Math.max(0, ...Object.values(depth)) + 1;
  const layers = Array.from({ length: nLayers }, () => []);
  for (const id of ids) layers[depth[id]].push(id);
  // Barycentric ordering, alternating down and up sweeps.
  const preds = (id) => edges.filter(([, b]) => splitEnd(b)[0] === id).map(([a]) => splitEnd(a)[0]);
  const succs = (id) => edges.filter(([a]) => splitEnd(a)[0] === id).map(([, b]) => splitEnd(b)[0]);
  const order = () => Object.fromEntries(layers.flatMap((l) => l.map((id, i) => [id, i / Math.max(1, l.length - 1)])));
  for (let it = 0; it < 6; ++it) {
    const down = it % 2 === 0;
    const pos = order();
    for (const l of down ? layers.slice(1) : layers.slice(0, -1).reverse()) {
      const key = (id) => {
        const nb = (down ? preds(id) : succs(id)).filter((k) => pos[k] !== undefined);
        return nb.length ? nb.reduce((s, k) => s + pos[k], 0) / nb.length : pos[id];
      };
      l.sort((a, b) => key(a) - key(b));
    }
  }
  let y = 32;
  layers.forEach((list) => {
    let x = 40;
    for (const id of list) {
      const n = S.graph.nodes[id];
      // A node fed by one node right above starts at that node's left edge.
      const p = preds(id);
      if (p.length === 1 && S.graph.nodes[p[0]].pos && S.graph.nodes[p[0]].pos[0] >= x) x = S.graph.nodes[p[0]].pos[0];
      if (!(onlyMissing && n.pos)) n.pos = [snap(x), snap(y)];
      x = n.pos[0] + nodeWidth(n) + 32;
    }
    y += Math.max(NODE_H, ...list.map((id) => nodeH(S.graph.nodes[id]))) + 40;
  });
}

function bounds(ids) {
  const ns = ids.map((id) => S.graph.nodes[id]).filter(Boolean);
  if (!ns.length) return null;
  return {
    x0: Math.min(...ns.map((n) => n.pos[0])), y0: Math.min(...ns.map((n) => n.pos[1])),
    x1: Math.max(...ns.map((n) => n.pos[0] + nodeWidth(n))), y1: Math.max(...ns.map((n) => n.pos[1] + nodeH(n))),
  };
}

function fitView() {
  const b = bounds(Object.keys(S.graph.nodes));
  if (!b) return;
  const x0 = b.x0 - (probeList().length ? SCOPE_W + 80 : 0);
  const r = svg.getBoundingClientRect();
  // Fit, but stay readable: deep graphs start at the top and scroll down.
  const k = Math.min(1.25, Math.max(0.6, Math.min((r.width - 60) / (b.x1 - x0), (r.height - 70) / (b.y1 - b.y0))));
  S.view = { k, x: 30 - x0 * k + Math.max(0, (r.width - 60 - (b.x1 - x0) * k) / 2), y: 30 - b.y0 * k };
}

// ------------------------------------------------------------------ rendering

function el(tag, attrs = {}, parent) {
  const e = document.createElementNS(SVGNS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (parent) parent.appendChild(e);
  return e;
}

function edgePath(x1, y1, x2, y2) {
  if (Math.abs(x1 - x2) < 0.5 && y2 > y1) return `M${x1},${y1} L${x2},${y2}`;   // aligned: straight
  const dy = Math.max(24, Math.abs(y2 - y1) / 2);
  return `M${x1},${y1} C${x1},${y1 + dy} ${x2},${y2 - dy} ${x2},${y2}`;
}

const rateOf = (id) => (S.info && S.info.nodeRates ? S.info.nodeRates[id] : undefined);
const probeList = () => (S.graph.probes || []).filter((s) => S.graph.nodes[splitEnd(s)[0]]);
const previewBpm = () => Math.max(40, Math.min(300, Number($('bpm').value) || 120));
const PREVIEW_BARS = 2, PREVIEW_SR = 48000;
const previewSeconds = () => PREVIEW_BARS * STEPS * (60 / previewBpm() / 4);

// A CV In's test signal over one preview loop, simulated in JS (bit-exact
// with the C++ the preview renders), cached per node until it changes.
const cvCache = new Map();   // id -> {key, samples, sum}
function cvSignal(id, n) {
  const sim = propOf(n, 'sim');
  if (sim === 'none') return null;
  const values = Object.fromEntries(['rate', 'level', 'offset', 'shape', 'seed'].map((k) => [k, Number(propOf(n, `sim_${k}`))]));
  const frames = Math.round(previewSeconds() * PREVIEW_SR);
  const key = JSON.stringify([sim, values, frames]);
  const hit = cvCache.get(id);
  if (hit && hit.key === key) return hit;
  const samples = simulateStimulus(sim, values, PREVIEW_SR, frames);
  const sig = { key, samples, sum: summarize(samples, 1, 0, 200) };
  cvCache.set(id, sig);
  return sig;
}
const valueOf = (n) => {
  const name = propOf(n, 'name');
  return S.values[name] !== undefined ? S.values[name] : Number(propOf(n, 'default') ?? 0);
};

function render() {
  $('world').setAttribute('transform', `translate(${S.view.x},${S.view.y}) scale(${S.view.k})`);
  renderFrames();
  renderEdges();
  renderNodes();
  renderScopes();
  renderOverlay();
  renderAlignBar();
  if (S.codeEditor) placeCodeEditor();
}

function renderFrames() {
  const F = $('frames');
  F.textContent = '';
  for (const f of S.graph.frames || []) {
    const grp = el('g', { class: `frame ${S.selFrame === f.id ? 'sel' : ''}`, transform: `translate(${f.x},${f.y})` }, F);
    el('rect', { class: 'frameBody', width: f.w, height: f.h, rx: 6, style: `--fc:${f.color}` }, grp);
    const head = el('rect', { class: 'frameHead', width: f.w, height: 20, rx: 6, style: `--fc:${f.color}`, 'data-frame-head': f.id }, grp);
    el('text', { class: 'frameTitle', x: 8, y: 14 }, grp).textContent = f.title;
    el('rect', { class: 'frameResize', x: f.w - 12, y: f.h - 12, width: 12, height: 12, rx: 2, style: `--fc:${f.color}`, 'data-frame-resize': f.id }, grp);
    head.addEventListener('dblclick', (ev) => {
      ev.stopPropagation();
      const t = prompt('Frame title:', f.title);
      if (t !== null) { snapshot(); f.title = t; changed({ recompile: false }); }
    });
  }
}

function renderEdges() {
  const g = S.graph, E = $('edges');
  E.textContent = '';
  const probed = new Set(probeList());
  g.edges.forEach(([a, b], i) => {
    const [na, pa] = splitEnd(a), [nb, pb] = splitEnd(b);
    const A = g.nodes[na], B = g.nodes[nb];
    if (!A || !B) return;
    const [x1, y1] = pinPos(A, pa, 'out');
    const [x2, y2] = pinPos(B, pb, 'in');
    const d = edgePath(x1, y1, x2, y2);
    const r = rateOf(na);
    el('path', { d, class: `edge ${r ? 'r-' + r : ''} ${S.selEdge === i ? 'sel' : ''} ${probed.has(a) ? 'probed' : ''}` }, E);
    const hit = el('path', { d, class: 'edgeHit', 'data-edge': i }, E);
    hit.addEventListener('pointerdown', (ev) => {
      ev.stopPropagation();
      if (ev.altKey) return toggleProbe(a);   // Alt+click: show / hide the signal
      S.sel.clear();
      S.selFrame = null;
      S.selEdge = i;
      render();
      inspect();
    });
  });
}

function renderNodes() {
  const g = S.graph, N = $('nodes');
  N.textContent = '';
  const errNode = S.error && /node ([A-Za-z0-9_-]+)/.exec(S.error);
  for (const [id, n] of Object.entries(g.nodes)) {
    const d = defOf(n);
    const w = nodeWidth(n), h = nodeH(n);
    const r = rateOf(id);
    const wk = widgetOf(n);
    const cls = ['node', S.sel.has(id) ? 'sel' : '', r ? 'r-' + r : '', d && d.kind === 'subgraph' ? 'subgraph' : '',
      wk ? 'widget' : '', isCode(n) ? 'code' : '', S.hover === id ? 'hover' : '',
      S.info && !r && d && d.kind !== 'io' && !d.role ? 'dead' : '', errNode && errNode[1] === id ? 'err' : '',
      d && (d.kind === 'send' || d.kind === 'receive') ? 'pubvar' : '', d && d.kind === 'receive' && !sendNamed(propOf(n, 'name')) ? 'orphan' : ''].join(' ');
    const grp = el('g', { class: cls, 'data-node': id, transform: `translate(${n.pos[0]},${n.pos[1]})` }, N);
    el('rect', { class: 'body', width: w, height: h, rx: 3 }, grp);
    el('rect', { class: 'rateBar', x: 0, y: 0, width: 3, height: h, rx: 1.5 }, grp);
    if (wk) {
      drawWidget(el, grp, wk, { w, h, value: valueOf(n), min: Number(propOf(n, 'min') ?? 0), max: Number(propOf(n, 'max') ?? 1),
        decimals: propOf(n, 'decimals'), unit: propOf(n, 'unit'), name: propOf(n, 'name'), pressed: S.pressed === id,
        ...(wk === 'cv' ? { id, mode: propOf(n, 'mode'), sim: propOf(n, 'sim'), rate: Number(propOf(n, 'sim_rate')), bpm: previewBpm(),
          sum: cvSignal(id, n)?.sum, dragText: S.cvDrag?.id === id ? S.cvDrag.text : '' } : {}),
        ...(wk === 'page' ? pageExtra(id, n) : {}),
        ...(wk === 'uienc' || wk === 'uibtn' ? { id, count: S.uiEvents.filter((e) => e.id === id).length } : {}) });
      // These have their own controls: their body moves the node.
      if (!['cv', 'page', 'uienc', 'uibtn'].includes(wk)) el('rect', { class: 'widgetHit', x: 4, y: 6, width: w - 8, height: h - 12, 'data-widget': id }, grp);
    } else if (isCode(n)) {
      tokens(codeLines(n).join('\n')).forEach((line, k) => {
        const t = el('text', { class: 'codeText', x: 10, y: 19 + k * CODE_LINE_H }, grp);
        for (const tok of line) el('tspan', tok.cls ? { class: tok.cls } : {}, t).textContent = tok.text;
      });
      if (portsOf(n).error) el('text', { class: 'codeErr', x: w - 6, y: h - 5, 'text-anchor': 'end' }, grp).textContent = '⚠ ' + portsOf(n).error;
    } else {
      el('text', { class: 'title', x: 9, y: 17 }, grp).textContent = titleOf(n);
      if (d && d.kind === 'subgraph') el('text', { class: 'sub', x: w - 6, y: 17, 'text-anchor': 'end' }, grp).textContent = '⧉';
    }
    for (const dir of ['in', 'out']) {
      (dir === 'in' ? ins(n) : outs(n)).forEach((p, i) => {
        const x = PIN_PAD + i * PIN_STEP, y = dir === 'in' ? -PIN_H / 2 : h - PIN_H / 2;
        const connected = dir === 'in' ? isConnected(id, p.name) : S.graph.edges.some(([a]) => a === `${id}.${p.name}`);
        const armed = S.armed && S.armed.id === id && S.armed.port === p.name && S.armed.dir === dir;
        el('rect', { class: `pin t-${p.type || 'float'} ${connected ? 'on' : ''} ${armed ? 'armed' : ''}`, x, y, width: PIN_W, height: PIN_H, rx: 1 }, grp);
        el('rect', { class: 'pinHit', x: x - 4, y: y - 6, width: PIN_W + 8, height: PIN_H + 12,
          'data-pin': `${id}.${p.name}`, 'data-dir': dir }, grp);
      });
    }
  }
  paintScreens(S.audio?.playing && S.audio.dur ? ((S.audio.ctx.currentTime - S.audio.t0) % S.audio.dur) / S.audio.dur : undefined);
}

// ---- Screen pages: live frames from the preview, widget boxes, virtual
// encoders / buttons

// The widget nodes drawn on page `id` (their page prop, or the only page).
function widgetsOn(id) {
  const pages = Object.entries(S.graph.nodes).filter(([, n]) => widgetOf(n) === 'page').map(([k]) => k);
  return Object.entries(S.graph.nodes).filter(([, n]) => defOf(n)?.widgetProps &&
    (propOf(n, 'page') ? propOf(n, 'page') === id : pages.length === 1 && pages[0] === id));
}

function pageExtra(id, n) {
  const editing = S.sel.has(id) || widgetsOn(id).some(([k]) => S.sel.has(k));
  const boxes = widgetsOn(id).map(([k, wn]) => ({ id: k, sel: S.sel.has(k),
    x: Number(propOf(wn, 'x')), y: Number(propOf(wn, 'y')), w: Number(propOf(wn, 'w')), h: Number(propOf(wn, 'h')) }));
  const k = S.info?.pages?.findIndex((p) => p.id === id) ?? -1;
  const hint = k < 0 ? '' : !S.screens ? 'rendering…' : '';
  return { id, name: propOf(n, 'title') || id, screen: propOf(n, 'screen'), showOn: propOf(n, 'show_on'), boxes, hint, editing };
}

// Frame k of a page as grey levels (decoded once per frame of each render;
// the cache is cleared when a new render arrives).
const frameCache = new Map();
function screenFrame(pageIdx, k) {
  const p = S.screens?.pages?.[pageIdx];
  if (!p || !p.frames.length) return null;
  const f = p.seq[Math.max(0, Math.min(p.seq.length - 1, k))];
  const key = `${pageIdx}:${f}`;
  if (!frameCache.has(key)) {
    const bin = atob(p.frames[f]);
    const px = new Uint8Array(p.w * p.h);
    for (let i = 0; i < bin.length; ++i) {
      const b = bin.charCodeAt(i);
      px[2 * i] = b >> 4;
      px[2 * i + 1] = b & 15;
    }
    frameCache.set(key, px);
  }
  return { px: frameCache.get(key), w: p.w, h: p.h, frames: p.seq.length };
}

// Which frame shows: the playhead's while playing, otherwise the first frame
// after every recorded turn / press has been applied.
function screenFrameIndex(frames, u) {
  if (u !== undefined) return Math.floor(u * frames);
  return Math.min(frames - 1, uiEventSlots() + 1);
}

const OLED = Array.from({ length: 16 }, (_, l) => [Math.round(10 + l * 15.3), Math.round(10 + l * 14.6), Math.round(14 + l * 12.8)]);
function paintScreens(u) {
  for (const cv of $('nodes').querySelectorAll('canvas[data-screen]')) {
    const k = S.info?.pages?.findIndex((p) => p.id === cv.dataset.screen) ?? -1;
    const fr = k >= 0 ? screenFrame(k, 0) : null;
    if (!fr) continue;
    const f = screenFrame(k, screenFrameIndex(fr.frames, u));
    if (cv._px === f.px) continue;   // unchanged since the last paint
    cv._px = f.px;
    const ctx = cv.getContext('2d');
    const img = ctx.createImageData(f.w, f.h);
    for (let i = 0; i < f.px.length; ++i) {
      const [r, g, b] = OLED[f.px[i]];
      img.data[4 * i] = r; img.data[4 * i + 1] = g; img.data[4 * i + 2] = b; img.data[4 * i + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
  }
}

// Virtual encoder turns / presses, replayed from the start of every preview
// render: one per screen frame, consecutive turns of one encoder merged.
const UI_FPS = 15;
function addUiEvent(id, act) {
  const ev = act === 'press' ? { id, kind: 'press' } : { id, kind: 'turn', v: Number(act.split(':')[1]) };
  const last = S.uiEvents[S.uiEvents.length - 1];
  if (ev.kind === 'turn' && last && last.kind === 'turn' && last.id === id) last.v += ev.v;
  else S.uiEvents.push(ev);
  render();
  renderPreview();
}
const uiEventSlots = () => S.uiEvents.reduce((n, e) => n + (e.kind === 'press' ? 2 : 1), 0);
function uiScoreLines() {
  const L = [`fps ${UI_FPS}`];
  const idx = (id) => (S.info?.uiInputs || []).findIndex((u) => u.id === id);
  let slot = 0;
  for (const e of S.uiEvents) {
    const k = idx(e.id);
    if (k < 0) continue;
    const t = (s) => (s / UI_FPS).toFixed(6);
    if (e.kind === 'turn') L.push(`${t(slot++)} turn ${k} ${e.v}`);
    else { L.push(`${t(slot++)} press ${k} 1`, `${t(slot++)} press ${k} 0`); }
  }
  return L;
}

// Dragging a widget's box inside its page preview edits its x / y (or w / h).
function wboxDown(ev, t) {
  const id = t.dataset.wbox || t.dataset.whandle, n = S.graph.nodes[id];
  S.sel = new Set([id]);
  drag = { kind: 'wbox', id, resize: !!t.dataset.whandle, sx: ev.clientX, sy: ev.clientY, moved: false,
    orig: ['x', 'y', 'w', 'h'].map((k) => Number(propOf(n, k))), page: t.dataset.page };
  svg.setPointerCapture(ev.pointerId);
  render();
  inspect();
}
function wboxDrag(ev) {
  const n = S.graph.nodes[drag.id];
  const dx = Math.round((ev.clientX - drag.sx) / S.view.k), dy = Math.round((ev.clientY - drag.sy) / S.view.k);
  if (!drag.moved && Math.abs(dx) + Math.abs(dy) < 1) return;
  if (!drag.moved) { snapshot(); drag.moved = true; }
  const [sw, sh] = SCREEN_PX[propOf(S.graph.nodes[drag.page], 'screen')] || SCREEN_PX.nt_256x64;
  const [x, y, w, h] = drag.orig;
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const props = drag.resize ? { w: clamp(w + dx, 4, sw - x), h: clamp(h + dy, 4, sh - y) }
    : { x: clamp(x + dx, 0, sw - w), y: clamp(y + dy, 0, sh - h) };
  n.props = { ...(n.props || {}), ...props };
  setStatus(`${drag.id}: ${drag.resize ? `${props.w} x ${props.h}` : `x ${props.x}, y ${props.y}`}`, '');
  render();
}

// Pin names of the hovered node, fanned out so none overlap.
function renderOverlay() {
  const O = $('overlay');
  O.textContent = '';
  const id = S.hover;
  const n = id && S.graph.nodes[id];
  if (!n) return;
  const top = n.pos[1], bottom = n.pos[1] + nodeH(n);
  const wiring = drag && drag.kind === 'wire';
  for (const dir of ['in', 'out']) {
    if (wiring && drag.dir === dir) continue;   // while wiring, only the pins you can drop on
    const items = (dir === 'in' ? ins(n) : outs(n)).map((p, i) => {
      let text = p.name;
      if (dir === 'in' && !isConnected(id, p.name)) {
        const v = n.values && n.values[p.name] !== undefined ? n.values[p.name] : p.default;
        if (v !== undefined && v !== '') text += ` = ${fmtVal(v)}`;
      }
      return { x: pinX(n, i), text, type: p.type || 'float' };
    });
    for (const L of layoutRows(items)) {
      const y = dir === 'in' ? top - 12 - L.row * ROW_H : bottom + 12 + L.row * ROW_H;
      const pinY = dir === 'in' ? top - 3 : bottom + 3;
      el('line', { class: 'lblLead', x1: L.x, y1: pinY, x2: L.x, y2: dir === 'in' ? y + 4 : y - 4 }, O);
      el('rect', { class: `lblBox t-${L.type}`, x: L.x0, y: y - 6.5, width: L.w, height: 13, rx: 3 }, O);
      el('text', { class: `lblSym t-${L.type}`, x: L.x0 + 4, y: y + 3.5 }, O).textContent = TYPE_SYMBOL[L.type] || '●';
      el('text', { class: 'lblText', x: L.x0 + 14, y: y + 3.5 }, O).textContent = L.text;
    }
  }
}

// Probe scopes in a column left of the patch, each level with its wire.
function renderScopes() {
  const G = $('scopes');
  G.textContent = '';
  const probes = probeList();
  if (!probes.length) return;
  const b = bounds(Object.keys(S.graph.nodes));
  const colX = b.x0 - SCOPE_W - 70;
  const entries = probes.map((source) => {
    const [nid, port] = splitEnd(source);
    const [ax, ay] = pinPos(S.graph.nodes[nid], port, 'out');
    return { source, anchorX: ax, anchorY: ay + 10 };
  });
  layoutColumn(entries).forEach((e) => {
    const grp = el('g', { class: `scope ${S.listen === e.source ? 'listening' : ''}`, transform: `translate(${colX},${e.y})` }, G);
    el('path', { class: 'scopeLead', d: `M${SCOPE_W},${SCOPE_H / 2} C${SCOPE_W + 40},${SCOPE_H / 2} ${e.anchorX - colX - 40},${e.anchorY - e.y} ${e.anchorX - colX},${e.anchorY - e.y}` }, grp);
    el('circle', { class: 'scopeAnchor', cx: e.anchorX - colX, cy: e.anchorY - e.y, r: 3.5 }, grp);
    el('rect', { class: 'scopeBg', width: SCOPE_W, height: SCOPE_H, rx: 4 }, grp);
    el('line', { class: 'scopeZero', x1: 0, y1: SCOPE_H / 2, x2: SCOPE_W, y2: SCOPE_H / 2 }, grp);
    const sum = S.probeData[e.source];
    if (sum) {
      el('path', { class: 'scopeWave', d: wavePath(sum, SCOPE_W, SCOPE_H, Math.max(sum.peak, 1e-6)) }, grp);
      el('text', { class: 'scopePeak', x: SCOPE_W - 4, y: SCOPE_H - 4, 'text-anchor': 'end' }, grp).textContent = `±${fmtVal(sum.peak)}`;
      el('line', { class: 'playhead', x1: 0, y1: 0, x2: 0, y2: SCOPE_H, 'data-playhead': 1 }, grp);
    } else {
      el('text', { class: 'scopeHint', x: SCOPE_W / 2, y: SCOPE_H / 2 + 4, 'text-anchor': 'middle' }, grp)
        .textContent = S.audio && S.audio.playing ? 'rendering…' : '▶ Play to see the signal';
    }
    el('text', { class: 'scopeName', x: 6, y: 12 }, grp).textContent = e.source;
    const lis = el('text', { class: 'scopeBtn listen', x: SCOPE_W - 34, y: 13, 'data-listen': e.source }, grp);
    lis.textContent = '🎧';
    el('title', {}, lis).textContent = 'Listen to this wire (L)';
    const x = el('text', { class: 'scopeBtn', x: SCOPE_W - 14, y: 13, 'data-unprobe': e.source }, grp);
    x.textContent = '✕';
    el('title', {}, x).textContent = 'Remove the probe';
  });
}

// Alignment bar above a multi-selection.
function renderAlignBar() {
  const bar = $('alignBar');
  const b = S.sel.size >= 2 ? bounds([...S.sel]) : null;
  if (!b) { bar.hidden = true; return; }
  bar.hidden = false;
  bar.style.left = `${Math.max(4, S.view.x + b.x0 * S.view.k)}px`;
  bar.style.top = `${Math.max(4, S.view.y + b.y0 * S.view.k - 72)}px`;
}

// ------------------------------------------------------------------ interaction

const svg = $('canvas');
let drag = null;

function toWorld(ev) {
  const r = svg.getBoundingClientRect();
  return [(ev.clientX - r.left - S.view.x) / S.view.k, (ev.clientY - r.top - S.view.y) / S.view.k];
}

svg.addEventListener('pointerdown', (ev) => {
  svg.focus();
  $('quickAdd').hidden = true;
  $('ctxMenu').hidden = true;
  const t = ev.target;
  if (t.dataset.listen) return toggleListen(t.dataset.listen);
  if (t.dataset.unprobe) return toggleProbe(t.dataset.unprobe);
  if (t.dataset.frameHead || t.dataset.frameResize) {
    const f = (S.graph.frames || []).find((x) => x.id === (t.dataset.frameHead || t.dataset.frameResize));
    S.selFrame = f.id;
    S.sel.clear();
    S.selEdge = -1;
    const inside = Object.entries(S.graph.nodes).filter(([, n]) =>
      n.pos[0] >= f.x && n.pos[1] >= f.y && n.pos[0] + nodeWidth(n) <= f.x + f.w && n.pos[1] + nodeH(n) <= f.y + f.h).map(([k]) => k);
    drag = { kind: t.dataset.frameHead ? 'frame' : 'frameResize', frame: f, start: toWorld(ev), orig: { ...f },
      nodes: inside.map((k) => [k, [...S.graph.nodes[k].pos]]), moved: false };
    svg.setPointerCapture(ev.pointerId);
    render();
    return;
  }
  const pin = t.closest('[data-pin]');
  const widget = t.closest('[data-widget]');
  const node = t.closest('[data-node]');
  const cv = t.closest('[data-cv]');
  if (cv) return cvPointerDown(ev, cv);
  const key = t.closest('[data-ui]');
  if (key) return addUiEvent(key.dataset.id, key.dataset.ui);
  if (t.dataset.wbox || t.dataset.whandle) return wboxDown(ev, t);
  if (pin) {
    const [id, port] = splitEnd(pin.dataset.pin);
    const dir = pin.dataset.dir;
    if (dir === 'in') {
      const k = S.graph.edges.findIndex(([, b]) => b === pin.dataset.pin);
      if (k >= 0) {
        // Pick the wire up from its input end.
        snapshot();
        const [a] = S.graph.edges.splice(k, 1)[0];
        drag = { kind: 'wire', from: splitEnd(a), dir: 'out' };
        changed();
      } else drag = { kind: 'wire', from: [id, port], dir: 'in', sx: ev.clientX, sy: ev.clientY };
    } else drag = { kind: 'wire', from: [id, port], dir: 'out', sx: ev.clientX, sy: ev.clientY };
    svg.setPointerCapture(ev.pointerId);
    return;
  }
  if (widget && !ev.shiftKey) {
    const id = widget.dataset.widget, n = S.graph.nodes[id], wk = widgetOf(n);
    if (wk === 'button') {
      S.pressed = id;
      fireButton(n);
      drag = { kind: 'button', id };
    } else {
      const [wx] = toWorld(ev);
      drag = { kind: 'widget', id, wk, startValue: valueOf(n), sy: ev.clientY, moved: false, localX: wx - n.pos[0] };
      if (wk === 'slider') setWidgetValue(n, dragValue('slider', 0, 0, Number(propOf(n, 'min')), Number(propOf(n, 'max')), false, wx - n.pos[0], nodeWidth(n)));
    }
    svg.setPointerCapture(ev.pointerId);
    render();
    return;
  }
  if (node) {
    const id = node.dataset.node;
    if (ev.shiftKey) S.sel.has(id) ? S.sel.delete(id) : S.sel.add(id);
    else if (!S.sel.has(id)) { S.sel.clear(); S.sel.add(id); }
    S.selEdge = -1;
    S.selFrame = null;
    drag = { kind: 'move', start: toWorld(ev), orig: [...S.sel].map((k) => [k, [...S.graph.nodes[k].pos]]), moved: false };
    svg.setPointerCapture(ev.pointerId);
    render();
    inspect();
    return;
  }
  if (ev.button === 0 && !ev.altKey) {
    // Left-drag on empty canvas: box select (shift adds to the selection).
    drag = { kind: 'box', start: toWorld(ev), add: ev.shiftKey, before: new Set(S.sel), moved: false };
  } else {
    // Right / middle / alt-drag: pan.
    drag = { kind: 'pan', start: [ev.clientX, ev.clientY], orig: [S.view.x, S.view.y], moved: false, button: ev.button };
  }
  svg.setPointerCapture(ev.pointerId);
});
svg.addEventListener('contextmenu', (ev) => ev.preventDefault());

// The node whose pin names to show: the nearest within LABEL_RADIUS.
function updateHover(ev) {
  const [wx, wy] = toWorld(ev);
  let best = null, bestD = LABEL_RADIUS / Math.max(0.5, S.view.k);
  for (const [id, n] of Object.entries(S.graph.nodes)) {
    if (drag && drag.kind === 'wire' && id === drag.from[0]) continue;
    const dist = boxDistance(wx, wy, n.pos[0], n.pos[1], nodeWidth(n), nodeH(n));
    if (dist < bestD) { best = id; bestD = dist; }
  }
  if (best !== S.hover) {
    const prev = S.hover;
    S.hover = best;
    for (const k of [prev, best]) {
      const g = k && $('nodes').querySelector(`[data-node="${CSS.escape(k)}"]`);
      if (g) g.classList.toggle('hover', k === best);
    }
    renderOverlay();
  }
}

svg.addEventListener('pointermove', (ev) => {
  if (!drag || drag.kind === 'wire') updateHover(ev);
  if (!drag) return;
  if (drag.kind === 'pan') {
    const dx = ev.clientX - drag.start[0], dy = ev.clientY - drag.start[1];
    if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
    S.view.x = drag.orig[0] + dx;
    S.view.y = drag.orig[1] + dy;
    $('world').setAttribute('transform', `translate(${S.view.x},${S.view.y}) scale(${S.view.k})`);
    renderAlignBar();
    if (S.codeEditor) placeCodeEditor();
  } else if (drag.kind === 'box') {
    const [wx, wy] = toWorld(ev);
    const [sx, sy] = drag.start;
    if (!drag.moved && Math.abs(wx - sx) + Math.abs(wy - sy) < 4) return;
    drag.moved = true;
    const x0 = Math.min(sx, wx), x1 = Math.max(sx, wx), y0 = Math.min(sy, wy), y1 = Math.max(sy, wy);
    const box = $('selBox');
    box.setAttribute('x', x0); box.setAttribute('y', y0);
    box.setAttribute('width', x1 - x0); box.setAttribute('height', y1 - y0);
    box.removeAttribute('hidden');
    // Nodes touched by the box are selected.
    S.sel = new Set(drag.add ? drag.before : []);
    for (const [id, n] of Object.entries(S.graph.nodes)) {
      if (n.pos[0] < x1 && n.pos[0] + nodeWidth(n) > x0 && n.pos[1] < y1 && n.pos[1] + nodeH(n) > y0) S.sel.add(id);
    }
    S.selEdge = -1;
    render();
  } else if (drag.kind === 'move' || drag.kind === 'frame') {
    const [wx, wy] = toWorld(ev);
    let dx = wx - drag.start[0], dy = wy - drag.start[1];
    if (!drag.moved && Math.abs(dx) + Math.abs(dy) > 2) { snapshot(); drag.moved = true; }
    if (!drag.moved) return;
    if (!ev.altKey) { dx = snap(dx); dy = snap(dy); }
    if (drag.kind === 'frame') { drag.frame.x = drag.orig.x + dx; drag.frame.y = drag.orig.y + dy; }
    for (const [k, p] of drag.kind === 'frame' ? drag.nodes : drag.orig) {
      S.graph.nodes[k].pos = ev.altKey ? [Math.round(p[0] + dx), Math.round(p[1] + dy)] : [snap(p[0] + dx), snap(p[1] + dy)];
    }
    render();
  } else if (drag.kind === 'frameResize') {
    const [wx, wy] = toWorld(ev);
    if (!drag.moved) { snapshot(); drag.moved = true; }
    drag.frame.w = Math.max(80, snap(drag.orig.w + wx - drag.start[0]));
    drag.frame.h = Math.max(48, snap(drag.orig.h + wy - drag.start[1]));
    render();
  } else if (drag.kind === 'widget') {
    const n = S.graph.nodes[drag.id];
    const [wx] = toWorld(ev);
    const lo = Number(propOf(n, 'min') ?? 0), hi = Number(propOf(n, 'max') ?? 1);
    if (Math.abs(ev.clientY - drag.sy) > 2 || drag.wk === 'slider') drag.moved = true;
    if (drag.wk === 'toggle' || !drag.moved) return;
    setWidgetValue(n, dragValue(drag.wk, drag.startValue, ev.clientY - drag.sy, lo, hi, ev.shiftKey, wx - n.pos[0], nodeWidth(n)));
  } else if (drag.kind === 'cvWave') {
    cvWaveDrag(ev);
  } else if (drag.kind === 'wbox') {
    wboxDrag(ev);
  } else if (drag.kind === 'wire') {
    const n = S.graph.nodes[drag.from[0]];
    const [px, py] = pinPos(n, drag.from[1], drag.dir);
    const [wx, wy] = toWorld(ev);
    $('wire').setAttribute('d', drag.dir === 'out' ? edgePath(px, py, wx, wy) : edgePath(wx, wy, px, py));
  }
});

svg.addEventListener('pointerup', (ev) => {
  if (!drag) return;
  const d = drag;
  drag = null;
  if (d.kind === 'pan' && !d.moved && d.button === 2) {
    openPubMenu(ev);
  } else if ((d.kind === 'pan' || d.kind === 'box') && !d.moved) {
    if (!d.add) S.sel.clear();
    S.selEdge = -1;
    S.selFrame = null;
    render();
    inspect();
  } else if (d.kind === 'box') {
    $('selBox').setAttribute('hidden', '');
    render();
    inspect();
    if (S.sel.size) setStatus(`${S.sel.size} nodes selected · Ctrl+E codify · Ctrl+G group · F frame`, '');
  } else if ((d.kind === 'move' || d.kind === 'frame' || d.kind === 'frameResize') && d.moved) {
    S.dirty = true;
    inspect();
  } else if (d.kind === 'widget') {
    const n = S.graph.nodes[d.id];
    if (d.wk === 'toggle' && !d.moved) setWidgetValue(n, valueOf(n) >= 0.5 ? 0 : 1);
    commitWidget(n);
  } else if (d.kind === 'wbox') {
    changed({ recompile: d.moved });
  } else if (d.kind === 'cvWave') {
    S.cvDrag = null;
    if (!d.moved) S.sel = new Set([d.id]);
    changed({ recompile: d.moved });
  } else if (d.kind === 'button') {
    S.pressed = null;
    render();
  } else if (d.kind === 'wire') {
    $('wire').setAttribute('d', '');
    const target = document.elementFromPoint(ev.clientX, ev.clientY);
    let pin = target && target.closest && target.closest('[data-pin]');
    // Dropped on a node body: take its first free pin of the right direction.
    if (!pin && S.hover) {
      const n = S.graph.nodes[S.hover];
      const want = d.dir === 'out' ? 'in' : 'out';
      const list = want === 'in' ? ins(n) : outs(n);
      const free = list.find((p) => want === 'out' || !isConnected(S.hover, p.name)) || list[0];
      if (free) pin = { dataset: { pin: `${S.hover}.${free.name}`, dir: want } };
    }
    // A click on a pin (no drag) arms it for the right-click menu.
    const clicked = d.sx !== undefined && Math.abs(ev.clientX - d.sx) + Math.abs(ev.clientY - d.sy) < 4;
    S.armed = clicked ? { id: d.from[0], port: d.from[1], dir: d.dir } : null;
    if (clicked) {
      setStatus(`${d.from.join('.')} armed · right-click empty canvas: ${d.dir === 'out' ? 'send it as a public variable' : 'feed it from a public variable'}`, '');
    } else if (pin && pin.dataset.dir !== d.dir) {
      const here = `${d.from[0]}.${d.from[1]}`;
      const [a, b] = d.dir === 'out' ? [here, pin.dataset.pin] : [pin.dataset.pin, here];
      if (splitEnd(a)[0] !== splitEnd(b)[0]) {
        snapshot();
        S.graph.edges = S.graph.edges.filter(([, bb]) => bb !== b);  // one source per input
        S.graph.edges.push([a, b]);
      }
    }
    changed();
  }
});

svg.addEventListener('pointerleave', () => {
  if (!drag && S.hover) { S.hover = null; render(); }
});

svg.addEventListener('wheel', (ev) => {
  ev.preventDefault();
  const r = svg.getBoundingClientRect();
  const mx = ev.clientX - r.left, my = ev.clientY - r.top;
  const k = Math.min(2.5, Math.max(0.2, S.view.k * Math.exp(-ev.deltaY * 0.0015)));
  S.view.x = mx - (mx - S.view.x) * (k / S.view.k);
  S.view.y = my - (my - S.view.y) * (k / S.view.k);
  S.view.k = k;
  render();
}, { passive: false });

svg.addEventListener('dblclick', (ev) => {
  if (ev.target.closest('[data-widget]') || ev.target.closest('.scope')) return;
  const node = ev.target.closest('[data-node]');
  if (node) {
    const n = S.graph.nodes[node.dataset.node];
    const d = defOf(n);
    if (d && d.kind === 'subgraph') openGraph(d.subgraph.replace(/^graphs\//, ''), true);
    else if (d && d.kind === 'code') openCodeEditor(node.dataset.node);
    return;
  }
  openQuickAdd(ev);
});

// ------------------------------------------------------------------ widgets

// ---- CV In widget: signal chips, jack, tempo-synced rate, drag on the signal

const unplugged = new Map();   // id -> the signal the jack had before unplugging
const SHAPE_NAME = { gates: 'gate length', random: 'glide', envelope: 'attack', lfo: 'triangle' };
const defaultSim = (mode) => (mode === 'voct' ? 'voct_pent' : mode === 'gate' ? 'gates' : 'random');

function setCvProps(id, props) {
  const n = S.graph.nodes[id];
  snapshot();
  n.props = { ...(n.props || {}), ...props };
  S.sel = new Set([id]);
  changed();
}

function cvPointerDown(ev, target) {
  const id = target.dataset.id, n = S.graph.nodes[id], sim = propOf(n, 'sim');
  switch (target.dataset.cv) {
    case 'chip': {   // a new signal; the active chip steps through its variants
      const chip = CV_CHIPS.find((c) => c.id === target.dataset.chip);
      const k = chip.kinds.indexOf(sim);
      return setCvProps(id, { sim: chip.kinds[(k + 1) % chip.kinds.length] });
    }
    case 'jack':
      if (sim !== 'none') unplugged.set(id, sim);
      return setCvProps(id, { sim: sim === 'none' ? unplugged.get(id) || defaultSim(propOf(n, 'mode')) : 'none' });
    case 'seed':
      return setCvProps(id, { sim_seed: (Number(propOf(n, 'sim_seed')) || 0) + 1 });
    case 'rate': {   // the next (Shift: previous) tempo division
      const bpm = previewBpm(), perBeat = (Number(propOf(n, 'sim_rate')) * 60) / bpm;
      const ks = DIVISIONS.map(([k]) => k);
      const next = ev.shiftKey ? [...ks].reverse().find((k) => k < perBeat * 0.999) ?? ks[ks.length - 1]
        : ks.find((k) => k > perBeat * 1.001) ?? ks[0];
      return setCvProps(id, { sim_rate: +((bpm / 60) * next).toFixed(4) });
    }
    case 'wave':
      if (sim === 'none') return undefined;
      drag = { kind: 'cvWave', id, sx: ev.clientX, sy: ev.clientY, moved: false,
        start: { level: Number(propOf(n, 'sim_level')), offset: Number(propOf(n, 'sim_offset')), shape: Number(propOf(n, 'sim_shape')) } };
      svg.setPointerCapture(ev.pointerId);
      return undefined;
    default:
      return undefined;
  }
}

// Drag on the signal: up / down = level (V/oct: transpose by semitones,
// constant: volts), left / right = the shape parameter where there is one.
function cvWaveDrag(ev) {
  const n = S.graph.nodes[drag.id], sim = propOf(n, 'sim');
  const dx = ev.clientX - drag.sx, dy = ev.clientY - drag.sy;
  if (!drag.moved && Math.abs(dx) + Math.abs(dy) < 3) return;
  if (!drag.moved) { snapshot(); drag.moved = true; }
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const st = drag.start, props = {};
  let text;
  if (sim.startsWith('voct')) {
    props.sim_offset = +(st.offset - Math.round(dy / 6) / 12).toFixed(4);
    text = `root ${noteName(props.sim_offset)} (${fmtCv('bipolar5', props.sim_offset)})`;
  } else if (sim === 'constant') {
    props.sim_offset = +clamp(st.offset - dy * 0.02, -10, 10).toFixed(2);
    text = fmtCv('bipolar5', props.sim_offset);
  } else {
    props.sim_level = +clamp(st.level - dy * 0.025, -10, 10).toFixed(2);
    text = `level ${fmtCv('bipolar5', props.sim_level)}`;
    if (SHAPE_NAME[sim]) {
      props.sim_shape = +clamp(st.shape + dx / 150, 0, 1).toFixed(3);
      text += ` · ${SHAPE_NAME[sim]} ${Math.round(props.sim_shape * 100)}%`;
    }
  }
  n.props = { ...(n.props || {}), ...props };
  S.cvDrag = { id: drag.id, text };
  render();
}

function setWidgetValue(n, v) {
  const name = propOf(n, 'name');
  S.values[name] = v;
  render();
  syncPreviewControls();
  liveRender();
}

// A widget's value is also its parameter's default, so it is saved with the
// patch and becomes the device's power-on value.
function commitWidget(n) {
  const v = valueOf(n);
  if (Number(propOf(n, 'default')) === v) return;
  snapshot();
  n.props = n.props || {};
  n.props.default = Number(fmtWidget(v, Math.max(3, propOf(n, 'decimals') ?? 2)));
  changed();
}

async function fireButton(n) {
  if (!S.info) return;
  const ti = S.info.triggers.findIndex((t) => t.name === propOf(n, 'name'));
  if (ti < 0) return;
  ensureAudio();
  const L = ['length 2', 'block 16', 'input sine 110', ...paramScoreLines(), `0 trig ${ti} 1`];
  const r = await api('/api/preview', { graph: S.graph, score: L.join('\n') + '\n', probes: probeList() });
  if (!r.ok) return log(`${r.error}\n${r.log || ''}`, 'err');
  const dec = decodeWav(r.wav);
  const src = S.audio.ctx.createBufferSource();
  src.buffer = toAudioBuffer(dec, r.info);
  src.connect(S.audio.ctx.destination);
  src.start();
}

// ------------------------------------------------------------------ probes

function toggleProbe(source) {
  snapshot();
  const list = S.graph.probes || [];
  S.graph.probes = list.includes(source) ? list.filter((s) => s !== source) : [...list, source];
  if (!S.graph.probes.includes(source) && S.listen === source) S.listen = null;
  if (!S.graph.probes.length) delete S.graph.probes;
  setStatus(S.graph.probes && S.graph.probes.includes(source) ? `probing ${source} (scope on the left; 🎧 or L to listen)` : `probe on ${source} removed`, '');
  // Keep the scope column in view.
  const b = bounds(Object.keys(S.graph.nodes));
  const colLeft = S.view.x + (b.x0 - SCOPE_W - 70) * S.view.k;
  if (S.graph.probes && colLeft < 12) S.view.x += 12 - colLeft;
  render();
  inspect();
  if (S.audio && S.audio.playing) renderPreview();
}

function toggleListen(source) {
  if (!(S.graph.probes || []).includes(source)) toggleProbe(source);
  S.listen = S.listen === source ? null : source;
  setStatus(S.listen ? `listening to ${S.listen}` : 'listening to the patch outputs', '');
  render();
  inspect();
  if (S.render && S.audio) restartAudio(); else if (S.audio && S.audio.playing) renderPreview();
}


// ------------------------------------------------------------------ editing commands

function deleteSelection() {
  if (S.selFrame) {
    snapshot();
    S.graph.frames = (S.graph.frames || []).filter((f) => f.id !== S.selFrame);
    S.selFrame = null;
    return changed({ recompile: false });
  }
  if (!S.sel.size && S.selEdge < 0) return;
  snapshot();
  if (S.selEdge >= 0) S.graph.edges.splice(S.selEdge, 1);
  for (const id of S.sel) {
    delete S.graph.nodes[id];
    S.graph.edges = S.graph.edges.filter(([a, b]) => splitEnd(a)[0] !== id && splitEnd(b)[0] !== id);
  }
  if (S.graph.probes) S.graph.probes = S.graph.probes.filter((s) => S.graph.nodes[splitEnd(s)[0]]);
  S.sel.clear();
  S.selEdge = -1;
  changed();
}

function duplicateSelection() {
  if (!S.sel.size) return;
  snapshot();
  const map = {};
  for (const id of S.sel) {
    const n = JSON.parse(JSON.stringify(S.graph.nodes[id]));
    n.pos = [n.pos[0] + 2 * GRID, n.pos[1] + 2 * GRID];
    const nid = uniqueId(id);
    map[id] = nid;
    S.graph.nodes[nid] = n;
  }
  for (const [a, b] of [...S.graph.edges]) {
    const [na, pa] = splitEnd(a), [nb, pb] = splitEnd(b);
    if (map[na] && map[nb]) S.graph.edges.push([`${map[na]}.${pa}`, `${map[nb]}.${pb}`]);
  }
  S.sel = new Set(Object.values(map));
  changed();
}

// Alignment (multi-selection): left edges, top edges, even spacing.
function align(mode) {
  const ids = [...S.sel];
  if (ids.length < 2) return;
  snapshot();
  const ns = ids.map((id) => S.graph.nodes[id]);
  const b = bounds(ids);
  if (mode === 'left') ns.forEach((n) => (n.pos[0] = b.x0));
  else if (mode === 'top') ns.forEach((n) => (n.pos[1] = b.y0));
  else if (mode === 'hdist' || mode === 'vdist') {
    const ax = mode === 'hdist' ? 0 : 1;
    const size = (n) => (ax ? nodeH(n) : nodeWidth(n));
    ns.sort((p, q) => p.pos[ax] - q.pos[ax]);
    const total = ns.reduce((s, n) => s + size(n), 0);
    const span = (ax ? b.y1 - b.y0 : b.x1 - b.x0);
    const gap = Math.max(GRID * 2, (span - total) / (ns.length - 1));
    let at = ns[0].pos[ax];
    for (const n of ns) { n.pos[ax] = snap(at); at += size(n) + gap; }
  }
  changed({ recompile: false });
}

function frameSelection() {
  const b = bounds([...S.sel]);
  if (!b) return setStatus('select nodes to frame (drag a box around them)', 'err');
  const title = prompt('Frame title:', 'Group');
  if (title === null) return;
  snapshot();
  const frames = (S.graph.frames = S.graph.frames || []);
  const pad = 2 * GRID;
  frames.push({ id: `f${Date.now().toString(36)}`, title, color: FRAME_COLORS[frames.length % FRAME_COLORS.length],
    x: snap(b.x0 - pad), y: snap(b.y0 - pad - 20), w: snap(b.x1 - b.x0 + 2 * pad), h: snap(b.y1 - b.y0 + 2 * pad + 20) });
  changed({ recompile: false });
}

function nudge(dx, dy) {
  if (!S.sel.size) return;
  snapshot();
  for (const id of S.sel) {
    const p = S.graph.nodes[id].pos;
    S.graph.nodes[id].pos = [p[0] + dx, p[1] + dy];
  }
  changed({ recompile: false });
}

// ------------------------------------------------------------------ group / ungroup / codify / expand
// The transformations live in /shared/graph_ops.mjs (tested bit-exact in
// test/graph_ops.mjs); these wrappers add prompts, saving and undo.

const snake = (s) => String(s).trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
const portOf = makePortOf((t) => S.lib.get(t));

function apply(result, sel, message) {
  snapshot();
  S.graph = result;
  S.sel = new Set(sel);
  S.selEdge = -1;
  setStatus(message, 'ok');
  changed();
}

async function groupSelection() {
  const sel = [...S.sel];
  if (sel.length < 2) return setStatus('select two or more nodes to group (drag a box)', 'err');
  const name = snake(prompt('Name of the new node:', 'my_block') || '');
  if (!name) return;
  const type = `user.${name}`;
  if (S.lib.has(type) && !confirm(`${type} exists. Replace it?`)) return;
  let r;
  try {
    r = groupNodes(S.graph, sel, { name, type, nodeId: uniqueId(name), portOf });
  } catch (e) {
    return setStatus(e.message, 'err');
  }
  const rel = `lib/user/${name}.fdg.json`;
  const saved = await api(`/api/graph?path=${encodeURIComponent(rel)}`, r.sub);
  if (!saved.ok) return log(saved.error || 'saving the new node failed', 'err');
  await loadLibrary();
  const nid = Object.keys(r.graph.nodes).find((k) => r.graph.nodes[k].type === type && !S.graph.nodes[k]);
  apply(r.graph, [nid], `grouped ${sel.length} nodes into ${type} (graphs/${rel}); double-click it to open`);
}

async function ungroupSelection() {
  if (S.sel.size !== 1) return setStatus('select one subgraph or Code node to ungroup / expand', 'err');
  const id = [...S.sel][0];
  const d = defOf(S.graph.nodes[id]);
  if (d && d.kind === 'code') return expandSelection();
  if (!d || d.kind !== 'subgraph') return setStatus('only subgraph nodes (⧉) can be ungrouped', 'err');
  const sub = await api(`/api/graph?path=${encodeURIComponent(d.subgraph.replace(/^graphs\//, ''))}`);
  if (sub.error) return log(sub.error, 'err');
  const r = ungroupNode(S.graph, id, sub);
  apply(r.graph, r.ids, `ungrouped ${id} into ${r.ids.length} nodes`);
}

function codifySelection() {
  const sel = [...S.sel];
  if (!sel.length) return setStatus('select the nodes to codify (drag a box around them)', 'err');
  const rates = (S.info && S.info.nodeRates) || {};
  let r;
  try {
    r = codifyNodes(S.graph, sel, { portOf, rateOf: (id) => rates[id] });
  } catch (e) {
    return setStatus(e.message, 'err');
  }
  if (!r.created.length) return setStatus('nothing to codify: select chains of maths nodes', 'err');
  apply(r.graph, r.created, `codified into ${r.created.length} Code node(s)` +
    (r.skipped.length ? `; kept ${r.skipped.length} stateful node(s)` : ''));
}

function expandSelection() {
  const ids = [...S.sel].filter((id) => defOf(S.graph.nodes[id])?.kind === 'code');
  if (!ids.length) return setStatus('select a Code node to expand', 'err');
  let g = S.graph, all = [];
  try {
    for (const id of ids) {
      const r = expandCode(g, id);
      g = r.graph;
      all = all.concat(r.ids);
    }
  } catch (e) {
    return setStatus(e.message, 'err');
  }
  apply(g, all, `expanded into ${all.length} nodes`);
}

// ------------------------------------------------------------------ code editor

function setCode(id, text) {
  const n = S.graph.nodes[id];
  if (!n) return;
  snapshot();
  n.props = { ...(n.props || {}), code: text };
  dropDanglingEdges(id);
  changed();
}

function dropDanglingEdges(id) {
  const n = S.graph.nodes[id];
  const inNames = new Set(ins(n).map((q) => q.name)), outNames = new Set(outs(n).map((q) => q.name));
  S.graph.edges = S.graph.edges.filter(([a, b]) => {
    const [na, pa] = splitEnd(a), [nb, pb] = splitEnd(b);
    return (na !== id || outNames.has(pa)) && (nb !== id || inNames.has(pb));
  });
}

function openCodeEditor(id) {
  closeCodeEditor();
  const n = S.graph.nodes[id];
  const editor = createCodeEditor({
    title: `Code: ${id}`,
    value: propOf(n, 'code'),
    onApply: (text) => setCode(id, text),
    onClose: closeCodeEditor,
  });
  editor.el.classList.add('floating');
  $('canvasWrap').appendChild(editor.el);
  S.codeEditor = { id, editor };
  placeCodeEditor();
  editor.focus();
}

function closeCodeEditor() {
  if (!S.codeEditor) return;
  S.codeEditor.editor.el.remove();
  S.codeEditor = null;
  svg.focus();
}

function placeCodeEditor() {
  const n = S.graph.nodes[S.codeEditor.id];
  if (!n) return closeCodeEditor();
  const r = svg.getBoundingClientRect();
  const x = S.view.x + (n.pos[0] + nodeWidth(n)) * S.view.k + 16, y = S.view.y + n.pos[1] * S.view.k;
  const el = S.codeEditor.editor.el;
  el.style.left = `${Math.max(8, Math.min(x, r.width - 470))}px`;
  el.style.top = `${Math.max(8, Math.min(y, r.height - 320))}px`;
}

// ------------------------------------------------------------------ keyboard

document.addEventListener('keydown', (ev) => {
  const inField = /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName);
  const mod = ev.ctrlKey || ev.metaKey, key = ev.key.toLowerCase();
  if (mod && key === 's') { ev.preventDefault(); save(false); return; }
  if (inField) return;
  const edgeSource = S.selEdge >= 0 && S.graph.edges[S.selEdge] ? S.graph.edges[S.selEdge][0] : null;
  const nodeSource = () => {
    const id = S.sel.size === 1 ? [...S.sel][0] : null;
    const o = id && outs(S.graph.nodes[id])[0];
    return o ? `${id}.${o.name}` : null;
  };
  if (ev.key === 'Delete' || ev.key === 'Backspace') { deleteSelection(); ev.preventDefault(); }
  else if (ev.key === 'Escape') { closeCodeEditor(); S.sel.clear(); S.selEdge = -1; S.selFrame = null; render(); inspect(); }
  else if (mod && key === 'z') { undoRedo(S.undo, S.redo); ev.preventDefault(); }
  else if (mod && key === 'y') { undoRedo(S.redo, S.undo); ev.preventDefault(); }
  else if (mod && key === 'd') { duplicateSelection(); ev.preventDefault(); }
  else if (mod && key === 'a') { S.sel = new Set(Object.keys(S.graph.nodes)); render(); inspect(); ev.preventDefault(); }
  else if (mod && key === 'g') { ev.preventDefault(); ev.shiftKey ? ungroupSelection() : groupSelection(); }
  else if (mod && key === 'e') { ev.preventDefault(); ev.shiftKey ? expandSelection() : codifySelection(); }
  else if (!mod && key === 'p' && (edgeSource || nodeSource())) toggleProbe(edgeSource || nodeSource());
  else if (!mod && key === 'l' && (edgeSource || nodeSource())) toggleListen(edgeSource || nodeSource());
  else if (!mod && key === 'f') frameSelection();
  else if (ev.key.startsWith('Arrow')) {
    const step = ev.shiftKey ? 4 * GRID : GRID;
    const [dx, dy] = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[ev.key];
    nudge(dx, dy);
    ev.preventDefault();
  }
});

function undoRedo(from, to) {
  if (!from.length) return;
  to.push(JSON.stringify(S.graph));
  S.graph = JSON.parse(from.pop());
  for (const id of [...S.sel]) if (!S.graph.nodes[id]) S.sel.delete(id);
  S.selEdge = -1;
  if (S.codeEditor && S.graph.nodes[S.codeEditor.id]) S.codeEditor.editor.setValue(propOf(S.graph.nodes[S.codeEditor.id], 'code'));
  changed();
}

// ------------------------------------------------------------------ public variables

// A Send / Receive node; wire: [from, to] endpoints to connect it with.
function addPubNode(type, name, varType, pos, wire) {
  snapshot();
  const id = uniqueId(type === 'graph.send' ? 'send' : 'recv');
  S.graph.nodes[id] = { type, pos: pos.map(snap), props: { name, ...(varType && varType !== 'float' ? { type: varType } : {}) } };
  if (wire) {
    const [a, b] = wire.map((e) => e.replace('$', id));
    S.graph.edges = S.graph.edges.filter(([, bb]) => bb !== b);
    S.graph.edges.push([a, b]);
  }
  S.sel = new Set([id]);
  S.armed = null;
  changed();
  return id;
}

const pinType = (id, port, dir) => portOf(S.graph.nodes[id], port, dir)?.type || 'float';

// Right-click on empty canvas. With an armed output pin: send it as a new
// public variable; with an armed input pin: feed it from one; otherwise add
// a Receive of any variable, or a new Send.
function openPubMenu(ev) {
  const box = $('ctxMenu'), r = svg.getBoundingClientRect(), at = toWorld(ev);
  const a = S.armed && S.graph.nodes[S.armed.id] ? S.armed : null;
  box.textContent = '';
  const item = (label, hint, fn) => {
    const it = document.createElement('div');
    it.className = 'pitem';
    it.innerHTML = `${esc(label)} <small>${esc(hint || '')}</small>`;
    it.addEventListener('pointerdown', (e) => { e.preventDefault(); box.hidden = true; fn(); });
    box.appendChild(it);
  };
  const title = (t) => { const h = document.createElement('div'); h.className = 'cat'; h.textContent = t; box.appendChild(h); };
  const nameInput = (initial, onEnter) => {
    const inp = document.createElement('input');
    inp.type = 'text';
    inp.value = initial;
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && inp.value.trim()) { box.hidden = true; onEnter(inp.value.trim()); }
      else if (e.key === 'Escape') box.hidden = true;
    });
    box.appendChild(inp);
    setTimeout(() => { inp.focus(); inp.select(); }, 0);
  };
  const sends = sendsOf().map(([, n]) => ({ name: propOf(n, 'name'), type: propOf(n, 'type') }));
  if (a && a.dir === 'out') {
    const t = pinType(a.id, a.port, 'out');
    title(`send ${a.id}.${a.port} as public variable`);
    nameInput(sendNamed(a.port) ? `${a.id} ${a.port}` : a.port, (name) => {
      if (sendNamed(name)) return setStatus(`a Send named "${name}" already exists`, 'err');
      const [px, py] = pinPos(S.graph.nodes[a.id], a.port, 'out');
      addPubNode('graph.send', name, t, [px - PIN_PAD, py + 24], [`${a.id}.${a.port}`, '$.value']);
    });
    const hint = document.createElement('small');
    hint.textContent = 'Enter: create the Send';
    box.appendChild(hint);
  } else if (a && a.dir === 'in') {
    title(`feed ${a.id}.${a.port} from`);
    if (!sends.length) item('(no public variables yet)', '', () => {});
    const [px, py] = pinPos(S.graph.nodes[a.id], a.port, 'in');
    for (const v of sends) item(`◂ ${v.name}`, v.type, () => addPubNode('graph.receive', v.name, v.type, [px - PIN_PAD, py - 50], ['$.value', `${a.id}.${a.port}`]));
  } else {
    if (sends.length) title('receive');
    for (const v of sends) item(`◂ ${v.name}`, v.type, () => addPubNode('graph.receive', v.name, v.type, at));
    title('new public variable');
    nameInput(uniqueName('var', 'graph.send'), (name) => {
      if (sendNamed(name)) return setStatus(`a Send named "${name}" already exists`, 'err');
      addPubNode('graph.send', name, 'float', at);
    });
    item('Add node…', '', () => openQuickAdd(ev));
  }
  box.style.left = `${Math.min(ev.clientX - r.left, r.width - 240)}px`;
  box.style.top = `${Math.min(ev.clientY - r.top, r.height - 260)}px`;
  box.hidden = false;
}

// ------------------------------------------------------------------ palette & quick add

function addNode(type, pos) {
  const d = S.lib.get(type);
  if (!d) return;
  snapshot();
  const id = uniqueId(type.split('.').pop());
  const n = { type, pos: pos.map(snap) };
  if (d.kind === 'receive') {
    // A Receive of the newest public variable (rename it in the inspector).
    const last = sendsOf().pop();
    n.props = { name: last ? propOf(last[1], 'name') : d.props.name.default };
    if (last && propOf(last[1], 'type') !== 'float') n.props.type = propOf(last[1], 'type');
  } else if (d.kind === 'io' || d.kind === 'inlet' || d.kind === 'outlet' || d.kind === 'send' || d.role) {
    n.props = {};
    if (d.props.name) n.props.name = uniqueName(d.props.name.default, d.role || type);
    if (d.props.channel) n.props.channel = nextChannel(type);
  } else if (d.kind === 'code') {
    n.props = { code: d.props.code.default };
  }
  S.graph.nodes[id] = n;
  S.sel = new Set([id]);
  S.selEdge = -1;
  changed();
  if (d.kind === 'code') openCodeEditor(id);
}

// Param / trigger names must be unique across all their widget kinds.
function uniqueName(base, role) {
  const used = new Set(Object.values(S.graph.nodes).filter((n) => (defOf(n)?.role || n.type) === role).map((n) => n.props?.name));
  let name = base, k = 1;
  while (used.has(name)) name = `${base} ${++k}`;
  return name;
}

function nextChannel(type) {
  const used = new Set(Object.values(S.graph.nodes).filter((n) => n.type === type).map((n) => n.props?.channel ?? 0));
  let c = 0;
  while (used.has(c)) ++c;
  return c;
}

function matches(d, q) {
  q = q.toLowerCase();
  return !q || d.label.toLowerCase().includes(q) || d.type.includes(q) || (d.category || '').toLowerCase().includes(q);
}

function renderPalette() {
  const q = $('paletteSearch').value;
  const list = $('paletteList');
  list.textContent = '';
  const cats = {};
  for (const d of S.lib.values()) if (matches(d, q)) (cats[d.category] = cats[d.category] || []).push(d);
  // This graph's public variables: click selects the Send, drag gives a Receive.
  const vars = (S.graph ? sendsOf() : []).filter(([, n]) => !q || String(propOf(n, 'name')).toLowerCase().includes(q.toLowerCase()));
  if (vars.length) {
    const h = document.createElement('div');
    h.className = 'cat';
    h.textContent = 'Public variables';
    list.appendChild(h);
    for (const [id, n] of vars) {
      const name = propOf(n, 'name'), type = propOf(n, 'type') || 'float';
      const it = document.createElement('div');
      it.className = 'pitem pubitem';
      it.draggable = true;
      it.title = `Send "${name}" (${id}). Drag onto the canvas: a Receive. Click: select the Send.`;
      it.innerHTML = `<span class="pubdot t-${type}"></span>${esc(name)} <small>${esc(type)}${propOf(n, 'public') ? ' · public' : ''}</small>`;
      it.addEventListener('dragstart', (ev) => ev.dataTransfer.setData('text/fd-receive', JSON.stringify({ name, type })));
      it.addEventListener('click', () => { S.sel = new Set([id]); render(); inspect(); });
      list.appendChild(it);
    }
  }
  const order = (c) => (c === 'Controls' ? '0' : c === 'IO' ? '1' : '2' + c);
  for (const cat of Object.keys(cats).sort((a, b) => order(a).localeCompare(order(b)))) {
    const h = document.createElement('div');
    h.className = 'cat';
    h.textContent = cat;
    list.appendChild(h);
    for (const d of cats[cat]) {
      const it = document.createElement('div');
      it.className = 'pitem';
      it.draggable = true;
      it.title = `${d.type}\n${d.doc || ''}${d.license ? `\nLicence: ${d.license}` : ''}`;
      it.innerHTML = `${esc(d.label)} <small>${d.kind === 'subgraph' ? '⧉' : ''}${d.license ? ' GPL' : ''}</small>`;
      it.addEventListener('dragstart', (ev) => ev.dataTransfer.setData('text/fd-node', d.type));
      it.addEventListener('click', () => {
        const r = svg.getBoundingClientRect();
        addNode(d.type, [(r.width / 2 - S.view.x) / S.view.k, (r.height / 3 - S.view.y) / S.view.k]);
      });
      list.appendChild(it);
    }
  }
}

svg.addEventListener('dragover', (ev) => ev.preventDefault());
svg.addEventListener('drop', (ev) => {
  ev.preventDefault();
  const type = ev.dataTransfer.getData('text/fd-node');
  const recv = ev.dataTransfer.getData('text/fd-receive');
  if (type) addNode(type, toWorld(ev));
  else if (recv) { const v = JSON.parse(recv); addPubNode('graph.receive', v.name, v.type, toWorld(ev)); }
});

let quickPos = [0, 0], quickHi = 0;
function openQuickAdd(ev) {
  quickPos = toWorld(ev);
  const box = $('quickAdd');
  const r = svg.getBoundingClientRect();
  box.style.left = `${Math.min(ev.clientX - r.left, r.width - 250)}px`;
  box.style.top = `${Math.min(ev.clientY - r.top, r.height - 300)}px`;
  box.hidden = false;
  $('quickSearch').value = '';
  quickHi = 0;
  renderQuick();
  $('quickSearch').focus();
}

function quickItems() {
  const q = $('quickSearch').value;
  return [...S.lib.values()].filter((d) => matches(d, q)).slice(0, 40);
}

function renderQuick() {
  const list = $('quickList');
  list.textContent = '';
  quickItems().forEach((d, i) => {
    const it = document.createElement('div');
    it.className = 'pitem' + (i === quickHi ? ' hi' : '');
    it.innerHTML = `${esc(d.label)} <small>${esc(d.category)}</small>`;
    it.addEventListener('pointerdown', (ev) => {
      ev.preventDefault();
      $('quickAdd').hidden = true;
  $('ctxMenu').hidden = true;
      addNode(d.type, quickPos);
    });
    list.appendChild(it);
  });
}

$('quickSearch').addEventListener('input', () => { quickHi = 0; renderQuick(); });
$('quickSearch').addEventListener('keydown', (ev) => {
  const items = quickItems();
  if (ev.key === 'ArrowDown') { quickHi = Math.min(items.length - 1, quickHi + 1); renderQuick(); ev.preventDefault(); }
  else if (ev.key === 'ArrowUp') { quickHi = Math.max(0, quickHi - 1); renderQuick(); ev.preventDefault(); }
  else if (ev.key === 'Enter' && items[quickHi]) { $('quickAdd').hidden = true; addNode(items[quickHi].type, quickPos); }
  else if (ev.key === 'Escape') $('quickAdd').hidden = true;
});
$('paletteSearch').addEventListener('input', renderPalette);

// ------------------------------------------------------------------ inspector

function field(type, value, opts, onChange) {
  let e;
  if (type === 'enum') {
    e = document.createElement('select');
    for (const o of opts.options) {
      const op = document.createElement('option');
      op.value = op.textContent = o;
      if (String(o) === String(value)) op.selected = true;
      e.appendChild(op);
    }
    e.addEventListener('change', () => onChange(e.value));
  } else if (type === 'bool' || type === 'trig') {
    e = document.createElement('input');
    e.type = 'checkbox';
    e.checked = value === true || value === 1;
    e.addEventListener('change', () => onChange(e.checked));
  } else if (type === 'string') {
    e = document.createElement('input');
    e.type = 'text';
    e.value = value ?? '';
    e.addEventListener('change', () => onChange(e.value));
  } else {
    e = document.createElement('input');
    e.type = 'number';
    e.step = 'any';
    e.value = value ?? '';
    if (opts.min !== undefined) e.title = `range ${opts.min} .. ${opts.max}`;
    e.addEventListener('change', () => {
      const v = Number(e.value);
      if (Number.isFinite(v)) onChange(type === 'int' ? Math.trunc(v) : v);
    });
  }
  return e;
}

function row(table, label, content) {
  const tr = document.createElement('tr');
  const a = document.createElement('td');
  a.textContent = label;
  const b = document.createElement('td');
  if (typeof content === 'string') b.innerHTML = content;
  else b.appendChild(content);
  tr.append(a, b);
  table.appendChild(tr);
}

function sect(parent, text) {
  const s = document.createElement('div');
  s.className = 'sect';
  s.textContent = text;
  parent.appendChild(s);
}

function button(parent, text, title, fn) {
  const b = document.createElement('button');
  b.textContent = text;
  b.title = title;
  b.addEventListener('click', fn);
  parent.appendChild(b);
  return b;
}

function inspect() {
  const box = $('inspector');
  box.textContent = '';
  if (S.sel.size === 1) return inspectNode(box, [...S.sel][0]);
  if (S.selEdge >= 0 && S.graph.edges[S.selEdge]) return inspectEdge(box, S.graph.edges[S.selEdge]);
  if (S.sel.size > 1) {
    box.insertAdjacentHTML('beforeend', `<h3>${S.sel.size} nodes</h3><div class="doc">Align them with the bar above the selection, F puts a frame around them, Ctrl+G makes them a node, Ctrl+E turns their maths into code.</div>`);
    return;
  }
  inspectGraph(box);
}

function inspectEdge(box, [a, b]) {
  const probed = (S.graph.probes || []).includes(a);
  box.insertAdjacentHTML('beforeend', `<h3>Connection</h3><div class="conn">${esc(a)} → ${esc(b)}</div>` +
    `<div class="doc">The signal of a wire can be watched in a scope left of the patch and listened to on its own.</div>`);
  const bar = document.createElement('div');
  bar.className = 'btnRow';
  box.appendChild(bar);
  button(bar, probed ? 'Hide signal' : 'Show signal', 'P, or Alt+click the wire', () => toggleProbe(a)).classList.toggle('on', probed);
  button(bar, S.listen === a ? '🎧 Listening' : '🎧 Listen', 'L: play this wire instead of the outputs', () => toggleListen(a)).classList.toggle('on', S.listen === a);
  button(bar, 'Delete', 'Del', deleteSelection);
}

function inspectNode(box, id) {
  const n = S.graph.nodes[id];
  const d = defOf(n);
  const h = document.createElement('h3');
  h.textContent = titleOf(n);
  box.appendChild(h);
  box.insertAdjacentHTML('beforeend', `<div class="type">${esc(n.type)} · ${esc(d ? d.kind : 'unknown')}` +
    `${rateOf(id) ? ` · <span class="rate ${rateOf(id)}">${rateOf(id)}</span>` : ''}${d && d.license ? ` · <b>${esc(d.license)}</b>` : ''}</div>`);
  if (d && d.doc) box.insertAdjacentHTML('beforeend', `<div class="doc">${esc(d.doc)}</div>`);
  if (n.doc) box.insertAdjacentHTML('beforeend', `<div class="doc">${esc(n.doc)}</div>`);
  const t = document.createElement('table');
  box.appendChild(t);
  row(t, 'id', field('string', id, {}, (v) => renameNode(id, v)));
  if (!d) return;
  if (d.kind === 'code') {
    sect(box, 'Code');
    const ed = createCodeEditor({ title: 'double-click the node for a floating editor', value: propOf(n, 'code'), onApply: (text) => setCode(id, text) });
    box.appendChild(ed.el);
    box.insertAdjacentHTML('beforeend', `<div class="doc">Functions: ${Object.entries(FUNCS).map(([f, x]) => `<span class="fnName" title="${esc(x.doc)}">${f}</span>`).join(' ')} · constants sr, pi · <code>in x = 0.5</code> declares a default · Tab indents, Ctrl+/ comments, Ctrl+Enter applies.</div>`);
  }
  const props = Object.entries(d.props || {}).filter(([, p]) => p.type !== 'code');
  if (props.length) {
    sect(box, 'Properties');
    const pt = document.createElement('table');
    box.appendChild(pt);
    for (const [k, p] of props) {
      const cur = n.props && n.props[k] !== undefined ? n.props[k] : p.default;
      row(pt, k, field(p.type, cur, p, (v) => {
        snapshot();
        n.props = n.props || {};
        n.props[k] = v;
        if (k === 'default' && d.role === 'param') S.values[propOf(n, 'name')] = Number(v);
        dropDanglingEdges(id);
        changed();
      }));
    }
  }
  if (d.role === 'uiin' || d.page) {
    // The screen preview replays the recorded turns / presses.
    const bar = document.createElement('div');
    bar.className = 'btnRow';
    bar.insertAdjacentHTML('beforeend', `<small>screen preview: ${S.uiEvents.length} recorded turns / presses</small>`);
    button(bar, 'Reset', 'Forget every turn / press: the screen starts from its initial state', () => {
      S.uiEvents = [];
      render();
      inspect();
      renderPreview();
    });
    box.appendChild(bar);
  }
  if (d.role === 'cv') {
    // Test-signal rate from the preview tempo.
    const bpm = previewBpm();
    const bar = document.createElement('div');
    bar.className = 'btnRow';
    bar.insertAdjacentHTML('beforeend', '<small>rate at ' + bpm + ' BPM:</small>');
    for (const [label, perBeat] of [['1 bar', 0.25], ['1/4', 1], ['1/8', 2], ['1/16', 4]]) {
      button(bar, label, `sim_rate = ${label} at the preview tempo`, () => {
        snapshot();
        n.props = { ...(n.props || {}), sim_rate: +((bpm / 60) * perBeat).toFixed(4) };
        changed();
      });
    }
    box.appendChild(bar);
  }
  const inputs = ins(n);
  if (inputs.length) {
    sect(box, 'Inputs');
    const it = document.createElement('table');
    box.appendChild(it);
    for (const p of inputs) {
      const e = S.graph.edges.find(([, b]) => b === `${id}.${p.name}`);
      if (e) row(it, p.name, `<span class="conn">← ${esc(e[0])}</span>`);
      else {
        const cur = n.values && n.values[p.name] !== undefined ? n.values[p.name] : p.default;
        row(it, p.name, field(p.type || 'float', cur, p, (v) => {
          snapshot();
          n.values = n.values || {};
          n.values[p.name] = v;
          changed();
        }));
      }
    }
  }
  const outputs = outs(n);
  if (outputs.length) {
    sect(box, 'Outputs');
    const ot = document.createElement('table');
    box.appendChild(ot);
    for (const o of outputs) {
      const src = `${id}.${o.name}`;
      const probed = (S.graph.probes || []).includes(src);
      const cell = document.createElement('span');
      cell.className = 'btnRow';
      cell.insertAdjacentHTML('beforeend', `<small>${o.type || 'float'}</small> `);
      button(cell, probed ? 'scope ✓' : 'scope', 'show this output in a scope (P)', () => toggleProbe(src)).classList.toggle('on', probed);
      button(cell, '🎧', 'listen to this output (L)', () => toggleListen(src)).classList.toggle('on', S.listen === src);
      row(ot, o.name, cell);
    }
  }
  if (d.kind === 'subgraph') {
    const bar = document.createElement('div');
    bar.className = 'btnRow';
    box.appendChild(bar);
    button(bar, 'Open subgraph', 'double-click the node', () => openGraph(d.subgraph.replace(/^graphs\//, ''), true));
    button(bar, 'Ungroup', 'Replace this node by its contents (Ctrl+Shift+G)', ungroupSelection);
  }
}

function renameNode(id, nid) {
  nid = String(nid).trim();
  if (!nid || nid === id) return;
  if (!/^[A-Za-z0-9_-]+$/.test(nid) || nid.includes('__')) return setStatus('ids: letters, digits, - and single _', 'err');
  if (S.graph.nodes[nid]) return setStatus(`id ${nid} is taken`, 'err');
  snapshot();
  S.graph.nodes[nid] = S.graph.nodes[id];
  delete S.graph.nodes[id];
  const ren = (s) => { const [na, pa] = splitEnd(s); return `${na === id ? nid : na}.${pa}`; };
  S.graph.edges = S.graph.edges.map(([a, b]) => [ren(a), ren(b)]);
  if (S.graph.probes) S.graph.probes = S.graph.probes.map(ren);
  if (S.listen) S.listen = ren(S.listen);
  S.sel = new Set([nid]);
  changed();
}

function inspectGraph(box) {
  const g = S.graph;
  box.insertAdjacentHTML('beforeend', `<h3>${esc(g.label || g.name)}</h3><div class="type">${esc(S.path || 'unsaved')}</div>`);
  const t = document.createElement('table');
  box.appendChild(t);
  const set = (k) => (v) => { snapshot(); g[k] = v; changed(); };
  row(t, 'name', field('string', g.name, {}, set('name')));
  row(t, 'label', field('string', g.label, {}, set('label')));
  const doc = document.createElement('textarea');
  doc.rows = 3;
  doc.value = g.doc || '';
  doc.addEventListener('change', () => set('doc')(doc.value));
  row(t, 'doc', doc);
  if (g.export) {
    sect(box, 'Exported as node');
    box.insertAdjacentHTML('beforeend', `<div class="type">${esc(g.export.type)}</div><div class="doc">Saved changes apply to every graph using this node.</div>`);
  }
  if (S.info) {
    sect(box, 'Compiled');
    const s = S.info.stats;
    box.insertAdjacentHTML('beforeend', `<div class="stats">${s.liveNodes} live nodes (${s.flatNodes} after flattening)\n` +
      `init ${s.initItems} · control ${s.controlItems} · audio ${s.audioItems} · block ${s.blockItems}\n` +
      `${s.sampleLoops} fused sample loop(s)\n` +
      `${S.info.params.length} params · ${S.info.triggers.length} triggers · ${S.info.audioIn} in / ${S.info.audioOut} out</div>`);
    const lic = Object.entries(S.info.licenses || {});
    box.insertAdjacentHTML('beforeend', lic.length
      ? lic.map(([k, v]) => `<div class="doc" style="color:var(--audio)">Licence: builds of this patch are <b>${esc(k)}</b> (uses ${v.map(esc).join(', ')}). See gpl/README.md.</div>`).join('')
      : '<div class="doc">Licence: no GPL nodes used.</div>');
  }
  if (S.error) box.insertAdjacentHTML('beforeend', `<div class="doc" style="color:var(--err)">${esc(S.error)}</div>`);
  box.insertAdjacentHTML('beforeend', `<div class="sect">Keys</div><div class="doc keys">
    drag: box select · right-drag: pan · Alt: no snapping<br>
    Alt+click a wire / P: scope · L: listen · F: frame<br>
    Ctrl+G group · Ctrl+E codify · Ctrl+Shift+E expand<br>
    Ctrl+D duplicate · arrows nudge · Ctrl+Z / Ctrl+Y</div>`);
}

// ------------------------------------------------------------------ compile

let compileTimer = 0;
function scheduleCompile() {
  clearTimeout(compileTimer);
  compileTimer = setTimeout(doCompile, 250);
}

async function doCompile() {
  const g = S.graph;
  const r = await api('/api/compile', { graph: g });
  if (g !== S.graph) return;
  if (r.ok) {
    S.info = r.info;
    S.error = null;
    $('tab-cpp').textContent = r.source;
    $('tab-h').textContent = r.header;
    const st = r.info.stats;
    setStatus(`compiled: ${st.liveNodes} nodes, ${st.audioItems} audio-rate items in ${st.sampleLoops} loop(s)`, 'ok');
    syncPreviewControls();
    if (($('autoRender').checked && S.audio && S.audio.playing) || r.info.pages?.length) renderPreview();
  } else {
    S.info = null;
    S.error = r.error;
    setStatus(r.error, 'err');
  }
  render();
  if (!S.sel.size && S.selEdge < 0) inspect();
}

// ------------------------------------------------------------------ preview

function syncPreviewControls() {
  const info = S.info;
  const steps = $('steps'), sliders = $('sliders');
  steps.textContent = '';
  sliders.textContent = '';
  if (!info) return;
  info.triggers.forEach((t, ti) => {
    const pat = S.pattern[t.name] || (S.pattern[t.name] = defaultPattern(ti));
    const r = document.createElement('div');
    r.className = 'trow';
    r.innerHTML = `<span class="tname" title="${esc(t.name)}">${esc(t.name)}</span>`;
    pat.forEach((v, i) => {
      const b = document.createElement('button');
      b.className = 'step' + (v === 1 ? ' on' : v === 2 ? ' acc' : '');
      b.title = 'click: on/off · shift-click: accent';
      b.addEventListener('click', (ev) => {
        pat[i] = ev.shiftKey ? (pat[i] === 2 ? 0 : 2) : pat[i] ? 0 : 1;
        syncPreviewControls();
        liveRender();
      });
      r.appendChild(b);
    });
    steps.appendChild(r);
  });
  info.params.forEach((p) => {
    if (S.values[p.name] === undefined) S.values[p.name] = p.default;
    const r = document.createElement('div');
    r.className = 'srow';
    const s = document.createElement('input');
    s.type = 'range';
    s.min = p.min;
    s.max = p.max;
    s.step = (p.max - p.min) / 1000;
    s.value = S.values[p.name];
    const val = document.createElement('span');
    val.textContent = fmtVal(S.values[p.name]);
    s.addEventListener('input', () => {
      S.values[p.name] = Number(s.value);
      val.textContent = fmtVal(S.values[p.name]);
      renderNodes();
      liveRender();
    });
    const lab = document.createElement('span');
    lab.textContent = p.name;
    lab.title = p.name;
    r.append(lab, s, val);
    sliders.appendChild(r);
  });
}

function defaultPattern(ti) {
  const p = new Array(STEPS).fill(0);
  if (ti === 0) [0, 6, 10].forEach((i) => (p[i] = 1));
  else if (ti === 1) [4, 12].forEach((i) => (p[i] = 1));
  else for (let i = 2; i < STEPS; i += 4) p[i] = 1;
  return p;
}

// Every parameter at its preview value, at t = 0.
function paramScoreLines() {
  return S.info.params.map((p, i) => `0 param ${i} ${S.values[p.name] ?? p.default}`);
}

function buildScore() {
  const bpm = previewBpm();
  const stepSec = 60 / bpm / 4;
  const bars = PREVIEW_BARS;
  const L = [`length ${previewSeconds().toFixed(6)}`, 'block 16', 'input sine 110', ...paramScoreLines(), ...uiScoreLines()];
  S.info.triggers.forEach((t, ti) => {
    const pat = S.pattern[t.name] || [];
    for (let b = 0; b < bars; ++b) {
      pat.forEach((v, i) => {
        if (v) L.push(`${((b * STEPS + i) * stepSec).toFixed(6)} trig ${ti} ${v === 2 ? 1.0 : 0.7}`);
      });
    }
  });
  // io.note: a simple default arpeggio, one note per beat, gate for 3 of its 4 steps.
  if (S.info.note) {
    const notes = [48, 52, 55, 60];
    for (let b = 0; b < bars; ++b) {
      notes.forEach((nn, k) => {
        const t0 = (b * STEPS + k * (STEPS / 4)) * stepSec;
        L.push(`${t0.toFixed(6)} noteon ${nn} ${k === 0 ? 1.0 : 0.8}`, `${(t0 + 3 * stepSec).toFixed(6)} noteoff`);
      });
    }
  }
  return L.join('\n') + '\n';
}

let liveTimer = 0;
function liveRender() {
  if (!$('autoRender').checked || !S.audio || !S.audio.playing) return;
  clearTimeout(liveTimer);
  liveTimer = setTimeout(renderPreview, 60);
}

let rendering = false, renderAgain = false;
async function renderPreview() {
  if (!S.info) return;
  if (rendering) { renderAgain = true; return; }
  rendering = true;
  $('previewStatus').textContent = 'rendering…';
  try {
    const r = await api('/api/preview', { graph: S.graph, score: buildScore(), probes: probeList() });
    if (!r.ok) {
      $('previewStatus').textContent = 'failed';
      log(`${r.error}\n${r.log || ''}`, 'err');
      return;
    }
    $('previewStatus').textContent = `build ${r.buildMs} ms · render ${r.renderMs} ms`;
    S.render = { ...decodeWav(r.wav), probes: r.info.probes || [], outChannels: r.info.outChannels ?? r.info.audioOut };
    S.screens = r.screens || null;
    frameCache.clear();
    S.info.pages = r.info.pages;
    S.info.uiInputs = r.info.uiInputs;
    if (S.screens) render();
    S.probeData = {};
    for (const p of S.render.probes) S.probeData[p.source] = summarize(S.render.data, S.render.channels, p.channel);
    restartAudio();
    renderScopes();
  } finally {
    rendering = false;
    if (renderAgain) { renderAgain = false; renderPreview(); }
  }
}

// render_main.cpp writes 32-bit float WAV, graph level in volts: 5 V = 0 dBFS.
function decodeWav(b64) {
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const dv = new DataView(bytes.buffer);
  const channels = dv.getUint16(22, true), sr = dv.getUint32(24, true), len = dv.getUint32(40, true) / 4;
  return { data: new Float32Array(bytes.buffer, 44, len), channels, sr };
}

// Patch outputs (or the listened wire) as a stereo buffer. Listening adds a
// gentle limiter: a wire inside a patch can be far louder than an output.
function toAudioBuffer(dec, info) {
  const frames = dec.data.length / dec.channels;
  const buf = S.audio.ctx.createBuffer(2, frames, dec.sr);
  const probe = S.listen && (info.probes || []).find((p) => p.source === S.listen);
  const outCh = Math.max(1, info.outChannels ?? info.audioOut ?? 1);
  for (let c = 0; c < 2; ++c) {
    const ch = buf.getChannelData(c);
    const src = probe ? probe.channel : Math.min(c, outCh - 1);
    for (let i = 0; i < frames; ++i) {
      const v = dec.data[i * dec.channels + src] * 0.2;
      ch[i] = probe ? Math.tanh(v) : v;
    }
  }
  return buf;
}

function ensureAudio() {
  if (!S.audio) S.audio = { ctx: new AudioContext(), src: null, playing: false };
  S.audio.ctx.resume();
}

function restartAudio() {
  const A = S.audio;
  if (!A || !A.playing || !S.render) return;
  const buf = toAudioBuffer(S.render, S.render);
  drawScope(buf);
  let offset = 0;
  if (A.src) {
    offset = A.dur ? (A.ctx.currentTime - A.t0) % A.dur : 0;
    A.src.stop();
  }
  const src = A.ctx.createBufferSource();
  src.buffer = buf;
  src.loop = true;
  src.connect(A.ctx.destination);
  src.start(0, offset % buf.duration);
  A.src = src;
  A.dur = buf.duration;
  A.t0 = A.ctx.currentTime - (offset % buf.duration);
}

// The playheads in the probe scopes follow the looping preview.
function animatePlayheads() {
  const A = S.audio;
  if (A && A.playing && A.dur) {
    const u = ((A.ctx.currentTime - A.t0) % A.dur) / A.dur;
    for (const ph of $('world').querySelectorAll('[data-playhead]')) {
      const x = Number(ph.dataset.x0 || 0) + u * Number(ph.dataset.w || SCOPE_W);
      ph.setAttribute('x1', x);
      ph.setAttribute('x2', x);
    }
    paintScreens(u);
    // CV Ins: the voltage the patch reads right now.
    for (const t of $('world').querySelectorAll('[data-cv-live]')) {
      const id = t.dataset.cvLive, sig = cvCache.get(id), n = S.graph.nodes[id];
      if (!sig || !n) continue;
      const text = fmtCv(propOf(n, 'mode'), sig.samples[Math.min(sig.samples.length - 1, Math.floor(u * sig.samples.length))]);
      if (t.textContent !== text) t.textContent = text;
    }
  }
  requestAnimationFrame(animatePlayheads);
}
requestAnimationFrame(animatePlayheads);

function drawScope(buf) {
  const c = $('scope');
  const w = (c.width = c.clientWidth * devicePixelRatio), h = (c.height = c.clientHeight * devicePixelRatio);
  const x = c.getContext('2d');
  x.clearRect(0, 0, w, h);
  const colors = ['#ff9b3d', '#6cb6ff'];
  for (let ch = 0; ch < buf.numberOfChannels; ++ch) {
    const d = buf.getChannelData(ch);
    x.strokeStyle = colors[ch];
    x.globalAlpha = 0.8;
    x.beginPath();
    const per = Math.max(1, Math.floor(d.length / w));
    for (let px = 0; px < w; ++px) {
      let mn = 1, mx = -1;
      for (let i = px * per; i < (px + 1) * per && i < d.length; ++i) { mn = Math.min(mn, d[i]); mx = Math.max(mx, d[i]); }
      x.moveTo(px + 0.5, h / 2 - mx * h / 2);
      x.lineTo(px + 0.5, h / 2 - mn * h / 2);
    }
    x.stroke();
  }
}

$('btnPlay').addEventListener('click', () => {
  ensureAudio();
  const A = S.audio;
  if (A.playing) {
    A.playing = false;
    if (A.src) A.src.stop();
    A.src = null;
    $('btnPlay').textContent = 'Play';
    $('btnPlay').classList.remove('on');
  } else {
    A.playing = true;
    $('btnPlay').textContent = 'Stop';
    $('btnPlay').classList.add('on');
    renderPreview();
  }
  renderScopes();
});
$('bpm').addEventListener('change', () => { render(); liveRender(); });

// ------------------------------------------------------------------ files

async function refreshGraphList() {
  const r = await api('/api/graphs');
  const sel = $('graphList');
  sel.textContent = '';
  const ph = document.createElement('option');
  ph.textContent = S.path ? S.path : '(unsaved)';
  ph.value = '';
  sel.appendChild(ph);
  for (const p of r.graphs) {
    const o = document.createElement('option');
    o.value = o.textContent = p;
    sel.appendChild(o);
  }
}

function confirmDiscard() {
  return !S.dirty || confirm('Discard unsaved changes?');
}

async function openGraph(rel, push) {
  if (!push && !confirmDiscard()) return;
  if (push) S.stack.push({ path: S.path, graph: S.graph, view: { ...S.view }, dirty: S.dirty });
  const g = await api(`/api/graph?path=${encodeURIComponent(rel)}`);
  if (g.error) return log(g.error, 'err');
  loadGraph(g, rel);
}

function resetGraphState() {
  closeCodeEditor();
  S.sel.clear();
  S.selEdge = -1;
  S.selFrame = null;
  S.hover = null;
  S.listen = null;
  S.render = null;
  S.probeData = {};
  S.screens = null;
  S.uiEvents = [];
}

function loadGraph(g, rel) {
  g.nodes = g.nodes || {};
  g.edges = g.edges || [];
  S.graph = g;
  S.path = rel;
  resetGraphState();
  S.undo = [];
  S.redo = [];
  S.dirty = false;
  S.info = null;
  arrange(true);
  fitView();
  $('btnUp').hidden = !S.stack.length;
  updateCrumbs();
  refreshGraphList();
  changed();
}

function updateCrumbs() {
  $('crumbs').textContent = S.stack.map((s) => (s.path || 'unsaved').split('/').pop())
    .concat([(S.path || 'unsaved').split('/').pop()]).join(' › ');
}

async function save(as) {
  let rel = S.path;
  if (as || !rel) {
    rel = prompt('Save as (below graphs/):', rel || `examples/${S.graph.name || 'patch'}.fdg.json`);
    if (!rel) return;
    if (!rel.endsWith('.fdg.json')) rel += '.fdg.json';
  }
  const r = await api(`/api/graph?path=${encodeURIComponent(rel)}`, S.graph);
  if (!r.ok) return log(r.error || 'save failed', 'err');
  S.path = rel;
  S.dirty = false;
  setStatus(`saved graphs/${rel}`, 'ok');
  if (S.graph.export) await loadLibrary();  // subgraph ports may have changed
  refreshGraphList();
}

$('graphList').addEventListener('change', (ev) => {
  if (ev.target.value) {
    S.stack = [];
    openGraph(ev.target.value, false);
  }
});
$('btnSave').addEventListener('click', () => save(false));
$('btnSaveAs').addEventListener('click', () => save(true));
$('btnNew').addEventListener('click', () => {
  if (!confirmDiscard()) return;
  S.stack = [];
  loadGraph({
    format: 'fd-graph/1', name: 'untitled', label: 'Untitled', doc: '',
    nodes: {
      trig: { type: 'io.button', props: { name: 'Hit' }, pos: [40, 40] },
      out: { type: 'io.audio_out', props: { channel: 0 }, pos: [40, 300] },
    },
    edges: [],
  }, null);
});
$('btnUp').addEventListener('click', async () => {
  if (!confirmDiscard()) return;
  const prev = S.stack.pop();
  await loadLibrary();
  S.graph = prev.graph;
  S.path = prev.path;
  S.view = prev.view;
  S.dirty = prev.dirty;
  resetGraphState();
  $('btnUp').hidden = !S.stack.length;
  updateCrumbs();
  refreshGraphList();
  changed();
});
$('btnLayout').addEventListener('click', () => { snapshot(); arrange(false); fitView(); changed({ recompile: false }); });
$('btnGroup').addEventListener('click', groupSelection);
$('btnUngroup').addEventListener('click', ungroupSelection);
$('btnCodify').addEventListener('click', codifySelection);
$('btnExpand').addEventListener('click', expandSelection);
for (const b of document.querySelectorAll('#alignBar [data-align]')) {
  b.addEventListener('click', () => (b.dataset.align === 'frame' ? frameSelection() : align(b.dataset.align)));
}

// ------------------------------------------------------------------ targets

// The target picker: the disting NT and every board file (boards/*.board.json).
async function loadTargets() {
  const r = await api('/api/targets');
  const sel = $('targetSel');
  sel.textContent = '';
  for (const t of r.targets) {
    const o = document.createElement('option');
    o.value = t.name;
    o.textContent = t.title;
    o.title = t.doc || '';
    sel.appendChild(o);
  }
  let last = null;
  try { last = localStorage.getItem('fd.target'); } catch { /* storage unavailable */ }
  if (last && r.targets.some((t) => t.name === last)) sel.value = last;
}
$('targetSel').addEventListener('change', (ev) => { try { localStorage.setItem('fd.target', ev.target.value); } catch { /* ignore */ } });

async function target(kind) {
  const sel = $('targetSel');
  const t = sel.value, title = sel.options[sel.selectedIndex]?.textContent || t;
  if (kind === 'flash' && !confirm(`Build and ${t === 'distingnt' ? 'push to' : 'flash'} ${title} now?`)) return;
  log(`${kind} for ${title}…`);
  const r = await api(`/api/${kind}`, { graph: JSON.parse(JSON.stringify(S.graph)), target: t });
  log((r.error ? r.error + '\n' : '') + (r.log || ''), r.ok ? 'ok' : 'err');
  showTab('log');
}
$('btnBuild').addEventListener('click', () => target('build'));
$('btnFlash').addEventListener('click', () => target('flash'));

function showTab(name) {
  for (const b of document.querySelectorAll('#bottom nav button')) b.classList.toggle('on', b.dataset.tab === name);
  for (const t of document.querySelectorAll('.tab')) t.hidden = t.id !== `tab-${name}`;
}
for (const b of document.querySelectorAll('#bottom nav button')) b.addEventListener('click', () => showTab(b.dataset.tab));

// ------------------------------------------------------------------ boot

async function loadLibrary() {
  const r = await api('/api/library');
  S.lib = new Map(r.nodes.map((d) => [d.type, d]));
  if (r.errors.length) log('node library errors:\n' + r.errors.join('\n'), 'err');
  renderPalette();
}

window.addEventListener('beforeunload', (ev) => {
  if (S.dirty) { ev.preventDefault(); ev.returnValue = ''; }
});

(async () => {
  await loadLibrary();
  loadTargets();
  const start = new URLSearchParams(location.search).get('graph') || 'examples/plaits_drums.fdg.json';
  await openGraph(start, false);
})();

// Scripting / debugging handle (also used by tools/ui_shot.mjs).
window.fd = { S, render, inspect, toggleProbe, toggleListen, openCodeEditor, frameSelection, align, renderPreview, setWidgetValue,
  hover: (id) => { S.hover = id; render(); }, select: (ids) => { S.sel = new Set(ids); render(); inspect(); } };
