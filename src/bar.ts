import type { ClaudeState, PrInfo } from './api.ts';
import { cacheMinutesLeft, escapeHtml, formatCost, levelClass, shortenHome } from './format.ts';
import type { TermPane } from './pane.ts';

const CHECK_ICONS: Record<PrInfo['checks'], string> = { '': '', pass: '✓', pending: '●', fail: '✗' };
const REVIEW_LABELS: Record<string, string> = {
  APPROVED: 'approved',
  CHANGES_REQUESTED: 'changes requested',
  REVIEW_REQUIRED: 'review needed',
};
export const STATE_LABELS: Record<ClaudeState, string> = {
  working: 'working',
  needs_you: 'needs you',
  done: 'done',
  idle: 'idle',
};

export { escapeHtml };

function item(className: string, html: string, title = ''): string {
  return `<span class="item ${className}" title="${escapeHtml(title)}">${html}</span>`;
}

function prItem(pr: PrInfo): string {
  const parts = [`PR #${pr.number}`, CHECK_ICONS[pr.checks]];
  if (pr.state !== 'OPEN') parts.push(pr.state.toLowerCase());
  else if (REVIEW_LABELS[pr.review]) parts.push(REVIEW_LABELS[pr.review]);
  const label = escapeHtml(parts.filter(Boolean).join(' '));
  return `<button class="item pr checks-${pr.checks || 'none'}" data-url="${escapeHtml(pr.url)}" title="${escapeHtml(pr.title)}">${label}</button>`;
}

/** The info row under a pane: folder, git and PR on the left, Claude on the right. */
export function renderBar(pane: TermPane, home: string, nowSeconds: number): string {
  const left = [item('dir', escapeHtml(shortenHome(pane.cwd, home)))];
  const { git, pr } = pane;
  if (git?.branch) left.push(item('branch', `⎇ ${escapeHtml(git.branch)}`));
  if (git?.ahead || git?.behind) {
    const sync = [git.ahead ? `↑${git.ahead}` : '', git.behind ? `↓${git.behind}` : ''].filter(Boolean).join(' ');
    left.push(item('sync', sync, 'Commits ahead / behind the upstream branch'));
  }
  if (git?.stash) left.push(item('stash', `stash ${git.stash}`, 'Stashed changes'));
  if (git?.files.length) {
    left.push(
      item('diff', `${git.files.length} · <b class="add">+${git.added}</b> <b class="del">−${git.removed}</b>`),
    );
  }
  if (pr) left.push(prItem(pr));
  if (pane.showingChat || pane.claude || pane.sessionId) {
    const label = pane.showingChat ? 'Terminal' : 'Conversation';
    left.push(`<button class="item view-toggle" data-action="toggle-view" title="Switch view (⌘E)">${label}</button>`);
  }

  const right: string[] = [];
  const status = pane.claude?.status;
  if (status) {
    const model = [status.model?.display_name, status.effort?.level].filter(Boolean).join(' · ');
    if (model) right.push(item('model', escapeHtml(model)));
    const ctx = status.context_window?.used_percentage;
    if (ctx !== undefined) right.push(item(`ctx ${levelClass(ctx, 60, 85)}`, `ctx ${ctx}%`, 'Context window used'));
    const cost = formatCost(status.cost?.total_cost_usd);
    if (cost) right.push(item('cost', cost, 'Session cost'));
    const cacheLeft = cacheMinutesLeft(status.prompt_cache?.expires_at, nowSeconds);
    right.push(
      cacheLeft === null
        ? item('cache cold', 'cache cold', 'Next message rebuilds the prompt cache')
        : item(
            `cache ${cacheLeft <= 5 ? 'warn' : ''}`,
            `cache ${cacheLeft}m`,
            'Minutes until the prompt cache expires',
          ),
    );
  }
  const state = pane.claude?.state;
  if (state && state !== 'idle') right.push(item(`state state-${state}`, STATE_LABELS[state]));

  return `<div class="bar-left">${left.join('')}</div><div class="bar-right">${right.join('')}</div>`;
}

/** The strip above the bar while a prompt waits for Claude to finish; clicks are handled in main. */
export function renderQueue(pane: TermPane): string {
  if (!pane.queuedPrompt) return '';
  return `<span class="queue-label">Queued</span>
    <button class="queue-text" data-action="queue-edit" title="Edit (sent when Claude is done)">${escapeHtml(pane.queuedPrompt)}</button>
    <button class="queue-action" data-action="queue-run">Run now</button>
    <button class="queue-action" data-action="queue-cancel">Cancel</button>`;
}
