#!/usr/bin/env node
// Local editor server (no dependencies): serves editor/ and a small JSON API
// over the same compiler and targets as the CLI.
//
//   node tools/serve.mjs [--port 8320]      then open http://127.0.0.1:8320
//
// Listens on 127.0.0.1 only. Graph files can only be read and written below
// graphs/.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import { ROOT, licenseNote } from './fdc/project.mjs';
import { loadLibrary, libraryForEditor } from './fdc/library.mjs';
import { compileForEditor } from './fdc/compiler.mjs';
import * as host from './fdc/targets/host.mjs';
import { resolveTarget } from './fdc/targets/index.mjs';
import { listBoards } from './fdc/boards.mjs';
const PORT = Number(process.argv[process.argv.indexOf('--port') + 1]) || 8320;
const EDITOR = path.join(ROOT, 'editor');
const SHARED = path.join(ROOT, 'tools', 'fdc', 'shared');
const GRAPHS = path.join(ROOT, 'graphs');
const PREVIEW = path.join(ROOT, 'build', 'preview');

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.svg': 'image/svg+xml' };

function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function graphPath(rel) {
  const p = path.resolve(GRAPHS, String(rel || ''));
  if (!p.startsWith(GRAPHS + path.sep) || !p.endsWith('.fdg.json')) throw new Error('graph path must be graphs/**.fdg.json');
  return p;
}

function listGraphs(dir = GRAPHS, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) listGraphs(p, out);
    else if (e.name.endsWith('.fdg.json')) out.push(path.relative(GRAPHS, p).split(path.sep).join('/'));
  }
  return out.sort();
}

const hashOf = (graph) => crypto.createHash('sha1').update(JSON.stringify(graph)).digest('hex').slice(0, 12);

// Host builds are cached by graph content (positions stripped), so moving a
// slider only re-renders.
const hostCache = new Map();
// Screen frames for the editor: per page the distinct frames (two pixels
// per byte, base64) and, per frame, which of them shows.
function packScreens(fr) {
  return { fps: fr.fps, pages: fr.pages.map((p) => {
    const frames = [], seq = [];
    let last = null;
    for (const f of p.frames) {
      if (f !== last) {
        const packed = Buffer.alloc(f.length >> 1);
        for (let i = 0; i < packed.length; ++i) packed[i] = (f[2 * i] << 4) | (f[2 * i + 1] & 15);
        frames.push(packed.toString('base64'));
        last = f;
      }
      seq.push(frames.length - 1);
    }
    return { w: p.w, h: p.h, frames, seq };
  }) };
}

function hostBuild(graph, lib) {
  const g = JSON.parse(JSON.stringify(graph));
  // Editor-only data (layout, frames, probe list) does not change the build.
  for (const n of Object.values(g.nodes || {})) delete n.pos;
  for (const k of ['frames', 'probes', 'listen', 'doc', 'label', 'targets']) delete g[k];
  g.name = 'preview';
  const libKey = [...lib.nodes.values()].map((d) => d.origin + (d.subgraph ? JSON.stringify(d.graph) : '')).join('|');
  const key = hashOf({ g, libKey });
  const hit = hostCache.get(key);
  if (hit && fs.existsSync(hit.exe)) return hit;
  const r = host.build(g, path.join(PREVIEW, key), { lib, source: 'editor preview' });
  if (r.ok) hostCache.set(key, r);
  return r;
}

async function api(req, res, url) {
  const q = url.searchParams;
  const route = url.pathname;
  if (route === '/api/library' && req.method === 'GET') return send(res, 200, libraryForEditor(loadLibrary(ROOT)));
  if (route === '/api/graphs' && req.method === 'GET') return send(res, 200, { graphs: listGraphs() });
  if (route === '/api/targets' && req.method === 'GET') {
    return send(res, 200, { targets: [{ name: 'distingnt', title: 'disting NT (plugin)' }, { name: 'hermod', title: 'Hermod voice (.HXP)' }, ...listBoards().map((b) => ({ name: b.name, title: b.title, doc: b.doc }))] });
  }
  if (route === '/api/graph' && req.method === 'GET') {
    return send(res, 200, JSON.parse(fs.readFileSync(graphPath(q.get('path')), 'utf8')));
  }
  if (route === '/api/graph' && req.method === 'POST') {
    const body = await readBody(req);
    const p = graphPath(q.get('path'));
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(body, null, 2) + '\n');
    return send(res, 200, { ok: true, path: q.get('path') });
  }
  const body = req.method === 'POST' ? await readBody(req) : {};
  const lib = loadLibrary(ROOT);
  if (route === '/api/compile') {
    try {
      const r = compileForEditor(body.graph, lib, { source: 'editor' });
      return send(res, 200, { ok: true, header: r.header, source: r.source, info: r.info });
    } catch (e) {
      return send(res, 200, { ok: false, error: e.message });
    }
  }
  if (route === '/api/preview') {
    // body.probes: wire sources ("node.port") rendered as extra channels
    // after the patch's own outputs (see compileForEditor).
    let c;
    try {
      c = compileForEditor(body.graph, lib, { probes: body.probes || [] });
    } catch (e) {
      return send(res, 200, { ok: false, error: e.message });
    }
    const info = c.info;
    const t0 = Date.now();
    const b = hostBuild(c.preview, lib);
    if (!b.ok) return send(res, 200, { ok: false, error: 'host build failed', log: b.log });
    const t1 = Date.now();
    const wav = path.join(path.dirname(b.exe), `render_${process.pid}.wav`);
    const framesFile = info.pages.length ? wav.replace(/\.wav$/, '.frames') : null;
    const r = host.render(b.exe, String(body.score || 'length 2\n'), wav, framesFile);
    if (!r.ok) return send(res, 200, { ok: false, error: 'render failed', log: r.log });
    const data = fs.readFileSync(wav).toString('base64');
    return send(res, 200, { ok: true, info, wav: data, screens: framesFile ? packScreens(host.readFrames(framesFile)) : null,
      buildMs: t1 - t0, renderMs: Date.now() - t1 });
  }
  if (route === '/api/build' || route === '/api/flash') {
    const rt = resolveTarget(String(body.target || ''));
    if (!rt) return send(res, 400, { ok: false, error: `unknown target ${body.target}` });
    const t = rt.target;
    const g = body.graph;
    g.name = String(g.name || 'patch').replace(/[^A-Za-z0-9_]/g, '_');
    try {
      const b = t.build(g, path.join(ROOT, 'build', rt.name, g.name), { lib, source: 'editor', ...rt.opts });
      if (b.result) b.log = `${b.log}\n${licenseNote(b.result.info)}\n`;
      if (!b.ok || route === '/api/build') {
        return send(res, 200, { ok: b.ok, log: b.log, artifact: b.obj || b.bin || b.exe });
      }
      if (!t.flash) return send(res, 200, { ok: false, log: b.log + `\ntarget ${t.name} cannot flash` });
      const f = t.flash(b);
      return send(res, 200, { ok: f.ok, log: b.log + '\n' + f.log });
    } catch (e) {
      return send(res, 200, { ok: false, error: e.message, log: e.stack });
    }
  }
  return send(res, 404, { error: 'no such API' });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    // /shared/* = modules used by both the compiler and the editor.
    const shared = url.pathname.startsWith('/shared/');
    const dir = shared ? SHARED : EDITOR;
    const rel = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(shared ? 8 : 1));
    const file = path.resolve(dir, rel);
    if (!file.startsWith(dir + path.sep) || !fs.existsSync(file)) return send(res, 404, 'not found', 'text/plain');
    return send(res, 200, fs.readFileSync(file), MIME[path.extname(file)] || 'application/octet-stream');
  } catch (e) {
    return send(res, 500, { ok: false, error: e.message });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`FirmwareDesigner editor: http://127.0.0.1:${PORT}`);
});
