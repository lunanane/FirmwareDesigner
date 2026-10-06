// Code editor for Code nodes: a transparent <textarea> over a highlighted
// <pre>, so selection, copy/paste and undo are the browser's own and stay
// inside the editor (the patch's Ctrl+Z never sees these keystrokes).
//
//   Tab / Shift+Tab   indent / outdent the selected lines
//   Ctrl+/            toggle "# " comments on the selected lines
//   Enter             new line with the current indentation
//   Ctrl+Enter        apply          Esc  apply (if valid) and close

import { FUNCS, CONSTS, parseProgram } from '/shared/expr_lang.mjs';

const esc = (s) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

// Tokens per line: [[{cls, text}]]. Assigned names are "local", other free
// names "input" (they become pins), so the colours show the node's interface.
export function tokens(src) {
  const assigned = new Set();
  for (const m of src.matchAll(/^\s*(?:out\s+)?([A-Za-z_]\w*)\s*=(?!=)/gm)) assigned.add(m[1]);
  return src.split('\n').map((line) => {
    const hash = line.indexOf('#');
    const code = hash >= 0 ? line.slice(0, hash) : line;
    const out = [];
    const re = /(\s+)|(\d+\.?\d*(?:[eE][-+]?\d+)?|\.\d+)|([A-Za-z_]\w*)|(.)/g;
    let m, first = true;
    while ((m = re.exec(code))) {
      if (m[1]) { out.push({ cls: '', text: m[1] }); continue; }
      if (m[2]) out.push({ cls: 'hl-num', text: m[2] });
      else if (m[3]) {
        const w = m[3];
        const next = code.slice(re.lastIndex).trimStart()[0];
        let cls;
        if (first && (w === 'in' || w === 'out')) cls = 'hl-kw';
        else if (FUNCS[w] && next === '(') cls = 'hl-fn';
        else if (CONSTS[w] !== undefined) cls = 'hl-const';
        else if (assigned.has(w)) cls = 'hl-local';
        else cls = 'hl-input';
        out.push({ cls, text: w });
      } else out.push({ cls: 'hl-op', text: m[4] });
      first = false;
    }
    if (hash >= 0) out.push({ cls: 'hl-comment', text: line.slice(hash) });
    return out;
  });
}

export function highlight(src) {
  return tokens(src).map((line) => line.map((t) => (t.cls ? `<span class="${t.cls}">${esc(t.text)}</span>` : esc(t.text))).join('')).join('\n') + '\n';
}

export function checkCode(src) {
  try {
    const p = parseProgram(src);
    return { ok: true, inputs: p.inputs.map((i) => i.name), outputs: p.outputs };
  } catch (e) {
    return { ok: false, error: e.message, line: e.line };
  }
}

// opts: {value, onApply(text), onClose(), title}
export function createCodeEditor(opts) {
  const root = document.createElement('div');
  root.className = 'codeEditor';
  root.innerHTML = `
    <div class="ceHead"><span class="ceTitle"></span><span class="grow"></span>
      <button class="ceApply" title="Ctrl+Enter">Apply</button><button class="ceClose" title="Esc">✕</button></div>
    <div class="ceBody"><pre class="ceGutter"></pre><div class="ceArea"><pre class="ceHl"></pre><textarea spellcheck="false" wrap="off"></textarea></div></div>
    <div class="ceFoot"></div>`;
  const ta = root.querySelector('textarea'), hl = root.querySelector('.ceHl');
  const gutter = root.querySelector('.ceGutter'), foot = root.querySelector('.ceFoot');
  root.querySelector('.ceTitle').textContent = opts.title || 'Code';
  ta.value = opts.value || '';
  let applied = ta.value;

  const refresh = () => {
    hl.innerHTML = highlight(ta.value);
    const c = checkCode(ta.value);
    const n = ta.value.split('\n').length;
    gutter.innerHTML = Array.from({ length: n }, (_, i) =>
      `<span class="${!c.ok && c.line === i + 1 ? 'ceErrLine' : ''}">${i + 1}</span>`).join('\n') + '\n';
    foot.className = 'ceFoot' + (c.ok ? '' : ' bad');
    foot.textContent = c.ok
      ? `in: ${c.inputs.join(', ') || '–'}    out: ${c.outputs.join(', ')}${ta.value !== applied ? '    (not applied)' : ''}`
      : `⚠ ${c.error}`;
    // Follow the textarea's scroll with a transform: scrollLeft/scrollTop of
    // the layers would be capped differently (the textarea has scrollbars).
    hl.style.transform = `translate(${-ta.scrollLeft}px, ${-ta.scrollTop}px)`;
    gutter.style.transform = `translateY(${-ta.scrollTop}px)`;
    return c.ok;
  };
  const apply = () => {
    if (!refresh()) return false;
    if (ta.value !== applied) {
      applied = ta.value;
      opts.onApply(ta.value);
    }
    refresh();
    return true;
  };
  // Edits through execCommand keep the browser's undo stack intact.
  const insert = (text) => document.execCommand('insertText', false, text);
  const lineRange = () => {
    const v = ta.value;
    const a = v.lastIndexOf('\n', ta.selectionStart - 1) + 1;
    let b = v.indexOf('\n', Math.max(ta.selectionEnd - (ta.selectionEnd > ta.selectionStart && v[ta.selectionEnd - 1] === '\n' ? 1 : 0), a));
    if (b < 0) b = v.length;
    return [a, b];
  };
  const mapLines = (fn) => {
    const [a, b] = lineRange();
    const block = ta.value.slice(a, b);
    const next = block.split('\n').map(fn).join('\n');
    ta.setSelectionRange(a, b);
    insert(next);
    ta.setSelectionRange(a, a + next.length);
  };

  ta.addEventListener('input', refresh);
  ta.addEventListener('scroll', refresh);
  ta.addEventListener('keydown', (ev) => {
    ev.stopPropagation();  // never reach the patch's shortcuts
    const mod = ev.ctrlKey || ev.metaKey;
    if (ev.key === 'Tab') {
      ev.preventDefault();
      if (ev.shiftKey) mapLines((l) => l.replace(/^ {1,2}/, ''));
      else if (ta.selectionStart !== ta.selectionEnd && ta.value.slice(ta.selectionStart, ta.selectionEnd).includes('\n')) mapLines((l) => '  ' + l);
      else insert('  ');
    } else if (mod && ev.key === '/') {
      ev.preventDefault();
      const [a, b] = lineRange();
      const lines = ta.value.slice(a, b).split('\n');
      const allCommented = lines.every((l) => /^\s*#/.test(l) || !l.trim());
      mapLines((l) => (allCommented ? l.replace(/^(\s*)# ?/, '$1') : l.trim() ? '# ' + l : l));
    } else if (ev.key === 'Enter' && mod) {
      ev.preventDefault();
      apply();
    } else if (ev.key === 'Enter') {
      ev.preventDefault();
      const v = ta.value;
      const start = v.lastIndexOf('\n', ta.selectionStart - 1) + 1;
      insert('\n' + (/^\s*/.exec(v.slice(start))[0]));
    } else if (ev.key === 'Escape') {
      ev.preventDefault();
      if (apply()) opts.onClose && opts.onClose();
    }
  });
  ta.addEventListener('blur', () => { if (ta.value !== applied) apply(); });
  root.querySelector('.ceApply').addEventListener('click', apply);
  root.querySelector('.ceClose').addEventListener('click', () => { if (apply() && opts.onClose) opts.onClose(); });
  for (const e of ['pointerdown', 'wheel', 'dblclick']) root.addEventListener(e, (ev) => ev.stopPropagation());
  refresh();
  return {
    el: root,
    focus: () => { ta.focus({ preventScroll: true }); ta.setSelectionRange(0, 0); ta.scrollLeft = ta.scrollTop = 0; refresh(); },
    setValue: (v) => { ta.value = applied = v; refresh(); },
  };
}
