import assert from 'node:assert/strict';
import { test } from 'node:test';

import { formatBytes, parseCsv, previewKind, resolveRelative } from './preview-model.ts';

test('picks a preview kind from the extension, case-insensitively', () => {
  assert.equal(previewKind('/a/README.md'), 'markdown');
  assert.equal(previewKind('/a/Shot.PNG'), 'image');
  assert.equal(previewKind('/a/data.tsv'), 'csv');
  assert.equal(previewKind('/a/report.xlsx'), 'external');
  assert.equal(previewKind('/a/main.ts'), null);
  assert.equal(previewKind('/a/.env'), null);
  assert.equal(previewKind('/a/Makefile'), null);
});

test('parses quoted CSV fields, doubled quotes, line breaks and CRLF', () => {
  assert.deepEqual(parseCsv('a,b\r\n"x, y","say ""hi"""\n"two\nlines",3', ','), [
    ['a', 'b'],
    ['x, y', 'say "hi"'],
    ['two\nlines', '3'],
  ]);
  assert.deepEqual(parseCsv('a\tb\n1\t2\n', '\t'), [
    ['a', 'b'],
    ['1', '2'],
  ]);
  assert.deepEqual(parseCsv('a,\n', ','), [['a', '']]);
  assert.deepEqual(parseCsv('1\n2\n3\n', ',', 2), [['1'], ['2']]);
  assert.deepEqual(parseCsv('', ','), []);
});

test('resolves relative Markdown links and leaves web links alone', () => {
  assert.equal(resolveRelative('/repo/docs', 'img/a.png'), '/repo/docs/img/a.png');
  assert.equal(resolveRelative('/repo/docs', '../README.md#usage'), '/repo/README.md');
  assert.equal(resolveRelative('/repo/docs', './my%20file.md'), '/repo/docs/my file.md');
  assert.equal(resolveRelative('/repo/docs', 'https://x.dev/a.png'), null);
  assert.equal(resolveRelative('/repo/docs', 'mailto:a@b.c'), null);
  assert.equal(resolveRelative('/repo/docs', '#top'), null);
  assert.equal(resolveRelative('/repo', 'bad%E0.md'), '/repo/bad%E0.md');
});

test('formats file sizes', () => {
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(2048), '2.0 KB');
  assert.equal(formatBytes(3 * 1024 * 1024), '3.0 MB');
});
