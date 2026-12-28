'use strict';

const { width } = require('./text.cjs');

function wrapWords(body, prefix, contPrefix, limit, tabWidth) {
  const words = body.split(/\s+/).filter(Boolean);
  const out = [];
  let cur = '';
  let pre = prefix;
  for (const word of words) {
    const cand = cur ? `${cur} ${word}` : word;
    if (cur && width(pre + cand, tabWidth) > limit) {
      out.push((pre + cur).trimEnd());
      pre = contPrefix;
      cur = word;
    } else {
      cur = cand;
    }
  }
  if (cur) out.push((pre + cur).trimEnd());
  return out;
}

function hangingIndent(body) {
  if (/^@\w+/.test(body)) return '  ';
  const list = body.match(/^([-*+]|\d+[.)])\s+/);
  return list ? ' '.repeat(list[0].length) : '';
}

/**
 * Returns replacement lines, or null when the line isn't safe to rewrap.
 *
 * A run of two or more spaces between words marks an aligned table or ASCII
 * art whose columns rewrapping would destroy, so `wrap` refuses those
 * outright and the line falls through to being reported instead.
 */
function fixLine(v, cfg) {
  if (v.trailing || v.noFix) return null;
  const t = v.text;
  const indentOf = (s) => s.match(/^\s*/)[0];
  const limit = cfg.measure === 'comment' ? cfg.max + width(indentOf(t), cfg.tabWidth) : cfg.max;
  const wrap = (body, pre, cont) => {
    if (/\S {2,}\S/.test(body)) return null;
    return wrapWords(body, pre, cont, limit, cfg.tabWidth);
  };
  let m;
  let res = null;

  if (v.kind === 'line' && (m = t.match(/^(\s*\/\/+\s?)(.*)$/))) {
    res = wrap(m[2], m[1], m[1] + hangingIndent(m[2]));
  } else if (v.kind === 'block') {
    if ((m = t.match(/^(\s*)\/\*(\*?)\s?(.*?)\s*\*\/\s*$/))) {
      res = wrap(m[3], `${m[1]} * `, `${m[1]} * ${hangingIndent(m[3])}`);
      res = res && [`${m[1]}/*${m[2]}`, ...res, `${m[1]} */`];
    } else if ((m = t.match(/^(\s*)\/\*(\*?)\s?(\S.*)$/))) {
      res = wrap(m[3], `${m[1]} * `, `${m[1]} * ${hangingIndent(m[3])}`);
      res = res && [`${m[1]}/*${m[2]}`, ...res];
    } else if ((m = t.match(/^(\s*)(\*\s?)?(.*?)\s*\*\/\s*$/)) && m[3]) {
      const pre = m[1] + (m[2] || '');
      res = wrap(m[3], pre, pre + hangingIndent(m[3]));
      res = res && [...res, `${m[1]}*/`];
    } else if ((m = t.match(/^(\s*\*)(\s*)(.*)$/)) && !t.includes('*/')) {
      const pre = m[1] + (m[2] || ' ');
      res = wrap(m[3], pre, pre + hangingIndent(m[3]));
    }
  }
  if (!res || res.length < 2) return null;
  if (res.some((l) => width(l, cfg.tabWidth) > limit)) return null;
  return res;
}

const COMMENT_LINE = /^\s*(\/\/|\/\*|\*)/;

/**
 * Replacement lines for an empty comment, or null when it isn't safe to touch.
 *
 * A comment sharing its line with code is refused outright: the finding records
 * only the comment, so deleting the line would take the statement with it.
 *
 * An empty `//` BETWEEN two comment lines is a paragraph break, not litter.
 * Deleting it runs the two paragraphs together, so it becomes a blank line -
 * which reads the same and satisfies the rule, since a blank line is not a
 * comment. Anywhere else the comment is simply removed.
 */
function fixEmpty(v, lines) {
  if (!v.alone || !v.span) return null;
  const [first, last] = v.span;
  const above = lines[first - 1];
  const below = lines[last + 1];
  const isSeparator = above !== undefined && below !== undefined
    && COMMENT_LINE.test(above) && COMMENT_LINE.test(below);
  return isSeparator ? [''] : [];
}

module.exports = { wrapWords, hangingIndent, fixLine, fixEmpty };
