// Board files (boards/*.board.json): the physical hardware a target shell
// drives - the SOM / MCU, its analog inputs, gates, buttons, encoders and
// LEDs, by pin. A new DIY module = a new board file; the patch does not change.
//
// A board either names a dedicated target ("target": "arplus") or a SOM
// family that the generic shell handles ("som": "seed" | "patch_sm").

import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './project.mjs';

const BOARDS = path.join(ROOT, 'boards');

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));

export function listBoards() {
  if (!fs.existsSync(BOARDS)) return [];
  return fs.readdirSync(BOARDS).filter((f) => f.endsWith('.board.json')).sort().map((f) => {
    const name = f.replace(/\.board\.json$/, '');
    try {
      const b = readJson(path.join(BOARDS, f));
      return { name, title: b.title || name, doc: b.doc || '', target: b.target || 'daisy', som: b.som };
    } catch (e) {
      return { name, title: `${name} (invalid: ${e.message})`, error: e.message };
    }
  });
}

export function loadBoard(name) {
  const file = path.join(BOARDS, `${name}.board.json`);
  if (!/^[A-Za-z0-9_-]+$/.test(name) || !fs.existsSync(file)) return null;
  const b = readJson(file);
  b.name = name;
  for (const k of ['analog', 'gates', 'buttons', 'encoders', 'leds']) b[k] = b[k] || [];
  return b;
}
