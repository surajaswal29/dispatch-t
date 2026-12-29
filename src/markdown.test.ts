import assert from 'node:assert/strict';
import { test } from 'node:test';

import { renderMarkdown } from './markdown.ts';

test('renders headings, lists, tables and inline formatting', () => {
  const html = renderMarkdown('# Title\n\n- **one**\n- `two`\n\n| a | b |\n|---|---|\n| 1 | 2 |\n');
  assert.match(html, /<h1[^>]*>Title<\/h1>/);
  assert.match(html, /<li><strong>one<\/strong><\/li>/);
  assert.match(html, /<code>two<\/code>/);
  assert.match(html, /<table>/);
});

test('raw HTML from the model is shown as text, never run', () => {
  const html = renderMarkdown('<script>alert(1)</script>\n\nhi <img src=x onerror=alert(1)> there');
  assert.doesNotMatch(html, /<script/);
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /&#60;script&#62;/);
});

test('links open through the app, and only for web and mail addresses', () => {
  assert.doesNotMatch(renderMarkdown('[x](javascript:alert(1))'), /javascript:/i);
  const web = renderMarkdown('[docs](https://a.b/c)');
  assert.match(web, /data-url="https:\/\/a\.b\/c"/);
  assert.doesNotMatch(web, /href=/);
  assert.doesNotMatch(renderMarkdown('![pic](https://a.b/p.png)'), /<img/);
});

test('code blocks keep their language for highlighting and escape their text', () => {
  const html = renderMarkdown('```ts\nconst a = 1 < 2;\n```');
  assert.match(html, /<pre data-lang="ts"><code>const a = 1 &#60; 2;<\/code><\/pre>/);
});

test('a file preview loads relative and web images and opens relative links in the panel', () => {
  const html = renderMarkdown('![a](img/a.png) ![b](https://x.dev/b.png) [doc](../other.md) [web](https://x.dev)', {
    dir: '/repo/docs',
    assetUrl: (path) => `asset://${path}`,
  });
  assert.match(html, /<img src="asset:\/\/\/repo\/docs\/img\/a.png" alt="a" \/>/);
  assert.match(html, /<img src="https:\/\/x.dev\/b.png" alt="b" \/>/);
  assert.match(html, /<a data-path="\/repo\/other.md" role="link" tabindex="0">doc<\/a>/);
  assert.match(html, /<a data-url="https:\/\/x.dev"/);
  assert.doesNotMatch(renderMarkdown('![a](img/a.png)'), /<img/);
});
