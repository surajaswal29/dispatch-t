import { durationLabel, msLabel, type ToolCall, type Turn, type TurnItem } from './conversation-model.ts';
import { escapeHtml } from './format.ts';
import { renderMarkdown } from './markdown.ts';

const TOOL_ICONS: Record<string, string> = {
  Bash: 'bi-terminal',
  Read: 'bi-file-earmark-text',
  Edit: 'bi-pencil-square',
  MultiEdit: 'bi-pencil-square',
  NotebookEdit: 'bi-pencil-square',
  Write: 'bi-file-earmark-plus',
  Grep: 'bi-search',
  Glob: 'bi-search',
  Agent: 'bi-diagram-3',
  Task: 'bi-diagram-3',
  WebFetch: 'bi-globe',
  WebSearch: 'bi-globe',
  TodoWrite: 'bi-list-check',
};
const TOOL_STATES: Record<ToolCall['status'], string> = {
  running: 'running',
  ok: '',
  error: 'failed',
  interrupted: 'interrupted',
};
const TURN_STATES: Record<Turn['status'], string> = { running: 'Working', done: '', interrupted: 'Interrupted' };
/** Answers longer than this start folded, with a "Show more" button. */
const LONG_TEXT_CHARS = 2500;

const markdownCache = new Map<string, string>();
function markdown(text: string): string {
  let html = markdownCache.get(text);
  if (html === undefined) {
    html = renderMarkdown(text);
    markdownCache.set(text, html);
  }
  return html;
}

const openAttr = (open: boolean) => (open ? ' open' : '');

function renderDiff(lines: string[]): string {
  const rows = lines.map((line) => {
    const kind = line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : 'ctx';
    return `<span class="diff-line ${kind}">${escapeHtml(line)}</span>`;
  });
  return `<pre class="diff">${rows.join('')}</pre>`;
}

function renderTool(tool: ToolCall, isOpen: (key: string) => boolean): string {
  const { change } = tool;
  const duration = tool.endedAt ? durationLabel(tool.startedAt, tool.endedAt) : '';
  const stats = change
    ? `<span class="tool-diff"><b class="add">+${change.added}</b> <b class="del">−${change.removed}</b></span>`
    : '';
  const actions = change
    ? `<div class="tool-actions"><button type="button" data-open-path="${escapeHtml(change.path)}"><i class="bi bi-box-arrow-up-right" aria-hidden="true"></i> Open file</button></div>${renderDiff(change.lines)}`
    : '';
  const output = tool.output ? `<pre class="tool-output">${escapeHtml(tool.output)}</pre>` : '';
  const body = actions || output ? `<div class="tool-body">${actions}${output}</div>` : '';
  return `<details class="tool tool-${tool.status}" data-key="tool:${escapeHtml(tool.id)}"${openAttr(isOpen(`tool:${tool.id}`))}>
    <summary><i class="bi ${TOOL_ICONS[tool.name] ?? 'bi-tools'}" aria-hidden="true"></i><span class="tool-name">${escapeHtml(tool.name)}</span><span class="tool-summary">${escapeHtml(tool.summary)}</span>${stats}<span class="tool-time">${duration}</span><span class="tool-state">${TOOL_STATES[tool.status]}</span></summary>${body}
  </details>`;
}

function renderItem(item: TurnItem, key: string, isOpen: (key: string) => boolean): string {
  if (item.type === 'tool') return renderTool(item, isOpen);
  if (item.type === 'thinking') {
    return `<div class="thinking"><i class="bi bi-lightbulb" aria-hidden="true"></i> Thinking${item.ms ? ` · ${msLabel(item.ms)}` : ''}</div>`;
  }
  if (item.text.length <= LONG_TEXT_CHARS) return `<div class="msg">${markdown(item.text)}</div>`;
  const expanded = isOpen(key);
  return `<div class="msg long${expanded ? '' : ' folded'}">${markdown(item.text)}</div>
    <button type="button" class="msg-more" data-toggle="${key}">${expanded ? 'Show less' : 'Show more'}</button>`;
}

/**
 * One turn as HTML: the prompt as its header, then thinking, tool cards and answers in order.
 * `isOpen` answers for `turn:<id>`, `tool:<id>` and long-text keys, so the view keeps what the
 * user expanded across re-renders.
 */
export function renderTurn(turn: Turn, isOpen: (key: string) => boolean): string {
  const tools = turn.items.filter((item) => item.type === 'tool').length;
  const meta = [tools ? `${tools} tool${tools === 1 ? '' : 's'}` : '', TURN_STATES[turn.status]]
    .filter(Boolean)
    .join(' · ');
  const items = turn.items.map((item, index) => renderItem(item, `text:${turn.id}:${index}`, isOpen)).join('');
  return `<details class="turn turn-${turn.status}" data-key="turn:${turn.id}"${openAttr(isOpen(`turn:${turn.id}`))}>
    <summary class="turn-head"><span class="turn-dot"></span><span class="turn-prompt">${turn.prompt ? escapeHtml(turn.prompt) : '<em>Earlier in this session</em>'}</span><span class="turn-meta">${meta}</span></summary>
    <div class="turn-body">${items}</div>
  </details>`;
}

/** Everything a search should match in a turn. */
export function turnText(turn: Turn): string {
  const parts = turn.items.map((item) =>
    item.type === 'text' ? item.text : item.type === 'tool' ? `${item.name} ${item.summary}` : '',
  );
  return [turn.prompt, ...parts].join('\n');
}

/** The assistant's answer in the last turn, for "Copy response". */
export function lastResponse(turns: Turn[]): string {
  const last = turns[turns.length - 1];
  return last ? last.items.flatMap((item) => (item.type === 'text' ? [item.text] : [])).join('\n\n') : '';
}
