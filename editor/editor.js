// FirmwareDesigner editor: top-down dataflow graph editing over the fdc API
// (tools/serve.mjs). No dependencies.
//
// Data model = the graph file format (fd-graph/1): nodes {id: {type, props,
// values, pos}}, edges [["a.out", "b.in"]]. Every edit snapshots the graph for
// undo, re-renders the SVG and (debounced) recompiles; the compiler's per-node
// rates colour the nodes and wires.

import { groupNodes, ungroupNode, codifyNodes, expandCode, makePortOf, portsOfNode } from '/shared/graph_ops.mjs';
import { FUNCS } from '/shared/expr_lang.mjs';

const $ = (id) => document.getElementById(id);
const SVGNS = 'http://www.w3.org/2000/svg';

const PIN_GAP = 58, NODE_MIN_W = 100, NODE_H = 50, PIN_R = 5;
const STEPS = 16;

const S = {
  lib: new Map(),
  graph: null,
  path: null,
  stack: [],          // [{path, graph, view}] when inside a subgraph
  view: { x: 40, y: 30, k: 1 },
  sel: new Set(),
  selEdge: -1,
  info: null,
  error: null,
  undo: [],
  redo: [],
  dirty: false,
  pattern: {},        // trigger name -> [0 | 1 | 2] per step (2 = accent)
  values: {},         // param name -> preview value
  audio: null,
};

// ------------------------------------------------------------------ API

async function api(url, body) {
  const r = await fetch(url, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return r.json();
}

function log(text, cls) {
  const el = $('tab-log');
  el.textContent = text;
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
const CODE_LINE_H = 13;

function nodeWidth(n) {
  const d = defOf(n);
  const pins = Math.max(ins(n).length, outs(n).length);
  const label = (titleOf(n).length * 6.6) + 24;
  const code = isCode(n) ? Math.min(1100, Math.max(...codeLines(n).map((l) => l.length)) * 6.6 + 28) : 0;
  return Math.max(NODE_MIN_W, pins * PIN_GAP, label, code, d && d.kind === 'io' ? 120 : 0);
}

function nodeH(n) {
  return isCode(n) ? 44 + codeLines(n).length * CODE_LINE_H : NODE_H;
}

function titleOf(n) {
  const d = defOf(n);
  if (!d) return `? ${n.type}`;
  const p = n.props || {};
  if (n.type === 'io.param' || n.type === 'io.trigger') return `${d.label}: ${p.name ?? d.props.name.default}`;
  if (n.type === 'io.audio_out' || n.type === 'io.audio_in') return `${d.label} ${(p.channel ?? 0) + 1}`;
  if (d.kind === 'inlet' || d.kind === 'outlet') return `${d.label}: ${p.name ?? ''}`;
  if (n.type === 'math.const') return String(n.values?.value ?? 1);
  return d.label;
}

function pinPos(n, port, dir) {
  const list = dir === 'in' ? ins(n) : outs(n);
  const i = list.findIndex((p) => p.name === port);
  const w = nodeWidth(n);
  const gap = w / Math.max(1, list.length);
  const x = n.pos[0] + gap * (i + 0.5);
  return [x, dir === 'in' ? n.pos[1] : n.pos[1] + nodeH(n)];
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
  if (recompile) scheduleCompile();
}

// Longest-path layering, top-down.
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
  // Sinks with no successors sink to the bottom layer only via their inputs;
  // sources are pulled down next to their first consumer.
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
  let y = 30;
  layers.forEach((list) => {
    let x = 40;
    for (const id of list) {
      const n = S.graph.nodes[id];
      if (onlyMissing && n.pos) continue;
      n.pos = [x, y];
      x += nodeWidth(n) + 30;
    }
    y += Math.max(NODE_H, ...list.map((id) => nodeH(S.graph.nodes[id]))) + 45;
  });
}

function fitView() {
  const ns = Object.values(S.graph.nodes);
  if (!ns.length) return;
  const x0 = Math.min(...ns.map((n) => n.pos[0])), y0 = Math.min(...ns.map((n) => n.pos[1]));
  const x1 = Math.max(...ns.map((n) => n.pos[0] + nodeWidth(n))), y1 = Math.max(...ns.map((n) => n.pos[1] + nodeH(n)));
  const r = svg.getBoundingClientRect();
  // Fit, but stay readable: deep graphs start at the top and scroll down.
  const k = Math.min(1.2, Math.max(0.55, Math.min((r.width - 60) / (x1 - x0), (r.height - 70) / (y1 - y0))));
  S.view = { k, x: 30 - x0 * k + Math.max(0, (r.width - 60 - (x1 - x0) * k) / 2), y: 25 - y0 * k };
}

// ------------------------------------------------------------------ rendering

function el(tag, attrs = {}, parent) {
  const e = document.createElementNS(SVGNS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (parent) parent.appendChild(e);
  return e;
}

function edgePath(x1, y1, x2, y2) {
  const dy = Math.max(30, Math.abs(y2 - y1) / 2);
  return `M${x1},${y1} C${x1},${y1 + dy} ${x2},${y2 - dy} ${x2},${y2}`;
}

function rateOf(id) {
  return S.info && S.info.nodeRates ? S.info.nodeRates[id] : undefined;
}

function render() {
  const g = S.graph;
  $('world').setAttribute('transform', `translate(${S.view.x},${S.view.y}) scale(${S.view.k})`);
  const E = $('edges'), N = $('nodes');
  E.textContent = '';
  N.textContent = '';
  g.edges.forEach(([a, b], i) => {
    const [na, pa] = splitEnd(a), [nb, pb] = splitEnd(b);
    const A = g.nodes[na], B = g.nodes[nb];
    if (!A || !B) return;
    const [x1, y1] = pinPos(A, pa, 'out');
    const [x2, y2] = pinPos(B, pb, 'in');
    const d = edgePath(x1, y1, x2, y2);
    const r = rateOf(na);
    el('path', { d, class: `edge ${r ? 'r-' + r : ''} ${S.selEdge === i ? 'sel' : ''}` }, E);
    const hit = el('path', { d, class: 'edgeHit', 'data-edge': i }, E);
    hit.addEventListener('pointerdown', (ev) => {
      ev.stopPropagation();
      S.sel.clear();
      S.selEdge = i;
      render();
      inspect();
    });
  });
  const errNode = S.error && /node ([A-Za-z0-9_-]+)/.exec(S.error);
  for (const [id, n] of Object.entries(g.nodes)) {
    const d = defOf(n);
    const w = nodeWidth(n);
    const r = rateOf(id);
    const cls = ['node', S.sel.has(id) ? 'sel' : '', r ? 'r-' + r : '', d && d.kind === 'subgraph' ? 'subgraph' : '',
      S.info && !r && d && d.kind !== 'io' ? 'dead' : '', errNode && errNode[1] === id ? 'err' : ''].join(' ');
    const grp = el('g', { class: cls, 'data-node': id, transform: `translate(${n.pos[0]},${n.pos[1]})` }, N);
    const h = nodeH(n);
    el('rect', { class: 'body', width: w, height: h, rx: 5 }, grp);
    el('rect', { class: 'rateBar', x: 0, y: h / 2 - 9, width: 3, height: 18, rx: 1 }, grp);
    if (isCode(n)) {
      // The code itself, monospace, between the pin rows.
      codeLines(n).forEach((line, k) => {
        const t = el('text', { class: 'codeText', x: 12, y: 30 + k * CODE_LINE_H }, grp);
        t.textContent = line;
      });
      if (portsOf(n).error) {
        const t = el('text', { class: 'codeErr', x: w - 8, y: h - 18, 'text-anchor': 'end' }, grp);
        t.textContent = '⚠ ' + portsOf(n).error;
      }
    } else {
      const title = el('text', { class: 'title', x: w / 2, y: h / 2 + 4, 'text-anchor': 'middle' }, grp);
      title.textContent = titleOf(n);
    }
    const list = (dir) => (dir === 'in' ? ins(n) : outs(n));
    for (const dir of ['in', 'out']) {
      const ports = list(dir);
      const gap = w / Math.max(1, ports.length);
      ports.forEach((p, i) => {
        const x = gap * (i + 0.5), y = dir === 'in' ? 0 : h;
        const lbl = el('text', { class: 'plabel', x, y: dir === 'in' ? 13 : h - 6, 'text-anchor': 'middle' }, grp);
        let text = p.name;
        if (dir === 'in' && !isConnected(id, p.name)) {
          const v = n.values && n.values[p.name] !== undefined ? n.values[p.name] : p.default;
          if (v !== undefined && ports.length <= 6) text += `=${fmtVal(v)}`;
        }
        lbl.textContent = text;
        const pin = el('circle', { class: `pin t-${p.type || 'float'}`, cx: x, cy: y, r: PIN_R,
          'data-pin': `${id}.${p.name}`, 'data-dir': dir }, grp);
        const tip = el('title', {}, pin);
        tip.textContent = `${p.name} (${p.type || 'float'})${p.doc ? ' - ' + p.doc : ''}`;
      });
    }
    if (d && d.kind === 'subgraph') {
      const sub = el('text', { class: 'sub', x: w - 6, y: h / 2 + 4, 'text-anchor': 'end' }, grp);
      sub.textContent = '⧉';
    }
  }
}

const fmtVal = (v) => (typeof v === 'number' ? String(+v.toPrecision(4)) : String(v));
const isConnected = (id, port) => S.graph.edges.some(([, b]) => b === `${id}.${port}`);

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
  const pin = ev.target.closest('[data-pin]');
  const node = ev.target.closest('[data-node]');
  if (pin) {
    const [id, port] = splitEnd(pin.dataset.pin);
    const dir = pin.dataset.dir;
    if (dir === 'in') {
      const k = S.graph.edges.findIndex(([, b]) => b === pin.dataset.pin);
      if (k >= 0) {
        // Pick the wire up from its input end.
        snapshot();
        const [a] = S.graph.edges.splice(k, 1)[0];
        const [na, pa] = splitEnd(a);
        drag = { kind: 'wire', from: [na, pa], dir: 'out' };
        changed();
      } else drag = { kind: 'wire', from: [id, port], dir: 'in' };
    } else drag = { kind: 'wire', from: [id, port], dir: 'out' };
    svg.setPointerCapture(ev.pointerId);
    return;
  }
  if (node) {
    const id = node.dataset.node;
    if (ev.shiftKey) S.sel.has(id) ? S.sel.delete(id) : S.sel.add(id);
    else if (!S.sel.has(id)) { S.sel.clear(); S.sel.add(id); }
    S.selEdge = -1;
    const [wx, wy] = toWorld(ev);
    drag = { kind: 'move', start: [wx, wy], orig: [...S.sel].map((k) => [k, [...S.graph.nodes[k].pos]]), moved: false };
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
    drag = { kind: 'pan', start: [ev.clientX, ev.clientY], orig: [S.view.x, S.view.y], moved: false };
  }
  svg.setPointerCapture(ev.pointerId);
});
svg.addEventListener('contextmenu', (ev) => ev.preventDefault());

svg.addEventListener('pointermove', (ev) => {
  if (!drag) return;
  if (drag.kind === 'pan') {
    const dx = ev.clientX - drag.start[0], dy = ev.clientY - drag.start[1];
    if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
    S.view.x = drag.orig[0] + dx;
    S.view.y = drag.orig[1] + dy;
    $('world').setAttribute('transform', `translate(${S.view.x},${S.view.y}) scale(${S.view.k})`);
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
  } else if (drag.kind === 'move') {
    const [wx, wy] = toWorld(ev);
    const dx = wx - drag.start[0], dy = wy - drag.start[1];
    if (!drag.moved && Math.abs(dx) + Math.abs(dy) > 2) { snapshot(); drag.moved = true; }
    if (!drag.moved) return;
    for (const [k, p] of drag.orig) S.graph.nodes[k].pos = [Math.round(p[0] + dx), Math.round(p[1] + dy)];
    render();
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
  if ((d.kind === 'pan' || d.kind === 'box') && !d.moved) {
    if (!d.add) S.sel.clear();
    S.selEdge = -1;
    render();
    inspect();
  } else if (d.kind === 'box') {
    $('selBox').setAttribute('hidden', '');
    inspect();
    if (S.sel.size) setStatus(`${S.sel.size} nodes selected · Ctrl+E codify · Ctrl+G group`, '');
  } else if (d.kind === 'move' && d.moved) {
    S.dirty = true;
  } else if (d.kind === 'wire') {
    $('wire').setAttribute('d', '');
    const target = document.elementFromPoint(ev.clientX, ev.clientY);
    const pin = target && target.closest && target.closest('[data-pin]');
    if (pin && pin.dataset.dir !== d.dir) {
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
  const node = ev.target.closest('[data-node]');
  if (node) {
    const n = S.graph.nodes[node.dataset.node];
    const d = defOf(n);
    if (d && d.kind === 'subgraph') openGraph(d.subgraph.replace(/^graphs\//, ''), true);
    return;
  }
  openQuickAdd(ev);
});

function deleteSelection() {
  if (!S.sel.size && S.selEdge < 0) return;
  snapshot();
  if (S.selEdge >= 0) S.graph.edges.splice(S.selEdge, 1);
  for (const id of S.sel) {
    delete S.graph.nodes[id];
    S.graph.edges = S.graph.edges.filter(([a, b]) => splitEnd(a)[0] !== id && splitEnd(b)[0] !== id);
  }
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
    n.pos = [n.pos[0] + 30, n.pos[1] + 30];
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
  if (sel.length < 2) return setStatus('select two or more nodes to group (shift-click)', 'err');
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
  if (!d || d.kind !== 'subgraph') return setStatus('only subgraph nodes (dashed border) can be ungrouped', 'err');
  const sub = await api(`/api/graph?path=${encodeURIComponent(d.subgraph.replace(/^graphs\//, ''))}`);
  if (sub.error) return log(sub.error, 'err');
  const r = ungroupNode(S.graph, id, sub);
  apply(r.graph, r.ids, `ungrouped ${id} into ${r.ids.length} nodes`);
}

function codifySelection() {
  const sel = [...S.sel];
  if (!sel.length) return setStatus('select the nodes to codify (shift-click several)', 'err');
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

document.addEventListener('keydown', (ev) => {
  const inField = /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName);
  if ((ev.ctrlKey || ev.metaKey) && ev.key === 's') { ev.preventDefault(); save(false); return; }
  if (inField) return;
  if (ev.key === 'Delete' || ev.key === 'Backspace') { deleteSelection(); ev.preventDefault(); }
  else if ((ev.ctrlKey || ev.metaKey) && ev.key === 'z') { undoRedo(S.undo, S.redo); ev.preventDefault(); }
  else if ((ev.ctrlKey || ev.metaKey) && ev.key === 'y') { undoRedo(S.redo, S.undo); ev.preventDefault(); }
  else if ((ev.ctrlKey || ev.metaKey) && ev.key === 'd') { duplicateSelection(); ev.preventDefault(); }
  else if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'g') {
    ev.preventDefault();
    ev.shiftKey ? ungroupSelection() : groupSelection();
  } else if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'e') {
    ev.preventDefault();
    ev.shiftKey ? expandSelection() : codifySelection();
  }
});

function undoRedo(from, to) {
  if (!from.length) return;
  to.push(JSON.stringify(S.graph));
  S.graph = JSON.parse(from.pop());
  for (const id of [...S.sel]) if (!S.graph.nodes[id]) S.sel.delete(id);
  S.selEdge = -1;
  changed();
}

// ------------------------------------------------------------------ palette & quick add

function addNode(type, pos) {
  const d = S.lib.get(type);
  if (!d) return;
  snapshot();
  const id = uniqueId(type.split('.').pop());
  const n = { type, pos: pos.map(Math.round) };
  if (d.kind === 'io' || d.kind === 'inlet' || d.kind === 'outlet') {
    n.props = {};
    if (d.props.name) n.props.name = uniqueName(d.props.name.default, type);
    if (d.props.channel) n.props.channel = nextChannel(type);
  } else if (d.kind === 'code') {
    n.props = { code: d.props.code.default };
  }
  S.graph.nodes[id] = n;
  S.sel = new Set([id]);
  S.selEdge = -1;
  changed();
}

function uniqueName(base, type) {
  const used = new Set(Object.values(S.graph.nodes).filter((n) => n.type === type).map((n) => n.props?.name));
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
  for (const cat of Object.keys(cats).sort()) {
    const h = document.createElement('div');
    h.className = 'cat';
    h.textContent = cat;
    list.appendChild(h);
    for (const d of cats[cat]) {
      const it = document.createElement('div');
      it.className = 'pitem';
      it.draggable = true;
      it.title = `${d.type}\n${d.doc || ''}`;
      it.innerHTML = `${esc(d.label)} <small>${d.kind === 'subgraph' ? '⧉' : ''}</small>`;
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
  if (type) addNode(type, toWorld(ev));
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

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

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
  } else if (type === 'code') {
    e = document.createElement('textarea');
    e.className = 'codeEdit';
    e.spellcheck = false;
    e.rows = Math.max(4, String(value ?? '').split('\n').length + 1);
    e.value = value ?? '';
    const err = document.createElement('div');
    err.className = 'codeErrBox';
    const check = () => {
      const p = portsOfNode({ props: { code: e.value } }, { kind: 'code', props: { code: { default: '' } } });
      err.textContent = p.error ? p.error : `in: ${p.inputs.map((i) => i.name).join(', ') || '-'}   out: ${p.outputs.map((o) => o.name).join(', ')}`;
      err.classList.toggle('bad', !!p.error);
      return !p.error;
    };
    e.addEventListener('input', check);
    e.addEventListener('change', () => { if (check()) onChange(e.value); });
    e.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) { ev.preventDefault(); if (check()) onChange(e.value); }
      ev.stopPropagation();
    });
    setTimeout(check);
    const wrap = document.createElement('div');
    wrap.append(e, err);
    return wrap;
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

function inspect() {
  const box = $('inspector');
  box.textContent = '';
  if (S.sel.size === 1) return inspectNode(box, [...S.sel][0]);
  if (S.selEdge >= 0 && S.graph.edges[S.selEdge]) {
    const [a, b] = S.graph.edges[S.selEdge];
    box.innerHTML = `<h3>Connection</h3><div class="conn">${esc(a)} → ${esc(b)}</div><div class="doc">Del removes it.</div>`;
    return;
  }
  inspectGraph(box);
}

function inspectNode(box, id) {
  const n = S.graph.nodes[id];
  const d = defOf(n);
  const h = document.createElement('h3');
  h.textContent = titleOf(n);
  box.appendChild(h);
  box.insertAdjacentHTML('beforeend', `<div class="type">${esc(n.type)} · ${esc(d ? d.kind : 'unknown')}` +
    `${rateOf(id) ? ` · <span class="rate ${rateOf(id)}">${rateOf(id)}</span>` : ''}</div>`);
  if (d && d.doc) box.insertAdjacentHTML('beforeend', `<div class="doc">${esc(d.doc)}</div>`);
  if (n.doc) box.insertAdjacentHTML('beforeend', `<div class="doc">${esc(n.doc)}</div>`);
  const t = document.createElement('table');
  box.appendChild(t);
  const idField = field('string', id, {}, (v) => renameNode(id, v));
  row(t, 'id', idField);
  if (!d) return;
  const props = Object.entries(d.props || {});
  if (props.length) {
    sect(box, 'Properties');
    const pt = document.createElement('table');
    box.appendChild(pt);
    for (const [k, p] of props) {
      const cur = n.props && n.props[k] !== undefined ? n.props[k] : p.default;
      const editor = field(p.type, cur, p, (v) => {
        snapshot();
        n.props = n.props || {};
        n.props[k] = v;
        // Ports may have changed (Code nodes): drop wires to pins that are gone.
        const inNames = new Set(ins(n).map((q) => q.name)), outNames = new Set(outs(n).map((q) => q.name));
        S.graph.edges = S.graph.edges.filter(([a, b]) => {
          const [na, pa] = splitEnd(a), [nb, pb] = splitEnd(b);
          return (na !== id || outNames.has(pa)) && (nb !== id || inNames.has(pb));
        });
        changed();
      });
      if (p.type === 'code') {
        sect(box, 'Code  (Ctrl+Enter or leave the box to apply)');
        box.appendChild(editor);
        box.insertAdjacentHTML('beforeend', `<div class="doc">Functions: ${Object.entries(FUNCS).map(([f, d]) => `<span title="${esc(d.doc)}">${f}</span>`).join(' ')} · constants sr, pi · <code>in x = 0.5</code> declares a default</div>`);
      } else row(pt, k, editor);
    }
  }
  if (d.inputs.length) {
    sect(box, 'Inputs');
    const it = document.createElement('table');
    box.appendChild(it);
    for (const p of d.inputs) {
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
  if (d.outputs.length) {
    sect(box, 'Outputs');
    box.insertAdjacentHTML('beforeend', `<div class="doc">${d.outputs.map((o) => `${esc(o.name)} <small>(${o.type || 'float'})</small>${o.doc ? ' - ' + esc(o.doc) : ''}`).join('<br>')}</div>`);
  }
  if (d.kind === 'subgraph') {
    const b = document.createElement('button');
    b.textContent = 'Open subgraph';
    b.addEventListener('click', () => openGraph(d.subgraph.replace(/^graphs\//, ''), true));
    const u = document.createElement('button');
    u.textContent = 'Ungroup';
    u.title = 'Replace this node by its contents (Ctrl+Shift+G)';
    u.style.marginLeft = '6px';
    u.addEventListener('click', ungroupSelection);
    box.append(b, u);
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
  S.graph.edges = S.graph.edges.map(([a, b]) => {
    const [na, pa] = splitEnd(a), [nb, pb] = splitEnd(b);
    return [`${na === id ? nid : na}.${pa}`, `${nb === id ? nid : nb}.${pb}`];
  });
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
    if ($('autoRender').checked && S.audio && S.audio.playing) renderPreview();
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

function buildScore() {
  const bpm = Math.max(40, Math.min(300, Number($('bpm').value) || 120));
  const stepSec = 60 / bpm / 4;
  const bars = 2;
  const L = [`length ${(bars * STEPS * stepSec).toFixed(6)}`, 'block 16', 'input sine 110'];
  S.info.params.forEach((p, i) => L.push(`0 param ${i} ${S.values[p.name] ?? p.default}`));
  S.info.triggers.forEach((t, ti) => {
    const pat = S.pattern[t.name] || [];
    for (let b = 0; b < bars; ++b) {
      pat.forEach((v, i) => {
        if (v) L.push(`${((b * STEPS + i) * stepSec).toFixed(6)} trig ${ti} ${v === 2 ? 1.0 : 0.7}`);
      });
    }
  });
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
    const r = await api('/api/preview', { graph: S.graph, score: buildScore() });
    if (!r.ok) {
      $('previewStatus').textContent = 'failed';
      log(`${r.error}\n${r.log || ''}`, 'err');
      return;
    }
    $('previewStatus').textContent = `build ${r.buildMs} ms · render ${r.renderMs} ms`;
    playWav(r.wav);
  } finally {
    rendering = false;
    if (renderAgain) { renderAgain = false; renderPreview(); }
  }
}

// render_main.cpp writes 32-bit float WAV, graph level in volts: 5 V = 0 dBFS.
function playWav(b64) {
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const dv = new DataView(bytes.buffer);
  const channels = dv.getUint16(22, true), sr = dv.getUint32(24, true), len = dv.getUint32(40, true) / 4;
  const data = new Float32Array(bytes.buffer, 44, len);
  const A = S.audio;
  const frames = len / channels;
  const buf = A.ctx.createBuffer(2, frames, sr);
  for (let c = 0; c < 2; ++c) {
    const ch = buf.getChannelData(c);
    const src = Math.min(c, channels - 1);
    for (let i = 0; i < frames; ++i) ch[i] = data[i * channels + src] * 0.2;
  }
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
  if (!S.audio) S.audio = { ctx: new AudioContext(), src: null, playing: false };
  const A = S.audio;
  if (A.playing) {
    A.playing = false;
    if (A.src) A.src.stop();
    A.src = null;
    $('btnPlay').textContent = 'Play';
    $('btnPlay').classList.remove('on');
  } else {
    A.playing = true;
    A.ctx.resume();
    $('btnPlay').textContent = 'Stop';
    $('btnPlay').classList.add('on');
    renderPreview();
  }
});
$('bpm').addEventListener('change', liveRender);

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

function loadGraph(g, rel) {
  g.nodes = g.nodes || {};
  g.edges = g.edges || [];
  S.graph = g;
  S.path = rel;
  S.sel.clear();
  S.selEdge = -1;
  S.undo = [];
  S.redo = [];
  S.dirty = false;
  S.info = null;
  arrange(true);
  fitView();
  $('btnUp').hidden = !S.stack.length;
  $('crumbs').textContent = S.stack.map((s) => (s.path || 'unsaved').split('/').pop()).concat([(rel || 'unsaved').split('/').pop()]).join(' › ');
  refreshGraphList();
  changed();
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
      trig: { type: 'io.trigger', props: { name: 'Trig' }, pos: [40, 40] },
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
  S.sel.clear();
  $('btnUp').hidden = !S.stack.length;
  $('crumbs').textContent = S.stack.map((s) => (s.path || 'unsaved').split('/').pop()).concat([(S.path || 'unsaved').split('/').pop()]).join(' › ');
  refreshGraphList();
  changed();
});
$('btnLayout').addEventListener('click', () => { snapshot(); arrange(false); fitView(); changed({ recompile: false }); });

// ------------------------------------------------------------------ targets

async function target(kind, t) {
  if (kind === 'flash' && !confirm(`Build and ${t === 'distingnt' ? 'push to the disting NT' : 'flash the ArPlus'} now?`)) return;
  log(`${kind} ${t}…`);
  const r = await api(`/api/${kind}`, { graph: JSON.parse(JSON.stringify(S.graph)), target: t });
  log((r.error ? r.error + '\n' : '') + (r.log || ''), r.ok ? 'ok' : 'err');
  showTab('log');
}
$('btnBuildNt').addEventListener('click', () => target('build', 'distingnt'));
$('btnFlashNt').addEventListener('click', () => target('flash', 'distingnt'));
$('btnBuildAp').addEventListener('click', () => target('build', 'arplus'));
$('btnFlashAp').addEventListener('click', () => target('flash', 'arplus'));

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
  const start = new URLSearchParams(location.search).get('graph') || 'examples/plaits_drums.fdg.json';
  await openGraph(start, false);
})();

$('btnGroup').addEventListener('click', groupSelection);
$('btnUngroup').addEventListener('click', ungroupSelection);
$('btnCodify').addEventListener('click', codifySelection);
$('btnExpand').addEventListener('click', expandSelection);

