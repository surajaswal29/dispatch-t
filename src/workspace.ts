import Split from 'split.js';

import type { Config } from './config.ts';
import { firstUnused, type PaneLayout, TAB_COLORS, TAB_ICONS, type TabLayout } from './format.ts';
import { type PaneEvents, TermPane } from './pane.ts';

const PANE_GUTTER_PX = 5;
const PANE_MIN_WIDTH_PX = 240;

interface Tab {
  el: HTMLElement;
  panes: TermPane[];
  split: Split.Instance | null;
  /** Set by the user; null shows the first pane's folder. */
  name: string | null;
  /** One of `TAB_COLORS`; picked when the tab opens, changed from the tab's right-click menu. */
  color: string;
  /** One of `TAB_ICONS`, so tabs stay apart even when colours repeat. */
  icon: string;
}

export interface WorkspaceEvents extends Pick<PaneEvents, 'onCwd' | 'onOpenPath' | 'onOutput'> {
  onActiveChange(): void;
  /** The × on a tab; main decides whether to confirm first, then calls `close`. */
  onCloseTab(panes: TermPane[], close: () => void): void;
  /** Right-click on a tab at viewport point `x`, `y`; main shows the colour menu. */
  onTabMenu(index: number, color: string, x: number, y: number): void;
}

/** Tabs of side-by-side panes, plus which pane has focus. */
export class Workspace {
  private tabs: Tab[] = [];
  private activeTab: Tab | null = null;
  private renderedTabs = '';
  private renaming = false;
  activePane: TermPane | null = null;

  constructor(
    private readonly tabBar: HTMLElement,
    private readonly stage: HTMLElement,
    private readonly config: Config,
    private readonly defaultCwd: string,
    private readonly events: WorkspaceEvents,
  ) {}

  get panes(): TermPane[] {
    return this.tabs.flatMap((tab) => tab.panes);
  }

  /** Panes on screen; only these need fresh git and PR info. */
  get visiblePanes(): TermPane[] {
    return this.activeTab?.panes ?? [];
  }

  /** Opens a tab with one pane per saved pane; with none, one pane in the focused pane's folder. */
  newTab(panes: PaneLayout[] = [], name: string | null = null, color?: string, icon?: string): void {
    const tab: Tab = {
      el: document.createElement('div'),
      panes: [],
      split: null,
      name,
      color:
        color ??
        firstUnused(
          TAB_COLORS,
          this.tabs.map((t) => t.color),
        ),
      icon:
        icon ??
        firstUnused(
          TAB_ICONS,
          this.tabs.map((t) => t.icon),
        ),
    };
    tab.el.className = `tab-panes color-${tab.color}`;
    this.stage.append(tab.el);
    this.tabs.push(tab);
    for (const pane of panes.length ? panes : [this.besideActive()]) this.addPane(tab, pane);
  }

  split(): void {
    if (this.activeTab) this.addPane(this.activeTab, this.besideActive());
  }

  /** Each tab's panes, saved so the next launch reopens the same layout and offers to resume Claude. */
  get layout(): TabLayout[] {
    return this.tabs.map((tab) => ({
      ...(tab.name ? { name: tab.name } : {}),
      color: tab.color,
      icon: tab.icon,
      panes: tab.panes.map(({ cwd, sessionId, port }) => ({
        cwd,
        ...(sessionId ? { session: sessionId } : {}),
        ...(port ? { port } : {}),
      })),
    }));
  }

  get activeTabName(): string {
    return this.activeTab?.name ?? this.activePane?.label ?? '';
  }

  /** Empty text goes back to the folder name. */
  renameActiveTab(name: string): void {
    if (!this.activeTab) return;
    this.activeTab.name = name.trim() || null;
    this.renderedTabs = '';
    this.renderTabs();
  }

  setTabColor(index: number, color: string): void {
    const tab = this.tabs[index];
    if (!tab) return;
    tab.color = color;
    tab.el.className = `tab-panes color-${color}`;
    this.renderTabs();
  }

  /** A new pane next to the focused one shares its folder and worktree port. */
  private besideActive(): PaneLayout {
    const pane = this.activePane;
    return pane ? { cwd: pane.cwd, ...(pane.port ? { port: pane.port } : {}) } : { cwd: this.defaultCwd };
  }

  closePane(pane: TermPane | null = this.activePane): void {
    const tab = this.tabs.find((t) => pane && t.panes.includes(pane));
    if (!pane || !tab) return;
    tab.split?.destroy();
    tab.split = null;
    pane.dispose();
    tab.panes = tab.panes.filter((p) => p !== pane);
    this.relayout(tab);
    if (tab.panes.length === 0) return this.removeTab(tab);
    this.focusPane(tab.panes[0]);
  }

  private closeTab(tab: Tab): void {
    tab.split?.destroy();
    for (const pane of tab.panes) pane.dispose();
    this.removeTab(tab);
  }

  /**
   * Focus moves to the tab on the left only when the closed tab was the one on screen. The render
   * cache is cleared because the replacement tab can look identical, and the old buttons would
   * keep closing the removed tab.
   */
  private removeTab(tab: Tab): void {
    this.renderedTabs = '';
    tab.el.remove();
    const index = this.tabs.indexOf(tab);
    this.tabs.splice(index, 1);
    if (this.tabs.length === 0) return this.newTab();
    if (tab !== this.activeTab) return this.renderTabs();
    this.focusPane(this.tabs[Math.max(0, index - 1)].panes[0]);
  }

  selectTab(index: number): void {
    const tab = this.tabs[index];
    if (tab) this.focusPane(tab.panes[0]);
  }

  /** Moves focus to the next (1) or previous (-1) pane across all tabs. */
  cyclePane(step: 1 | -1): void {
    const panes = this.panes;
    const index = this.activePane ? panes.indexOf(this.activePane) : 0;
    this.focusPane(panes[(index + step + panes.length) % panes.length]);
  }

  focusPane(pane: TermPane): void {
    const tab = this.tabs.find((t) => t.panes.includes(pane));
    if (!tab) return;
    this.setActive(tab, pane);
    pane.focus();
  }

  /**
   * Tab labels are the user's name or the first pane's folder; the dot shows the busiest Claude
   * state in the tab. Skipped while a tab is being renamed so the poll does not drop the input.
   */
  renderTabs(): void {
    if (this.renaming) return;
    const tabs = this.tabs.map((tab) => {
      const states = tab.panes.map((p) => p.claude?.state);
      const folder = tab.panes[0].git?.root ?? tab.panes[0].cwd;
      return {
        state: states.find((s) => s === 'needs_you') ?? states.find((s) => s === 'working') ?? '',
        color: tab.color,
        icon: tab.icon,
        label: `${tab.name ?? tab.panes[0].label}${tab.panes.length > 1 ? ` +${tab.panes.length - 1}` : ''}`,
        branch: tab.panes[0].git?.branch ?? '',
        folder,
        active: tab === this.activeTab,
      };
    });
    const signature = JSON.stringify(tabs);
    if (signature === this.renderedTabs) return;
    this.renderedTabs = signature;

    const items = tabs.map((info, index) => {
      const tab = this.tabs[index];
      const item = document.createElement('div');
      item.className = `tab color-${info.color}`;
      item.classList.toggle('active', info.active);
      item.title = `${info.folder}${info.branch ? ` (${info.branch})` : ''}\nCmd+${index + 1} · double-click to rename`;
      item.onauxclick = (event) => event.button === 1 && this.requestCloseTab(tab);
      item.oncontextmenu = (event) => {
        event.preventDefault();
        this.events.onTabMenu(index, tab.color, event.clientX, event.clientY);
      };
      const select = document.createElement('button');
      select.className = 'tab-select';
      select.innerHTML = `<span class="tab-dot state-${info.state}"></span><i class="bi bi-${info.icon} tab-icon" aria-hidden="true"></i><span class="tab-label"></span><span class="tab-branch"></span>`;
      select.querySelector('.tab-label')!.textContent = info.label;
      select.querySelector('.tab-branch')!.textContent = info.branch === info.label ? '' : info.branch;
      select.onclick = () => this.selectTab(index);
      select.ondblclick = () => this.startRename(tab, select);
      const close = document.createElement('button');
      close.className = 'tab-close';
      close.innerHTML = '<i class="bi bi-x" aria-hidden="true"></i>';
      close.setAttribute('aria-label', `Close tab ${info.label}`);
      close.onclick = () => this.requestCloseTab(tab);
      item.append(select, close);
      return item;
    });
    const add = document.createElement('button');
    add.className = 'tab add icon-button';
    add.innerHTML = '<i class="bi bi-plus-lg" aria-hidden="true"></i>';
    add.title = 'New tab (Cmd+T)';
    add.setAttribute('aria-label', 'New tab');
    add.onclick = () => this.newTab();
    this.tabBar.replaceChildren(...items, add);
  }

  private requestCloseTab(tab: Tab): void {
    this.events.onCloseTab(tab.panes, () => this.closeTab(tab));
  }

  /** Swaps the tab's button for a text field: Enter or leaving the field saves, Escape cancels. */
  private startRename(tab: Tab, select: HTMLElement): void {
    if (tab !== this.activeTab) return;
    const input = document.createElement('input');
    input.className = 'tab-rename';
    input.value = this.activeTabName;
    input.setAttribute('aria-label', 'Tab name');
    this.renaming = true;
    const finish = (save: boolean) => {
      if (!this.renaming) return;
      this.renaming = false;
      if (save) this.renameActiveTab(input.value);
      else this.renderedTabs = '';
      this.renderTabs();
    };
    input.onkeydown = (event) => {
      event.stopPropagation();
      if (event.key !== 'Enter' && event.key !== 'Escape') return;
      finish(event.key === 'Enter');
      this.activePane?.focus();
    };
    input.onblur = () => finish(true);
    select.replaceWith(input);
    input.select();
    input.focus();
  }

  /** A restored session is typed but not run, so Enter resumes it and Ctrl+C dismisses it. */
  private addPane(tab: Tab, { cwd, session, port }: PaneLayout): void {
    const pane = new TermPane(this.config, cwd, {
      onFocus: (p) => this.setActive(tab, p),
      onExit: (p) => this.closePane(p),
      onCwd: this.events.onCwd,
      onOpenPath: this.events.onOpenPath,
      onOutput: this.events.onOutput,
    });
    pane.port = port ?? null;
    if (session) {
      pane.sessionId = session;
      pane.typeWhenReady(`claude --resume ${session}`);
    }
    tab.split?.destroy();
    tab.panes.push(pane);
    tab.el.append(pane.el);
    this.relayout(tab);
    this.setActive(tab, pane);
    void pane.start().then(() => pane.focus());
  }

  /**
   * Rebuilds the draggable dividers after a pane is added or removed, with equal widths.
   * Split.js sizes through `flex-basis` so the flex layout of `.tab-panes` keeps working.
   */
  private relayout(tab: Tab): void {
    tab.split?.destroy();
    tab.split = null;
    if (tab.panes.length < 2) return;
    tab.split = Split(
      tab.panes.map((p) => p.el),
      {
        gutterSize: PANE_GUTTER_PX,
        minSize: PANE_MIN_WIDTH_PX,
        snapOffset: 0,
        elementStyle: (_dimension, size, gutterSize) => ({ 'flex-basis': `calc(${size}% - ${gutterSize}px)` }),
        gutterStyle: (_dimension, gutterSize) => ({ 'flex-basis': `${gutterSize}px` }),
      },
    );
  }

  private setActive(tab: Tab, pane: TermPane): void {
    const changed = pane !== this.activePane;
    this.activeTab = tab;
    this.activePane = pane;
    for (const t of this.tabs) t.el.hidden = t !== tab;
    for (const p of this.panes) p.el.classList.toggle('active', p === pane);
    this.renderTabs();
    if (changed) this.events.onActiveChange();
  }
}
