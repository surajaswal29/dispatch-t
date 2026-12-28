'use strict';

const { lineOf } = require('./text.cjs');

/**
 * Locates the lines an edit just wrote, as [first, last] line pairs.
 *
 * This is a text search, not a diff: each edit's `new_string` is found with
 * `indexOf` in the post-edit file, and `replace_all` walks every occurrence.
 *
 * Returning null means "no ranges to narrow to", which callers read as the
 * whole file - the case for `Write` and for `scope: "file"`. An empty array
 * is the opposite and means nothing matched.
 */
function changedRanges(toolName, input, content, starts, scope) {
  if (scope === 'file' || toolName === 'Write') return null;
  const edits = toolName === 'MultiEdit'
    ? (input.edits || []).map((e) => ({ s: e.new_string, all: e.replace_all }))
    : [{ s: input.new_string, all: input.replace_all }];
  const ranges = [];
  for (const { s, all } of edits) {
    if (!s) continue;
    let idx = content.indexOf(s);
    while (idx !== -1) {
      ranges.push([lineOf(starts, idx), lineOf(starts, idx + s.length - 1)]);
      if (!all) break;
      idx = content.indexOf(s, idx + s.length);
    }
  }
  return ranges;
}

module.exports = { changedRanges };
