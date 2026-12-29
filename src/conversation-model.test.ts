import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildTurns, durationLabel, pendingTool, type ToolCall, type TranscriptEvent } from './conversation-model.ts';

const t = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();

test('a prompt starts a turn and tool results pair with their calls', () => {
  const events: TranscriptEvent[] = [
    { kind: 'prompt', at: t(0), text: 'fix it' },
    { kind: 'thinking', at: t(1), ms: 4000 },
    { kind: 'tool_start', at: t(1), id: 'a', name: 'Edit', summary: '/r/a.ts' },
    { kind: 'tool_end', at: t(3), id: 'a', ok: true, output: 'ok' },
    { kind: 'file_change', at: t(3), tool_id: 'a', path: '/r/a.ts', added: 2, removed: 1, lines: ['+a', '+b', '-c'] },
    { kind: 'text', at: t(4), text: 'Done.' },
    { kind: 'turn_end', at: t(4), reason: 'end_turn' },
  ];
  const [turn] = buildTurns(events);
  assert.equal(turn.prompt, 'fix it');
  assert.equal(turn.status, 'done');
  assert.deepEqual(
    turn.items.map((item) => item.type),
    ['thinking', 'tool', 'text'],
  );
  const tool = turn.items[1] as ToolCall;
  assert.equal(tool.status, 'ok');
  assert.equal(tool.endedAt, t(3));
  assert.equal(tool.change?.added, 2);
});

test('an interrupt stops the turn and any tool still running', () => {
  const turns = buildTurns([
    { kind: 'prompt', at: t(0), text: 'go' },
    { kind: 'tool_start', at: t(1), id: 'a', name: 'Bash', summary: 'sleep 99' },
    { kind: 'interrupted', at: t(2) },
  ]);
  assert.equal(turns[0].status, 'interrupted');
  assert.equal((turns[0].items[0] as ToolCall).status, 'interrupted');
});

test('failed tools and turns in progress', () => {
  const turns = buildTurns([
    { kind: 'prompt', at: t(0), text: 'one' },
    { kind: 'tool_start', at: t(1), id: 'a', name: 'Bash', summary: 'false' },
    { kind: 'tool_end', at: t(2), id: 'a', ok: false, output: 'exit 1' },
    { kind: 'prompt', at: t(3), text: 'two' },
    { kind: 'tool_start', at: t(4), id: 'b', name: 'Read', summary: 'x' },
  ]);
  assert.equal(turns.length, 2);
  assert.equal((turns[0].items[0] as ToolCall).status, 'error');
  assert.equal(turns[1].status, 'running');
  assert.equal((turns[1].items[0] as ToolCall).status, 'running');
  assert.notEqual(turns[0].id, turns[1].id);
});

test('activity before the first prompt (a resumed session) gets its own turn', () => {
  const turns = buildTurns([{ kind: 'text', at: t(0), text: 'hello' }]);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].prompt, '');
});

test('durations read like a person would say them', () => {
  assert.equal(durationLabel(t(0), new Date(Date.parse(t(0)) + 400).toISOString()), '0.4s');
  assert.equal(durationLabel(t(0), t(12)), '12s');
  assert.equal(durationLabel(t(0), t(125)), '2m 5s');
  assert.equal(durationLabel('bad', t(1)), '');
});

test('the pending tool is the last call without a result', () => {
  assert.deepEqual(
    pendingTool([
      { kind: 'tool_start', at: t(0), id: 'a', name: 'Read', summary: 'x' },
      { kind: 'tool_end', at: t(1), id: 'a', ok: true, output: '' },
      { kind: 'tool_start', at: t(2), id: 'b', name: 'Bash', summary: 'rm -rf build' },
    ]),
    { name: 'Bash', summary: 'rm -rf build' },
  );
  assert.equal(pendingTool([{ kind: 'prompt', at: t(0), text: 'hi' }]), null);
});
