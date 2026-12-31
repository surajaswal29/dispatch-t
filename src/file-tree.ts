import 'wunderbaum/dist/wunderbaum.css';

import { Wunderbaum } from 'wunderbaum';

import { type ChangedFile, readDir } from './api.ts';
import { iconUrl } from './file-icons.ts';

export interface TreeHandlers {
  open(path: string): void;
  menu(path: string, isDir: boolean): void;
  /** Space: show the file in the panel, or hide it when it is already shown (like Finder's Quick Look). */
  peek(path: string): void;
  /** Escape: hide the panel. */
  closePeek(): void;
}

interface NodeData {
  path: string;
  isDir: boolean;
}

/**
 * File tree on Wunderbaum: arrow-key navigation, virtual rows so huge folders stay fast, folders
 * read on first expand, VS Code's Material icons, and git colours on changed files and the
 * folders that contain them.
 */
export class FileTree {
  private readonly tree: Wunderbaum;
  private root: string | null = null;
  private statusByPath = new Map<string, string>();
  private changedDirs = new Set<string>();

  constructor(el: HTMLDivElement, handlers: TreeHandlers) {
    this.tree = new Wunderbaum({
      element: el,
      header: false,
      source: [],
      debugLevel: 1,
      selectMode: 'multi',
      // Wunderbaum calls this with `{ type, tree, node }`, although its type definition says it gets the node.
      icon: (event) => {
        const { node } = event as unknown as { node: typeof event };
        return iconUrl(node.title, (node.data as NodeData).isDir, !!node.expanded);
      },
      lazyLoad: (e) => this.loadChildren((e.node.data as NodeData).path),
      click: (e) => {
        const data = e.node?.data as NodeData | undefined;
        if (data && (e.event as MouseEvent).metaKey) {
          e.node.setSelected(!e.node.isSelected());
          return false;
        }
        if (data && !data.isDir && e.info.region !== 'expander') handlers.open(data.path);
      },
      keydown: (e) => {
        const data = e.node?.data as NodeData | undefined;
        const key = e.info.canonicalName;
        if (key === 'Escape') {
          handlers.closePeek();
          return;
        }
        if ((key !== 'Enter' && key !== ' ') || !data || data.isDir) return;
        if (key === ' ') handlers.peek(data.path);
        else handlers.open(data.path);
        return false;
      },
    });
    el.addEventListener('contextmenu', (event) => {
      const node = Wunderbaum.getNode(event);
      if (!node) return;
      event.preventDefault();
      void node.setActive(true, { noEvents: true });
      handlers.menu((node.data as NodeData).path, (node.data as NodeData).isDir);
    });
  }

  /** Rows picked with ⌘+click, for mentioning several files at once. */
  get selectedPaths(): string[] {
    return this.tree.getSelectedNodes().map((node) => (node.data as NodeData).path);
  }

  focus(): void {
    this.tree.setFocus();
  }

  clearSelection(): void {
    this.tree.selectAll(false);
  }

  collapseAll(): void {
    void this.tree.expandAll(false);
  }

  /** Null empties the tree, when no pane is open. */
  setRoot(root: string | null): void {
    if (root === this.root) return;
    this.root = root;
    if (root) void this.refresh();
    else void this.tree.load([]);
  }

  /** Changed files of the repo at `gitRoot`; call `refresh()` afterwards to repaint. */
  setGitStatus(gitRoot: string | null, files: ChangedFile[]): void {
    this.statusByPath = new Map(files.map((f) => [`${gitRoot}/${f.path}`, f.status.replace('??', 'U').charAt(0)]));
    this.changedDirs = new Set();
    for (const path of this.statusByPath.keys()) {
      for (
        let dir = path.slice(0, path.lastIndexOf('/'));
        dir.length > (gitRoot?.length ?? 0);
        dir = dir.slice(0, dir.lastIndexOf('/'))
      ) {
        this.changedDirs.add(dir);
      }
    }
  }

  /** Reloads from disk and re-opens the folders that were open, so new and deleted files show up. */
  async refresh(): Promise<void> {
    if (!this.root) return;
    const root = this.root;
    const expanded: string[] = [];
    this.tree.visit((node) => {
      if (node.isExpanded()) expanded.push(node.key);
    });
    const activeKey = this.tree.getActiveNode()?.key;
    await this.tree.load(await this.loadChildren(root));
    if (root !== this.root) return;
    for (const key of expanded) await this.tree.findKey(key)?.setExpanded(true, { noAnimation: true });
    if (activeKey) void this.tree.findKey(activeKey)?.setActive(true, { noEvents: true });
  }

  private async loadChildren(path: string) {
    const entries = await readDir(path).catch(() => []);
    return entries.map((entry) => {
      const status = this.statusByPath.get(entry.path);
      return {
        title: entry.name,
        key: entry.path,
        lazy: entry.is_dir,
        classes: status ? `git-${status}` : this.changedDirs.has(entry.path) ? 'git-dir' : undefined,
        tooltip: entry.path,
        path: entry.path,
        isDir: entry.is_dir,
      };
    });
  }
}
