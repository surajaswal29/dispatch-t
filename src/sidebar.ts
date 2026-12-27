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

/** Changed files of the focused pane's repo; rows carry `data-index` into `git.files`. */
export function renderChanges(el: HTMLElement, git: GitInfo | null): void {
  const rows = (git?.files ?? []).map(
    (file, index) =>
      `<button class="change" data-index="${index}" title="${escapeHtml(file.path)}">` +
      `<span class="change-status s-${escapeHtml(file.status.replace('??', 'U'))}">${escapeHtml(file.status)}</span>` +
      `${escapeHtml(file.path)}</button>`,
  );
  setHtml(el, rows.join(''));
}
