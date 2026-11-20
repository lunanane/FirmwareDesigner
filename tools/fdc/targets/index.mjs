// Target lookup shared by the CLI and the editor server: a fixed target
// (host, distingnt, arplus) or a board file (boards/<name>.board.json), which
// selects the generic Daisy target or a dedicated one.

import * as host from './host.mjs';
import * as distingnt from './distingnt.mjs';
import * as arplus from './arplus.mjs';
import * as daisy from './daisy.mjs';
import * as amyboard from './amyboard.mjs';
import * as melon from './melon.mjs';
import * as hermod from './hermod.mjs';
import { loadBoard, listBoards } from '../boards.mjs';

export const FIXED = { host, distingnt, arplus, amyboard, melon, hermod };

// -> {target, name, opts} or null. name is the build directory / graph
// "targets" key.
export function resolveTarget(name) {
  if (FIXED[name]) return { target: FIXED[name], name, opts: {} };
  const board = loadBoard(name);
  if (!board) return null;
  if (board.target) return FIXED[board.target] ? { target: FIXED[board.target], name: board.target, opts: {} } : null;
  return { target: daisy, name, opts: { board } };
}

export function targetNames() {
  return [...Object.keys(FIXED), ...listBoards().filter((b) => !FIXED[b.name]).map((b) => b.name)];
}
