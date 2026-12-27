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
  panes: PaneLayout[];
}

const SESSION_ID = /^[\w-]+$/;

/**
 * Saved tabs from storage. Accepts the older formats (a tab as a bare array of folders or panes)
 * and drops session ids that are not plain ids, because restore types the id into a shell.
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
  const toTab = (entry: unknown): TabLayout => {
    if (Array.isArray(entry)) return { panes: toPanes(entry) };
    const { name, panes } = (entry ?? {}) as Partial<TabLayout>;
    return { ...(typeof name === 'string' && name.trim() ? { name: name.trim() } : {}), panes: toPanes(panes) };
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

export function levelClass(percent: number | undefined, warn: number, danger: number): string {
  if (percent === undefined) return '';
  if (percent >= danger) return 'danger';
  return percent >= warn ? 'warn' : '';
}

const WORKTREE_COLORS = ['green', 'red', 'magenta', 'blue', 'yellow', 'cyan', 'orange'];

/** Stable colour per repo folder, so each worktree keeps its colour across tabs and restarts. */
export function colorFor(key: string): string {
  let hash = 0;
  for (const char of key) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return WORKTREE_COLORS[hash % WORKTREE_COLORS.length];
}
