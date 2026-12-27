import * as monaco from 'monaco-editor';
import editorWorker from 'monaco-editor/editor/editor.worker?worker';
import cssWorker from 'monaco-editor/language/css/css.worker?worker';
import htmlWorker from 'monaco-editor/language/html/html.worker?worker';
import jsonWorker from 'monaco-editor/language/json/json.worker?worker';
import tsWorker from 'monaco-editor/language/typescript/ts.worker?worker';

import { ChangedFile, gitHeadFile, readText, writeText } from './api.ts';
import { escapeHtml } from './bar.ts';
import { Config } from './config.ts';
import { shortenHome } from './format.ts';
import { MONACO_THEME_NAME, registerMonacoTheme } from './theme.ts';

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

/** Right-hand panel: one file at a time, either as an editor or as a diff against HEAD. */
export class EditorPanel {
  readonly el: HTMLElement;
  private readonly title = document.createElement('div');
  private readonly body = document.createElement('div');
  private editor: monaco.editor.IStandaloneCodeEditor | null = null;
  private diff: monaco.editor.IStandaloneDiffEditor | null = null;
  private doc: OpenDocument | null = null;
  private discardArmed = false;

  constructor(
    el: HTMLElement,
    private readonly config: Config,
    private readonly home: string,
  ) {
    this.el = el;
    const header = document.createElement('header');
    const close = document.createElement('button');
    close.textContent = '×';
    close.title = 'Close (Cmd+W)';
    close.onclick = () => this.close();
    header.append(this.title, close);
    this.body.className = 'editor-body';
    this.el.append(header, this.body);
  }

  get isOpen(): boolean {
    return !this.el.hidden;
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

  private async save(): Promise<void> {
    if (!this.doc || this.doc.readOnly) return;
    const { path, model } = this.doc;
    await writeText(path, model.getValue()).catch((error: unknown) => this.renderTitle(`Save failed: ${error}`));
    this.doc.savedVersion = model.getAlternativeVersionId();
    this.renderTitle();
  }

  private isDirty(): boolean {
    return !!this.doc && this.doc.model.getAlternativeVersionId() !== this.doc.savedVersion;
  }

  private replaceDocument(path: string, text: string, originalText: string | null, readOnly: boolean) {
    this.disposeDocument();
    const model = monaco.editor.createModel(text, undefined, monaco.Uri.file(path));
    const original =
      originalText === null ? null : monaco.editor.createModel(originalText, undefined, monaco.Uri.parse(`head:${path}`));
    this.doc = { path, model, original, readOnly, savedVersion: model.getAlternativeVersionId() };
    model.onDidChangeContent(() => this.renderTitle());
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
  }

  private renderTitle(message = ''): void {
    if (!this.doc) return;
    const mode = this.doc.original ? 'diff vs HEAD' : '';
    const flags = [this.isDirty() ? '● unsaved' : '', this.doc.readOnly ? 'read-only' : '', mode].filter(Boolean);
    this.title.innerHTML = `<span class="path">${escapeHtml(shortenHome(this.doc.path, this.home))}</span>
      <span class="flags">${escapeHtml([...flags, message].filter(Boolean).join(' · '))}</span>`;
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
    this.editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => void this.save());
    return this.editor;
  }

  private ensureDiff(): monaco.editor.IStandaloneDiffEditor {
    if (this.diff) return this.diff;
    const host = this.addHost();
    this.diff = monaco.editor.createDiffEditor(host, { ...this.options(), theme: MONACO_THEME_NAME, originalEditable: false });
    this.diff.getModifiedEditor().addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => void this.save());
    return this.diff;
  }

  private addHost(): HTMLElement {
    const host = document.createElement('div');
    host.className = 'editor-host';
    this.body.append(host);
    return host;
  }
}
