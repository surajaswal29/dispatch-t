'use strict';

function width(str, tabWidth) {
  let w = 0;
  for (const ch of str) w += ch === '\t' ? tabWidth - (w % tabWidth) : 1;
  return w;
}

function lineStarts(src) {
  const starts = [0];
  for (let i = 0; i < src.length; i++) if (src.charCodeAt(i) === 10) starts.push(i + 1);
  return starts;
}

function lineOf(starts, offset) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid; else hi = mid - 1;
  }
  return lo;
}

/** Strips the comment punctuation so a rule sees only the prose. */
function bodyOf(seg) {
  return seg
    .replace(/^\/\/+/, '')
    .replace(/^\/\*+/, '')
    .replace(/\*\/\s*$/, '')
    .replace(/^\s*\*(?!\/)/, '')
    .trim();
}

function wordsOf(str) {
  return str.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean);
}

module.exports = { width, lineStarts, lineOf, bodyOf, wordsOf };
