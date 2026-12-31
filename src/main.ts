import '@xterm/xterm/css/xterm.css';
import 'bootstrap-icons/font/bootstrap-icons.css';
import './styles.css';

import { Channel } from '@tauri-apps/api/core';
import { homeDir } from '@tauri-apps/api/path';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { ask as askDialog, open as openDialog } from '@tauri-apps/plugin-dialog';
import { isPermissionGranted, requestPermission, sendNotification } from '@tauri-apps/plugin-notification';
import { openUrl, revealItemInDir } from '@tauri-apps/plugin-opener';

import {
  type ChangedFile,
  claudePanes,
  copyText,
  gitBranchBase,
  gitBranches,
  gitChangesSince,
  gitCommit,
  gitDiff,
  gitDiscard,
  gitInfo,
  gitMergeConflicts,
  gitStage,
  gitUnstage,
  gitWorktreeAdd,
  gitWorktreeStatus,
  gitWorktrees,
  listFiles,
  type PastSession,
  type PrInfo,
  pasteText,
  prInfo,
  prList,
  ptyReset,
  saveAttachment,
  sessionsList,
  sessionsSearch,
  stablePaths,
  type TranscriptMessage,
  transcriptFind,
  transcriptUnwatch,
  transcriptWatch,
} from './api.ts';
import { renderBar, renderQueue, STATE_LABELS } from './bar.ts';
import { loadConfig } from './config.ts';
import { ConversationView } from './conversation.ts';
import { buildTurns, pendingTool, type TranscriptEvent } from './conversation-model.ts';
import { turnText } from './conversation-render.ts';
import { type DiffBase, EditorPanel } from './editor.ts';
import { FileTree } from './file-tree.ts';
import {
  escapeHtml,
  parseLayout,
  quotePaths,
  resolvePathCandidates,
  shortenHome,
  TAB_COLORS,
  timeAgo,
} from './format.ts';
import { type MenuEntry, showMenu } from './menus.ts';
import { Palette, type PaletteItem } from './palette.ts';
import type { HoveredLink, TermPane } from './pane.ts';
import { formatBytes } from './preview-model.ts';
import { bindSettings } from './settings.ts';
import { lineCounts, renderApprovals, renderChanges, renderSessions, renderUsage } from './sidebar.ts';
import { makeResizer, setHtml, showToast, storage } from './ui.ts';
import { Workspace } from './workspace.ts';
import { type Clash, findClashes, renderOverview } from './worktrees.ts';

const CLAUDE_REFRESH_MS = 1000;
const GIT_REFRESH_MS = 4000;
const PR_REFRESH_MS = 60_000;
const CLOSE_CONFIRM_MS = 3000;
const FONT_SIZE_RANGE = { min: 9, max: 28 };
const TERMINAL_ONLY_SHORTCUTS = new Set(['f', 'k', 'e']);

/**
 * Runs `task` now and then every `ms`; a slow run delays the next one instead of overlapping it.
 * Tasks pause while the window is hidden unless `whenHidden` is set.
 */
function every(ms: number, task: () => Promise<void>, whenHidden = false): void {
  const loop = async () => {
    if (whenHidden || !document.hidden) await task().catch(console.error);
    setTimeout(loop, ms);
  };
  void loop();
}

const byId = (id: string) => document.getElementById(id)!;

/** Fades out the splash in index.html; also on a failed start, so the window never stays stuck on it. */
function showApp(): void {
  document.body.classList.add('ready');
  setTimeout(() => document.getElementById('splash')?.remove(), 300);
}
const prKey = (pane: TermPane) => (pane.git ? `${pane.git.root}@${pane.git.branch}` : '');

async function main(): Promise<void> {
  await ptyReset();
  const config = await loadConfig();
  const defaultFontSize = config.fontSize;
  config.fontSize = storage.get('fontSize', defaultFontSize);
  const home = (await homeDir()).replace(/\/$/, '');
  const appWindow = getCurrentWindow();
  const canNotify = (await isPermissionGranted()) || (await requestPermission()) === 'granted';

  const editor = new EditorPanel(byId('editor'), config, home, {
    onStepChange: stepChangedFile,
    onNote: noteForClaude,
    onMenu: (path) => void showMenu(fileMenu(path, false)),
  });
  const palette = new Palette(byId('palette') as HTMLDialogElement, () => workspace.activePane?.focus());
  const tree = new FileTree(byId('tree') as HTMLDivElement, {
    open: (path) => void editor.openFile(path),
    menu: (path, isDir) => void showMenu(fileMenu(path, isDir, tree.selectedPaths)),
    peek: (path) => {
      if (editor.isOpen && editor.currentPath === path) editor.close();
      else void editor.openFile(path).then(() => tree.focus());
    },
    closePeek: () => editor.isOpen && editor.close(),
  });
  makeResizer(byId('editor-resizer'), byId('editor'), 'editorWidth', 320, 'right');
  makeResizer(byId('sidebar-resizer'), byId('sidebar'), 'sidebarWidth', 180, 'left');

  const workspace = new Workspace(byId('tabs'), byId('stage'), config, config.startDir ?? home, {
    onCwd: (pane) => {
      pane.sessionId = null;
      void refreshGit();
    },
    onOpenPath: (pane, path, line) => void openPath(pane, path, line),
    onOutput: (text, action) => {
      if (action === 'copy') copy(text);
      else if (action === 'send') void attachText('command-output.txt', text);
      else editor.openText('Command output', text);
    },
    onActiveChange: () => {
      if (!workspace.activePane) focusEmptyState();
      renderSidebar();
      void appWindow.setTitle(`${workspace.activeTabName || 'Dispatch'} — Dispatch`);
      void refreshGit();
    },
    onCloseTab: (panes, close) => {
      if (confirmClose(panes, 'Claude is still working in this tab. Click × again to close it.')) close();
    },
    onTabMenu: showTabMenu,
  });

  /**
   * An in-page popover rather than the native menu, because native menu items did not draw the
   * swatch images (macOS 27, Tauri 2.13). Popover light dismiss closes it on Escape or outside click;
   * focus moves into it because the terminal would otherwise swallow Escape.
   */
  function showTabMenu(index: number, current: string, x: number, y: number): void {
    const menu = byId('tab-menu');
    const swatches = document.createElement('div');
    swatches.className = 'tab-swatches';
    for (const color of TAB_COLORS) {
      const swatch = document.createElement('button');
      swatch.className = `tab-swatch color-${color}`;
      swatch.title = color;
      swatch.setAttribute('aria-label', color);
      swatch.setAttribute('aria-pressed', String(color === current));
      swatch.onclick = () => {
        workspace.setTabColor(index, color);
        menu.hidePopover();
      };
      swatches.append(swatch);
    }
    const rename = document.createElement('button');
    rename.className = 'tab-menu-item';
    rename.textContent = 'Rename tab…';
    rename.onclick = () => {
      menu.hidePopover();
      workspace.selectTab(index);
      renameTab();
    };
    menu.replaceChildren(swatches, rename);
    menu.showPopover();
    menu.style.left = `${Math.min(x, innerWidth - menu.offsetWidth - 8)}px`;
    menu.style.top = `${y}px`;
    menu.querySelector<HTMLElement>('[aria-pressed="true"]')?.focus();
  }

  async function openPath(pane: TermPane, path: string, line: number | null): Promise<void> {
    const candidates = resolvePathCandidates(path, pane.cwd, pane.git?.root ?? null, home);
    for (const [index, candidate] of candidates.entries()) {
      if (await editor.openFile(candidate, line, index < candidates.length - 1)) return;
    }
  }

  async function revealPath(pane: TermPane, path: string): Promise<void> {
    for (const candidate of resolvePathCandidates(path, pane.cwd, pane.git?.root ?? null, home)) {
      try {
        return await revealItemInDir(candidate);
      } catch {}
    }
    showToast(`Not found: ${path}`);
  }

  function linkMenu(pane: TermPane, link: HoveredLink | null): MenuEntry[] {
    if (link?.kind === 'url') {
      return [
        { text: 'Open link', action: () => void openUrl(link.url) },
        { text: 'Copy link', action: () => copy(link.url) },
        'separator',
      ];
    }
    if (link?.kind === 'path') {
      return [
        { text: 'Open file', action: () => void openPath(pane, link.path, link.line) },
        { text: 'Reveal in Finder', action: () => void revealPath(pane, link.path) },
        'separator',
      ];
    }
    return [];
  }

  /** `@path` mention for Claude, relative to the pane's folder when the file is inside it. */
  function mention(pane: TermPane, path: string): string {
    return `@${path.startsWith(`${pane.cwd}/`) ? path.slice(pane.cwd.length + 1) : path}`;
  }

  /** The focused pane when Claude runs there, else a pane on screen running Claude, else the focused pane. */
  function claudeTarget(): TermPane | null {
    const active = workspace.activePane;
    if (active?.claude?.state) return active;
    return workspace.visiblePanes.find((p) => p.claude?.state) ?? active;
  }

  function mentionPaths(paths: string[]): void {
    const pane = claudeTarget();
    if (!pane || !paths.length) return;
    pane.write(`${paths.map((path) => mention(pane, path)).join(' ')} `);
    workspace.focusPane(pane);
  }

  const mentionPath = (path: string) => mentionPaths([path]);

  /** Saves `text` (a diff, command output) as a file so Claude gets it as one `@path` mention. */
  async function attachText(name: string, text: string): Promise<void> {
    if (!text.trim()) return showToast('Nothing to send.');
    try {
      mentionPaths([await saveAttachment(name, new TextEncoder().encode(text))]);
    } catch (error) {
      showToast(`Could not attach: ${error}`);
    }
  }

  function mentionChangedFiles(): void {
    const git = workspace.activePane?.git;
    if (!git?.files.length) return showToast('No changed files.');
    mentionPaths(git.files.filter((file) => file.status !== 'D').map((file) => `${git.root}/${file.path}`));
  }

  async function attachDiff(): Promise<void> {
    const root = workspace.activePane?.git?.root;
    if (!root) return showToast('Focus a pane inside a git repo first.');
    await attachText('changes.diff', await gitDiff(root).catch(() => ''));
  }

  async function attachFromDialog(): Promise<void> {
    const picked = await openDialog({ multiple: true, defaultPath: workspace.activePane?.cwd });
    if (picked) mentionPaths(picked);
  }

  /** Notes pile up as lines in the Claude prompt without sending, so several can go in one message. */
  function noteForClaude(path: string, from: number, to: number): void {
    const pane = workspace.activePane;
    if (!pane?.claude?.state) return showToast('Start claude in the focused pane first.');
    const where = `${mention(pane, path)} L${from}${to > from ? `-${to}` : ''}`;
    palette.ask(`Note for Claude on ${where}…`, 'Enter adds it to the Claude prompt (not sent yet)', (text) => {
      if (!text.trim()) return;
      pane.typePromptLine(`${where}: ${text.trim()}`);
      showToast(`Note added to ${workspace.activeTabName}`);
    });
  }

  /** The file list the open diff came from, when it is not the Changes list (compare to main, session). */
  let review: { root: string; base: DiffBase; files: ChangedFile[] } | null = null;

  function openChangedDiff(root: string, file: ChangedFile): void {
    review = null;
    void editor.openDiff(root, file);
  }

  /** Wraps around the list the diff came from; a file that left the list (just committed) restarts at the top. */
  function stepChangedFile(path: string, step: 1 | -1): void {
    const git = workspace.activePane?.git;
    const list = review ?? (git ? { root: git.root, base: null, files: git.files } : null);
    if (!list?.files.length) return showToast('No changed files.');
    const index = list.files.findIndex((file) => `${list.root}/${file.path}` === path);
    const next = index === -1 ? 0 : (index + step + list.files.length) % list.files.length;
    void editor.openDiff(list.root, list.files[next], list.base);
  }

  /** Lists files changed since `base` (committed or not); picking one opens its diff, ⌘⇧[ ⌘⇧] step through. */
  async function reviewSince(root: string, base: DiffBase): Promise<void> {
    const files = await gitChangesSince(root, base.rev).catch((error: unknown) => (showToast(`${error}`), null));
    if (!files) return;
    if (!files.length) return showToast(`No changes since ${base.label}.`);
    palette.open(
      `${files.length} files changed since ${base.label}…`,
      'Enter open diff · ⌘⇧[ ⌘⇧] step through the list in the editor',
      files.map((file) => ({
        label: file.path,
        detail: `${file.status} ${file.added || file.removed ? `+${file.added} −${file.removed}` : ''}`.trim(),
        run: () => {
          review = { root, base, files };
          void editor.openDiff(root, file, base);
        },
      })),
    );
  }

  async function compareToMain(): Promise<void> {
    const root = workspace.activePane?.git?.root;
    if (!root) return showToast('Focus a pane inside a git repo first.');
    const base = await gitBranchBase(root).catch(() => null);
    if (!base) return showToast('No main or master branch to compare with.');
    await reviewSince(root, { rev: base.base, label: base.branch });
  }

  /** Includes commits Claude made, which the Changes list (diff against HEAD) does not show. */
  async function sessionChanges(): Promise<void> {
    const base = workspace.activePane?.sessionBase;
    if (!base) return showToast('No Claude session seen in this pane yet.');
    await reviewSince(base.root, { rev: base.head, label: `session start (${base.head.slice(0, 7)})` });
  }

  function copy(text: string): void {
    copyText(text).then(
      () => showToast('Copied'),
      (error: unknown) => showToast(`Copy failed: ${error}`),
    );
  }

  /** `selection` is the tree's ⌘+click selection; right-clicking one of several offers to mention them all. */
  function fileMenu(path: string, isDir: boolean, selection: string[] = []): MenuEntry[] {
    const root = workspace.activePane?.git?.root;
    const relative = root && path.startsWith(`${root}/`) ? path.slice(root.length + 1) : null;
    const several = selection.length > 1 && selection.includes(path);
    return [
      ...(isDir ? [] : [{ text: 'Open', action: () => void editor.openFile(path) }]),
      several
        ? {
            text: `Mention ${selection.length} selected in Claude`,
            action: () => {
              mentionPaths(selection);
              tree.clearSelection();
            },
          }
        : { text: 'Mention in Claude (@path)', action: () => mentionPath(path) },
      'separator',
      { text: 'Copy path', action: () => copy(path) },
      ...(relative ? [{ text: 'Copy relative path', action: () => copy(relative) }] : []),
      { text: 'Reveal in Finder', action: () => void revealItemInDir(path) },
    ];
  }

  // @step - 1 Claude state, notifications and Dock badge
  const isWatching = (pane: TermPane) => document.hasFocus() && !document.hidden && pane === workspace.activePane;
  let badgeCount = 0;

  async function refreshClaude(): Promise<void> {
    const all = await claudePanes();
    for (const pane of workspace.panes) {
      const before = pane.claude?.state ?? null;
      pane.claude = (pane.id !== null && all[pane.id]) || null;
      pane.sessionId = pane.claude?.status?.session_id ?? pane.sessionId;
      const sessionId = pane.claude?.status?.session_id;
      if (sessionId && pane.sessionBase?.id !== sessionId && pane.git?.head) {
        pane.sessionBase = { id: sessionId, root: pane.git.root, head: pane.git.head };
      }
      const after = pane.claude?.state ?? null;
      if (after === 'done' && before !== 'done' && pane.queuedPrompt) sendQueuedPrompt(pane);
      if (
        canNotify &&
        config.notifyClaude &&
        after !== before &&
        (after === 'needs_you' || after === 'done') &&
        !isWatching(pane)
      ) {
        sendNotification({
          title: `${pane.label}: ${STATE_LABELS[after]}`,
          body: pane.claude?.status?.session_name ?? 'Claude Code',
        });
      }
    }
    const waiting = workspace.panes.filter((p) => p.claude?.state === 'needs_you').length;
    if (waiting !== badgeCount) {
      badgeCount = waiting;
      void appWindow.setBadgeCount(waiting || undefined);
    }
    syncChats();
    if (!document.hidden) render();
  }

  /** Run now hands the prompt to Claude at once; Claude Code holds it itself if it is still working. */
  function handleQueueAction(pane: TermPane, action: string): void {
    if (action === 'queue-edit') {
      workspace.focusPane(pane);
      return queuePrompt();
    }
    if (action === 'queue-run') {
      if (!pane.claude?.state) return showToast('Claude is not running in this pane.');
      sendQueuedPrompt(pane);
    } else {
      pane.queuedPrompt = null;
    }
    render();
    pane.focus();
  }

  function sendQueuedPrompt(pane: TermPane): void {
    pane.submitPrompt(pane.queuedPrompt!);
    pane.queuedPrompt = null;
  }

  /** Needs a live Claude session, so queued text never lands in a bare shell; empty text clears the queue. */
  function queuePrompt(): void {
    const pane = workspace.activePane;
    if (!pane?.claude?.state) return showToast('Start claude in this pane first.');
    palette.ask(
      'Prompt to send when Claude is done…',
      'Enter queue · empty Enter clears',
      (text) => {
        pane.queuedPrompt = text.trim() || null;
        if (pane.queuedPrompt && pane.claude?.state && !pane.isClaudeBusy) sendQueuedPrompt(pane);
        render();
        pane.focus();
      },
      pane.queuedPrompt ?? '',
    );
  }

  function newWorktreeTab(): void {
    const root = workspace.activePane?.git?.root;
    if (!root) return showToast('Focus a pane inside a git repo first.');
    palette.ask('New worktree branch name…', 'Enter create worktree, open a tab, start claude', (name) => {
      if (name.trim()) void createWorktree(root, name.trim());
      else workspace.activePane?.focus();
    });
  }

  async function createWorktree(root: string, branch: string): Promise<void> {
    showToast(`Creating worktree ${branch}…`);
    try {
      const { path, port } = await gitWorktreeAdd(root, branch);
      workspace.newTab([{ cwd: path, port }], branch);
      workspace.activePane?.typeWhenReady('claude\r');
      showToast(`Worktree ${branch} ready, PORT=${port}`);
    } catch (error) {
      showToast(`Worktree failed: ${error}`);
    }
  }

  /**
   * Runs a shell command where its output stays visible: in the focused pane when its shell is
   * idle at the prompt, otherwise in a new split so nothing is typed into Claude, vim or a server.
   * Ctrl+U first clears anything half-typed at the prompt.
   */
  function runInShell(command: string): void {
    const pane = workspace.activePane;
    if (!pane) return;
    if (pane.atPrompt) {
      pane.write(`\x15${command}\r`);
      return pane.focus();
    }
    workspace.split();
    workspace.activePane?.typeWhenReady(`${command}\r`);
  }

  async function switchBranch(): Promise<void> {
    const git = workspace.activePane?.git;
    if (!git) return showToast('Focus a pane inside a git repo first.');
    const branches = await gitBranches(git.root);
    palette.open(
      'Switch to branch…',
      'Enter runs git switch',
      branches.map((branch) => ({
        label: branch,
        detail: branch === git.branch ? 'current' : undefined,
        run: () => runInShell(`git switch ${quotePaths([branch])}`),
      })),
    );
  }

  async function checkoutPr(): Promise<void> {
    const cwd = workspace.activePane?.git?.root;
    if (!cwd) return showToast('Focus a pane inside a git repo first.');
    showToast('Loading pull requests…');
    const prs = await prList(cwd).catch((error: unknown) => (showToast(`gh pr list failed: ${error}`), null));
    if (!prs) return;
    palette.open(
      'Check out pull request…',
      'Enter runs gh pr checkout',
      prs.map((pr) => ({
        label: `#${pr.number} ${pr.title}`,
        detail: `${pr.branch} · ${pr.author}`,
        run: () => runInShell(`gh pr checkout ${pr.number}`),
      })),
    );
  }

  // @step - 2 git and PR info for the panes on screen
  async function refreshGit(): Promise<void> {
    const panes = workspace.visiblePanes;
    const cwds = [...new Set(panes.map((p) => p.cwd))];
    const infos = new Map(
      await Promise.all(cwds.map(async (cwd) => [cwd, await gitInfo(cwd).catch(() => null)] as const)),
    );
    let branchChanged = false;
    for (const pane of panes) {
      const before = prKey(pane);
      pane.git = infos.get(pane.cwd) ?? null;
      branchChanged ||= prKey(pane) !== before;
    }
    render();
    if (branchChanged) await refreshPr();
  }

  async function refreshPr(): Promise<void> {
    const panes = workspace.visiblePanes.filter((p) => p.git);
    const keys = [...new Set(panes.map(prKey))];
    const prs = new Map<string, PrInfo | null>(
      await Promise.all(
        keys.map(async (key) => [key, await prInfo(key.slice(0, key.lastIndexOf('@'))).catch(() => null)] as const),
      ),
    );
    for (const pane of panes) pane.pr = prs.get(prKey(pane)) ?? null;
    render();
  }

  // @step - 3 conversation view
  interface Chat {
    view: ConversationView;
    events: TranscriptEvent[];
    path: string | null;
    key: string;
  }
  const chats = new Map<TermPane, Chat>();
  const foundTranscripts = new Map<string, string | null>();

  function toggleConversation(pane: TermPane | null = workspace.activePane): void {
    if (!pane) return;
    const open = chats.get(pane);
    if (open) {
      closeChat(pane, open);
      render();
      return pane.focus();
    }
    const chat: Chat = {
      view: new ConversationView({
        onSubmit: (text) => sendFromChat(pane, text),
        onPermission: (approve) => answerPermission(pane, approve),
        onShowTerminal: () => toggleConversation(pane),
        onOpenFile: (path) => void editor.openFile(path),
      }),
      events: [],
      path: null,
      key: `pane-${pane.id}`,
    };
    chats.set(pane, chat);
    pane.showChat(chat.view.el);
    void syncChat(pane, chat);
    render();
    chat.view.focusPrompt();
  }

  function closeChat(pane: TermPane, chat: Chat): void {
    chats.delete(pane);
    pane.showChat(null);
    void transcriptUnwatch(chat.key);
  }

  function syncChats(): void {
    for (const [pane, chat] of chats) {
      if (workspace.panes.includes(pane)) void syncChat(pane, chat);
      else closeChat(pane, chat);
    }
  }

  /** The live session's transcript, or for a restored pane the file of its last session. */
  async function transcriptPathFor(pane: TermPane): Promise<string | null> {
    const live = pane.claude?.status?.transcript_path;
    if (live) return live;
    const id = pane.sessionId;
    if (!id) return null;
    if (!foundTranscripts.has(id)) foundTranscripts.set(id, await transcriptFind(id).catch(() => null));
    return foundTranscripts.get(id) ?? null;
  }

  /**
   * Starts or moves the watch when the pane's transcript changes (a new session after /clear),
   * then refreshes the session label and the permission card. A failed watch (the file does not
   * exist yet) is retried on the next Claude refresh.
   */
  async function syncChat(pane: TermPane, chat: Chat): Promise<void> {
    const path = await transcriptPathFor(pane);
    if (chats.get(pane) !== chat) return;
    if (path && path !== chat.path) {
      chat.path = path;
      const channel = new Channel<TranscriptMessage>();
      channel.onmessage = (message) => {
        if (chat.path !== path) return;
        if (message.reset) chat.events = [];
        if (message.events) chat.events.push(...message.events);
        chat.view.setEvents(chat.events);
      };
      await transcriptWatch(chat.key, path, channel).catch(() => (chat.path = null));
    }
    const state = pane.claude?.state ?? null;
    chat.view.setLive(state ? `● ${STATE_LABELS[state]}` : chat.path ? 'Session ended' : '', state ?? 'ended');
    chat.view.setPermission(pendingPermission(pane));
  }

  /**
   * Shown only while Claude's own permission prompt is up and nothing was typed in the terminal
   * since it appeared; otherwise Enter or Esc could land on something else (Esc interrupts Claude).
   * The tool comes from the PermissionRequest hook, or from the transcript when the conversation is open.
   */
  function pendingPermission(pane: TermPane): { name: string; summary: string } | null {
    const claude = pane.claude;
    if (claude?.state !== 'needs_you' || claude.reason !== 'permission' || !claude.state_at) return null;
    if (pane.lastInputAt >= claude.state_at) return null;
    const chat = chats.get(pane);
    return claude.permission ?? (chat && pendingTool(chat.events)) ?? { name: '', summary: '' };
  }

  /** Sends the keys a user presses in Claude's prompt: Enter takes the highlighted "Yes", Esc says no. */
  function answerPermission(pane: TermPane, approve: boolean): void {
    if (!pendingPermission(pane)) return showToast('Claude is no longer waiting for this.');
    pane.write(approve ? '\r' : '\x1b');
    pane.lastInputAt = Date.now() / 1000;
    chats.get(pane)?.view.setPermission(null);
    render();
  }

  function sendFromChat(pane: TermPane, text: string): void {
    if (!pane.claude?.state) return showToast('Claude is not running here. Start or resume it in the terminal (⌘E).');
    if (pane.isClaudeBusy) {
      pane.queuedPrompt = text;
      render();
      return showToast('Queued: sent when Claude is done.');
    }
    pane.submitPrompt(text);
  }

  // @step - 3b past sessions
  const SESSION_WATCH_KEY = 'session';

  /** Sessions of the focused repo and all its worktrees, or of every project with `all`. */
  async function browseSessions(all: boolean): Promise<void> {
    const root = workspace.activePane?.git?.root;
    if (!all && !root) return showToast('Focus a pane inside a git repo first, or browse all sessions.');
    const roots = all || !root ? [] : await gitWorktrees(root);
    pickSession(await sessionsList(roots), all ? 'all projects' : 'this repo');
  }

  function searchSessions(): void {
    palette.ask('Search past sessions…', 'Enter searches prompts and replies in every session', (query) => {
      if (!query.trim()) return workspace.activePane?.focus();
      showToast('Searching sessions…');
      void sessionsSearch(query, []).then((found) => pickSession(found, `sessions mentioning “${query.trim()}”`));
    });
  }

  const paneForSession = (id: string) => workspace.panes.find((pane) => pane.sessionId === id) ?? null;

  function pickSession(sessions: PastSession[], scope: string): void {
    if (!sessions.length) return showToast(`No ${scope}.`);
    const now = Date.now() / 1000;
    palette.open(
      `${sessions.length} in ${scope}…`,
      'Enter read · ⌘Enter resume in a new tab',
      sessions.map((session) => ({
        label: session.snippet ? `${session.title} · ${session.snippet}` : session.title,
        detail: [
          paneForSession(session.id) ? '● open' : '',
          session.branch,
          timeAgo(session.modified, now),
          shortenHome(session.cwd, home),
        ]
          .filter(Boolean)
          .join(' · '),
        run: (withMod) => (withMod ? resumeSession(session, false) : openSession(session)),
      })),
    );
  }

  /** A session already open in a pane is focused there instead, so two Claudes never share one session. */
  function resumeSession(session: PastSession, fork: boolean): void {
    const open = paneForSession(session.id);
    if (open && !fork) return workspace.focusPane(open);
    workspace.newTab([{ cwd: session.cwd }]);
    workspace.activePane?.typeWhenReady(
      `claude --resume ${quotePaths([session.id])}${fork ? ' --fork-session' : ''}\r`,
    );
  }

  /** Read-only conversation in the side panel, kept live in case the session is still running. */
  function openSession(session: PastSession): void {
    let events: TranscriptEvent[] = [];
    let open = true;
    const view = new ConversationView(
      {
        onSubmit: () => {},
        onPermission: () => {},
        onShowTerminal: () => {},
        onOpenFile: (path) => void editor.openFile(path),
      },
      true,
    );
    const el = document.createElement('div');
    el.className = 'session-view';
    const head = document.createElement('div');
    head.className = 'session-head';
    const started = session.started ? new Date(session.started).toLocaleString() : '';
    head.innerHTML = `<div class="session-meta">${escapeHtml(
      [session.branch, started, formatBytes(session.size), shortenHome(session.cwd, home)].filter(Boolean).join(' · '),
    )}</div>
      <div class="session-actions">
        <button type="button" class="chat-button" data-act="resume" title="Resume in a new tab (claude --resume)"><i class="bi bi-play" aria-hidden="true"></i> Resume</button>
        <button type="button" class="chat-button" data-act="fork" title="Continue as a new session, leaving this one as it is (--fork-session)"><i class="bi bi-signpost-split" aria-hidden="true"></i> Fork</button>
        <button type="button" class="chat-button" data-act="attach" title="Send this conversation as a file to the Claude in the focused pane"><i class="bi bi-paperclip" aria-hidden="true"></i> Attach to Claude</button>
      </div>
      <details class="session-files" hidden><summary></summary><ul></ul></details>`;
    const files = head.querySelector<HTMLDetailsElement>('.session-files')!;
    head.onclick = (event) => {
      const target = event.target as HTMLElement;
      const path = target.closest<HTMLElement>('[data-path]')?.dataset.path;
      if (path) return void editor.openFile(path);
      const act = target.closest<HTMLElement>('[data-act]')?.dataset.act;
      if (act === 'resume' || act === 'fork') resumeSession(session, act === 'fork');
      if (act === 'attach')
        void attachText(`session-${session.id.slice(0, 8)}.md`, buildTurns(events).map(turnText).join('\n\n---\n\n'));
    };
    const renderFiles = () => {
      const paths = [...new Set(events.flatMap((e) => (e.kind === 'file_change' ? [e.path] : [])))];
      files.hidden = !paths.length;
      files.querySelector('summary')!.textContent = `${paths.length} file${paths.length === 1 ? '' : 's'} changed`;
      setHtml(
        files.querySelector('ul')!,
        paths
          .map(
            (p) =>
              `<li><button type="button" data-path="${escapeHtml(p)}">${escapeHtml(shortenHome(p, home))}</button></li>`,
          )
          .join(''),
      );
    };
    el.append(head, view.el);
    const channel = new Channel<TranscriptMessage>();
    channel.onmessage = (message) => {
      if (!open) return;
      if (message.reset) events = [];
      if (message.events) events.push(...message.events);
      view.setEvents(events);
      renderFiles();
    };
    editor.openView(session.title, el, () => {
      open = false;
      void transcriptUnwatch(SESSION_WATCH_KEY);
    });
    transcriptWatch(SESSION_WATCH_KEY, session.path, channel).catch((error: unknown) =>
      showToast(`Could not read the session: ${error}`),
    );
  }

  // @step - 3c worktree overview, staging and commit
  /** A pane whose repo is `path`, or whose folder is inside it (panes in hidden tabs have no git info). */
  function paneInWorktree(path: string): TermPane | null {
    return (
      workspace.panes.find((pane) => pane.git?.root === path) ??
      workspace.panes.find((pane) => pane.cwd === path || pane.cwd.startsWith(`${path}/`)) ??
      null
    );
  }

  async function worktreeOverview(): Promise<void> {
    const root = workspace.activePane?.git?.root;
    if (!root) return showToast('Focus a pane inside a git repo first.');
    showToast('Reading worktrees…');
    const rows = await gitWorktreeStatus(root);
    const clashes = findClashes(rows);
    const el = document.createElement('div');
    el.className = 'wt-view';
    el.innerHTML = renderOverview(
      rows,
      clashes,
      (row) => {
        const pane = paneInWorktree(row.path);
        const state = pane?.claude?.state;
        const pr = pane?.pr;
        return {
          claude: state ? STATE_LABELS[state] : '',
          pr: pr ? `#${pr.number} ${pr.checks || pr.state.toLowerCase()}` : '',
        };
      },
      home,
      Date.now() / 1000,
    );
    el.onclick = (event) => {
      const target = event.target as HTMLElement;
      const clash = target.closest<HTMLElement>('[data-clash]')?.dataset.clash;
      const slot = target.closest<HTMLElement>('.wt-check');
      if (clash !== undefined && slot) return void checkClash(root, clashes[Number(clash)], slot);
      const path = target.closest<HTMLElement>('tr[data-path]')?.dataset.path;
      if (!path) return;
      const pane = paneInWorktree(path);
      if (pane) workspace.focusPane(pane);
      else workspace.newTab([{ cwd: path }]);
    };
    editor.openView(`Worktrees of ${shortenHome(rows[0]?.path ?? root, home)}`, el, () => {});
  }

  async function checkClash(root: string, clash: Clash, slot: HTMLElement): Promise<void> {
    slot.textContent = 'Checking…';
    try {
      const conflicts = await gitMergeConflicts(root, clash.a.head, clash.b.head);
      slot.textContent = conflicts.length ? `Conflicts in ${conflicts.join(', ')}` : 'Committed work merges cleanly';
      slot.classList.toggle('bad', conflicts.length > 0);
    } catch (error) {
      slot.textContent = `Check failed: ${error}`;
    }
  }

  async function gitAction(run: () => Promise<unknown>): Promise<void> {
    await run().catch((error: unknown) => showToast(`${error}`));
    await refreshGit();
  }

  /** A fully staged file is unstaged; an unstaged or half-staged one is staged whole. */
  function toggleStaged(root: string, file: ChangedFile): void {
    const fullyStaged = file.staged && !file.unstaged;
    void gitAction(() => (fullyStaged ? gitUnstage(root, [file.path]) : gitStage(root, [file.path])));
  }

  /** New, renamed and untracked files are not offered: HEAD has no version to go back to. */
  const canDiscard = (file: ChangedFile) => !/^(\?\?|A|R|C)/.test(file.status);

  async function discardChanges(root: string, file: ChangedFile): Promise<void> {
    const sure = await askDialog(`Discard all changes to ${file.path}? This cannot be undone.`, {
      title: 'Discard changes',
      kind: 'warning',
      okLabel: 'Discard',
    });
    if (sure) await gitAction(() => gitDiscard(root, [file.path]));
  }

  const commitBox = byId('commit-box') as HTMLFormElement;
  const commitMessage = commitBox.querySelector('textarea')!;

  async function commitStaged(): Promise<void> {
    const git = workspace.activePane?.git;
    if (!git) return;
    if (!git.files.some((file) => file.staged)) return showToast('Nothing staged. Tick files in Changes first.');
    try {
      showToast((await gitCommit(git.root, commitMessage.value)) || 'Committed');
      commitMessage.value = '';
    } catch (error) {
      showToast(`Commit failed: ${error}`);
    }
    await refreshGit();
  }

  /** Typed, not sent, so the request can be edited first. */
  function askClaudeToCommit(): void {
    const pane = claudeTarget();
    if (!pane?.claude?.state) return showToast('Start claude in a pane first.');
    pane.write('Write a commit message for the staged changes (git diff --cached) and commit them. ');
    workspace.focusPane(pane);
  }

  commitBox.onsubmit = (event) => {
    event.preventDefault();
    void commitStaged();
  };
  commitMessage.onkeydown = (event) => {
    if (event.key === 'Enter' && event.metaKey) {
      event.preventDefault();
      void commitStaged();
    }
  };
  commitBox.querySelector<HTMLElement>('[data-act="ask-claude"]')!.onclick = askClaudeToCommit;

  // @step - 4 rendering
  let savedLayout = '';
  function render(): void {
    const now = Date.now() / 1000;
    for (const pane of workspace.visiblePanes) {
      setHtml(pane.bar, renderBar(pane, home, now));
      setHtml(pane.queueBar, renderQueue(pane));
      pane.queueBar.hidden = !pane.queuedPrompt;
    }
    workspace.renderTabs();
    renderSidebar();
    renderUsage(byId('usage'), workspace.panes, now);
    const layout = JSON.stringify(workspace.layout);
    if (layout !== savedLayout) {
      savedLayout = layout;
      storage.set('layout', workspace.layout);
    }
  }

  let treeSignature = '';
  function renderSidebar(): void {
    const waiting = workspace.panes.flatMap((pane) => {
      const tool = pendingPermission(pane);
      return tool ? [{ pane, tool }] : [];
    });
    renderApprovals(byId('approvals'), waiting);
    const sessionCount = renderSessions(byId('sessions'), workspace.panes, workspace.activePane);
    byId('sessions-empty').hidden = sessionCount > 0;
    const active = workspace.activePane;
    const git = active?.git ?? null;
    setHtml(
      byId('changes-count'),
      git?.files.length ? `${git.files.length} ${lineCounts(git.added, git.removed)}` : '',
    );
    renderChanges(byId('changes'), git);
    byId('commit-box').hidden = !git?.files.length;
    if (!active) {
      treeSignature = '';
      return tree.setRoot(null);
    }
    const signature = `${git?.root}\n${(git?.files ?? []).map((f) => `${f.status} ${f.path}`).join('\n')}`;
    if (signature !== treeSignature) {
      treeSignature = signature;
      tree.setGitStatus(git?.root ?? null, git?.files ?? []);
      void tree.refresh();
    }
    tree.setRoot(git?.root ?? active.cwd);
  }

  // @step - 5 clicks and context menus
  byId('approvals').addEventListener('click', (event) => {
    const target = event.target as HTMLElement;
    const action = target.closest<HTMLElement>('[data-approval]')?.dataset.approval;
    const id = Number(target.closest<HTMLElement>('[data-pane-id]')?.dataset.paneId);
    const pane = workspace.panes.find((p) => p.id === id);
    if (!pane || !action) return;
    if (action === 'open') return workspace.focusPane(pane);
    answerPermission(pane, action === 'approve');
  });
  byId('sessions').addEventListener('click', (event) => {
    const id = Number((event.target as HTMLElement).closest<HTMLElement>('[data-pane-id]')?.dataset.paneId);
    const pane = workspace.panes.find((p) => p.id === id);
    if (pane) workspace.focusPane(pane);
  });
  const changedFileAt = (event: Event) => {
    const index = Number((event.target as HTMLElement).closest<HTMLElement>('[data-index]')?.dataset.index);
    const git = workspace.activePane?.git;
    const file = git?.files[index];
    return git && file ? { root: git.root, file } : null;
  };
  byId('changes').addEventListener('click', (event) => {
    const git = workspace.activePane?.git;
    const stage = (event.target as HTMLElement).closest<HTMLElement>('[data-stage]')?.dataset.stage;
    const staged = git?.files[Number(stage)];
    if (git && staged) return toggleStaged(git.root, staged);
    const changed = changedFileAt(event);
    if (changed) openChangedDiff(changed.root, changed.file);
  });
  byId('changes').addEventListener('contextmenu', (event) => {
    const changed = changedFileAt(event);
    if (!changed) return;
    event.preventDefault();
    const path = `${changed.root}/${changed.file.path}`;
    const { root, file } = changed;
    const fullyStaged = file.staged && !file.unstaged;
    void showMenu([
      { text: 'Open diff', action: () => openChangedDiff(root, file) },
      fullyStaged
        ? { text: 'Unstage', action: () => void gitAction(() => gitUnstage(root, [file.path])) }
        : { text: 'Stage', action: () => void gitAction(() => gitStage(root, [file.path])) },
      ...(canDiscard(file) ? [{ text: 'Discard changes…', action: () => void discardChanges(root, file) }] : []),
      'separator',
      ...fileMenu(path, false),
    ]);
  });
  byId('stage').addEventListener('click', (event) => {
    const target = event.target as HTMLElement;
    const pane = workspace.panes.find((p) => p.el.contains(target)) ?? null;
    const action = target.closest<HTMLElement>('[data-action]')?.dataset.action;
    if (action === 'toggle-view') return toggleConversation(pane);
    if (pane && action === 'close-pane') {
      if (confirmClose([pane], 'Claude is still working in this pane. Click × again to close it.')) {
        workspace.closePane(pane);
      }
      return;
    }
    if (pane && action?.startsWith('queue-')) return handleQueueAction(pane, action);
    const url = target.closest<HTMLElement>('[data-url]')?.dataset.url;
    if (url) void openUrl(url);
  });
  byId('stage').addEventListener('contextmenu', (event) => {
    const target = event.target as HTMLElement;
    const pane = workspace.panes.find((p) => p.el.contains(target));
    if (!pane || !target.closest('.pane-term')) return;
    event.preventDefault();
    workspace.focusPane(pane);
    const selection = pane.term.getSelection();
    void showMenu([
      ...linkMenu(pane, pane.hoveredLink),
      ...(selection ? [{ text: 'Copy', action: () => copy(selection) }] : []),
      { text: 'Paste', action: () => void pasteText().then((text) => pane.term.paste(text)) },
      { text: 'Select All', action: () => pane.term.selectAll() },
      'separator',
      { text: 'Find…', action: () => pane.openSearch() },
      { text: 'Clear', action: () => pane.clear() },
      'separator',
      { text: 'Split right', action: () => workspace.split('horizontal') },
      { text: 'Split down', action: () => workspace.split('vertical') },
      { text: 'Close pane', action: closeFocused },
    ]);
  });

  // @step - 6 commands, quick open and shortcuts
  let closeArmedFor: TermPane | null = null;
  /** True when nothing in `panes` is busy, or on the second request within CLOSE_CONFIRM_MS. */
  function confirmClose(panes: TermPane[], warning: string): boolean {
    if (!panes.some((p) => p.isClaudeBusy) || closeArmedFor === panes[0]) {
      closeArmedFor = null;
      return true;
    }
    closeArmedFor = panes[0];
    setTimeout(() => (closeArmedFor = null), CLOSE_CONFIRM_MS);
    showToast(warning);
    return false;
  }

  function closeFocused(): void {
    if (editor.isOpen && editor.el.contains(document.activeElement)) {
      if (editor.close()) workspace.activePane?.focus();
      return;
    }
    const pane = workspace.activePane;
    if (pane && confirmClose([pane], 'Claude is still working in this pane. Press Cmd+W again to close it.')) {
      workspace.closePane(pane);
    }
  }

  function renameTab(): void {
    palette.ask(
      'Tab name…',
      'Enter rename · empty Enter uses the folder name',
      (name) => {
        workspace.renameActiveTab(name);
        workspace.activePane?.focus();
      },
      workspace.activeTabName,
    );
  }

  function applyConfig(): void {
    storage.set('fontSize', config.fontSize);
    for (const pane of workspace.panes) pane.applyConfig(config);
    editor.applyConfig();
  }

  function zoom(size: number): void {
    config.fontSize = Math.min(FONT_SIZE_RANGE.max, Math.max(FONT_SIZE_RANGE.min, size));
    applyConfig();
    showToast(`Font size ${config.fontSize}`);
  }

  const settings = byId('settings') as HTMLDialogElement;
  settings.addEventListener('close', () => workspace.activePane?.focus());
  const openSettings = bindSettings(settings, config, () => {
    applyConfig();
    showToast('Settings saved');
  });
  byId('settings-button').addEventListener('click', openSettings);

  async function quickOpen(): Promise<void> {
    const pane = workspace.activePane;
    const root = pane?.git?.root;
    if (!root) return showToast('Quick open works inside a git repo.');
    const files = await listFiles(root);
    palette.open(
      `Open file in ${pane.label}…`,
      'Enter open · ⌘Enter mention in Claude · Tab mark several, then Enter mentions them all',
      files.map((relative) => ({
        label: relative,
        run: (withMod) => (withMod ? mentionPath(`${root}/${relative}`) : void editor.openFile(`${root}/${relative}`)),
      })),
      '',
      (items) => mentionPaths(items.map((item) => `${root}/${item.label}`)),
    );
  }

  function toggleSidebar(): void {
    const sidebar = byId('sidebar');
    sidebar.hidden = !sidebar.hidden;
    byId('sidebar-toggle').setAttribute('aria-expanded', String(!sidebar.hidden));
  }
  byId('sidebar-toggle').addEventListener('click', toggleSidebar);
  byId('tree-collapse').addEventListener('click', () => tree.collapseAll());
  byId('tree-refresh').addEventListener('click', () => void tree.refresh());

  const help = byId('help') as HTMLDialogElement;
  help.addEventListener('close', () => workspace.activePane?.focus());

  const commands: PaletteItem[] = [
    { label: 'Quick open file', detail: '⌘P', run: () => void quickOpen() },
    { label: 'New tab', detail: '⌘T', run: () => workspace.newTab() },
    { label: 'Rename tab', detail: 'double-click tab', run: renameTab },
    { label: 'Split pane right', detail: '⌘D', run: () => workspace.split('horizontal') },
    { label: 'Split pane down', detail: '⌘⇧D', run: () => workspace.split('vertical') },
    { label: 'Open folder in a new tab…', run: () => void openFolder() },
    { label: 'New worktree tab (branch, .env files, PORT, claude)', run: newWorktreeTab },
    { label: 'Close pane or editor', detail: '⌘W', run: closeFocused },
    { label: 'Queue prompt for when Claude is done', detail: '⌘J', run: queuePrompt },
    { label: 'Toggle conversation view', detail: '⌘E', run: () => toggleConversation() },
    { label: 'Find in terminal or conversation', detail: '⌘F', run: () => find() },
    { label: 'Clear terminal', detail: '⌘K', run: () => workspace.activePane?.clear() },
    { label: 'Toggle sidebar', detail: '⌘B', run: toggleSidebar },
    { label: 'Collapse all folders', run: () => tree.collapseAll() },
    { label: 'Font bigger', detail: '⌘=', run: () => zoom(config.fontSize + 1) },
    { label: 'Font smaller', detail: '⌘-', run: () => zoom(config.fontSize - 1) },
    { label: 'Font reset', detail: '⌘0', run: () => zoom(defaultFontSize) },
    { label: 'Git: switch branch…', run: () => void switchBranch() },
    { label: 'Git: compare branch to main (PR view)', run: () => void compareToMain() },
    { label: 'Git: what this Claude session changed', run: () => void sessionChanges() },
    { label: 'Git: worktree overview and clashes', run: () => void worktreeOverview() },
    {
      label: 'Git: commit ticked files',
      run: () => {
        if (byId('sidebar').hidden) toggleSidebar();
        commitMessage.focus();
      },
    },
    { label: 'Git: pull (fast-forward only)', run: () => runInShell('git pull --ff-only') },
    { label: 'Git: push branch', run: () => runInShell('git push -u origin HEAD') },
    { label: 'GitHub: create PR in browser', run: () => runInShell('gh pr create --web') },
    { label: 'GitHub: check out a PR…', run: () => void checkoutPr() },
    { label: 'GitHub: watch PR checks', run: () => runInShell('gh pr checks --watch') },
    { label: 'GitHub: open repo in browser', run: () => runInShell('gh browse') },
    { label: 'Claude: mention all changed files', run: mentionChangedFiles },
    { label: 'Claude: attach the uncommitted diff', run: () => void attachDiff() },
    { label: 'Claude: attach files from anywhere…', run: () => void attachFromDialog() },
    { label: 'Claude: continue last session', run: () => runInShell('claude --continue') },
    { label: 'Claude: pick a session to resume', run: () => runInShell('claude --resume') },
    { label: 'Claude: browse past sessions in this repo', run: () => void browseSessions(false) },
    { label: 'Claude: browse past sessions in all projects', run: () => void browseSessions(true) },
    { label: 'Claude: search past sessions…', run: searchSessions },
    {
      label: 'Open PR in browser',
      run: () =>
        workspace.activePane?.pr ? void openUrl(workspace.activePane.pr.url) : showToast('No PR for this branch.'),
    },
    {
      label: 'Copy branch name',
      run: () =>
        workspace.activePane?.git?.branch ? copy(workspace.activePane.git.branch) : showToast('Not in a git repo.'),
    },
    {
      label: 'Refresh git, PR and files',
      run: () =>
        void refreshGit()
          .then(refreshPr)
          .then(() => tree.refresh()),
    },
    { label: 'Settings', detail: '⌘,', run: openSettings },
    { label: 'Show shortcuts', detail: '⌘/', run: () => help.showModal() },
  ];
  function find(): void {
    const pane = workspace.activePane;
    const chat = pane && chats.get(pane);
    if (chat) chat.view.focusSearch();
    else pane?.openSearch();
  }

  const openCommands = () => palette.open('Run a command…', 'Enter run', commands);

  const shortcuts: Record<string, () => void> = {
    p: () => void quickOpen(),
    P: openCommands,
    t: () => workspace.newTab(),
    d: () => workspace.split('horizontal'),
    D: () => workspace.split('vertical'),
    w: closeFocused,
    b: toggleSidebar,
    j: queuePrompt,
    f: () => find(),
    e: () => toggleConversation(),
    k: () => workspace.activePane?.clear(),
    '=': () => zoom(config.fontSize + 1),
    '+': () => zoom(config.fontSize + 1),
    '-': () => zoom(config.fontSize - 1),
    '0': () => zoom(defaultFontSize),
    '/': () => (help.open ? help.close() : help.showModal()),
    ',': openSettings,
    '{': () => editor.step(-1),
    '}': () => editor.step(1),
    ']': () => workspace.cyclePane(1),
    '[': () => workspace.cyclePane(-1),
  };
  window.addEventListener(
    'keydown',
    (event) => {
      if (!event.metaKey || event.altKey || event.ctrlKey) return;
      const lower = event.key.toLowerCase();
      const key = event.shiftKey && (lower === 'p' || lower === 'd') ? lower.toUpperCase() : lower;
      if (TERMINAL_ONLY_SHORTCUTS.has(key) && editor.el.contains(document.activeElement)) return;
      const action = /^[1-9]$/.test(key) ? () => workspace.selectTab(Number(key) - 1) : shortcuts[key];
      if (!action) return;
      event.preventDefault();
      event.stopPropagation();
      action();
    },
    true,
  );

  // @step - 7 drag and drop, visibility, startup
  void getCurrentWebview().onDragDropEvent(async (event) => {
    if (event.payload.type !== 'drop') return;
    const { x, y } = event.payload.position.toLogical(devicePixelRatio);
    const target = document.elementFromPoint(x, y);
    const pane = workspace.panes.find((p) => target && p.el.contains(target)) ?? workspace.activePane;
    if (!pane) return;
    pane.write(`${quotePaths(await stablePaths(event.payload.paths))} `);
    pane.focus();
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void refreshGit();
  });

  // @step - 8 empty state, shown at launch with no saved tabs and after the last tab closes
  function focusEmptyState(): void {
    byId('empty-state').querySelector('button')?.focus();
  }

  async function openFolder(): Promise<void> {
    const picked = await openDialog({ directory: true, defaultPath: workspace.activePane?.cwd ?? home });
    if (typeof picked === 'string') workspace.newTab([{ cwd: picked }]);
  }

  byId('empty-state').addEventListener('click', (event) => {
    const act = (event.target as HTMLElement).closest<HTMLElement>('[data-empty]')?.dataset.empty;
    if (act === 'new') workspace.newTab();
    if (act === 'folder') void openFolder();
    if (act === 'sessions') void browseSessions(true);
  });

  const layout = parseLayout(storage.get<unknown>('layout', []));
  for (const tab of layout) workspace.newTab(tab.panes, tab.name, tab.color, tab.icon, tab.split);
  workspace.selectTab(0);
  workspace.renderTabs();
  if (!workspace.activePane) focusEmptyState();
  showApp();

  every(CLAUDE_REFRESH_MS, refreshClaude, true);
  every(GIT_REFRESH_MS, refreshGit);
  every(PR_REFRESH_MS, refreshPr);
}

main().catch((error: unknown) => {
  console.error(error);
  showApp();
});
