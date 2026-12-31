import { type Channel, invoke } from '@tauri-apps/api/core';

import type { TranscriptEvent } from './conversation-model.ts';

export interface ChangedFile {
  path: string;
  status: string;
  /** Lines vs HEAD; zero for untracked, binary and renamed files. */
  added: number;
  removed: number;
  /** From `git status` only: some of the change is in the index, and some is not. */
  staged?: boolean;
  unstaged?: boolean;
}

export interface GitInfo {
  root: string;
  branch: string;
  added: number;
  removed: number;
  files: ChangedFile[];
  /** Commits ahead of / behind the upstream branch; zero without one. */
  ahead: number;
  behind: number;
  stash: number;
  /** Commit HEAD points at; empty before the first commit. */
  head: string;
}

export interface PrInfo {
  number: number;
  title: string;
  url: string;
  state: string;
  review: string;
  checks: '' | 'pass' | 'pending' | 'fail';
}

export interface DirEntry {
  name: string;
  path: string;
  is_dir: boolean;
}

/** The JSON Claude Code sends to its status line command (only the fields Dispatch shows). */
export interface ClaudeStatus {
  cwd?: string;
  session_id?: string;
  session_name?: string;
  transcript_path?: string;
  model?: { display_name?: string };
  effort?: { level?: string };
  workspace?: { git_worktree?: string };
  cost?: { total_cost_usd?: number };
  context_window?: { used_percentage?: number };
  rate_limits?: {
    five_hour?: { used_percentage?: number; resets_at?: number };
    seven_day?: { used_percentage?: number; resets_at?: number };
  };
  prompt_cache?: { warm?: boolean; expires_at?: number };
}

export type ClaudeState = 'working' | 'needs_you' | 'done' | 'idle';

export interface ClaudePane {
  status: ClaudeStatus | null;
  state: ClaudeState | null;
  state_at: number | null;
  /** `permission` while Claude waits for a tool approval. */
  reason: string | null;
  /** The tool that approval is for, from the PermissionRequest hook; the full command, not one line. */
  permission: { name: string; summary: string } | null;
}

export const ptySpawn = (
  cwd: string | null,
  port: number | null,
  shortPrompt: boolean,
  cols: number,
  rows: number,
  onData: Channel<ArrayBuffer>,
) => invoke<number>('pty_spawn', { cwd, port, shortPrompt, cols, rows, onData });
export const ptyWrite = (id: number, data: string) => invoke<void>('pty_write', { id, data });
export const ptyResize = (id: number, cols: number, rows: number) => invoke<void>('pty_resize', { id, cols, rows });
export const ptyKill = (id: number) => invoke<void>('pty_kill', { id });
export const ptyReset = () => invoke<void>('pty_reset');

export const gitInfo = (cwd: string) => invoke<GitInfo | null>('git_info', { cwd });
export const prInfo = (cwd: string) => invoke<PrInfo | null>('pr_info', { cwd });
/** The file at HEAD, or at commit `rev`; empty when it did not exist there. */
export const gitHeadFile = (root: string, path: string, rev?: string) =>
  invoke<string>('git_head_file', { root, path, rev });
export const gitFileDiff = (path: string) => invoke<string>('git_file_diff', { path });
export const gitShow = (path: string, hash: string) => invoke<string>('git_show', { path, hash });
export const gitBranchBase = (root: string) =>
  invoke<{ base: string; branch: string } | null>('git_branch_base', { root });
export const gitChangesSince = (root: string, base: string) =>
  invoke<ChangedFile[]>('git_changes_since', { root, base });
export interface BlameLine {
  /** Empty for a line that is not committed yet. */
  hash: string;
  author: string;
  time: number;
  summary: string;
}

export const gitBlameLine = (path: string, line: number) => invoke<BlameLine | null>('git_blame_line', { path, line });
export const githubUrl = (path: string, line: number) => invoke<string>('github_url', { path, line });
export interface PrSummary {
  number: number;
  title: string;
  branch: string;
  author: string;
}

export const prList = (cwd: string) => invoke<PrSummary[]>('pr_list', { cwd });
export const gitBranches = (root: string) => invoke<string[]>('git_branches', { root });
export const gitWorktreeAdd = (root: string, branch: string) =>
  invoke<{ path: string; port: number }>('git_worktree_add', { root, branch });

export const readDir = (path: string) => invoke<DirEntry[]>('read_dir', { path });
/** With `partial`, a file over 5 MB gives its first 5 MB instead of an error. */
export const readText = (path: string, partial = false) => invoke<string>('read_text', { path, partial });
export const fileSize = (path: string) => invoke<number>('file_size', { path });
export const quickLook = (path: string) => invoke<void>('quick_look', { path });
export const openDefault = (path: string) => invoke<void>('open_default', { path });
/** Calls back on each change to `path`; end it with `transcriptUnwatch(key)`. */
export const fileWatch = (key: string, path: string, onChange: Channel<null>) =>
  invoke<void>('file_watch', { key, path, onChange });
export const writeText = (path: string, content: string) => invoke<void>('write_text', { path, content });
export const readConfig = () => invoke<string>('read_config');
export const writeConfig = (content: string) => invoke<void>('write_config', { content });

export const listFiles = (root: string) => invoke<string[]>('list_files', { root });
export const copyText = (text: string) => invoke<void>('copy_text', { text });
export const pasteText = () => invoke<string>('paste_text');
/** Copies files in temp folders (macOS screenshot thumbnails) somewhere they are not deleted. */
export const stablePaths = (paths: string[]) => invoke<string[]>('stable_paths', { paths });
/** Saves `bytes` as a new file in the attachments folder and returns its path. */
export const saveAttachment = (name: string, bytes: ArrayBuffer | Uint8Array) =>
  invoke<string>('save_attachment', bytes, { headers: { 'x-name': name.replace(/[^\w.-]/g, '_') } });
export const gitDiff = (root: string) => invoke<string>('git_diff', { root });

export const claudePanes = () => invoke<Record<string, ClaudePane>>('claude_panes');

/** One message from `transcript_watch`: `reset` clears what the page holds, `events` appends. */
export interface TranscriptMessage {
  reset?: boolean;
  events?: TranscriptEvent[];
}

export const transcriptWatch = (key: string, path: string, onEvents: Channel<TranscriptMessage>) =>
  invoke<void>('transcript_watch', { key, path, onEvents });
export const transcriptUnwatch = (key: string) => invoke<void>('transcript_unwatch', { key });
export const transcriptFind = (sessionId: string) => invoke<string | null>('transcript_find', { sessionId });

/** Mirror of `Session` in `src-tauri/src/sessions.rs`. */
export interface PastSession {
  id: string;
  path: string;
  cwd: string;
  branch: string;
  title: string;
  started: string;
  /** Last write, in seconds since 1970. */
  modified: number;
  size: number;
  /** Search results only: the text around the match. */
  snippet: string;
}

/** Sessions that ran in one of `roots`, or every session when `roots` is empty; newest first. */
export const sessionsList = (roots: string[]) => invoke<PastSession[]>('sessions_list', { roots });
export const sessionsSearch = (query: string, roots: string[]) =>
  invoke<PastSession[]>('sessions_search', { query, roots });
export const gitWorktrees = (root: string) => invoke<string[]>('git_worktrees', { root });

/** Mirror of `WorktreeStatus` in `src-tauri/src/git.rs`. */
export interface WorktreeStatus {
  path: string;
  branch: string;
  head: string;
  changed: number;
  /** Commits ahead of and behind the default branch. */
  ahead: number;
  behind: number;
  last_subject: string;
  last_time: number;
  /** Files changed since the branch split from main, committed or not. */
  files: string[];
}

export const gitWorktreeStatus = (root: string) => invoke<WorktreeStatus[]>('git_worktree_status', { root });
/** Files that would conflict if commits `a` and `b` were merged; empty when they merge cleanly. */
export const gitMergeConflicts = (root: string, a: string, b: string) =>
  invoke<string[]>('git_merge_conflicts', { root, a, b });
export const gitStage = (root: string, paths: string[]) => invoke<void>('git_stage', { root, paths });
export const gitUnstage = (root: string, paths: string[]) => invoke<void>('git_unstage', { root, paths });
export const gitDiscard = (root: string, paths: string[]) => invoke<void>('git_discard', { root, paths });
/** Commits what is staged and returns git's summary line. */
export const gitCommit = (root: string, message: string) => invoke<string>('git_commit', { root, message });
