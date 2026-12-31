import { convertFileSrc } from '@tauri-apps/api/core';
import { openUrl } from '@tauri-apps/plugin-opener';
import * as monaco from 'monaco-editor';

import { openDefault, quickLook, readText } from './api.ts';
import { LANGUAGES } from './conversation.ts';
import { escapeHtml } from './format.ts';
import { renderMarkdown } from './markdown.ts';
import { formatBytes, type PreviewKind, parseCsv } from './preview-model.ts';

/** Big tables stop here so the panel stays responsive. */
const MAX_CSV_ROWS = 5000;
const ZOOM_RANGE = { min: 0.05, max: 16 };

export interface PreviewEvents {
  /** A relative link in a Markdown file was clicked. */
  onOpenFile(path: string): void;
  /** Size, pixel size or row count, for the panel header. */
  onInfo(text: string): void;
}

/** Shows one non-text file (or the rendered form of a text one) inside the editor panel. */
export class FilePreview {
  readonly el = document.createElement('div');

  constructor(private readonly events: PreviewEvents) {
    this.el.className = 'editor-host preview';
    this.el.addEventListener('click', (event) => {
      const target = event.target as HTMLElement;
      const url = target.closest<HTMLElement>('[data-url]')?.dataset.url;
      const path = target.closest<HTMLElement>('[data-path]')?.dataset.path;
      const action = target.closest<HTMLElement>('[data-action]')?.dataset.action;
      if (url) void openUrl(url);
      else if (path && action === 'quick-look') void quickLook(path);
      else if (path && action === 'open-default') void openDefault(path);
      else if (path) this.events.onOpenFile(path);
    });
  }

  /** Renders `path`; calling it again (live reload) redraws with the file's current contents. */
  async show(path: string, kind: PreviewKind, size: number): Promise<void> {
    // The query string makes the web view fetch the file again after a change instead of using its cache.
    const src = `${convertFileSrc(path)}?v=${Date.now()}`;
    const info = (extra = '') => this.events.onInfo([extra, formatBytes(size)].filter(Boolean).join(' · '));
    info();
    if (kind === 'image' || kind === 'svg') return this.showImage(src, info);
    if (kind === 'pdf') return this.setContent(`<embed src="${escapeHtml(src)}" type="application/pdf" />`);
    if (kind === 'audio')
      return this.setContent(`<div class="preview-center"><audio controls src="${escapeHtml(src)}"></audio></div>`);
    if (kind === 'video') return this.showVideo(path, src);
    // No allow-scripts: repo HTML is shown, never run.
    if (kind === 'html')
      return this.setContent(`<iframe sandbox="" src="${escapeHtml(src)}" title="HTML preview"></iframe>`);
    if (kind === 'markdown') return this.showMarkdown(path, await readText(path, true));
    if (kind === 'csv') return this.showTable(path, await readText(path, true), info);
    this.showFallback(path, 'This file type has no preview here.');
  }

  clear(): void {
    this.el.replaceChildren();
  }

  private setContent(html: string): void {
    this.el.innerHTML = html;
  }

  private showFallback(path: string, message: string): void {
    const attr = escapeHtml(path);
    this.setContent(`<div class="preview-center preview-fallback">
      <p>${escapeHtml(message)}</p>
      <div>
        <button data-action="quick-look" data-path="${attr}">Open in Quick Look</button>
        <button data-action="open-default" data-path="${attr}">Open in default app</button>
      </div>
    </div>`);
  }

  /**
   * Fits the panel by default; a click toggles actual size, and a pinch or ⌘+wheel zooms. The
   * wrapper scrolls, so a zoomed image pans with the trackpad. A checkerboard shows transparency.
   */
  private showImage(src: string, info: (extra: string) => void): void {
    this.setContent(`<div class="preview-image"><img alt="" src="${escapeHtml(src)}" /></div>`);
    const frame = this.el.firstElementChild as HTMLElement;
    const img = frame.querySelector('img')!;
    let zoom = 0;
    const apply = () => {
      frame.classList.toggle('fit', zoom === 0);
      img.style.width = zoom ? `${img.naturalWidth * zoom}px` : '';
    };
    apply();
    img.onload = () => {
      info(`${img.naturalWidth}×${img.naturalHeight}`);
      apply();
    };
    img.onclick = () => {
      zoom = zoom ? 0 : 1;
      apply();
    };
    frame.addEventListener(
      'wheel',
      (event) => {
        if (!event.ctrlKey && !event.metaKey) return;
        event.preventDefault();
        const current = zoom || img.clientWidth / img.naturalWidth;
        zoom = Math.min(ZOOM_RANGE.max, Math.max(ZOOM_RANGE.min, current * Math.exp(-event.deltaY / 200)));
        apply();
      },
      { passive: false },
    );
  }

  /** WKWebView plays only some codecs; anything else offers the default app instead. */
  private showVideo(path: string, src: string): void {
    this.setContent(`<div class="preview-center"><video controls src="${escapeHtml(src)}"></video></div>`);
    this.el.querySelector('video')!.onerror = () => this.showFallback(path, 'This video format does not play here.');
  }

  private showMarkdown(path: string, text: string): void {
    const dir = path.slice(0, path.lastIndexOf('/'));
    this.setContent(`<div class="msg preview-md">${renderMarkdown(text, { dir, assetUrl: convertFileSrc })}</div>`);
    for (const pre of this.el.querySelectorAll<HTMLElement>('pre[data-lang]')) {
      const code = pre.querySelector('code');
      const language = LANGUAGES[pre.dataset.lang ?? ''] ?? pre.dataset.lang;
      if (!code || !language) continue;
      void monaco.editor.colorize(code.textContent ?? '', language, {}).then((html) => {
        if (code.isConnected) code.innerHTML = html;
      });
    }
  }

  /** First row as the header; click a header to sort by it (again to reverse); the box filters rows. */
  private showTable(path: string, text: string, info: (extra: string) => void): void {
    const [header = [], ...rows] = parseCsv(text, path.toLowerCase().endsWith('.tsv') ? '\t' : ',', MAX_CSV_ROWS + 1);
    const capped = rows.length >= MAX_CSV_ROWS;
    info(`${rows.length}${capped ? '+' : ''} rows${capped ? ` (first ${MAX_CSV_ROWS} shown)` : ''}`);
    this.setContent(`<div class="preview-table">
      <input type="search" placeholder="Filter rows" aria-label="Filter rows" />
      <div class="preview-table-scroll"><table><thead><tr>${header
        .map((cell, i) => `<th data-col="${i}" tabindex="0">${escapeHtml(cell)}</th>`)
        .join('')}</tr></thead><tbody></tbody></table></div>
    </div>`);
    const body = this.el.querySelector('tbody')!;
    const filter = this.el.querySelector('input')!;
    let sort: { col: number; dir: 1 | -1 } | null = null;
    const render = () => {
      const query = filter.value.trim().toLowerCase();
      let shown = query ? rows.filter((row) => row.some((cell) => cell.toLowerCase().includes(query))) : rows;
      if (sort) {
        const { col, dir } = sort;
        shown = [...shown].sort(
          (a, b) => dir * (a[col] ?? '').localeCompare(b[col] ?? '', undefined, { numeric: true }),
        );
      }
      body.innerHTML = shown
        .map((row) => `<tr>${row.map((cell) => `<td>${escapeHtml(cell)}</td>`).join('')}</tr>`)
        .join('');
    };
    const sortBy = (cell: HTMLElement | null) => {
      if (!cell) return;
      const col = Number(cell.dataset.col);
      sort = { col, dir: sort?.col === col && sort.dir === 1 ? -1 : 1 };
      for (const th of this.el.querySelectorAll<HTMLElement>('th')) th.removeAttribute('aria-sort');
      cell.setAttribute('aria-sort', sort.dir === 1 ? 'ascending' : 'descending');
      render();
    };
    const thead = this.el.querySelector('thead')!;
    thead.onclick = (event) => sortBy((event.target as HTMLElement).closest('th'));
    thead.onkeydown = (event) => {
      if (event.key === 'Enter') sortBy((event.target as HTMLElement).closest('th'));
    };
    filter.oninput = render;
    render();
  }
}
