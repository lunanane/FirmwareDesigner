// fd-expr: the little language inside Code nodes (core.code).
//
//   # comment
//   in decay = 0.5              optional: declare an input and its default
//   q = 1500 * st2r(decay * 80) local value (assigned once)
//   out res = 1 + q * f         output pin `res`
//
// Free names that are never assigned become input pins (in order of first
// use). `sr` is the sample rate, `pi` is pi. Operators: + - * / unary -,
// < > <= >= == !=, cond ? a : b, parentheses. Functions: see FUNCS.
//
// Shared by the compiler (tools/fdc) and the editor (served at /shared/).

export const FUNCS = {
  min:      { n: 2, cpp: 'fd::min', include: 'fd/math.h', doc: 'min(a, b)' },
  max:      { n: 2, cpp: 'fd::max', include: 'fd/math.h', doc: 'max(a, b)' },
  clamp:    { n: 3, cpp: 'fd::clamp', include: 'fd/math.h', doc: 'clamp(x, lo, hi)' },
  rectify:  { n: 1, cpp: 'fd::rectify', include: 'fd/math.h', doc: 'x < 0 ? 0 : x' },
  xfade:    { n: 3, cpp: 'fd::xfade', include: 'fd/math.h', doc: 'a + (b - a) * t' },
  abs:      { n: 1, cpp: 'fabsf', doc: '|x|' },
  tanh:     { n: 1, cpp: 'tanhf', doc: 'tanh(x)' },
  st2r:     { n: 1, cpp: 'stmlib::SemitonesToRatio', include: 'stmlib/dsp/units.h',
              sources: ['third_party/mi_drums/stmlib/dsp/units.cc'], doc: '2^(x/12), x in -128..127 (stmlib tables)' },
  softclip: { n: 1, cpp: 'stmlib::SoftClip', include: 'stmlib/dsp/dsp.h', doc: 'stmlib::SoftClip' },
  diode:    { n: 1, cpp: 'fd::nodes::Diode', include: 'plaits/circuit.h', doc: 'Plaits 808 diode shaper' },
  sine:     { n: 1, cpp: 'plaits::Sine', include: 'osc/phasor.h', doc: 'sin(2 pi phase), table' },
};

export const CONSTS = { sr: 'ctx_.sampleRate', pi: '3.14159265f' };

const PREC = { '?': 1, '<': 2, '>': 2, '<=': 2, '>=': 2, '==': 2, '!=': 2, '+': 3, '-': 3, '*': 4, '/': 4 };

export class ExprError extends Error {
  constructor(msg, line) {
    super(line ? `line ${line}: ${msg}` : msg);
    this.line = line;
  }
}

// ------------------------------------------------------------------ parse

function tokenize(src, line) {
  const re = /\s*(?:(\d+\.?\d*(?:[eE][-+]?\d+)?|\.\d+(?:[eE][-+]?\d+)?)|([A-Za-z_][A-Za-z0-9_]*)|(<=|>=|==|!=|[-+*/()<>?:,=]))/y;
  const out = [];
  let i = 0;
  while (i < src.length) {
    if (/^\s*$/.test(src.slice(i))) break;
    re.lastIndex = i;
    const m = re.exec(src);
    if (!m) throw new ExprError(`unexpected "${src.slice(i).trim()[0]}"`, line);
    if (m[1] !== undefined) out.push({ t: 'num', v: Number(m[1]), text: m[1] });
    else if (m[2] !== undefined) out.push({ t: 'id', v: m[2] });
    else out.push({ t: 'op', v: m[3] });
    i = re.lastIndex;
  }
  return out;
}

function parseExpr(toks, line) {
  let p = 0;
  const peek = () => toks[p];
  const isOp = (v) => peek() && peek().t === 'op' && peek().v === v;
  const expect = (v) => {
    if (!isOp(v)) throw new ExprError(`expected "${v}"`, line);
    ++p;
  };
  const primary = () => {
    const t = toks[p++];
    if (!t) throw new ExprError('unexpected end of expression', line);
    if (t.t === 'num') return { k: 'num', v: t.v };
    if (t.t === 'id') {
      if (isOp('(')) {
        ++p;
        const args = [];
        if (!isOp(')')) {
          args.push(ternary());
          while (isOp(',')) { ++p; args.push(ternary()); }
        }
        expect(')');
        const f = FUNCS[t.v];
        if (!f) throw new ExprError(`unknown function ${t.v}() (have: ${Object.keys(FUNCS).join(', ')})`, line);
        if (args.length !== f.n) throw new ExprError(`${t.v}() takes ${f.n} argument(s), got ${args.length}`, line);
        return { k: 'call', f: t.v, args };
      }
      return { k: 'var', v: t.v };
    }
    if (t.t === 'op' && t.v === '(') {
      const e = ternary();
      expect(')');
      return e;
    }
    if (t.t === 'op' && t.v === '-') return { k: 'neg', x: unary() };
    throw new ExprError(`unexpected "${t.v}"`, line);
  };
  const unary = () => {
    if (isOp('-')) { ++p; return { k: 'neg', x: unary() }; }
    return primary();
  };
  const binary = (minPrec) => {
    let l = unary();
    for (;;) {
      const t = peek();
      if (!t || t.t !== 'op' || PREC[t.v] === undefined || t.v === '?' || PREC[t.v] < minPrec) return l;
      ++p;
      const r = binary(PREC[t.v] + 1);  // left-associative
      l = { k: 'bin', op: t.v, l, r };
    }
  };
  const ternary = () => {
    const c = binary(2);
    if (!isOp('?')) return c;
    ++p;
    const a = ternary();
    expect(':');
    const b = ternary();
    return { k: 'sel', c, a, b };
  };
  const e = ternary();
  if (p !== toks.length) throw new ExprError(`unexpected "${toks[p].v}"`, line);
  return e;
}

// -> {inputs: [{name, default}], statements: [{name, out, ast, uses}], outputs: [name]}
export function parseProgram(src) {
  const inputs = [], statements = [], declared = new Map(), assigned = new Set(), inputSet = new Set();
  const lines = String(src || '').split(/\r?\n/);
  const pieces = [];
  lines.forEach((l, i) => {
    const code = l.replace(/#.*/, '');
    for (const part of code.split(';')) if (part.trim()) pieces.push({ text: part.trim(), line: i + 1 });
  });
  const addInput = (name, def) => {
    if (inputSet.has(name)) return;
    inputSet.add(name);
    inputs.push({ name, default: def });
  };
  for (const { text, line } of pieces) {
    let m;
    if ((m = /^in\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:=\s*(-?[\d.eE+-]+))?$/.exec(text))) {
      if (assigned.has(m[1])) throw new ExprError(`${m[1]} is assigned, it cannot also be an input`, line);
      declared.set(m[1], m[2] !== undefined ? Number(m[2]) : 0);
      continue;
    }
    m = /^(out\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)\s*(.+)$/.exec(text);
    if (!m) throw new ExprError(`expected "name = expression", "out name = expression" or "in name"`, line);
    const [, isOut, name, rhs] = m;
    if (FUNCS[name] || CONSTS[name] || name === 'in' || name === 'out') throw new ExprError(`"${name}" is reserved`, line);
    if (assigned.has(name)) throw new ExprError(`${name} is assigned twice (each name gets one value)`, line);
    if (inputSet.has(name) || declared.has(name)) throw new ExprError(`${name} is an input; give the value another name`, line);
    const ast = parseExpr(tokenize(rhs, line), line);
    const uses = [];
    walk(ast, (n) => {
      if (n.k !== 'var' || CONSTS[n.v] !== undefined) return;
      if (!uses.includes(n.v)) uses.push(n.v);
      if (!assigned.has(n.v)) addInput(n.v, declared.has(n.v) ? declared.get(n.v) : 0);
    });
    assigned.add(name);
    statements.push({ name, out: !!isOut, ast, uses, line });
  }
  for (const [name, def] of declared) addInput(name, def);
  const outputs = statements.filter((s) => s.out).map((s) => s.name);
  if (!outputs.length && statements.length) throw new ExprError('no output: mark at least one line "out name = ..."');
  return { inputs, statements, outputs };
}

export function walk(n, f) {
  f(n);
  if (n.k === 'bin') { walk(n.l, f); walk(n.r, f); }
  else if (n.k === 'neg') walk(n.x, f);
  else if (n.k === 'call') n.args.forEach((a) => walk(a, f));
  else if (n.k === 'sel') { walk(n.c, f); walk(n.a, f); walk(n.b, f); }
}

// ------------------------------------------------------------------ emit

export function fmtNum(v) {
  let s = String(v);
  if (!/[.eE]/.test(s)) s += '.0';
  return s + 'f';
}

// C++ for an expression; variables become {v_name} placeholders.
export function toCpp(n) {
  switch (n.k) {
    case 'num': return n.v < 0 ? `(${fmtNum(n.v)})` : fmtNum(n.v);
    case 'var': return CONSTS[n.v] !== undefined ? CONSTS[n.v] : `{v_${n.v}}`;
    case 'neg': return `(-${toCpp(n.x)})`;
    case 'bin': return `(${toCpp(n.l)} ${n.op} ${toCpp(n.r)})`;
    case 'sel': return `(${toCpp(n.c)} ? ${toCpp(n.a)} : ${toCpp(n.b)})`;
    case 'call': return `${FUNCS[n.f].cpp}(${n.args.map(toCpp).join(', ')})`;
  }
  throw new Error(`bad node ${n.k}`);
}

export function isBool(n) {
  return n.k === 'bin' && PREC[n.op] === 2;
}

export function functionsUsed(ast) {
  const s = new Set();
  walk(ast, (n) => n.k === 'call' && s.add(n.f));
  return [...s];
}

// ------------------------------------------------------------------ print

const precOf = (n) => (n.k === 'bin' ? PREC[n.op] : n.k === 'sel' ? 1 : n.k === 'neg' ? 5 : 6);

// Shortest text that parses back to the same tree (float order preserved:
// a right operand of equal precedence keeps its parentheses).
export function print(n) {
  switch (n.k) {
    case 'num': return String(n.v);
    case 'var': return n.v;
    case 'neg': return `-${precOf(n.x) < 5 || n.x.k === 'neg' ? `(${print(n.x)})` : print(n.x)}`;
    case 'call': return `${n.f}(${n.args.map(print).join(', ')})`;
    case 'sel': {
      const c = precOf(n.c) <= 1 ? `(${print(n.c)})` : print(n.c);
      return `${c} ? ${print(n.a)} : ${print(n.b)}`;
    }
    case 'bin': {
      const p = PREC[n.op];
      const l = precOf(n.l) < p || (p === 2 && precOf(n.l) === 2) ? `(${print(n.l)})` : print(n.l);
      const r = precOf(n.r) <= p ? `(${print(n.r)})` : print(n.r);
      return `${l} ${n.op} ${r}`;
    }
  }
  throw new Error(`bad node ${n.k}`);
}
