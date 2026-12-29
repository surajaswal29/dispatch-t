/** Mirror of `Event` in `src-tauri/src/transcript.rs`. */
export type TranscriptEvent =
  | { kind: 'prompt'; at: string; text: string }
  | { kind: 'text'; at: string; text: string }
  | { kind: 'thinking'; at: string; ms: number }
  | { kind: 'tool_start'; at: string; id: string; name: string; summary: string }
  | { kind: 'tool_end'; at: string; id: string; ok: boolean; output: string }
  | { kind: 'file_change'; at: string; tool_id: string; path: string; added: number; removed: number; lines: string[] }
  | { kind: 'interrupted'; at: string }
  | { kind: 'turn_end'; at: string; reason: string };

export interface FileChange {
  path: string;
  added: number;
  removed: number;
  lines: string[];
}

export interface ToolCall {
  type: 'tool';
  id: string;
  name: string;
  summary: string;
  status: 'running' | 'ok' | 'error' | 'interrupted';
  output: string;
  startedAt: string;
  endedAt?: string;
  change?: FileChange;
}

export interface TextItem {
  type: 'text';
  text: string;
}

export interface ThinkingItem {
  type: 'thinking';
  ms: number;
}

export type TurnItem = TextItem | ThinkingItem | ToolCall;

export interface Turn {
  /** Position-based, stable while the transcript only grows (a reset rebuilds everything). */
  id: string;
  prompt: string;
  at: string;
  items: TurnItem[];
  status: 'running' | 'done' | 'interrupted';
}

/**
 * Groups transcript events into turns, one per prompt. Activity before the first prompt (the
 * tail of a resumed session) gets a turn with an empty prompt. New activity after `turn_end`
 * reopens the turn, because Claude can continue on its own (hook feedback, background tasks).
 */
export function buildTurns(events: TranscriptEvent[]): Turn[] {
  const turns: Turn[] = [];
  const tools = new Map<string, ToolCall>();
  const startTurn = (prompt: string, at: string): Turn => {
    const turn: Turn = { id: `turn-${turns.length}`, prompt, at, items: [], status: 'running' };
    turns.push(turn);
    return turn;
  };
  const current = (at: string) => turns[turns.length - 1] ?? startTurn('', at);

  for (const event of events) {
    switch (event.kind) {
      case 'prompt':
        startTurn(event.text, event.at);
        break;
      case 'text':
      case 'thinking': {
        const turn = current(event.at);
        turn.items.push(
          event.kind === 'text' ? { type: 'text', text: event.text } : { type: 'thinking', ms: event.ms },
        );
        if (turn.status === 'done') turn.status = 'running';
        break;
      }
      case 'tool_start': {
        const tool: ToolCall = {
          type: 'tool',
          id: event.id,
          name: event.name,
          summary: event.summary,
          status: 'running',
          output: '',
          startedAt: event.at,
        };
        tools.set(event.id, tool);
        const turn = current(event.at);
        turn.items.push(tool);
        if (turn.status === 'done') turn.status = 'running';
        break;
      }
      case 'tool_end': {
        const tool = tools.get(event.id);
        if (!tool) break;
        tool.status = event.ok ? 'ok' : 'error';
        tool.output = event.output;
        tool.endedAt = event.at;
        break;
      }
      case 'file_change': {
        const tool = tools.get(event.tool_id);
        if (tool) tool.change = { path: event.path, added: event.added, removed: event.removed, lines: event.lines };
        break;
      }
      case 'interrupted': {
        const turn = current(event.at);
        turn.status = 'interrupted';
        for (const item of turn.items)
          if (item.type === 'tool' && item.status === 'running') item.status = 'interrupted';
        break;
      }
      case 'turn_end':
        current(event.at).status = 'done';
        break;
    }
  }
  return turns;
}

export function durationLabel(startIso: string, endIso: string): string {
  const ms = Date.parse(endIso) - Date.parse(startIso);
  return Number.isNaN(ms) || ms < 0 ? '' : msLabel(ms);
}

export function msLabel(ms: number): string {
  if (ms < 1000) return `${(ms / 1000).toFixed(1)}s`;
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

/** The latest tool call with no result yet: what a permission prompt is asking about. */
export function pendingTool(events: TranscriptEvent[]): { name: string; summary: string } | null {
  const finished = new Set<string>();
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.kind === 'tool_end') finished.add(event.id);
    if (event.kind === 'tool_start' && !finished.has(event.id)) return { name: event.name, summary: event.summary };
  }
  return null;
}
