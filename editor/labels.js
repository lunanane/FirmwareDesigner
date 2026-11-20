// Proximity pin labels. Pins carry no text (vvvv style); when the pointer
// comes near a node, its pin names fan out above (inputs) and below
// (outputs). Each label sits in the first row where it does not overlap its
// neighbours and is tied to its pin by a leader line, with a type symbol.

export const CHAR_W = 5.8;      // label font width estimate (10 px UI font)
export const ROW_H = 14;
const GAP = 5;

// keys / leds: grid wires, playcmd: sample-player commands (docs/GRID_APPS.md).
export const TYPE_SYMBOL = { float: '●', trig: '▲', bool: '■', int: '◆', keys: '▦', leds: '▦', playcmd: '▶' };

// items: [{x, text, ...}] (any order). Returns them sorted by x with
// {row, x0, w}: x0/w is the label box, row 0 is nearest the node.
export function layoutRows(items) {
  const sorted = [...items].sort((a, b) => a.x - b.x);
  const rowEnd = [];
  return sorted.map((it) => {
    const w = it.text.length * CHAR_W + 18;
    const x0 = it.x - 6;
    let row = rowEnd.findIndex((end) => end + GAP <= x0);
    if (row < 0) { row = rowEnd.length; rowEnd.push(-Infinity); }
    rowEnd[row] = x0 + w;
    return { ...it, row, x0, w };
  });
}

// Distance from point (x, y) to a box; 0 inside.
export function boxDistance(x, y, bx, by, bw, bh) {
  const dx = Math.max(bx - x, 0, x - (bx + bw));
  const dy = Math.max(by - y, 0, y - (by + bh));
  return Math.hypot(dx, dy);
}
