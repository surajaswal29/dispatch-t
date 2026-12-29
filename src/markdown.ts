import { Marked, type Tokens } from 'marked';

import { escapeHtml } from './format.ts';

const SAFE_URL = /^(https?:|mailto:)/i;
const LANGUAGE = /^[\w+-]+$/;

/** Links carry `data-url` instead of `href`, so the page's `[data-url]` handler opens them in the browser. */
function linkHtml(url: string, inner: string): string {
  return `<a data-url="${escapeHtml(url)}" role="link" tabindex="0">${inner}</a>`;
}

/**
 * Claude's Markdown with everything that could run or load content defused: the page can call
 * `pty_write`, so raw HTML is shown as text, links are limited to web and mail addresses, and
 * images become links. Code blocks keep their language in `data-lang` for Monaco to colour.
 */
const marked = new Marked({
  gfm: true,
  renderer: {
    html: ({ text }: Tokens.HTML | Tokens.Tag) => escapeHtml(text),
    link({ href, tokens }: Tokens.Link) {
      const inner = this.parser.parseInline(tokens);
      return SAFE_URL.test(href) ? linkHtml(href, inner) : inner;
    },
    image: ({ href, text }: Tokens.Image) =>
      SAFE_URL.test(href) ? linkHtml(href, escapeHtml(text || href)) : escapeHtml(text),
    code({ text, lang }: Tokens.Code) {
      const language = lang && LANGUAGE.test(lang) ? lang : '';
      return `<pre data-lang="${language}"><code>${escapeHtml(text)}</code></pre>`;
    },
  },
});

export function renderMarkdown(text: string): string {
  return marked.parse(text, { async: false });
}
