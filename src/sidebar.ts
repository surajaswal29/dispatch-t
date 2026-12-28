import { GitInfo } from './api.ts';
import { escapeHtml, STATE_LABELS } from './bar.ts';
import { TermPane } from './pane.ts';
import { setHtml } from './ui.ts';

/** Claude sessions across all tabs; rows carry `data-pane-id` for the click handler in main. */
export function renderSessions(el: HTMLElement, panes: TermPane[], active: TermPane | null): number {
  const sessions = panes.filter((p) => p.claude?.status || p.claude?.state);
  const rows = sessions.map((pane) => {
    const state = pane.claude?.state ?? 'idle';
    const ctx = pane.claude?.status?.context_window?.used_percentage;
    return `<button class="session ${pane === active ? 'active' : ''}" data-pane-id="${pane.id}">
      <span class="tab-dot state-${state}"></span>
      <span class="session-name">${escapeHtml(pane.label)}<small>${escapeHtml(pane.claude?.status?.session_name ?? '')}</small></span>
      <span class="session-meta">${STATE_LABELS[state]}${ctx === undefined ? '' : ` · ${ctx}%`}</span>
    </button>`;
  });
  setHtml(el, rows.join(''));
  return sessions.length;
}

/**
 * Permission prompts waiting in any tab. Approve and Reject appear only once the tool is known,
 * so nothing is approved blind; Open jumps to the pane for the prompt's other choices.
 */
export function renderApprovals(el: HTMLElement, waiting: { pane: TermPane; tool: { name: string; summary: string } }[]): void {
  const cards = waiting.map(({ pane, tool }) => {
    const where = [pane.label, pane.git?.branch].filter(Boolean).join(' · ');
    const answers = tool.name
      ? '<button type="button" class="primary" data-approval="approve">Approve</button><button type="button" data-approval="reject">Reject</button>'
      : '';
    return `<div class="approval" data-pane-id="${pane.id}">
      <div class="approval-head"><b>${escapeHtml(tool.name || 'Permission needed')}</b><span>${escapeHtml(where)}</span></div>
      ${tool.summary ? `<pre class="approval-detail">${escapeHtml(tool.summary)}</pre>` : ''}
      <div class="permission-actions">${answers}<button type="button" data-approval="open">Open</button></div>
    </div>`;
  });
  el.hidden = cards.length === 0;
  setHtml(el, cards.length ? `<h2>Needs approval ${cards.length}</h2>${cards.join('')}` : '');
}

/** Changed files of the focused pane's repo; rows carry `data-index` into `git.files`. */
export function renderChanges(el: HTMLElement, git: GitInfo | null): void {
  const rows = (git?.files ?? []).map(
    (file, index) =>
      `<button class="change" data-index="${index}" title="${escapeHtml(file.path)}">` +
      `<span class="change-status s-${escapeHtml(file.status.replace('??', 'U'))}">${escapeHtml(file.status)}</span>` +
      `<span class="change-path">${escapeHtml(file.path)}</span>${lineCounts(file.added, file.removed)}</button>`,
  );
  setHtml(el, rows.join(''));
}

/** `+12 −3`, leaving out a side that is zero. */
export function lineCounts(added: number, removed: number): string {
  const parts = [added ? `<b class="add">+${added}</b>` : '', removed ? `<b class="del">−${removed}</b>` : ''];
  return `<span class="line-counts">${parts.filter(Boolean).join(' ')}</span>`;
}

