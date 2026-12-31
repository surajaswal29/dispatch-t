import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { WorktreeStatus } from './api.ts';
import { findClashes } from './worktrees.ts';

const row = (branch: string, files: string[]): WorktreeStatus => ({
  path: `/r/${branch}`,
  branch,
  head: 'abc',
  changed: 0,
  ahead: 0,
  behind: 0,
  last_subject: '',
  last_time: 0,
  files,
});

test('clashes pair worktrees that share files, most shared first', () => {
  const a = row('a', ['x.ts', 'y.ts', 'z.ts']);
  const b = row('b', ['x.ts']);
  const c = row('c', ['y.ts', 'z.ts', 'q.ts']);
  const clashes = findClashes([a, b, c, row('d', [])]);
  assert.deepEqual(
    clashes.map((clash) => [clash.a.branch, clash.b.branch, clash.shared]),
    [
      ['a', 'c', ['y.ts', 'z.ts']],
      ['a', 'b', ['x.ts']],
    ],
  );
  assert.deepEqual(findClashes([b, row('e', ['other.ts'])]), []);
});
