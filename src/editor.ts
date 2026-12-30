import { Channel } from '@tauri-apps/api/core';
import { openUrl } from '@tauri-apps/plugin-opener';
import * as monaco from 'monaco-editor';
import editorWorker from 'monaco-editor/editor/editor.worker?worker';
import cssWorker from 'monaco-editor/language/css/css.worker?worker';
import htmlWorker from 'monaco-editor/language/html/html.worker?worker';
import jsonWorker from 'monaco-editor/language/json/json.worker?worker';
import tsWorker from 'monaco-editor/language/typescript/ts.worker?worker';

import {
  type ChangedFile,
  fileSize,
  fileWatch,
  gitBlameLine,
  gitFileDiff,
  gitHeadFile,
  githubUrl,
  gitShow,
  readText,
  transcriptUnwatch,
  writeText,
} from './api.ts';
import { escapeHtml } from './bar.ts';
import type { Config } from './config.ts';
import { lineChanges, shortenHome, timeAgo } from './format.ts';
import { FilePreview } from './preview.ts';
import { HAS_SOURCE, type PreviewKind, previewKind } from './preview-model.ts';
import { MONACO_THEME_NAME, registerMonacoTheme } from './theme.ts';
import { storage } from './ui.ts';

const BLAME_DELAY_MS = 250;
/** Editors save in several steps; one redraw after they settle is enough. */
const RELOAD_DELAY_MS = 150;
const WATCH_KEY = 'preview';

registerMonacoTheme(monaco);

self.MonacoEnvironment = {
  getWorker(_id, label) {
    if (label === 'json') return new jsonWorker();
    if (['css', 'scss', 'less'].includes(label)) return new cssWorker();
    if (['html', 'handlebars', 'razor'].includes(label)) return new htmlWorker();
    if (['typescript', 'javascript'].includes(label)) return new tsWorker();
    return new editorWorker();
  },
};

// Files open without their project's tsconfig or node_modules, so type errors would all be false alarms.
for (const defaults of [monaco.typescript.typescriptDefaults, monaco.typescript.javascriptDefaults]) {
  defaults.setDiagnosticsOptions({ noSemanticValidation: true, noSyntaxValidation: false });
  defaults.setCompilerOptions({ jsx: monaco.typescript.JsxEmit.Preserve, allowNonTsExtensions: true });
}

interface OpenDocument {
  path: string;
  model: monaco.editor.ITextModel;
  original: monaco.editor.ITextModel | null;
  readOnly: boolean;
  /** Only the first 5 MB of a larger file is loaded, so it opens read-only. */
  partial: boolean;
  /** What the diff's left side shows, such as `HEAD` or `origin/main`. */
  baseLabel: string;
  savedVersion: number;
}

/** A commit to diff against instead of HEAD, with the name shown in the header. */
export interface DiffBase {
  rev: string;
  label: string;
}

export interface EditorEvents {
  /** Open the next (1) or previous (-1) changed file after `path` in the diff view. */
  onStepChange(path: string, step: 1 | -1): void;
  /** Write a note for Claude about lines `from`–`to` of `path`. */
  onNote(path: string, from: number, to: number): void;
  /** The file's actions (mention in Claude, copy path, reveal in Finder). */
  onMenu(path: string): void;
}

/** Right-hand panel: one file at a time, as an editor, a diff against HEAD, or a preview. */
export class EditorPanel {
  readonly el: HTMLElement;
  private readonly title = document.createElement('div');
  private readonly body = document.createElement('div');
  private readonly diffButtons: HTMLButtonElement[];
  private readonly layoutButton: HTMLButtonElement;
  private readonly sourceButton: HTMLButtonElement;
  /** Buttons that act on a file, hidden while a view (a past session) is shown. */
  private readonly fileButtons: HTMLButtonElement[];
  private editor: monaco.editor.IStandaloneCodeEditor | null = null;
  private diff: monaco.editor.IStandaloneDiffEditor | null = null;
  private doc: OpenDocument | null = null;
  private preview: FilePreview | null = null;
  /** The file shown as a preview, when the panel is not showing text. */
  private previewing: { path: string; kind: PreviewKind; info: string } | null = null;
  private reloadTimer: ReturnType<typeof setTimeout> | undefined;
  private discardArmed = false;
  private sideBySide = storage.get('diffSideBySide', true);
  private blameMark: monaco.editor.IEditorDecorationsCollection | null = null;
  private blameTimer: ReturnType<typeof setTimeout> | undefined;
  private changeBars: monaco.editor.IEditorDecorationsCollection | null = null;
  /** A page that is not a file, such as a past session; `onClose` runs when anything replaces it. */
  private view: { title: string; node: HTMLElement; onClose: () => void } | null = null;

  constructor(
    el: HTMLElement,
    private readonly config: Config,
    private readonly home: string,
    private readonly events: EditorEvents,
  ) {
    this.el = el;
    const header = document.createElement('header');
    const prev = this.headerButton('bi-chevron-up', 'Previous changed file (⌘⇧[)', () => this.step(-1));
    const next = this.headerButton('bi-chevron-down', 'Next changed file (⌘⇧])', () => this.step(1));
    this.layoutButton = this.headerButton('', '', () => this.toggleDiffLayout());
    this.diffButtons = [prev, next, this.layoutButton];
    const note = this.headerButton('bi-chat-left-text', 'Note for Claude on this line (⌘⇧N)', () =>
      this.noteForClaude(),
    );
    const github = this.headerButton('bi-github', 'Open this line on GitHub', () => void this.openOnGithub());
    this.sourceButton = this.headerButton('', '', () => void this.toggleSource());
    const menu = this.headerButton('bi-three-dots', 'File actions', () => {
      if (this.currentPath) this.events.onMenu(this.currentPath);
    });
    const close = this.headerButton('bi-x-lg', 'Close (⌘W)', () => this.close());
    this.fileButtons = [note, github, menu];
    header.append(this.title, ...this.diffButtons, this.sourceButton, note, github, menu, close);
    this.body.className = 'editor-body';
    this.el.append(header, this.body);
    this.renderLayoutButton();
    monaco.editor.registerCommand('dispatch.showCommit', (_accessor, path: string, hash: string) => {
      void gitShow(path, hash).then(
        (text) => this.openText(`commit ${hash}`, text),
        (error: unknown) => this.renderTitle(String(error)),
      );
    });
  }

  get isOpen(): boolean {
    return !this.el.hidden;
  }

  get currentPath(): string | null {
    return this.doc?.path ?? this.previewing?.path ?? null;
  }

  /** Path of the file shown as a diff, or null in plain editor mode. */
  get diffPath(): string | null {
    return this.doc?.original ? this.doc.path : null;
  }

  step(by: 1 | -1): void {
    if (this.diffPath) this.events.onStepChange(this.diffPath, by);
  }

  /**
   * Opens a file: images, Markdown, tables and the like as a preview, anything else as text.
   * A `line` (a path clicked in the terminal) always opens the text. With `quiet`, a missing file
   * returns false instead of showing an error.
   */
  async openFile(path: string, line: number | null = null, quiet = false): Promise<boolean> {
    const kind = previewKind(path);
    if (kind && line === null) return this.openPreview(path, kind, quiet);
    return this.openSource(path, line, quiet);
  }

  /** Binary files fall back to a preview with Quick Look; big text files open their start read-only. */
  private async openSource(path: string, line: number | null, quiet: boolean): Promise<boolean> {
    let text: string;
    let partial = false;
    try {
      text = await readText(path);
    } catch (error) {
      const message = String(error);
      if (message === 'Binary file') return this.openPreview(path, 'external', quiet);
      if (!message.startsWith('File is larger')) return quiet ? false : (this.showError(path, error), false);
      text = await readText(path, true);
      partial = true;
    }
    const model = this.replaceDocument(path, text, null, partial);
    this.doc!.partial = partial;
    this.renderTitle();
    const editor = this.ensureEditor();
    this.showOnly(editor.getContainerDomNode());
    editor.setModel(model);
    if (line) {
      editor.revealLineInCenter(line);
      editor.setPosition({ lineNumber: line, column: 1 });
    }
    editor.focus();
    void this.loadChangeBars();
    return true;
  }

  /** Shows text that is not a file (a command's output) read-only, so save is blocked. */
  openText(title: string, text: string): void {
    const model = this.replaceDocument(title, text, null, true);
    const editor = this.ensureEditor();
    this.showOnly(editor.getContainerDomNode());
    editor.setModel(model);
    editor.revealLine(1);
    editor.focus();
  }

  /** Shows `node` (a past session) in the panel until something else opens or the panel closes. */
  openView(title: string, node: HTMLElement, onClose: () => void): void {
    this.disposeDocument();
    this.view = { title, node, onClose };
    node.classList.add('editor-host');
    this.body.append(node);
    this.el.hidden = false;
    this.showOnly(node);
    this.renderTitle();
  }

  /** Diffs the file on disk against HEAD, or against `base` (where the branch split, where a session began). */
  async openDiff(root: string, file: ChangedFile, base: DiffBase | null = null): Promise<void> {
    const path = `${root}/${file.path}`;
    const deleted = file.status === 'D';
    const [original, current] = await Promise.all([
      gitHeadFile(root, file.path, base?.rev),
      deleted ? Promise.resolve('') : readText(path).catch(() => ''),
    ]);
    const model = this.replaceDocument(path, current, original, deleted);
    this.doc!.baseLabel = base?.label ?? 'HEAD';
    this.renderTitle();
    const diff = this.ensureDiff();
    this.showOnly(diff.getContainerDomNode());
    diff.setModel({ original: this.doc!.original!, modified: model });
    diff.updateOptions({ readOnly: deleted });
    diff.getModifiedEditor().focus();
  }

  private async openPreview(path: string, kind: PreviewKind, quiet: boolean): Promise<boolean> {
    const size = await fileSize(path).catch((error: unknown) => (quiet ? undefined : this.showError(path, error)));
    if (size === undefined) return false;
    this.disposeDocument();
    this.previewing = { path, kind, info: '' };
    this.el.hidden = false;
    const preview = this.ensurePreview();
    this.showOnly(preview.el);
    this.renderTitle();
    await this.drawPreview(size);
    if (this.previewing?.path !== path) return true;
    const changed = new Channel<null>();
    changed.onmessage = () => {
      clearTimeout(this.reloadTimer);
      this.reloadTimer = setTimeout(() => {
        if (this.previewing?.path === path)
          void fileSize(path).then(
            (size) => this.drawPreview(size),
            () => {},
          );
      }, RELOAD_DELAY_MS);
    };
    void fileWatch(WATCH_KEY, path, changed).catch(() => {});
    return true;
  }

  private async drawPreview(size: number): Promise<void> {
    const shown = this.previewing;
    if (!shown) return;
    await this.preview!.show(shown.path, shown.kind, size).catch((error: unknown) => {
      if (this.previewing === shown) this.renderTitle(String(error));
    });
  }

  private ensurePreview(): FilePreview {
    if (this.preview) return this.preview;
    this.preview = new FilePreview({
      onOpenFile: (path) => void this.openFile(path),
      onInfo: (info) => {
        if (!this.previewing) return;
        this.previewing.info = info;
        this.renderTitle();
      },
    });
    this.body.append(this.preview.el);
    return this.preview;
  }

  /** Switches a Markdown, SVG, CSV or HTML file between its preview and its text. */
  private async toggleSource(): Promise<void> {
    const path = this.currentPath;
    const kind = path && previewKind(path);
    if (!path || !kind) return;
    if (this.previewing) {
      await this.openSource(path, null, false);
      return;
    }
    if (this.isDirty()) return this.renderTitle('Save first (⌘S) to see the preview.');
    await this.openPreview(path, kind, false);
  }

  /** Re-reads the font settings after Settings or a font zoom changed them. */
  applyConfig(): void {
    this.editor?.updateOptions(this.options());
    this.diff?.updateOptions(this.options());
  }

  /** Closes the panel and returns true; with unsaved edits the first call only warns and returns false. */
  close(): boolean {
    if (this.isDirty() && !this.discardArmed) {
      this.discardArmed = true;
      this.renderTitle('Unsaved changes. Press Cmd+W again to discard.');
      return false;
    }
    this.disposeDocument();
    this.el.hidden = true;
    return true;
  }

  private headerButton(icon: string, label: string, run: () => void): HTMLButtonElement {
    const button = document.createElement('button');
    button.innerHTML = `<i class="bi ${icon}" aria-hidden="true"></i>`;
    button.title = label;
    button.setAttribute('aria-label', label);
    button.onclick = run;
    return button;
  }

  private toggleDiffLayout(): void {
    this.sideBySide = !this.sideBySide;
    storage.set('diffSideBySide', this.sideBySide);
    this.applyDiffLayout();
    this.renderLayoutButton();
  }

  /**
   * In inline mode Monaco keeps the HEAD side as a narrow strip of its own line numbers next to the
   * file's, which reads as a doubled gutter; turning those off leaves one column of current numbers.
   */
  private applyDiffLayout(): void {
    this.diff?.updateOptions({ renderSideBySide: this.sideBySide });
    this.diff?.getOriginalEditor().updateOptions({ lineNumbers: this.sideBySide ? 'on' : 'off' });
  }

  private renderLayoutButton(): void {
    const label = this.sideBySide ? 'Show diff inline' : 'Show diff side by side';
    this.layoutButton.innerHTML = `<i class="bi ${this.sideBySide ? 'bi-view-list' : 'bi-layout-split'}" aria-hidden="true"></i>`;
    this.layoutButton.title = label;
    this.layoutButton.setAttribute('aria-label', label);
  }

  /** The editor the user types in: the plain editor, or the right side of the diff. */
  private activeEditor(): monaco.editor.ICodeEditor | null {
    return this.doc?.original ? (this.diff?.getModifiedEditor() ?? null) : this.editor;
  }

  /** A selection that ends at column 1 of a line does not include that line. */
  private noteForClaude(): void {
    const selection = this.activeEditor()?.getSelection();
    if (!this.doc || !selection) return;
    const { startLineNumber: from, endLineNumber, endColumn } = selection;
    const to = endLineNumber > from && endColumn === 1 ? endLineNumber - 1 : endLineNumber;
    this.events.onNote(this.doc.path, from, to);
  }

  private async openOnGithub(): Promise<void> {
    const line = this.activeEditor()?.getPosition()?.lineNumber ?? 1;
    if (!this.doc) return;
    try {
      await openUrl(await githubUrl(this.doc.path, line));
    } catch (error) {
      this.renderTitle(`GitHub: ${error}`);
    }
  }

  private scheduleBlame(): void {
    clearTimeout(this.blameTimer);
    this.blameTimer = setTimeout(() => void this.loadBlame(), BLAME_DELAY_MS);
  }

  /**
   * Grey text after the cursor line saying who last changed it; hovering the line shows the commit
   * with a link to its full diff. Unsaved edits shift line numbers away from the file on disk, so
   * blame waits for a save.
   */
  private async loadBlame(): Promise<void> {
    const doc = this.doc;
    const editor = this.activeEditor();
    const line = editor?.getPosition()?.lineNumber;
    if (!doc || !editor || !line || doc.readOnly || this.isDirty()) return this.clearBlame();
    const blame = await gitBlameLine(doc.path, line).catch(() => null);
    if (doc !== this.doc || editor.getPosition()?.lineNumber !== line) return;
    this.clearBlame();
    if (!blame) return;
    const when = timeAgo(blame.time, Date.now() / 1000);
    const text = blame.hash ? `${blame.author}, ${when} · ${blame.summary}` : 'Not committed yet';
    const link = `command:dispatch.showCommit?${encodeURIComponent(JSON.stringify([doc.path, blame.hash]))}`;
    const hover = blame.hash
      ? {
          value: `**${blame.author}**, ${when}\n\n${blame.summary}\n\n[Open commit ${blame.hash}](${link})`,
          isTrusted: true,
        }
      : undefined;
    const end = editor.getModel()?.getLineMaxColumn(line) ?? 1;
    this.blameMark = editor.createDecorationsCollection([
      {
        // `after` text sits at the range end; Monaco drops it on an empty range unless showIfCollapsed is set.
        range: new monaco.Range(line, end, line, end),
        options: {
          isWholeLine: true,
          showIfCollapsed: true,
          after: { content: `    ${text}`, inlineClassName: 'inline-blame' },
          hoverMessage: hover,
        },
      },
    ]);
  }

  private clearBlame(): void {
    this.blameMark?.clear();
    this.blameMark = null;
  }

  /** Added, changed and deleted lines against HEAD as bars in the margin; refreshed on open and save. */
  private async loadChangeBars(): Promise<void> {
    const doc = this.doc;
    if (!doc || doc.original || doc.readOnly || !this.editor) return;
    const changes = lineChanges(await gitFileDiff(doc.path).catch(() => ''));
    if (doc !== this.doc) return;
    this.changeBars ??= this.editor.createDecorationsCollection();
    this.changeBars.set(
      changes.map((change) => ({
        range: new monaco.Range(change.from, 1, change.to, 1),
        options: { isWholeLine: true, linesDecorationsClassName: `change-bar change-${change.kind}` },
      })),
    );
  }

  /** Save, note, GitHub and blame work the same in the plain editor and the right side of the diff. */
  private addCommands(target: monaco.editor.IStandaloneCodeEditor): void {
    target.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => void this.save());
    target.addAction({
      id: 'dispatch.note',
      label: 'Note for Claude…',
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyN],
      contextMenuGroupId: 'navigation',
      run: () => this.noteForClaude(),
    });
    target.addAction({
      id: 'dispatch.github',
      label: 'Open Line on GitHub',
      contextMenuGroupId: 'navigation',
      run: () => void this.openOnGithub(),
    });
    target.onDidChangeCursorPosition(() => this.scheduleBlame());
  }

  private async save(): Promise<void> {
    if (!this.doc || this.doc.readOnly) return;
    const { path, model } = this.doc;
    await writeText(path, model.getValue()).catch((error: unknown) => this.renderTitle(`Save failed: ${error}`));
    this.doc.savedVersion = model.getAlternativeVersionId();
    this.renderTitle();
    this.scheduleBlame();
    void this.loadChangeBars();
  }

  private isDirty(): boolean {
    return !!this.doc && this.doc.model.getAlternativeVersionId() !== this.doc.savedVersion;
  }

  private replaceDocument(path: string, text: string, originalText: string | null, readOnly: boolean) {
    this.disposeDocument();
    const model = monaco.editor.createModel(text, undefined, monaco.Uri.file(path));
    const original =
      originalText === null
        ? null
        : monaco.editor.createModel(originalText, undefined, monaco.Uri.parse(`head:${path}`));
    this.doc = {
      path,
      model,
      original,
      readOnly,
      partial: false,
      baseLabel: 'HEAD',
      savedVersion: model.getAlternativeVersionId(),
    };
    model.onDidChangeContent(() => {
      this.clearBlame();
      this.renderTitle();
    });
    this.el.hidden = false;
    this.renderTitle();
    return model;
  }

  private disposeDocument(): void {
    if (this.view) {
      this.view.node.remove();
      this.view.onClose();
      this.view = null;
    }
    if (this.previewing) {
      void transcriptUnwatch(WATCH_KEY);
      clearTimeout(this.reloadTimer);
      this.preview?.clear();
      this.previewing = null;
    }
    this.editor?.setModel(null);
    this.diff?.setModel(null);
    this.doc?.model.dispose();
    this.doc?.original?.dispose();
    this.doc = null;
    this.discardArmed = false;
    this.clearBlame();
    this.changeBars?.clear();
  }

  private renderTitle(message = ''): void {
    const doc = this.doc;
    const path = this.currentPath;
    if (!path) return this.renderViewTitle();
    const flags = doc
      ? [
          this.isDirty() ? '● unsaved' : '',
          doc.partial ? 'first 5 MB' : '',
          doc.readOnly ? 'read-only' : '',
          doc.original ? `diff vs ${doc.baseLabel}` : '',
        ]
      : [];
    const info = this.previewing?.info ?? '';
    this.title.innerHTML = `<span class="path">${escapeHtml(shortenHome(path, this.home))}</span>
      <span class="flags">${escapeHtml([...flags, message].filter(Boolean).join(' · '))}</span>
      <span class="blame" title="${escapeHtml(info)}">${escapeHtml(info)}</span>`;
    for (const button of this.diffButtons) button.hidden = !doc?.original;
    for (const button of this.fileButtons) button.hidden = false;
    this.renderSourceButton(path);
  }

  private renderViewTitle(): void {
    if (!this.view) return;
    this.title.innerHTML = `<span class="path">${escapeHtml(this.view.title)}</span>`;
    for (const button of [...this.diffButtons, this.sourceButton, ...this.fileButtons]) button.hidden = true;
  }

  private renderSourceButton(path: string): void {
    const kind = previewKind(path);
    this.sourceButton.hidden = !kind || !HAS_SOURCE.has(kind) || !!this.doc?.original;
    const label = this.previewing ? 'Show source' : 'Show preview';
    this.sourceButton.innerHTML = `<i class="bi ${this.previewing ? 'bi-code-slash' : 'bi-eye'}" aria-hidden="true"></i>`;
    this.sourceButton.title = label;
    this.sourceButton.setAttribute('aria-label', label);
  }

  private showError(path: string, error: unknown): undefined {
    this.disposeDocument();
    this.el.hidden = false;
    this.title.innerHTML = `<span class="path">${escapeHtml(shortenHome(path, this.home))}</span>
      <span class="flags">${escapeHtml(String(error))}</span>`;
    this.showOnly(null);
    return undefined;
  }

  private showOnly(node: HTMLElement | null): void {
    const children = [
      this.editor?.getContainerDomNode(),
      this.diff?.getContainerDomNode(),
      this.preview?.el,
      this.view?.node,
    ];
    for (const child of children) {
      if (child) child.hidden = child !== node;
    }
  }

  private options(): monaco.editor.IEditorOptions {
    return {
      automaticLayout: true,
      fontFamily: this.config.fontFamily,
      fontSize: this.config.fontSize,
      minimap: { enabled: true },
      scrollBeyondLastLine: false,
    };
  }

  private ensureEditor(): monaco.editor.IStandaloneCodeEditor {
    if (this.editor) return this.editor;
    const host = this.addHost();
    this.editor = monaco.editor.create(host, { ...this.options(), theme: MONACO_THEME_NAME });
    this.addCommands(this.editor);
    return this.editor;
  }

  private ensureDiff(): monaco.editor.IStandaloneDiffEditor {
    if (this.diff) return this.diff;
    const host = this.addHost();
    this.diff = monaco.editor.createDiffEditor(host, {
      ...this.options(),
      theme: MONACO_THEME_NAME,
      originalEditable: false,
      useInlineViewWhenSpaceIsLimited: false,
    });
    this.applyDiffLayout();
    this.addCommands(this.diff.getModifiedEditor());
    return this.diff;
  }

  private addHost(): HTMLElement {
    const host = document.createElement('div');
    host.className = 'editor-host';
    this.body.append(host);
    return host;
  }
}
