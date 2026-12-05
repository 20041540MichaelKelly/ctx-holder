// Structural parsing with regular expressions and brace / indentation matching. No
// tree-sitter, no models. Good enough to find definitions, their signatures and bodies,
// and (for JS/TS, Python and Go, the benchmarked languages) the file's imports.
// Java, Kotlin, C#, Rust, Swift, PHP, Scala and C/C++ get definitions and bodies only
// ('brace' family): no import graph, and no benchmark yet.

export const BRACE_EXT = /\.(java|kt|kts|cs|rs|swift|php|scala|c|cc|cpp|cxx|h|hh|hpp)$/;

export function langOf(path) {
  if (/\.(m|c)?jsx?$|\.tsx?$/.test(path)) return 'js';
  if (/\.py$/.test(path)) return 'py';
  if (/\.go$/.test(path)) return 'go';
  if (BRACE_EXT.test(path)) return 'brace';
  return null;
}

const CONTROL = new Set(['if', 'for', 'while', 'switch', 'catch', 'with', 'return', 'function', 'else', 'do', 'try', 'typeof', 'await', 'new', 'super']);
// Class arrow properties and object-literal methods:  handler = async (c) => {   |   name: function (a) {   |   name: (a) => {
const JS_PROP_FN = /^\s+(?:(?:static|async|public|private|protected|readonly|override)\s+)*(#?[A-Za-z_$][\w$]*)\s*(?:\?)?\s*(?::\s*[^=]*?)?[:=]\s*(?:async\s+)?(?:function\b[^{]*|\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>)\s*\{\s*$/;
// Test blocks are named by their description string: describe('router', () => {
const JS_TEST = /^\s*(?:describe|it|test|context|suite)(?:\.\w+)?\s*\(\s*(['"`])(.{1,80}?)\1/;

const JS_DEF = [
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*[(<]/,
  /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+)?(?:declare\s+)?(?:interface|enum)\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>)/,
  /^\s*(?:module\.)?(?:exports\.)?([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*=\s*(?:async\s+)?function\b/,
];
// Methods inside classes / object literals: name(args) {   (not control keywords)
const JS_METHOD = /^\s+(?:(?:static|async|public|private|protected|readonly|override|get|set)\s+)*\*?\s*(#?[A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\([^;]*\)\s*(?::\s*[^{;]+)?\{\s*$/;

const GO_DEF = [
  /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*[(\[]/,
  /^type\s+([A-Za-z_]\w*)\s+(?:struct|interface)\b/,
];

const PY_DEF = /^(\s*)(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)/;

// Other brace languages: types, then functions/methods.
const MODS = '(?:(?:public|private|protected|internal|static|final|abstract|sealed|open|override|virtual|async|suspend|inline|data|partial|readonly|unsafe|extern|const|mutating|fileprivate|pub(?:\\([^)]*\\))?|default|synchronized|native|operator|infix|tailrec|external|@[\\w.]+(?:\\([^)]*\\))?)\\s+)*';
const BRACE_DEF = [
  new RegExp('^\\s*' + MODS + '(?:class|interface|enum|record|struct|trait|object|protocol|extension|mod|union|namespace)\\s+([A-Za-z_]\\w*)'),
  /^\s*impl(?:<[^>]*>)?\s+(?:[\w:<>, ]+\s+for\s+)?([A-Za-z_][\w:]*)/,
  new RegExp('^\\s*' + MODS + '(?:fn|fun|func|function|def)\\s+(?:<[^>]*>\\s*)?(?:[\\w.]+\\.)?([A-Za-z_]\\w*)\\s*[(<\\[]'),
  // Java/C#/C++ style: return type then name(  — line ends with '{' or ')' (body brace on next line)
  /^\s*(?:[\w@<>\[\],.?*&:~]+\s+)+[*&]*([A-Za-z_~][\w:~]*)\s*\([^;]*\)\s*(?:const\s*)?(?:noexcept\s*)?(?:throws\s+[\w., ]+)?(?:->\s*[\w:<>*& ]+)?\s*(?:\{\s*)?$/,
];
const BRACE_CONTROL = new Set([...CONTROL, 'elif', 'foreach', 'using', 'lock', 'synchronized', 'match', 'when', 'guard', 'sizeof', 'defer', 'unsafe', 'loop', 'return', 'throw', 'new', 'delete', 'else']);

/** Index of the line holding the brace that closes the '{' at (startLine, startCol), skipping strings and comments. */
function matchBrace(lines, startLine, startCol = 0) {
  let depth = 0, seen = false, inBlock = false, quote = null;
  for (let i = startLine; i < lines.length; i++) {
    const s = lines[i];
    for (let j = i === startLine ? startCol : 0; j < s.length; j++) {
      const c = s[j], n = s[j + 1];
      if (inBlock) { if (c === '*' && n === '/') { inBlock = false; j++; } continue; }
      if (quote) {
        if (c === '\\') { j++; continue; }
        if (c === quote) quote = null;
        continue;
      }
      if (c === '/' && n === '/') break;
      if (c === '/' && n === '*') { inBlock = true; j++; continue; }
      if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
      if (c === '{') { depth++; seen = true; }
      else if (c === '}') { depth--; if (seen && depth === 0) return i; }
    }
    if (quote && quote !== '`') quote = null; // unterminated simple string: reset at EOL
    if (!seen && i - startLine > 6) return -1; // signature too long / no body
  }
  return -1;
}

/**
 * Where the body opens: the first line (within 8) whose code ends with '{' — this skips
 * braces inside TypeScript generics like <E extends Env = {}>. Falls back to the first
 * '{' on the start line (one-liners). Returns [line, col] or null.
 */
function bodyBrace(lines, start) {
  for (let i = start; i < Math.min(lines.length, start + 8); i++) {
    const code = lines[i].replace(/\/\/.*$/, '').trimEnd();
    if (code.endsWith('{')) return [i, code.length - 1];
    // a one-line definition (struct S { a: u8 } / function f() { return 1 }): its own braces
    if (i === start && code.includes('{') && /\}[;,)]*$/.test(code)) return [i, code.indexOf('{')];
    if (i > start && /[;}]\s*$/.test(code) && !code.includes('{')) break;
  }
  const c = lines[start].indexOf('{');
  return c >= 0 ? [start, c] : null;
}

function parseBraceLang(lines, lang) {
  const defs = [];
  const patterns = lang === 'go' ? GO_DEF : lang === 'brace' ? BRACE_DEF : JS_DEF;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let name = null;
    for (const re of patterns) { const m = line.match(re); if (m) { name = m[1]; break; } }
    if (name && lang === 'brace' && BRACE_CONTROL.has(name)) name = null;
    if (!name && lang === 'js') {
      const m = line.match(JS_METHOD) || line.match(JS_PROP_FN);
      if (m && !CONTROL.has(m[1])) name = m[1];
      else { const t = line.match(JS_TEST); if (t) name = t[2]; }
    }
    if (!name) continue;
    const bb = bodyBrace(lines, i);
    if (!bb) { defs.push({ name, start: i, sigEnd: i, end: i }); continue; }
    const end = matchBrace(lines, bb[0], bb[1]);
    if (end < 0) { defs.push({ name, start: i, sigEnd: i, end: i }); continue; }
    defs.push({ name, start: i, sigEnd: bb[0], end });
  }
  return defs;
}

function parsePython(lines) {
  const defs = [];
  const indentOf = (s) => s.match(/^\s*/)[0].replace(/\t/g, '    ').length;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(PY_DEF);
    if (!m) continue;
    const ind = indentOf(lines[i]);
    let sigEnd = i;
    while (sigEnd < lines.length - 1 && !/:\s*(#.*)?$/.test(lines[sigEnd])) sigEnd++;
    let end = sigEnd;
    for (let j = sigEnd + 1; j < lines.length; j++) {
      const t = lines[j];
      if (!t.trim() || /^\s*#/.test(t)) continue;
      if (indentOf(t) <= ind) break;
      end = j;
    }
    defs.push({ name: m[2], start: i, sigEnd, end });
  }
  return defs;
}

function parseImports(text, lang) {
  const out = [];
  if (lang === 'js') {
    for (const m of text.matchAll(/(?:import|export)\s[^'"`;]*?from\s*['"]([^'"]+)['"]/g)) out.push(m[1]);
    for (const m of text.matchAll(/import\s*['"]([^'"]+)['"]/g)) out.push(m[1]);
    for (const m of text.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)) out.push(m[1]);
    for (const m of text.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)/g)) out.push(m[1]);
  } else if (lang === 'py') {
    for (const m of text.matchAll(/^\s*from\s+(\.*[\w.]*)\s+import\s+([^\n#]+)/gm)) {
      const mod = m[1];
      if (/^\.+$/.test(mod)) for (const n of m[2].replace(/[()]/g, '').split(',')) out.push(mod + n.trim().split(/\s+/)[0]);
      else out.push(mod);
    }
    for (const m of text.matchAll(/^\s*import\s+([\w.]+)/gm)) out.push(m[1]);
  } else if (lang === 'go') {
    for (const m of text.matchAll(/import\s+(?:\w+\s+)?"([^"]+)"/g)) out.push(m[1]);
    for (const b of text.matchAll(/import\s*\(([\s\S]*?)\)/g)) for (const m of b[1].matchAll(/"([^"]+)"/g)) out.push(m[1]);
  }
  return [...new Set(out)];
}

/**
 * Parse a source file into definitions with parent/child structure.
 * Leaf definitions (no nested definitions) are the units whose bodies can be elided.
 */
export function parseFile(path, text) {
  const lang = langOf(path);
  const lines = text.split('\n');
  let defs = lang === 'py' ? parsePython(lines) : lang ? parseBraceLang(lines, lang) : [];
  // Drop defs nested inside a single-line def or overlapping oddly; sort by start.
  defs.sort((a, b) => a.start - b.start || b.end - a.end);
  // containment tree
  const stack = [];
  for (const d of defs) {
    d.children = [];
    while (stack.length && stack.at(-1).end < d.start) stack.pop();
    d.parent = stack.length ? stack.at(-1) : null;
    if (d.parent && d.end > d.parent.end) d.end = d.parent.end; // clamp
    if (d.parent) d.parent.children.push(d);
    stack.push(d);
  }
  return { path, lang, lines, defs, imports: lang ? parseImports(text, lang) : [] };
}
