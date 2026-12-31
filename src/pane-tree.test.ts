import assert from 'node:assert/strict';
import { test } from 'node:test';

import { leaves, type PaneNode, removeAt, splitAt } from './pane-tree.ts';

test('splitting halves only the focused pane, and the other direction nests', () => {
  let root: PaneNode<string> = { dir: 'horizontal', children: ['a', 'b'], sizes: [70, 30] };
  root = splitAt(root, 'a', 'c', 'horizontal');
  assert.deepEqual(root, { dir: 'horizontal', children: ['a', 'c', 'b'], sizes: [35, 35, 30] });
  root = splitAt(root, 'c', 'd', 'vertical');
  assert.deepEqual(root, {
    dir: 'horizontal',
    children: ['a', { dir: 'vertical', children: ['c', 'd'], sizes: [50, 50] }, 'b'],
    sizes: [35, 35, 30],
  });
  assert.deepEqual(leaves(root), ['a', 'c', 'd', 'b']);
  assert.deepEqual(splitAt('a', 'a', 'b', 'vertical'), { dir: 'vertical', children: ['a', 'b'], sizes: [50, 50] });
});

test('closing gives the space and focus to the neighbour and drops one-pane splits', () => {
  const root: PaneNode<string> = {
    dir: 'horizontal',
    children: ['a', { dir: 'vertical', children: ['c', 'd'], sizes: [40, 60] }, 'b'],
    sizes: [20, 50, 30],
  };
  let result = removeAt(root, 'b');
  assert.equal(result.next, 'd');
  result = removeAt(result.root!, 'a');
  assert.equal(result.next, 'c');
  assert.deepEqual(result.root, { dir: 'vertical', children: ['c', 'd'], sizes: [40, 60] });
  result = removeAt(result.root!, 'c');
  assert.deepEqual(result, { root: 'd', next: 'd' });
  assert.deepEqual(removeAt('d', 'd'), { root: null, next: null });
});

test('a split left alone inside a split of the same direction merges into it', () => {
  const root: PaneNode<string> = {
    dir: 'horizontal',
    children: [
      'a',
      {
        dir: 'vertical',
        children: ['b', { dir: 'horizontal', children: ['c', 'd'], sizes: [50, 50] }],
        sizes: [50, 50],
      },
    ],
    sizes: [40, 60],
  };
  assert.deepEqual(removeAt(root, 'b').root, { dir: 'horizontal', children: ['a', 'c', 'd'], sizes: [40, 30, 30] });
});
