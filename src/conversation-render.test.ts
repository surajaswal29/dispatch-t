import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { ToolCall, Turn } from './conversation-model.ts';
import { renderTurn, turnText } from './conversation-render.ts';

const edit: ToolCall = {
  type: 'tool',
  id: 'a',
  name: 'Edit',
  summary: '/r/src/a.ts',
  status: 'ok',
  output: 'updated',
  startedAt: '2026-01-01T00:00:00.000Z',
  endedAt: '2026-01-01T00:00:12.000Z',
  change: { path: '/r/src/a.ts', added: 2, removed: 1, lines: ['+a', '+b', '-c'] },
};

const turn: Turn = {
  id: 'turn-0',
  prompt: 'fix <b>it</b>',
  at: '2026-01-01T00:00:00.000Z',
  status: 'done',
  items: [{ type: 'thinking', ms: 4000 }, edit, { type: 'text', text: 'All **done**.' }],
};

const closed = () => false;

test('tool cards show name, input, state, time and file change', () => {
  const html = renderTurn(turn, closed);
  assert.match(html, /class="tool tool-ok"/);
  assert.match(html, /Edit/);
  assert.match(html, /\/r\/src\/a\.ts/);
  assert.match(html, /12s/);
  assert.match(html, /\+2/);
  assert.match(html, /−1/);
  assert.match(html, /data-open-path="\/r\/src\/a\.ts"/);
  assert.match(html, /<span class="diff-line add">\+a<\/span>/);
});

test('thinking shows only its duration', () => {
  assert.match(renderTurn(turn, closed), /Thinking · 4s/);
});

test('the prompt is escaped and the answer is Markdown', () => {
  const html = renderTurn(turn, closed);
  assert.doesNotMatch(html, /<b>it<\/b>/);
  assert.match(html, /<strong>done<\/strong>/);
});

test('open state comes from the caller', () => {
  assert.doesNotMatch(renderTurn(turn, closed), /<details[^>]* open/);
  const open = renderTurn(turn, (key) => key === 'turn:turn-0' || key === 'tool:a');
  assert.match(open, /<details class="turn[^"]*"[^>]* open/);
  assert.match(open, /<details class="tool tool-ok"[^>]* open/);
});

test('running and interrupted states are visible', () => {
  const running = renderTurn(
    { ...turn, status: 'running', items: [{ ...edit, status: 'running', endedAt: undefined }] },
    closed,
  );
  assert.match(running, /turn-running/);
  assert.match(running, /tool-running/);
  assert.match(renderTurn({ ...turn, status: 'interrupted' }, closed), /Interrupted/);
});

test('search text covers prompt, answers and tool inputs', () => {
  const text = turnText(turn);
  assert.match(text, /fix <b>it<\/b>/);
  assert.match(text, /All \*\*done\*\*/);
  assert.match(text, /\/r\/src\/a\.ts/);
});
