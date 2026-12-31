import assert from 'node:assert/strict';
import { test } from 'node:test';

import { blockStatus, formatDuration, jumpTarget, outputText, parseCommandMark, runningStatus } from './blocks.ts';

test('reads command start and end marks', () => {
  assert.deepEqual(parseCommandMark('C'), { kind: 'start' });
  assert.deepEqual(parseCommandMark('D;0'), { kind: 'end', exitCode: 0 });
  assert.deepEqual(parseCommandMark('D;130'), { kind: 'end', exitCode: 130 });
  assert.deepEqual(parseCommandMark('D;abc'), { kind: 'end', exitCode: null });
  assert.deepEqual(parseCommandMark('D'), { kind: 'end', exitCode: null });
  assert.equal(parseCommandMark('A'), null);
});

test('formats how long a command ran', () => {
  assert.equal(formatDuration(180), '0.2s');
  assert.equal(formatDuration(9_940), '9.9s');
  assert.equal(formatDuration(12_400), '12s');
  assert.equal(formatDuration(125_000), '2m 5s');
});

test('shows time and result', () => {
  assert.equal(blockStatus(0, 180), '0.2s ✓');
  assert.equal(blockStatus(1, 1_400), '1.4s ✗ 1');
  assert.equal(blockStatus(null, 1_400), '1.4s');
});

test('counts whole seconds while a command runs', () => {
  assert.equal(runningStatus(400), 'running 0s');
  assert.equal(runningStatus(12_900), 'running 12s');
  assert.equal(runningStatus(125_000), 'running 2m 5s');
});

test('joins wrapped rows and drops trailing blank rows', () => {
  const rows = [
    { isWrapped: false, text: 'first part ' },
    { isWrapped: true, text: 'continued' },
    { isWrapped: false, text: 'second' },
    { isWrapped: false, text: '' },
  ];
  const buffer = {
    getLine: (y: number) => rows[y] && { isWrapped: rows[y].isWrapped, translateToString: () => rows[y].text },
  };
  assert.equal(outputText(buffer, 0, 4), 'first part continued\nsecond');
});

test('jumps to the nearest command row above or below the viewport top', () => {
  const rows = [3, 10, 25];
  assert.equal(jumpTarget(rows, 10, -1), 3);
  assert.equal(jumpTarget(rows, 10, 1), 25);
  assert.equal(jumpTarget(rows, 12, -1), 10);
  assert.equal(jumpTarget(rows, 2, -1), null);
  assert.equal(jumpTarget(rows, 25, 1), null);
  assert.equal(jumpTarget([], 0, 1), null);
});
