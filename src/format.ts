import type { ClaudeStatus } from './api.ts';
import { isSplit, leaves, type PaneNode, type SplitNode } from './pane-tree.ts';

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

export interface PathLink {
  start: number;
  text: string;
  path: string;
  line: number | null;
}

const PATH_PATTERN = /(?:~|\.{1,2})?\/?[\w@.+-]+(?:\/[\w@.+-]+)+(?::\d+)?|\b[\w.+-]+\.[a-z]{1,5}:\d+/g;
const URL_PREFIX = /[a-z]+:\/\/\S*$/i;

/** File paths in a terminal line, like `src/a.ts`, `/abs/path`, `~/x/y` or `a.ts:12`. */
export function findPathLinks(lineText: string): PathLink[] {
  const links: PathLink[] = [];
  for (const match of lineText.matchAll(PATH_PATTERN)) {
    const start = match.index ?? 0;
    if (URL_PREFIX.test(lineText.slice(0, start + 1))) continue;
    const text = match[0].replace(/[.:]+$/, '');
    const [, path, line] = /^(.*?)(?::(\d+))?$/.exec(text) ?? [];
    links.push({ start, text, path, line: line ? Number(line) : null });
  }
  return links;
}

/** Turns a path printed in a pane into absolute candidates, most likely first. */
export function resolvePathCandidates(path: string, cwd: string, root: string | null, home: string): string[] {
  if (path.startsWith('/')) return [path];
  if (path.startsWith('~/')) return [home + path.slice(1)];
  const relative = path.replace(/^\.\//, '');
  const bases = root && root !== cwd ? [cwd, root] : [cwd];
  return bases.map((base) => `${base}/${relative}`);
}

/** Folder path from an OSC 7 payload such as `file://host/Users/me/my%20dir`. */
export function parseOsc7(data: string): string | null {
  const match = /^file:\/\/[^/]*(\/.*)$/.exec(data);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

/**
 * Mouse wheel reports for `lines` lines of scrolling (negative is up) at 1-based cell `col`, `row`:
 * SGR encoding (mode 1006), or the original X10 bytes, which cannot address past cell 223.
 */
export function wheelReports(lines: number, col: number, row: number, sgr: boolean): string {
  const button = lines < 0 ? 64 : 65;
  const report = sgr
    ? `\x1b[<${button};${col};${row}M`
    : `\x1b[M${String.fromCharCode(32 + button, 32 + Math.min(col, 223), 32 + Math.min(row, 223))}`;
  return report.repeat(Math.abs(lines));
}

/** One saved pane: its folder, the last Claude session that ran in it, and its worktree `PORT`. */
export interface PaneLayout {
  cwd: string;
  session?: string;
  port?: number;
}

/** One saved tab: an optional name the user gave it, and its panes. */
export interface TabLayout {
  name?: string;
  color?: string;
  icon?: string;
  panes: PaneLayout[];
  /** How the panes are split, leaves being indexes into `panes`; missing means side by side. */
  split?: PaneNode<number>;
}

const SESSION_ID = /^[\w-]+$/;

/**
 * Saved tabs from storage. Accepts the older formats (a tab as a bare array of folders or panes)
 * and drops session ids that are not plain ids, because restore types the id into a shell. A split
 * that does not name every pane exactly once is dropped, so the panes open side by side instead.
 */
export function parseLayout(raw: unknown): TabLayout[] {
  if (!Array.isArray(raw)) return [];
  const toPane = (entry: unknown): PaneLayout | null => {
    if (typeof entry === 'string') return { cwd: entry };
    const { cwd, session, port } = (entry ?? {}) as Partial<PaneLayout>;
    if (typeof cwd !== 'string') return null;
    return {
      cwd,
      ...(typeof session === 'string' && SESSION_ID.test(session) ? { session } : {}),
      ...(Number.isInteger(port) ? { port } : {}),
    };
  };
  const toPanes = (entries: unknown) =>
    Array.isArray(entries) ? entries.map(toPane).filter((p): p is PaneLayout => p !== null) : [];
  const toTree = (node: unknown): PaneNode<number> | null => {
    if (Number.isInteger(node)) return node as number;
    const { dir, sizes, children } = (node ?? {}) as Partial<SplitNode<unknown>>;
    if (dir !== 'horizontal' && dir !== 'vertical') return null;
    if (!Array.isArray(children) || children.length < 2 || !Array.isArray(sizes)) return null;
    if (sizes.length !== children.length || !sizes.every((size) => typeof size === 'number' && size > 0)) return null;
    const parsed = children.map(toTree);
    return parsed.every((child) => child !== null) ? { dir, sizes, children: parsed } : null;
  };
  const toSplit = (raw: unknown, paneCount: number): PaneNode<number> | null => {
    const tree = toTree(raw);
    if (tree === null || !isSplit(tree)) return null;
    const indexes = leaves(tree).sort((a, b) => a - b);
    return indexes.length === paneCount && indexes.every((index, i) => index === i) ? tree : null;
  };
  const toTab = (entry: unknown): TabLayout => {
    if (Array.isArray(entry)) return { panes: toPanes(entry) };
    const { name, color, icon, panes, split } = (entry ?? {}) as Partial<TabLayout>;
    const parsedPanes = toPanes(panes);
    const tree = toSplit(split, parsedPanes.length);
    return {
      ...(typeof name === 'string' && name.trim() ? { name: name.trim() } : {}),
      ...(color && TAB_COLORS.includes(color) ? { color } : {}),
      ...(icon && TAB_ICONS.includes(icon) ? { icon } : {}),
      panes: parsedPanes,
      ...(tree ? { split: tree } : {}),
    };
  };
  return raw.map(toTab).filter((tab) => tab.panes.length > 0);
}

/** The parts of a VS Code icon theme manifest used to pick an icon. */
export interface IconManifest {
  file: string;
  folder: string;
  folderExpanded: string;
  fileNames: Record<string, string>;
  fileExtensions: Record<string, string>;
  folderNames: Record<string, string>;
  folderNamesExpanded: Record<string, string>;
}

/**
 * Icon name for a file or folder, matched the way VS Code does it: exact name first, then the
 * longest extension (`a.spec.ts` tries `spec.ts` before `ts`), then the default icon.
 */
export function resolveIconName(manifest: IconManifest, name: string, isDir: boolean, expanded: boolean): string {
  const lower = name.toLowerCase();
  if (isDir) {
    return expanded
      ? (manifest.folderNamesExpanded[lower] ?? manifest.folderExpanded)
      : (manifest.folderNames[lower] ?? manifest.folder);
  }
  if (manifest.fileNames[lower]) return manifest.fileNames[lower];
  const parts = lower.split('.');
  for (let i = 1; i < parts.length; i++) {
    const icon = manifest.fileExtensions[parts.slice(i).join('.')];
    if (icon) return icon;
  }
  return manifest.file;
}

/** Dropped files as shell-safe arguments, e.g. `'/a/my shot.png' '/b/it'\''s.ts'`. */
export interface LineChange {
  kind: 'added' | 'modified' | 'deleted';
  /** First and last line in the current file; a deletion marks the line it was removed after. */
  from: number;
  to: number;
}

/** Changed line ranges from the hunk headers (`@@ -a,b +c,d @@`) of a `git diff -U0`. */
export function lineChanges(diff: string): LineChange[] {
  const changes: LineChange[] = [];
  for (const [, , oldCount = '1', start, newCount = '1'] of diff.matchAll(
    /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm,
  )) {
    const from = Number(start);
    const count = Number(newCount);
    if (count === 0) changes.push({ kind: 'deleted', from: Math.max(from, 1), to: Math.max(from, 1) });
    else changes.push({ kind: oldCount === '0' ? 'added' : 'modified', from, to: from + count - 1 });
  }
  return changes;
}

export function quotePaths(paths: string[]): string {
  return paths.map((path) => `'${path.replace(/'/g, `'\\''`)}'`).join(' ');
}

export function shortenHome(path: string, home: string): string {
  return home && path.startsWith(home) ? `~${path.slice(home.length)}` : path;
}

export function formatCost(usd: number | undefined): string {
  if (usd === undefined) return '';
  return usd < 10 ? `$${usd.toFixed(2)}` : `$${Math.round(usd)}`;
}

const AGO_UNITS: [seconds: number, unit: string][] = [
  [365 * 86400, 'year'],
  [30 * 86400, 'month'],
  [86400, 'day'],
];

export function timeAgo(seconds: number, nowSeconds: number): string {
  const age = Math.max(0, nowSeconds - seconds);
  if (age < 60) return 'just now';
  if (age < 3600) return `${Math.floor(age / 60)} min ago`;
  if (age < 86400) return `${Math.floor(age / 3600)} h ago`;
  const [size, unit] = AGO_UNITS.find(([size]) => age >= size)!;
  const count = Math.floor(age / size);
  return `${count} ${unit}${count === 1 ? '' : 's'} ago`;
}

/** Minutes until the prompt cache expires, or null when it is cold or unknown. */
export function cacheMinutesLeft(expiresAt: number | undefined, nowSeconds: number): number | null {
  if (!expiresAt || expiresAt <= nowSeconds) return null;
  return Math.ceil((expiresAt - nowSeconds) / 60);
}

type LimitWindow = 'five_hour' | 'seven_day';

/**
 * Rate limits are per account, so any pane's status line can report them; panes that ran
 * longer ago report lower numbers, so the highest window that has not reset yet wins.
 */
export function accountLimit(
  statuses: (ClaudeStatus | null | undefined)[],
  window: LimitWindow,
  nowSeconds: number,
): { used_percentage: number; resets_at?: number } | null {
  let best: { used_percentage: number; resets_at?: number } | null = null;
  for (const status of statuses) {
    const limit = status?.rate_limits?.[window];
    if (limit?.used_percentage === undefined) continue;
    if (limit.resets_at !== undefined && limit.resets_at <= nowSeconds) continue;
    if (!best || limit.used_percentage > best.used_percentage)
      best = { ...limit, used_percentage: limit.used_percentage };
  }
  return best;
}

/** `3d 4h`, `2h 14m` or `15m` until `atSeconds`; empty once it has passed. */
export function timeUntil(atSeconds: number | undefined, nowSeconds: number): string {
  if (!atSeconds || atSeconds <= nowSeconds) return '';
  const left = atSeconds - nowSeconds;
  if (left >= 86400) return `${Math.floor(left / 86400)}d ${Math.floor((left % 86400) / 3600)}h`;
  if (left >= 3600) return `${Math.floor(left / 3600)}h ${Math.floor((left % 3600) / 60)}m`;
  return `${Math.ceil(left / 60)}m`;
}

export function levelClass(percent: number | undefined, warn: number, danger: number): string {
  if (percent === undefined) return '';
  if (percent >= danger) return 'danger';
  return percent >= warn ? 'warn' : '';
}

export const TAB_COLORS = ['blue', 'green', 'magenta', 'orange', 'cyan', 'yellow', 'red'];

/** Bootstrap Icons names (without `bi-`). */
export const TAB_ICONS = [
  'terminal',
  'rocket-takeoff',
  'lightning-charge',
  'cpu',
  'database',
  'globe2',
  'box-seam',
  'cloud',
  'bug',
  'gear',
  'tree',
  'flag',
  'star',
  'gem',
  'puzzle',
  'palette',
  'braces',
  'hexagon',
  'diamond',
  'feather',
  'compass',
  'fire',
];

/** The first option no open tab uses; once all are taken, they repeat in order. */
export function firstUnused(options: string[], used: string[]): string {
  return options.find((option) => !used.includes(option)) ?? options[used.length % options.length];
}
