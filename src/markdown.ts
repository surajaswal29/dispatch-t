import { Marked, type Tokens } from 'marked';

import { escapeHtml } from './format.ts';
import { resolveRelative } from './preview-model.ts';

const SAFE_URL = /^(https?:|mailto:)/i;
const LANGUAGE = /^[\w+-]+$/;

/** Links carry `data-url` instead of `href`, so the page's `[data-url]` handler opens them in the browser. */
function linkHtml(url: string, inner: string): string {
  return `<a data-url="${escapeHtml(url)}" role="link" tabindex="0">${inner}</a>`;
}

/** A Markdown file on disk: relative links and images resolve against `dir`. */
export interface LocalFiles {
  dir: string;
  /** URL the web view can load a local file from (Tauri's asset protocol). */
  assetUrl(path: string): string;
}

/**
 * Markdown with everything that could run or load content defused: the page can call
 * `pty_write`, so raw HTML is shown as text and links are limited to web and mail addresses.
 * Claude's messages turn images into links; a file preview (`local`) shows web images and its own
 * relative images, and its relative links carry `data-path` so they open in the panel. Code
 * blocks keep their language in `data-lang` for Monaco to colour.
 */
function createMarked(local?: LocalFiles): Marked {
  const localPath = (href: string) => (local ? resolveRelative(local.dir, href) : null);
  return new Marked({
    gfm: true,
    renderer: {
      html: ({ text }: Tokens.HTML | Tokens.Tag) => escapeHtml(text),
      link({ href, tokens }: Tokens.Link) {
        const inner = this.parser.parseInline(tokens);
        if (SAFE_URL.test(href)) return linkHtml(href, inner);
        const path = localPath(href);
        return path ? `<a data-path="${escapeHtml(path)}" role="link" tabindex="0">${inner}</a>` : inner;
      },
      image({ href, text }: Tokens.Image) {
        const path = localPath(href);
        const src = local && /^https?:/i.test(href) ? href : path && local ? local.assetUrl(path) : null;
        if (src) return `<img src="${escapeHtml(src)}" alt="${escapeHtml(text)}" />`;
        return SAFE_URL.test(href) ? linkHtml(href, escapeHtml(text || href)) : escapeHtml(text);
      },
      code({ text, lang }: Tokens.Code) {
        const language = lang && LANGUAGE.test(lang) ? lang : '';
        return `<pre data-lang="${language}"><code>${escapeHtml(text)}</code></pre>`;
      },
    },
  });
}

const chatMarked = createMarked();

export function renderMarkdown(text: string, local?: LocalFiles): string {
  return (local ? createMarked(local) : chatMarked).parse(text, { async: false });
}
