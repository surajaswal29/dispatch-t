import Split from 'split.js';

import { Config } from './config.ts';
import { colorFor, PaneLayout } from './format.ts';
import { PaneEvents, TermPane } from './pane.ts';

const PANE_GUTTER_PX = 5;
const PANE_MIN_WIDTH_PX = 240;

interface Tab {
  el: HTMLElement;
  panes: TermPane[];
  split: Split.Instance | null;
}

/** Tabs of side-by-side panes, plus which pane has focus. */
export class Workspace {
  private tabs: Tab[] = [];
  private activeTab: Tab | null = null;
  private renderedTabs = '';
  activePane: TermPane | null = null;

  constructor(
    private readonly tabBar: HTMLElement,
    private readonly stage: HTMLElement,
    private readonly config: Config,
    private readonly defaultCwd: string,
    private readonly events: Pick<PaneEvents, 'onCwd' | 'onOpenPath'> & { onActiveChange(): void },
  ) {}

  get panes(): TermPane[] {
    return this.tabs.flatMap((tab) => tab.panes);
  }

  /** Panes on screen; only these need fresh git and PR info. */
  get visiblePanes(): TermPane[] {
    return this.activeTab?.panes ?? [];
  }

  /** Opens a tab with one pane per saved pane; with none, one pane in the focused pane's folder. */
  newTab(panes: PaneLayout[] = []): void {
    const tab: Tab = { el: document.createElement('div'), panes: [], split: null };
    tab.el.className = 'tab-panes';
    this.stage.append(tab.el);
    this.tabs.push(tab);
    for (const pane of panes.length ? panes : [{ cwd: this.activePane?.cwd ?? this.defaultCwd }]) this.addPane(tab, pane);
  }

  split(): void {
    if (this.activeTab) this.addPane(this.activeTab, { cwd: this.activePane?.cwd ?? this.defaultCwd });
  }

  /** Each tab's panes, saved so the next launch reopens the same layout and offers to resume Claude. */
  get layout(): PaneLayout[][] {
    return this.tabs.map((tab) =>
      tab.panes.map((pane) => (pane.sessionId ? { cwd: pane.cwd, session: pane.sessionId } : { cwd: pane.cwd })),
    );
  }

  closePane(pane: TermPane | null = this.activePane): void {
    const tab = this.tabs.find((t) => pane && t.panes.includes(pane));
    if (!pane || !tab) return;
    tab.split?.destroy();
    tab.split = null;
    pane.dispose();
    tab.panes = tab.panes.filter((p) => p !== pane);
    this.relayout(tab);
    if (tab.panes.length === 0) {
      tab.el.remove();
      const index = this.tabs.indexOf(tab);
      this.tabs.splice(index, 1);
      if (this.tabs.length === 0) return this.newTab();
      return this.focusPane(this.tabs[Math.max(0, index - 1)].panes[0]);
    }
    this.focusPane(tab.panes[0]);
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

  /** Tab labels follow each tab's first pane; the dot shows the busiest Claude state in the tab. */
  renderTabs(): void {
    const tabs = this.tabs.map((tab) => {
      const states = tab.panes.map((p) => p.claude?.state);
      return {
        state: states.find((s) => s === 'needs_you') ?? states.find((s) => s === 'working') ?? '',
        color: colorFor(tab.panes[0].git?.root ?? tab.panes[0].cwd),
        label: `${tab.panes[0].label}${tab.panes.length > 1 ? ` +${tab.panes.length - 1}` : ''}`,
        active: tab === this.activeTab,
      };
    });
    const signature = JSON.stringify(tabs);
    if (signature === this.renderedTabs) return;
    this.renderedTabs = signature;

    const buttons = tabs.map((tab, index) => {
      const button = document.createElement('button');
      button.className = `tab color-${tab.color}`;
      button.classList.toggle('active', tab.active);
      button.innerHTML = `<span class="tab-dot state-${tab.state}"></span>`;
      button.append(tab.label);
      button.title = `Cmd+${index + 1}`;
      button.onclick = () => this.selectTab(index);
      return button;
    });
    const add = document.createElement('button');
    add.className = 'tab add';
    add.textContent = '+';
    add.title = 'New tab (Cmd+T)';
    add.onclick = () => this.newTab();
    this.tabBar.replaceChildren(...buttons, add);
  }

  /** A restored session is typed but not run, so Enter resumes it and Ctrl+C dismisses it. */
  private addPane(tab: Tab, { cwd, session }: PaneLayout): void {
    const pane = new TermPane(this.config, cwd, {
      onFocus: (p) => this.setActive(tab, p),
      onExit: (p) => this.closePane(p),
      onCwd: this.events.onCwd,
      onOpenPath: this.events.onOpenPath,
    });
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
