import Split from 'split.js';

import type { Config } from './config.ts';
import { firstUnused, type PaneLayout, TAB_COLORS, TAB_ICONS, type TabLayout } from './format.ts';
import { type PaneEvents, TermPane } from './pane.ts';
import {
  isSplit,
  leaves,
  mapTree,
  type PaneNode,
  removeAt,
  type SplitDir,
  type SplitNode,
  splitAt,
} from './pane-tree.ts';

const PANE_GUTTER_PX = 5;
const PANE_MIN_SIZE_PX: Record<SplitDir, number> = { horizontal: 240, vertical: 120 };

interface Tab {
  el: HTMLElement;
  root: PaneNode<TermPane> | null;
  /** The panes of `root` in reading order. */
  panes: TermPane[];
  splits: Split.Instance[];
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
  ) {
    this.syncEmpty();
  }

  get panes(): TermPane[] {
    return this.tabs.flatMap((tab) => tab.panes);
  }

  /** Panes on screen; only these need fresh git and PR info. */
  get visiblePanes(): TermPane[] {
    return this.activeTab?.panes ?? [];
  }

  /**
   * Opens a tab with one pane per saved pane, laid out as `split` says (side by side without it);
   * with no panes, one pane in the focused pane's folder.
   */
  newTab(
    panes: PaneLayout[] = [],
    name: string | null = null,
    color?: string,
    icon?: string,
    split?: PaneNode<number>,
  ): void {
    const tab: Tab = {
      el: document.createElement('div'),
      root: null,
      panes: [],
      splits: [],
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
    this.syncEmpty();
    const created = (panes.length ? panes : [this.besideActive()]).map((layout) => this.createPane(tab, layout));
    const sideBySide = {
      dir: 'horizontal' as const,
      children: created,
      sizes: created.map(() => 100 / created.length),
    };
    this.setRoot(tab, split ? mapTree(split, (index) => created[index]) : created.length > 1 ? sideBySide : created[0]);
    this.setActive(tab, created[0]);
    this.relayout(tab);
    for (const pane of created) this.start(pane);
  }

  /** Splits the focused pane's space in two, the new pane right of it or below it; with no tab, opens one. */
  split(dir: SplitDir = 'horizontal'): void {
    const tab = this.activeTab;
    const target = this.activePane;
    if (!tab?.root || !target) return this.newTab();
    const pane = this.createPane(tab, this.besideActive());
    this.setRoot(tab, splitAt(tab.root, target, pane, dir));
    this.relayout(tab);
    this.setActive(tab, pane);
    this.start(pane);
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
      ...(tab.root && isSplit(tab.root) ? { split: mapTree(tab.root, (pane) => tab.panes.indexOf(pane)) } : {}),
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

  /** The closed pane's space and, when it had focus, the focus go to its neighbour. */
  closePane(pane: TermPane | null = this.activePane): void {
    const tab = this.tabs.find((t) => pane && t.panes.includes(pane));
    if (!pane || !tab?.root) return;
    pane.dispose();
    const { root, next } = removeAt(tab.root, pane);
    this.setRoot(tab, root);
    this.relayout(tab);
    if (!next) return this.removeTab(tab);
    if (pane === this.activePane) this.focusPane(next);
    else this.renderTabs();
  }

  private closeTab(tab: Tab): void {
    for (const split of tab.splits) split.destroy();
    for (const pane of tab.panes) pane.dispose();
    this.removeTab(tab);
  }

  /**
   * Focus moves to the tab on the left only when the closed tab was the one on screen; closing the
   * last tab shows the empty state. The render cache is cleared because the replacement tab can
   * look identical, and the old buttons would keep closing the removed tab.
   */
  private removeTab(tab: Tab): void {
    this.renderedTabs = '';
    tab.el.remove();
    const index = this.tabs.indexOf(tab);
    this.tabs.splice(index, 1);
    this.syncEmpty();
    if (this.tabs.length === 0) {
      this.activeTab = null;
      this.activePane = null;
      this.renderTabs();
      return this.events.onActiveChange();
    }
    if (tab !== this.activeTab) return this.renderTabs();
    this.focusPane(this.tabs[Math.max(0, index - 1)].panes[0]);
  }

  /** `#stage.empty` shows the "no terminals" screen instead of tabs. */
  private syncEmpty(): void {
    this.stage.classList.toggle('empty', this.tabs.length === 0);
  }

  selectTab(index: number): void {
    const tab = this.tabs[index];
    if (tab) this.focusPane(tab.panes[0]);
  }

  /** Moves focus to the next (1) or previous (-1) pane in the tab on screen. */
  cyclePane(step: 1 | -1): void {
    const panes = this.visiblePanes;
    if (!panes.length) return;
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
  private createPane(tab: Tab, { cwd, session, port }: PaneLayout): TermPane {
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
    return pane;
  }

  /** Starts the shell once the pane is laid out, since the PTY opens at the pane's size. */
  private start(pane: TermPane): void {
    void pane.start().then(() => pane === this.activePane && pane.focus());
  }

  private setRoot(tab: Tab, root: PaneNode<TermPane> | null): void {
    tab.root = root;
    tab.panes = leaves(root);
  }

  /**
   * Rebuilds the tab's nested split containers and their draggable dividers from `tab.root`,
   * using each split's saved sizes. Split.js sizes through `flex-basis` so the flex layout keeps
   * working. Steps:
   * 1. Old dividers go first, so moved panes do not keep stale gutters beside them.
   * 2. The containers are in the page before Split.js runs, because it measures them to enforce
   *    the minimum size; outer splits run before inner ones for the same reason.
   */
  private relayout(tab: Tab): void {
    for (const split of tab.splits) split.destroy();
    const pending: [SplitNode<TermPane>, HTMLElement[]][] = [];
    const build = (node: PaneNode<TermPane>): HTMLElement => {
      if (!isSplit(node)) return node.el;
      const el = document.createElement('div');
      el.className = `pane-split ${node.dir}`;
      const children = node.children.map(build);
      el.append(...children);
      pending.push([node, children]);
      return el;
    };
    tab.el.replaceChildren(...(tab.root ? [build(tab.root)] : []));
    tab.splits = pending.reverse().map(([node, children]) =>
      Split(children, {
        direction: node.dir,
        sizes: node.sizes,
        gutterSize: PANE_GUTTER_PX,
        minSize: PANE_MIN_SIZE_PX[node.dir],
        snapOffset: 0,
        elementStyle: (_dimension, size, gutterSize) => ({ 'flex-basis': `calc(${size}% - ${gutterSize}px)` }),
        gutterStyle: (_dimension, gutterSize) => ({ 'flex-basis': `${gutterSize}px` }),
        onDragEnd: (sizes) => {
          node.sizes = sizes;
        },
      }),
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
