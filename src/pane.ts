import { Channel } from '@tauri-apps/api/core';
import { openUrl } from '@tauri-apps/plugin-opener';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { WebglAddon } from '@xterm/addon-webgl';
import { Terminal } from '@xterm/xterm';

import {
  type ClaudePane,
  type GitInfo,
  type PrInfo,
  ptyKill,
  ptyResize,
  ptySpawn,
  ptyWrite,
  saveAttachment,
} from './api.ts';
import { CommandBlocks, type OutputAction, parseCommandMark } from './blocks.ts';
import type { Config } from './config.ts';
import { findPathLinks, parseOsc7, quotePaths, wheelReports } from './format.ts';
import { TERMINAL_THEME } from './theme.ts';
import { showToast } from './ui.ts';

/** ESC + CR is what Option+Enter sends; Claude Code reads it as "new line" instead of "submit". */
const NEWLINE_IN_PROMPT = '\x1b\r';
/** Claude Code treats text and Enter that arrive together as a paste, so Enter goes in a later write. */
const SUBMIT_DELAY_MS = 100;
const LINK_HINT = '⌘+click to open';

/** The link under the pointer, for the hover hint and the right-click menu. */
export type HoveredLink = { kind: 'url'; url: string } | { kind: 'path'; path: string; line: number | null };

export interface PaneEvents {
  onFocus(pane: TermPane): void;
  onExit(pane: TermPane): void;
  onCwd(pane: TermPane): void;
  onOpenPath(pane: TermPane, path: string, line: number | null): void;
  /** Copy, Open or Send on a long command block. */
  onOutput(text: string, action: OutputAction): void;
}

/** One shell: an xterm view, its PTY, and what Dispatch knows about it (folder, git, PR, Claude). */
export class TermPane {
  readonly el = document.createElement('section');
  readonly bar = document.createElement('footer');
  readonly queueBar = document.createElement('div');
  readonly term: Terminal;
  private readonly fit = new FitAddon();
  private readonly search = new SearchAddon();
  private readonly searchForm = document.createElement('form');
  private readonly resizeObserver: ResizeObserver;
  private readonly termView = document.createElement('div');
  private readonly blocks: CommandBlocks;
  private chatView: HTMLElement | null = null;
  private ptyId: number | null = null;
  private inputWhenReady = '';
  /** Mouse mode 1006 (SGR reports), which xterm applies but does not expose. */
  private sgrMouse = false;
  /** Scrolled distance not yet sent as whole lines. */
  private wheelLines = 0;

  cwd: string;
  /** Last Claude session seen here; saved with the layout so a restart can offer `claude --resume`. */
  sessionId: string | null = null;
  /** HEAD when Dispatch first saw the current Claude session, for "what this session changed". */
  sessionBase: { id: string; root: string; head: string } | null = null;
  /** Prompt to send when Claude next goes to done. */
  queuedPrompt: string | null = null;
  /** `PORT` for the shell; set before `start()`. */
  port: number | null = null;
  /** True while the shell waits at its prompt (OSC 7 at each prompt, OSC 633;C when a command starts). */
  atPrompt = false;
  /** Seconds since epoch of the last key typed in the terminal; a permission prompt older than this was answered there. */
  lastInputAt = 0;
  git: GitInfo | null = null;
  pr: PrInfo | null = null;
  claude: ClaudePane | null = null;
  hoveredLink: HoveredLink | null = null;

  constructor(
    private readonly config: Config,
    cwd: string,
    private readonly events: PaneEvents,
  ) {
    this.cwd = cwd;
    this.el.className = 'pane';
    this.bar.className = 'pane-bar';
    this.queueBar.className = 'pane-queue';
    this.queueBar.hidden = true;
    const view = this.termView;
    view.className = 'pane-term';
    const close = document.createElement('button');
    close.className = 'pane-close icon-button';
    close.dataset.action = 'close-pane';
    close.title = 'Close pane (⌘W)';
    close.setAttribute('aria-label', 'Close pane');
    close.innerHTML = '<i class="bi bi-x-lg" aria-hidden="true"></i>';
    this.el.append(view, close, this.buildSearchForm(), this.queueBar, this.bar);

    this.term = new Terminal({
      fontFamily: config.fontFamily,
      fontSize: config.fontSize,
      lineHeight: config.lineHeight,
      cursorStyle: config.cursorStyle,
      cursorBlink: config.cursorBlink,
      macOptionIsMeta: config.optionIsMeta,
      // Option+drag selects text even when Claude Code, vim or less own the mouse.
      macOptionClickForcesSelection: true,
      // OSC 8 links, which Claude Code prints; xterm's default handler opens nothing in the web view.
      linkHandler: {
        activate: (event, uri) => event.metaKey && void openUrl(uri),
        hover: (_event, uri) => this.hoverLink({ kind: 'url', url: uri }),
        leave: () => this.hoverLink(null),
      },
      allowProposedApi: true,
      scrollback: config.scrollback,
      theme: TERMINAL_THEME,
    });
    this.term.loadAddon(this.fit);
    this.term.loadAddon(this.search);
    this.term.loadAddon(new Unicode11Addon());
    this.term.unicode.activeVersion = '11';
    this.term.loadAddon(
      new WebLinksAddon((event, uri) => event.metaKey && void openUrl(uri), {
        hover: (_event, uri) => this.hoverLink({ kind: 'url', url: uri }),
        leave: () => this.hoverLink(null),
      }),
    );
    this.registerPathLinks();
    this.term.parser.registerOscHandler(7, (data) => this.handleCwdReport(data));
    this.blocks = new CommandBlocks(this.term, (text, action) => this.events.onOutput(text, action));
    this.term.parser.registerOscHandler(633, (data) => {
      const mark = parseCommandMark(data);
      if (mark?.kind === 'start') {
        this.atPrompt = false;
        this.blocks.start();
      }
      if (mark?.kind === 'end') this.blocks.end(mark.exitCode);
      return true;
    });
    this.term.attachCustomKeyEventHandler((event) => this.handleKey(event));
    this.term.attachCustomWheelEventHandler((event) => this.handleWheel(event));
    this.term.parser.registerCsiHandler({ prefix: '?', final: 'h' }, (params) => this.trackSgrMouse(params, true));
    this.term.parser.registerCsiHandler({ prefix: '?', final: 'l' }, (params) => this.trackSgrMouse(params, false));
    this.term.parser.registerEscHandler({ final: 'c' }, () => this.trackSgrMouse([1006], false));
    this.term.open(view);
    this.loadGpuRenderer();
    this.el.addEventListener('focusin', () => this.events.onFocus(this));
    view.addEventListener('paste', (event) => this.pasteImage(event), true);
    this.term.onData((data) => {
      this.lastInputAt = Date.now() / 1000;
      this.write(data);
    });

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(view);
  }

  get id(): number | null {
    return this.ptyId;
  }

  /** Folder name shown in tabs and the sessions list. */
  get label(): string {
    const root = this.git?.root ?? this.cwd;
    return this.claude?.status?.workspace?.git_worktree ?? root.split('/').pop() ?? root;
  }

  /** True while a Claude session here is mid-task, so closing the pane would cut it off. */
  get isClaudeBusy(): boolean {
    return this.claude?.state === 'working' || this.claude?.state === 'needs_you';
  }

  async start(): Promise<void> {
    this.fit.fit();
    const output = new Channel<ArrayBuffer>();
    output.onmessage = (bytes) => {
      if (bytes.byteLength === 0) this.events.onExit(this);
      else this.term.write(new Uint8Array(bytes));
    };
    this.ptyId = await ptySpawn(this.cwd, this.port, this.config.shortPrompt, this.term.cols, this.term.rows, output);
  }

  write(data: string): void {
    if (this.ptyId !== null) void ptyWrite(this.ptyId, data);
  }

  /** Bracketed paste keeps a multi-line prompt as one message; without it, new lines become Option+Enter. */
  submitPrompt(text: string): void {
    this.write(
      this.term.modes.bracketedPasteMode ? `\x1b[200~${text}\x1b[201~` : text.replace(/\n/g, NEWLINE_IN_PROMPT),
    );
    setTimeout(() => this.write('\r'), SUBMIT_DELAY_MS);
  }

  get showingChat(): boolean {
    return this.chatView !== null;
  }

  /** Shows `view` in place of the terminal, or the terminal again for null. The shell keeps running either way. */
  showChat(view: HTMLElement | null): void {
    this.chatView?.remove();
    this.chatView = view;
    if (view) this.termView.after(view);
    this.termView.hidden = view !== null;
  }

  /** Types `text` into the Claude prompt and starts a new line, without sending. */
  typePromptLine(text: string): void {
    this.write(text);
    setTimeout(() => this.write(NEWLINE_IN_PROMPT), SUBMIT_DELAY_MS);
  }

  /** Types `text` once the shell shows its first prompt (its first OSC 7 report), so rc files cannot eat it. */
  typeWhenReady(text: string): void {
    this.inputWhenReady = text;
  }

  focus(): void {
    this.term.focus();
  }

  clear(): void {
    this.term.clear();
  }

  /** Re-reads the terminal settings after Settings or a font zoom changed them. */
  applyConfig(config: Config): void {
    Object.assign(this.term.options, {
      fontFamily: config.fontFamily,
      fontSize: config.fontSize,
      lineHeight: config.lineHeight,
      scrollback: config.scrollback,
      macOptionIsMeta: config.optionIsMeta,
      cursorStyle: config.cursorStyle,
      cursorBlink: config.cursorBlink,
    });
    this.resize();
  }

  openSearch(): void {
    this.searchForm.hidden = false;
    const input = this.searchForm.querySelector('input')!;
    input.select();
    input.focus();
  }

  dispose(): void {
    this.resizeObserver.disconnect();
    if (this.ptyId !== null) void ptyKill(this.ptyId);
    this.term.dispose();
    this.el.remove();
  }

  /** ⌘↑ / ⌘↓ jump between commands on the normal screen; full-screen apps keep the keys. */
  private handleKey(event: KeyboardEvent): boolean {
    const arrow = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0;
    if (arrow && event.metaKey && !event.altKey && !event.ctrlKey && this.term.buffer.active.type === 'normal') {
      if (event.type === 'keydown') this.blocks.jump(arrow);
      return false;
    }
    if (event.key !== 'Enter' || !event.shiftKey || event.metaKey || event.ctrlKey) return true;
    if (event.type === 'keydown') this.write(NEWLINE_IN_PROMPT);
    return false;
  }

  /**
   * Apps on the alternate screen (Claude Code's fullscreen mode, vim, less) get one wheel report, or
   * one arrow key when they did not ask for the mouse, per line scrolled. xterm sends one per wheel
   * event however far it went and scales trackpad movement down, so scrolling in them crawled.
   * The normal screen keeps xterm's own scrollback scrolling.
   */
  private handleWheel(event: WheelEvent): boolean {
    const mouse = this.term.modes.mouseTrackingMode;
    if (this.term.buffer.active.type !== 'alternate' || mouse === 'x10' || event.shiftKey || event.deltaY === 0)
      return true;
    event.preventDefault();
    const screen = this.termView.querySelector('.xterm-screen')!.getBoundingClientRect();
    const cellHeight = screen.height / this.term.rows;
    this.wheelLines += event.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? event.deltaY / cellHeight : event.deltaY;
    const lines = Math.trunc(this.wheelLines);
    if (lines === 0) return false;
    this.wheelLines -= lines;
    if (mouse === 'none') {
      const arrow = (this.term.modes.applicationCursorKeysMode ? '\x1bO' : '\x1b[') + (lines < 0 ? 'A' : 'B');
      this.write(arrow.repeat(Math.abs(lines)));
    } else {
      const col = Math.floor((event.clientX - screen.left) / (screen.width / this.term.cols)) + 1;
      const row = Math.floor((event.clientY - screen.top) / cellHeight) + 1;
      this.write(
        wheelReports(
          lines,
          Math.min(Math.max(col, 1), this.term.cols),
          Math.min(Math.max(row, 1), this.term.rows),
          this.sgrMouse,
        ),
      );
    }
    return false;
  }

  /**
   * Follows DECSET/DECRST 1006 and full resets; returns false so xterm still applies them.
   * shortcut: modes 1015 and 1016 are not followed, so apps using them get X10 reports; add them if one shows up.
   */
  private trackSgrMouse(params: (number | number[])[], on: boolean): boolean {
    if (params.includes(1006)) this.sgrMouse = on;
    return false;
  }

  /**
   * ⌘V with only an image on the clipboard (a screenshot) saves it and types its path, so Claude
   * can read it. Clipboard text wins, since apps like Numbers put an image beside copied text.
   * Runs in the capture phase so xterm's own paste never sees the event.
   */
  private pasteImage(event: ClipboardEvent): void {
    const data = event.clipboardData;
    const image = [...(data?.files ?? [])].find((file) => file.type.startsWith('image/'));
    if (!image || data?.getData('text/plain')) return;
    event.preventDefault();
    event.stopPropagation();
    void image
      .arrayBuffer()
      .then((bytes) => saveAttachment(image.name || 'pasted.png', bytes))
      .then(
        (path) => this.write(`${quotePaths([path])} `),
        (error: unknown) => showToast(`Paste failed: ${error}`),
      );
  }

  private hoverLink(link: HoveredLink | null): void {
    this.hoveredLink = link;
    this.termView.title = link ? LINK_HINT : '';
  }

  private handleCwdReport(data: string): boolean {
    this.atPrompt = true;
    if (this.inputWhenReady) {
      this.write(this.inputWhenReady);
      this.inputWhenReady = '';
    }
    const cwd = parseOsc7(data);
    if (cwd && cwd !== this.cwd) {
      this.cwd = cwd;
      this.events.onCwd(this);
    }
    return true;
  }

  /** WebGL draws large outputs far faster; on failure or a lost GPU context xterm falls back to its DOM renderer. */
  private loadGpuRenderer(): void {
    try {
      const webgl = new WebglAddon();
      webgl.onContextLoss(() => webgl.dispose());
      this.term.loadAddon(webgl);
    } catch (error) {
      console.warn('WebGL renderer unavailable, using DOM renderer', error);
    }
  }

  private resize(): void {
    if (!this.el.isConnected || this.el.offsetWidth === 0) return;
    this.fit.fit();
    if (this.ptyId !== null) void ptyResize(this.ptyId, this.term.cols, this.term.rows);
  }

  /** Find bar: Enter = next, Shift+Enter = previous, Escape = close. */
  private buildSearchForm(): HTMLFormElement {
    const form = this.searchForm;
    form.className = 'pane-search';
    form.hidden = true;
    form.innerHTML = `<input type="search" placeholder="Find" aria-label="Find in terminal" />
      <button type="button" data-dir="prev" aria-label="Previous match">↑</button>
      <button type="button" data-dir="next" aria-label="Next match">↓</button>`;
    const input = form.querySelector('input')!;
    const find = (backwards: boolean) =>
      backwards ? this.search.findPrevious(input.value) : this.search.findNext(input.value);
    form.onsubmit = (event) => event.preventDefault();
    form.onclick = (event) => {
      const dir = (event.target as HTMLElement).dataset.dir;
      if (dir) find(dir === 'prev');
    };
    input.oninput = () => find(false);
    input.onkeydown = (event) => {
      if (event.key === 'Enter') find(event.shiftKey);
      if (event.key === 'Escape') {
        form.hidden = true;
        this.search.clearDecorations();
        this.term.clearSelection();
        this.focus();
      }
    };
    return form;
  }

  // shortcut: links are found per screen row, so a path wrapped across two rows is not clickable
  private registerPathLinks(): void {
    this.term.registerLinkProvider({
      provideLinks: (row, callback) => {
        const text = this.term.buffer.active.getLine(row - 1)?.translateToString(true) ?? '';
        callback(
          findPathLinks(text).map((link) => ({
            text: link.text,
            range: { start: { x: link.start + 1, y: row }, end: { x: link.start + link.text.length, y: row } },
            decorations: { underline: true, pointerCursor: true },
            activate: (event: MouseEvent) => event.metaKey && this.events.onOpenPath(this, link.path, link.line),
            hover: () => this.hoverLink({ kind: 'path', path: link.path, line: link.line }),
            leave: () => this.hoverLink(null),
          })),
        );
      },
    });
  }
}
