#!/usr/bin/env node
// fdc command line.
//
//   node tools/fdc/cli.mjs compile <graph.fdg.json> [--out dir]           C++ only
//   node tools/fdc/cli.mjs build <graph> --target host|distingnt|arplus [--out dir]
//   node tools/fdc/cli.mjs render <graph> <score.txt> <out.wav>            host build + render
//   node tools/fdc/cli.mjs flash <graph> --target distingnt|arplus         build + push to device
//   node tools/fdc/cli.mjs nodes                                            list node types

import path from 'node:path';
import fs from 'node:fs';
import { ROOT, readGraph, generate, licenseNote } from './project.mjs';
import { loadLibrary } from './library.mjs';
import * as host from './targets/host.mjs';
import * as distingnt from './targets/distingnt.mjs';
import * as arplus from './targets/arplus.mjs';

const TARGETS = { host, distingnt, arplus };

function arg(flag, def) {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : def;
}

function outDirFor(graph, target) {
  return path.resolve(arg('--out', path.join(ROOT, 'build', target, graph.name)));
}

function main() {
  const [cmd, file, ...rest] = process.argv.slice(2);
  try {
    if (cmd === 'nodes') {
      const lib = loadLibrary(ROOT);
      for (const e of lib.errors) console.error('error:', e);
      for (const d of [...lib.nodes.values()].sort((a, b) => a.type.localeCompare(b.type))) {
        console.log(`${d.type.padEnd(36)} ${d.kind.padEnd(9)} ${d.label}`);
      }
      return lib.errors.length ? 1 : 0;
    }
    if (!file) {
      console.error('usage: fdc compile|build|render|flash <graph.fdg.json> ... (see tools/fdc/cli.mjs)');
      return 2;
    }
    const graph = readGraph(file);
    const source = path.relative(ROOT, path.resolve(file)).split(path.sep).join('/');
    if (cmd === 'compile') {
      const out = outDirFor(graph, 'gen');
      const r = generate(graph, out, { source });
      console.log(`wrote ${path.join(out, r.name)}.{h,cpp}`);
      console.log(JSON.stringify(r.info.stats));
      return 0;
    }
    if (cmd === 'build' || cmd === 'flash') {
      const t = TARGETS[arg('--target', 'host')];
      if (!t) throw new Error(`unknown target (have: ${Object.keys(TARGETS).join(', ')})`);
      const r = t.build(graph, outDirFor(graph, t.name), { source });
      console.log(r.log);
      if (r.result) console.log(licenseNote(r.result.info));
      if (!r.ok) return 1;
      if (cmd === 'flash') {
        if (!t.flash) throw new Error(`target ${t.name} cannot flash`);
        const f = t.flash(r);
        console.log(f.log);
        return f.ok ? 0 : 1;
      }
      return 0;
    }
    if (cmd === 'render') {
      const [score, wav] = rest;
      const r = host.build(graph, outDirFor(graph, 'host'), { source });
      if (!r.ok) {
        console.error(r.log);
        return 1;
      }
      const rr = host.render(r.exe, fs.readFileSync(score, 'utf8'), path.resolve(wav));
      if (!rr.ok) console.error(rr.log);
      else console.log(`wrote ${wav}`);
      return rr.ok ? 0 : 1;
    }
    console.error(`unknown command ${cmd}`);
    return 2;
  } catch (e) {
    console.error(`error: ${e.message}`);
    return 1;
  }
}

process.exit(main());
