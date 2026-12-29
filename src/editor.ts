import { openUrl } from '@tauri-apps/plugin-opener';
import * as monaco from 'monaco-editor';
import editorWorker from 'monaco-editor/editor/editor.worker?worker';
import cssWorker from 'monaco-editor/language/css/css.worker?worker';
import htmlWorker from 'monaco-editor/language/html/html.worker?worker';
import jsonWorker from 'monaco-editor/language/json/json.worker?worker';
import tsWorker from 'monaco-editor/language/typescript/ts.worker?worker';

import { type ChangedFile, gitBlameLine, gitHeadFile, githubUrl, readText, writeText } from './api.ts';
import { escapeHtml } from './bar.ts';
import type { Config } from './config.ts';
import { shortenHome, timeAgo } from './format.ts';
import { MONACO_THEME_NAME, registerMonacoTheme } from './theme.ts';
import { storage } from './ui.ts';

const BLAME_DELAY_MS = 250;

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
  savedVersion: number;
}

export interface EditorEvents {
  /** Open the next (1) or previous (-1) changed file after `path` in the diff view. */
  onStepChange(path: string, step: 1 | -1): void;
  /** Write a note for Claude about lines `from`–`to` of `path`. */
  onNote(path: string, from: number, to: number): void;
}

/** Right-hand panel: one file at a time, either as an editor or as a diff against HEAD. */
export class EditorPanel {
  readonly el: HTMLElement;
  private readonly title = document.createElement('div');
  private readonly body = document.createElement('div');
  private readonly diffButtons: HTMLButtonElement[];
  private readonly layoutButton: HTMLButtonElement;
  private editor: monaco.editor.IStandaloneCodeEditor | null = null;
  private diff: monaco.editor.IStandaloneDiffEditor | null = null;
  private doc: OpenDocument | null = null;
  private discardArmed = false;
  private sideBySide = storage.get('diffSideBySide', true);
  private blame = '';
  private blameTimer: ReturnType<typeof setTimeout> | undefined;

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
    const close = this.headerButton('bi-x-lg', 'Close (⌘W)', () => this.close());
    header.append(this.title, ...this.diffButtons, note, github, close);
    this.body.className = 'editor-body';
    this.el.append(header, this.body);
    this.renderLayoutButton();
  }

  get isOpen(): boolean {
    return !this.el.hidden;
  }

  /** Path of the file shown as a diff, or null in plain editor mode. */
  get diffPath(): string | null {
    return this.doc?.original ? this.doc.path : null;
  }

  step(by: 1 | -1): void {
    if (this.diffPath) this.events.onStepChange(this.diffPath, by);
  }

  /** Opens a file; with `quiet`, a missing file returns false instead of showing an error. */
  async openFile(path: string, line: number | null = null, quiet = false): Promise<boolean> {
    const text = await readText(path).catch((error: unknown) => (quiet ? undefined : this.showError(path, error)));
    if (text === undefined) return false;
    const model = this.replaceDocument(path, text, null, false);
    const editor = this.ensureEditor();
    this.showOnly(editor.getContainerDomNode());
    editor.setModel(model);
    if (line) {
      editor.revealLineInCenter(line);
      editor.setPosition({ lineNumber: line, column: 1 });
    }
    editor.focus();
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

  async openDiff(root: string, file: ChangedFile): Promise<void> {
    const path = `${root}/${file.path}`;
    const deleted = file.status === 'D';
    const [original, current] = await Promise.all([
      gitHeadFile(root, file.path),
      deleted ? Promise.resolve('') : readText(path).catch(() => ''),
    ]);
    const model = this.replaceDocument(path, current, original, deleted);
    const diff = this.ensureDiff();
    this.showOnly(diff.getContainerDomNode());
    diff.setModel({ original: this.doc!.original!, modified: model });
    diff.updateOptions({ readOnly: deleted });
    diff.getModifiedEditor().focus();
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

  /** Unsaved edits shift line numbers away from the file on disk, so blame waits for a save. */
  private async loadBlame(): Promise<void> {
    const doc = this.doc;
    const line = this.activeEditor()?.getPosition()?.lineNumber;
    if (!doc || !line || doc.readOnly || this.isDirty()) return this.setBlame('');
    const blame = await gitBlameLine(doc.path, line).catch(() => null);
    if (doc !== this.doc) return;
    if (!blame) return this.setBlame('');
    if (!blame.hash) return this.setBlame('Not committed yet');
    this.setBlame(`${blame.author}, ${timeAgo(blame.time, Date.now() / 1000)} · ${blame.summary} (${blame.hash})`);
  }

  private setBlame(text: string): void {
    if (text === this.blame) return;
    this.blame = text;
    this.renderTitle();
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
    this.doc = { path, model, original, readOnly, savedVersion: model.getAlternativeVersionId() };
    model.onDidChangeContent(() => {
      this.blame = '';
      this.renderTitle();
    });
    this.el.hidden = false;
    this.renderTitle();
    return model;
  }

  private disposeDocument(): void {
    this.editor?.setModel(null);
    this.diff?.setModel(null);
    this.doc?.model.dispose();
    this.doc?.original?.dispose();
    this.doc = null;
    this.discardArmed = false;
    this.blame = '';
  }

  private renderTitle(message = ''): void {
    if (!this.doc) return;
    const mode = this.doc.original ? 'diff vs HEAD' : '';
    const flags = [this.isDirty() ? '● unsaved' : '', this.doc.readOnly ? 'read-only' : '', mode].filter(Boolean);
    this.title.innerHTML = `<span class="path">${escapeHtml(shortenHome(this.doc.path, this.home))}</span>
      <span class="flags">${escapeHtml([...flags, message].filter(Boolean).join(' · '))}</span>
      <span class="blame" title="${escapeHtml(this.blame)}">${escapeHtml(this.blame)}</span>`;
    for (const button of this.diffButtons) button.hidden = !this.doc.original;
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
    for (const child of [this.editor?.getContainerDomNode(), this.diff?.getContainerDomNode()]) {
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
