import type { GitInfo } from './api.ts';
import { escapeHtml, STATE_LABELS } from './bar.ts';
import { accountLimit, formatCost, levelClass, timeUntil } from './format.ts';
import type { TermPane } from './pane.ts';
import { setHtml } from './ui.ts';

const LIMIT_LABELS = { five_hour: '5h limit', seven_day: '7d limit' } as const;

/** Claude sessions across all tabs; rows carry `data-pane-id` for the click handler in main. */
export function renderSessions(el: HTMLElement, panes: TermPane[], active: TermPane | null): number {
  const sessions = panes.filter((p) => p.claude?.status || p.claude?.state);
  const rows = sessions.map((pane) => {
    const state = pane.claude?.state ?? 'idle';
    const status = pane.claude?.status;
    const ctx = status?.context_window?.used_percentage;
    const meta = [ctx === undefined ? '' : `ctx ${ctx}%`, formatCost(status?.cost?.total_cost_usd), pane.git?.branch];
    return `<button class="session ${pane === active ? 'active' : ''}" data-pane-id="${pane.id}" title="${escapeHtml(status?.session_name ?? '')}">
      <span class="tab-dot state-${state}"></span>
      <span class="session-name">${escapeHtml(pane.label)}<small>${escapeHtml(meta.filter(Boolean).join(' · '))}</small></span>
      <span class="session-state state-${state}">${STATE_LABELS[state]}</span>
    </button>`;
  });
  setHtml(el, rows.join(''));
  return sessions.length;
}

/**
 * Permission prompts waiting in any tab. Approve and Reject appear only once the tool is known,
 * so nothing is approved blind; Open jumps to the pane for the prompt's other choices.
 */
export function renderApprovals(
  el: HTMLElement,
  waiting: { pane: TermPane; tool: { name: string; summary: string } }[],
): void {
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

/**
 * Changed files of the focused pane's repo. Each row has a stage checkbox (`data-stage`) and the
 * file itself (`data-index`), both indexes into `git.files`; a half-staged file shows as mixed.
 */
export function renderChanges(el: HTMLElement, git: GitInfo | null): void {
  const rows = (git?.files ?? []).map((file, index) => {
    const checked = file.staged ? (file.unstaged ? 'mixed' : 'true') : 'false';
    const label = `${checked === 'true' ? 'Unstage' : 'Stage'} ${file.path}`;
    return (
      `<div class="change-row"><button class="stage-toggle" role="checkbox" aria-checked="${checked}" data-stage="${index}" title="${escapeHtml(label)}" aria-label="${escapeHtml(label)}"></button>` +
      `<button class="change" data-index="${index}" title="${escapeHtml(file.path)}">` +
      `<span class="change-status s-${escapeHtml(file.status.replace('??', 'U'))}">${escapeHtml(file.status)}</span>` +
      `<span class="change-path">${escapeHtml(file.path)}</span>${lineCounts(file.added, file.removed)}</button></div>`
    );
  });
  setHtml(el, rows.join(''));
}

/** `+12 −3`, leaving out a side that is zero. */
export function lineCounts(added: number, removed: number): string {
  const parts = [added ? `<b class="add">+${added}</b>` : '', removed ? `<b class="del">−${removed}</b>` : ''];
  return `<span class="line-counts">${parts.filter(Boolean).join(' ')}</span>`;
}

/** The account-wide 5-hour and 7-day limits, shown once instead of in every pane's bar. */
export function renderUsage(el: HTMLElement, panes: TermPane[], nowSeconds: number): void {
  const statuses = panes.map((pane) => pane.claude?.status);
  const rows = (['five_hour', 'seven_day'] as const).flatMap((window) => {
    const limit = accountLimit(statuses, window, nowSeconds);
    if (!limit) return [];
    const used = Math.round(limit.used_percentage);
    const reset = timeUntil(limit.resets_at, nowSeconds);
    return `<div class="usage-row ${levelClass(used, 70, 90)}">
      <span>${LIMIT_LABELS[window]}</span><span>${used}%${reset ? ` · resets in ${reset}` : ''}</span>
      <span class="usage-bar"><span style="width: ${Math.min(used, 100)}%"></span></span>
    </div>`;
  });
  el.hidden = rows.length === 0;
  setHtml(el, rows.join(''));
}
