'use strict';

const { REGEX_KEYWORDS } = require('./constants.cjs');

/**
 * Finds comment ranges while skipping strings, template literals and regex
 * literals, so `"http://x"` or `/\/\//` are not mistaken for comments.
 *
 * Also records every code-level brace offset, which the body-prose and
 * marker-orphan rules replay to recover the enclosing block. Braces that
 * merely open or close a `${}` interpolation are left out, since they are
 * not blocks in the source.
 */
function findComments(src, jsLike) {
  const comments = [];
  const braces = [];
  const n = src.length;
  const templateStack = [];
  let braceDepth = 0;
  let lastSig = '';
  let lastWord = '';
  let i = 0;

  const scanTemplate = (j) => {
    while (j < n) {
      const ch = src[j];
      if (ch === '\\') { j += 2; continue; }
      if (ch === '`') { lastSig = '`'; lastWord = ''; return j + 1; }
      if (ch === '$' && src[j + 1] === '{') {
        templateStack.push(braceDepth);
        lastSig = '{';
        lastWord = '';
        return j + 2;
      }
      j++;
    }
    return n;
  };

  const regexAllowed = () => lastSig === '' || '(,=:[!&|?{};+-*%<>~^'.includes(lastSig)
    || (lastSig === 'a' && REGEX_KEYWORDS.has(lastWord));

  while (i < n) {
    const c = src[i];
    const d = src[i + 1];

    if (c === '/' && d === '/') {
      const e = src.indexOf('\n', i);
      const end = e === -1 ? n : e;
      comments.push({ kind: 'line', start: i, end });
      i = end;
      continue;
    }
    if (c === '/' && d === '*') {
      const e = src.indexOf('*/', i + 2);
      const end = e === -1 ? n : e + 2;
      comments.push({ kind: 'block', start: i, end });
      i = end;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && src[j] !== c && src[j] !== '\n') j += src[j] === '\\' ? 2 : 1;
      i = j + 1;
      lastSig = c;
      lastWord = '';
      continue;
    }
    if (jsLike && c === '`') { i = scanTemplate(i + 1); continue; }
    if (jsLike && c === '/' && regexAllowed()) {
      let j = i + 1;
      let inClass = false;
      let ok = false;
      while (j < n && src[j] !== '\n') {
        const ch = src[j];
        if (ch === '\\') { j += 2; continue; }
        if (ch === '[') inClass = true;
        else if (ch === ']') inClass = false;
        else if (ch === '/' && !inClass) { ok = true; break; }
        j++;
      }
      if (ok) {
        j++;
        while (j < n && /[a-z]/i.test(src[j])) j++;
        i = j;
        lastSig = 'a';
        lastWord = '';
        continue;
      }
    }
    if (/[A-Za-z0-9_$]/.test(c)) {
      let j = i;
      while (j < n && /[A-Za-z0-9_$]/.test(src[j])) j++;
      lastWord = src.slice(i, j);
      lastSig = 'a';
      i = j;
      continue;
    }
    if (c === '{') {
      braces.push({ off: i, open: true });
      braceDepth++;
    }
    if (c === '}') {
      if (templateStack.length && templateStack[templateStack.length - 1] === braceDepth) {
        templateStack.pop();
        i = scanTemplate(i + 1);
        continue;
      }
      braces.push({ off: i, open: false });
      braceDepth--;
    }
    if (!/\s/.test(c)) { lastSig = c; lastWord = ''; }
    i++;
  }
  return { comments, braces };
}

module.exports = { findComments };
