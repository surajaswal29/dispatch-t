import type { WorktreeStatus } from './api.ts';
import { escapeHtml, shortenHome, timeAgo } from './format.ts';

/** How many shared paths a clash row names before "and N more". */
const CLASH_PATHS_SHOWN = 5;

/** Two worktrees that both changed the same files since their branches split from main. */
export interface Clash {
  a: WorktreeStatus;
  b: WorktreeStatus;
  shared: string[];
}

/** Every pair of worktrees with files in common, most shared files first. */
export function findClashes(rows: WorktreeStatus[]): Clash[] {
  const clashes: Clash[] = [];
  for (const [i, a] of rows.entries()) {
    const files = new Set(a.files);
    for (const b of rows.slice(i + 1)) {
      const shared = b.files.filter((path) => files.has(path));
      if (shared.length) clashes.push({ a, b, shared });
    }
  }
  return clashes.sort((x, y) => y.shared.length - x.shared.length);
}

/** What the page knows about a worktree from panes open in it: Claude's state and the PR. */
export interface WorktreeExtras {
  claude: string;
  pr: string;
}

/**
 * The overview: one row per worktree (rows carry `data-path`), then the clashes (buttons carry
 * `data-clash`, an index into `clashes`, to run the conflict check).
 */
export function renderOverview(
  rows: WorktreeStatus[],
  clashes: Clash[],
  extras: (row: WorktreeStatus) => WorktreeExtras,
  home: string,
  nowSeconds: number,
): string {
  const body = rows
    .map((row) => {
      const { claude, pr } = extras(row);
      const sync = [row.ahead ? `↑${row.ahead}` : '', row.behind ? `↓${row.behind}` : ''].filter(Boolean).join(' ');
      const last = row.last_subject ? `${row.last_subject} · ${timeAgo(row.last_time, nowSeconds)}` : '';
      return `<tr data-path="${escapeHtml(row.path)}" title="Open a tab here, or focus the one already open">
        <td><b>${escapeHtml(row.branch)}</b><small>${escapeHtml(shortenHome(row.path, home))}</small></td>
        <td>${escapeHtml(claude)}</td>
        <td>${row.changed ? `${row.changed} uncommitted` : ''}</td>
        <td>${escapeHtml(sync)}</td>
        <td>${escapeHtml(pr)}</td>
        <td class="wt-last">${escapeHtml(last)}</td>
      </tr>`;
    })
    .join('');
  const clashRows = clashes
    .map((clash, index) => {
      const names = clash.shared.slice(0, CLASH_PATHS_SHOWN).map(escapeHtml).join(', ');
      const more =
        clash.shared.length > CLASH_PATHS_SHOWN ? ` and ${clash.shared.length - CLASH_PATHS_SHOWN} more` : '';
      return `<li><b>${escapeHtml(clash.a.branch)}</b> and <b>${escapeHtml(clash.b.branch)}</b> both changed
        ${clash.shared.length} file${clash.shared.length === 1 ? '' : 's'}: <code>${names}</code>${more}
        <span class="wt-check"><button type="button" class="chat-button" data-clash="${index}"
          title="git merge-tree: merges the two branches' commits in memory; uncommitted work is not included">Check for conflicts</button></span></li>`;
    })
    .join('');
  return `<table class="wt-table">
      <thead><tr><th>Worktree</th><th>Claude</th><th>Changes</th><th>vs main</th><th>PR</th><th>Last commit</th></tr></thead>
      <tbody>${body}</tbody>
    </table>
    <h3>Files changed in more than one worktree</h3>
    ${clashRows ? `<ul class="wt-clashes">${clashRows}</ul>` : '<p class="empty">None. No two worktrees touch the same file.</p>'}`;
}
