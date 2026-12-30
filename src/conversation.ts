import * as monaco from 'monaco-editor';

import { copyText } from './api.ts';
import { buildTurns, type ToolCall, type TranscriptEvent, type Turn } from './conversation-model.ts';
import { lastResponse, renderTurn, turnText } from './conversation-render.ts';
import { escapeHtml } from './format.ts';
import { showToast } from './ui.ts';

/** Fence names Claude uses, mapped to Monaco language ids. */
export const LANGUAGES: Record<string, string> = {
  ts: 'typescript',
  tsx: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  py: 'python',
  rs: 'rust',
  yml: 'yaml',
  md: 'markdown',
  json: 'json',
  css: 'css',
  html: 'html',
  diff: 'plaintext',
};
/** Within this many pixels of the bottom counts as "at the bottom", so auto-scroll stays on. */
const BOTTOM_SLACK_PX = 40;

export interface ConversationEvents {
  onSubmit(text: string): void;
  onPermission(approve: boolean): void;
  onShowTerminal(): void;
  onOpenFile(path: string): void;
}

/**
 * The Conversation view of one pane. Turns are re-rendered as HTML and only turns whose HTML
 * changed are swapped, so scroll position, selection and focus survive the stream of updates.
 * What the user opened or closed is kept in `overrides`; everything else uses the defaults
 * (the running and the last turn open, tool cards closed).
 */
export class ConversationView {
  readonly el = document.createElement('div');
  private readonly list = document.createElement('div');
  private readonly empty = document.createElement('p');
  private readonly permission = document.createElement('div');
  private readonly search: HTMLInputElement;
  private readonly count: HTMLElement;
  private readonly live: HTMLElement;
  private readonly autoButton: HTMLButtonElement;
  private readonly prompt: HTMLTextAreaElement;
  private readonly overrides = new Map<string, boolean>();
  private readonly colorCache = new Map<string, string>();
  private turns: Turn[] = [];
  private rendered = new Map<string, { node: HTMLElement; html: string }>();
  private autoScroll = true;
  private renderQueued = false;

  /** `readOnly` drops the prompt box and the terminal button, for reading a past session. */
  constructor(
    private readonly events: ConversationEvents,
    readOnly = false,
  ) {
    this.el.className = 'pane-chat';
    this.el.innerHTML = `
      <div class="chat-toolbar">
        <button type="button" class="chat-button" data-act="terminal" title="Show the terminal (⌘E)"><i class="bi bi-terminal" aria-hidden="true"></i> Terminal</button>
        <span class="chat-live"></span>
        <input type="search" class="chat-search" placeholder="Search conversation" aria-label="Search conversation" />
        <span class="chat-count" aria-live="polite"></span>
        <span class="chat-spacer"></span>
        <button type="button" class="icon-button" data-act="expand" title="Expand all tool cards" aria-label="Expand all tool cards"><i class="bi bi-arrows-expand" aria-hidden="true"></i></button>
        <button type="button" class="icon-button" data-act="collapse" title="Collapse all tool cards" aria-label="Collapse all tool cards"><i class="bi bi-arrows-collapse" aria-hidden="true"></i></button>
        <button type="button" class="icon-button" data-act="auto" aria-pressed="true" title="Auto-scroll" aria-label="Auto-scroll"><i class="bi bi-chevron-bar-down" aria-hidden="true"></i></button>
        <button type="button" class="icon-button" data-act="copy" title="Copy last response" aria-label="Copy last response"><i class="bi bi-clipboard" aria-hidden="true"></i></button>
      </div>`;
    this.search = this.el.querySelector('.chat-search')!;
    this.count = this.el.querySelector('.chat-count')!;
    this.live = this.el.querySelector('.chat-live')!;
    this.autoButton = this.el.querySelector('[data-act="auto"]')!;
    this.list.className = 'chat-list';
    this.empty.className = 'chat-empty';
    this.empty.textContent = 'No Claude session here yet. Run claude in the terminal, then come back.';
    this.permission.className = 'chat-permission';
    this.permission.hidden = true;
    const form = document.createElement('form');
    form.className = 'chat-prompt';
    form.innerHTML = `<textarea rows="1" placeholder="Message Claude · Enter send · ⇧Enter new line" aria-label="Message Claude"></textarea>
      <button type="submit" class="icon-button" title="Send" aria-label="Send"><i class="bi bi-send" aria-hidden="true"></i></button>`;
    this.prompt = form.querySelector('textarea')!;
    this.el.append(this.list, this.empty, this.permission, form);
    form.hidden = readOnly;
    this.el.querySelector<HTMLElement>('[data-act="terminal"]')!.hidden = readOnly;

    this.el.querySelector('.chat-toolbar')!.addEventListener('click', (event) => this.handleToolbar(event));
    this.search.oninput = () => this.applySearch();
    this.list.addEventListener('click', (event) => this.handleListClick(event));
    this.list.addEventListener('scroll', () => this.setAutoScroll(this.isAtBottom(), false));
    this.permission.addEventListener('click', (event) => {
      const act = (event.target as HTMLElement).closest<HTMLElement>('[data-permission]')?.dataset.permission;
      if (act === 'terminal') this.events.onShowTerminal();
      else if (act) this.events.onPermission(act === 'approve');
    });
    form.onsubmit = (event) => {
      event.preventDefault();
      this.submit();
    };
    this.prompt.onkeydown = (event) => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        this.submit();
      }
    };
    this.prompt.oninput = () => this.fitPrompt();
    this.render();
  }

  /** Replaces the whole event list (the caller keeps it); rendering waits for the next frame. */
  setEvents(events: TranscriptEvent[]): void {
    this.turns = buildTurns(events);
    if (this.renderQueued) return;
    this.renderQueued = true;
    requestAnimationFrame(() => {
      this.renderQueued = false;
      this.render();
    });
  }

  /** The tool Claude is asking to run, or null. Shown above the prompt box with Approve / Reject. */
  setPermission(pending: Pick<ToolCall, 'name' | 'summary'> | null): void {
    this.permission.hidden = !pending;
    if (!pending) return void this.permission.replaceChildren();
    const html = `<div class="permission-text"><i class="bi bi-shield-exclamation" aria-hidden="true"></i>
        <span>Claude wants to use <b>${escapeHtml(pending.name || 'a tool')}</b></span>
        <code>${escapeHtml(pending.summary)}</code></div>
      <div class="permission-actions">
        <button type="button" class="primary" data-permission="approve">Approve</button>
        <button type="button" data-permission="reject">Reject</button>
        <button type="button" data-permission="terminal" title="More options, like always allowing it">Answer in terminal</button>
      </div>`;
    if (this.permission.innerHTML !== html) this.permission.innerHTML = html;
  }

  /** Session state shown in the toolbar, so a live session and a finished one look different. */
  setLive(label: string, state: string): void {
    this.live.textContent = label;
    this.live.className = `chat-live state-${state}`;
  }

  focusPrompt(): void {
    this.prompt.focus();
  }

  focusSearch(): void {
    this.search.select();
    this.search.focus();
  }

  private submit(): void {
    const text = this.prompt.value.trim();
    if (!text) return;
    this.events.onSubmit(text);
    this.prompt.value = '';
    this.fitPrompt();
    this.setAutoScroll(true);
  }

  private fitPrompt(): void {
    this.prompt.style.height = 'auto';
    this.prompt.style.height = `${Math.min(this.prompt.scrollHeight, 200)}px`;
  }

  private isOpen = (key: string): boolean => {
    const chosen = this.overrides.get(key);
    if (chosen !== undefined) return chosen;
    if (!key.startsWith('turn:')) return false;
    const turn = this.turns.find((t) => `turn:${t.id}` === key);
    return turn?.status === 'running' || turn === this.turns[this.turns.length - 1];
  };

  private render(): void {
    this.empty.hidden = this.turns.length > 0;
    const seen = new Set<string>();
    let previous: HTMLElement | null = null;
    for (const turn of this.turns) {
      seen.add(turn.id);
      const html = renderTurn(turn, this.isOpen);
      let entry = this.rendered.get(turn.id);
      if (!entry || entry.html !== html) {
        const template = document.createElement('template');
        template.innerHTML = html.trim();
        const node = template.content.firstElementChild as HTMLElement;
        if (entry) entry.node.replaceWith(node);
        entry = { node, html };
        this.rendered.set(turn.id, entry);
        this.decorate(node);
      }
      if (entry.node.previousElementSibling !== previous || !entry.node.isConnected) {
        if (previous) previous.after(entry.node);
        else this.list.prepend(entry.node);
      }
      previous = entry.node;
    }
    for (const [id, entry] of this.rendered) {
      if (seen.has(id)) continue;
      entry.node.remove();
      this.rendered.delete(id);
    }
    this.applySearch();
    if (this.autoScroll) this.list.scrollTop = this.list.scrollHeight;
  }

  /** Adds copy buttons to code blocks and colours them with Monaco, cached by content. */
  private decorate(node: HTMLElement): void {
    for (const pre of node.querySelectorAll<HTMLElement>('pre[data-lang]')) {
      const copy = document.createElement('button');
      copy.type = 'button';
      copy.className = 'code-copy';
      copy.title = 'Copy code';
      copy.setAttribute('aria-label', 'Copy code');
      copy.innerHTML = '<i class="bi bi-clipboard" aria-hidden="true"></i>';
      pre.append(copy);
      const code = pre.querySelector('code');
      const language = LANGUAGES[pre.dataset.lang ?? ''] ?? pre.dataset.lang;
      if (!code || !language) continue;
      const source = code.textContent ?? '';
      const key = `${language}\n${source}`;
      const cached = this.colorCache.get(key);
      if (cached) {
        code.innerHTML = cached;
        continue;
      }
      void monaco.editor.colorize(source, language, {}).then((html) => {
        this.colorCache.set(key, html);
        if (code.isConnected) code.innerHTML = html;
      });
    }
  }

  private applySearch(): void {
    const query = this.search.value.trim().toLowerCase();
    let shown = 0;
    for (const turn of this.turns) {
      const node = this.rendered.get(turn.id)?.node;
      const match = !query || turnText(turn).toLowerCase().includes(query);
      if (node) node.hidden = !match;
      if (match) shown++;
    }
    this.count.textContent = query ? `${shown} of ${this.turns.length}` : '';
  }

  private handleToolbar(event: Event): void {
    const act = (event.target as HTMLElement).closest<HTMLElement>('[data-act]')?.dataset.act;
    if (act === 'terminal') this.events.onShowTerminal();
    if (act === 'auto') this.setAutoScroll(!this.autoScroll);
    if (act === 'copy') {
      const text = lastResponse(this.turns);
      if (!text) return showToast('No response to copy yet.');
      copyText(text).then(
        () => showToast('Response copied'),
        (error: unknown) => showToast(`Copy failed: ${error}`),
      );
    }
    if (act === 'expand' || act === 'collapse') {
      for (const turn of this.turns) {
        for (const item of turn.items)
          if (item.type === 'tool') this.overrides.set(`tool:${item.id}`, act === 'expand');
      }
      this.render();
    }
  }

  /**
   * Clicks on a summary record what the user chose before the browser flips `open`; toggle
   * events are not used because inserting an open <details> fires them too.
   */
  private handleListClick(event: Event): void {
    const target = event.target as HTMLElement;
    const summary = target.closest('summary');
    const details = summary?.parentElement as HTMLDetailsElement | undefined;
    if (details?.dataset.key && summary === details.firstElementChild) {
      this.overrides.set(details.dataset.key, !details.open);
      requestAnimationFrame(() => this.render());
      return;
    }
    const toggle = target.closest<HTMLElement>('[data-toggle]')?.dataset.toggle;
    if (toggle) {
      this.overrides.set(toggle, !this.isOpen(toggle));
      return this.render();
    }
    const path = target.closest<HTMLElement>('[data-open-path]')?.dataset.openPath;
    if (path) return this.events.onOpenFile(path);
    const copy = target.closest('.code-copy')?.parentElement?.querySelector('code')?.textContent;
    if (copy != null)
      copyText(copy).then(
        () => showToast('Code copied'),
        (error: unknown) => showToast(`Copy failed: ${error}`),
      );
  }

  private isAtBottom(): boolean {
    return this.list.scrollHeight - this.list.scrollTop - this.list.clientHeight < BOTTOM_SLACK_PX;
  }

  /** Scrolling up by hand turns auto-scroll off; reaching the bottom again turns it back on. */
  private setAutoScroll(on: boolean, jump = true): void {
    this.autoScroll = on;
    this.autoButton.setAttribute('aria-pressed', String(on));
    if (on && jump) this.list.scrollTop = this.list.scrollHeight;
  }
}
