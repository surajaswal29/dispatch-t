import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  accountLimit,
  cacheMinutesLeft,
  findPathLinks,
  firstUnused,
  lineChanges,
  parseLayout,
  parseOsc7,
  quotePaths,
  resolveIconName,
  resolvePathCandidates,
  TAB_COLORS,
  timeAgo,
  timeUntil,
  wheelReports,
} from './format.ts';

test('picks icons by exact name, then longest extension, then default', () => {
  const manifest = {
    file: 'file',
    folder: 'folder',
    folderExpanded: 'folder-open',
    fileNames: { 'package.json': 'nodejs' },
    fileExtensions: { ts: 'typescript', 'spec.ts': 'test-ts', js: 'javascript' },
    folderNames: { src: 'folder-src' },
    folderNamesExpanded: { src: 'folder-src-open' },
  };
  assert.equal(resolveIconName(manifest, 'Package.json', false, false), 'nodejs');
  assert.equal(resolveIconName(manifest, 'pty.spec.ts', false, false), 'test-ts');
  assert.equal(resolveIconName(manifest, 'main.ts', false, false), 'typescript');
  assert.equal(resolveIconName(manifest, '.eslintrc.js', false, false), 'javascript');
  assert.equal(resolveIconName(manifest, 'Makefile', false, false), 'file');
  assert.equal(resolveIconName(manifest, 'src', true, false), 'folder-src');
  assert.equal(resolveIconName(manifest, 'src', true, true), 'folder-src-open');
  assert.equal(resolveIconName(manifest, 'misc', true, true), 'folder-open');
});

test('quotes dropped paths for the shell', () => {
  assert.equal(quotePaths(['/a/my shot.png', "/b/it's.ts"]), `'/a/my shot.png' '/b/it'\\''s.ts'`);
});

test('finds file paths with optional line numbers', () => {
  const links = findPathLinks('Edited server/src/a.ts:42 and ./b/c.tsx, see ~/x/y.md.');
  assert.deepEqual(
    links.map(({ path, line }) => [path, line]),
    [
      ['server/src/a.ts', 42],
      ['./b/c.tsx', null],
      ['~/x/y.md', null],
    ],
  );
  assert.equal(links[0].start, 7);
});

test('finds bare file names only when they carry a line number', () => {
  assert.deepEqual(
    findPathLinks('error in lib.rs:12 near main.ts').map((l) => l.text),
    ['lib.rs:12'],
  );
});

test('skips URLs', () => {
  assert.deepEqual(findPathLinks('PR https://github.com/org/repo/pull/1 is open'), []);
});

test('resolves relative paths against cwd, then repo root', () => {
  assert.deepEqual(resolvePathCandidates('./src/a.ts', '/r/client', '/r', '/home/me'), [
    '/r/client/src/a.ts',
    '/r/src/a.ts',
  ]);
  assert.deepEqual(resolvePathCandidates('~/n.md', '/r', '/r', '/home/me'), ['/home/me/n.md']);
  assert.deepEqual(resolvePathCandidates('/abs.ts', '/r', null, '/home/me'), ['/abs.ts']);
});

test('decodes OSC 7 folder reports', () => {
  assert.equal(parseOsc7('file://mac.local/Users/me/my%20dir'), '/Users/me/my dir');
  assert.equal(parseOsc7('file:///tmp'), '/tmp');
  assert.equal(parseOsc7('garbage'), null);
});

test('reads saved layouts, old folder-only ones included, and drops unsafe session ids', () => {
  assert.deepEqual(parseLayout([['/a', '/b'], []]), [{ panes: [{ cwd: '/a' }, { cwd: '/b' }] }]);
  assert.deepEqual(parseLayout([[{ cwd: '/a', session: 'f3a1-9c' }]]), [
    { panes: [{ cwd: '/a', session: 'f3a1-9c' }] },
  ]);
  assert.deepEqual(parseLayout([[{ cwd: '/a', session: 'x; rm -rf ~' }]]), [{ panes: [{ cwd: '/a' }] }]);
  assert.deepEqual(
    parseLayout([
      [
        { cwd: '/a', port: 3002 },
        { cwd: '/b', port: '3003' },
      ],
    ]),
    [{ panes: [{ cwd: '/a', port: 3002 }, { cwd: '/b' }] }],
  );
  assert.deepEqual(parseLayout('garbage'), []);
});

test('reads named tabs and ignores blank names', () => {
  assert.deepEqual(
    parseLayout([
      { name: 'api', panes: [{ cwd: '/a' }] },
      { name: ' ', panes: ['/b'] },
    ]),
    [{ name: 'api', panes: [{ cwd: '/a' }] }, { panes: [{ cwd: '/b' }] }],
  );
  assert.deepEqual(parseLayout([{ name: 'empty', panes: [] }]), []);
});

test('keeps a saved split only when it names every pane once', () => {
  const split = {
    dir: 'horizontal',
    sizes: [60, 40],
    children: [0, { dir: 'vertical', sizes: [50, 50], children: [1, 2] }],
  };
  const panes = ['/a', '/b', '/c'];
  assert.deepEqual(parseLayout([{ panes, split }])[0].split, split);
  assert.equal(parseLayout([{ panes: ['/a', '/b'], split }])[0].split, undefined);
  const twice = { dir: 'horizontal', sizes: [50, 50], children: [0, 0] };
  assert.equal(parseLayout([{ panes: ['/a', '/b'], split: twice }])[0].split, undefined);
  assert.equal(parseLayout([{ panes, split: { ...split, dir: 'diagonal' } }])[0].split, undefined);
});

test('keeps a known tab colour and icon and drops anything else', () => {
  assert.deepEqual(
    parseLayout([
      { color: 'cyan', icon: 'bug', panes: ['/a'] },
      { color: 'url(x)', icon: 'x" onclick="y', panes: ['/b'] },
    ]),
    [{ color: 'cyan', icon: 'bug', panes: [{ cwd: '/a' }] }, { panes: [{ cwd: '/b' }] }],
  );
});

test('gives each new tab an option no other tab uses, then repeats', () => {
  assert.equal(firstUnused(TAB_COLORS, []), 'blue');
  assert.equal(firstUnused(TAB_COLORS, ['blue', 'magenta']), 'green');
  assert.equal(firstUnused(TAB_COLORS, [...TAB_COLORS]), 'blue');
});

test('says how long ago a commit was', () => {
  const now = 1_000_000_000;
  assert.equal(timeAgo(now - 30, now), 'just now');
  assert.equal(timeAgo(now - 5 * 60, now), '5 min ago');
  assert.equal(timeAgo(now - 3 * 3600, now), '3 h ago');
  assert.equal(timeAgo(now - 1 * 86400, now), '1 day ago');
  assert.equal(timeAgo(now - 40 * 86400, now), '1 month ago');
  assert.equal(timeAgo(now - 800 * 86400, now), '2 years ago');
});

test('cache countdown is null once expired', () => {
  assert.equal(cacheMinutesLeft(1000 + 61, 1000), 2);
  assert.equal(cacheMinutesLeft(1000, 1000), null);
  assert.equal(cacheMinutesLeft(undefined, 1000), null);
});

test('account limit takes the highest live window across panes and drops reset ones', () => {
  const now = 1000;
  const statuses = [
    { rate_limits: { five_hour: { used_percentage: 20, resets_at: 5000 } } },
    { rate_limits: { five_hour: { used_percentage: 34, resets_at: 5000 } } },
    { rate_limits: { five_hour: { used_percentage: 90, resets_at: 900 } } },
    null,
    {},
  ];
  assert.deepEqual(accountLimit(statuses, 'five_hour', now), { used_percentage: 34, resets_at: 5000 });
  assert.equal(accountLimit(statuses, 'seven_day', now), null);
});

test('time until a reset reads as days, hours or minutes', () => {
  assert.equal(timeUntil(1000 + 3 * 86400 + 4 * 3600 + 59, 1000), '3d 4h');
  assert.equal(timeUntil(1000 + 2 * 3600 + 14 * 60 + 5, 1000), '2h 14m');
  assert.equal(timeUntil(1000 + 14 * 60 + 1, 1000), '15m');
  assert.equal(timeUntil(1000, 1000), '');
  assert.equal(timeUntil(undefined, 1000), '');
});

test('wheel reports repeat once per line, in SGR or X10 encoding', () => {
  assert.equal(wheelReports(-2, 5, 7, true), '\x1b[<64;5;7M\x1b[<64;5;7M');
  assert.equal(wheelReports(1, 5, 7, true), '\x1b[<65;5;7M');
  assert.equal(wheelReports(1, 5, 7, false), "\x1b[Ma%'");
  assert.equal(wheelReports(-1, 300, 7, false), "\x1b[M`\xff'");
});

test('reads added, changed and deleted line ranges from a zero-context diff', () => {
  const diff = [
    'diff --git a/a.ts b/a.ts',
    '@@ -0,0 +1,2 @@',
    '+new',
    '@@ -5 +7 @@ function x() {',
    '@@ -10,3 +12,0 @@',
    '@@ -20,2 +15,4 @@',
    '@@ -1 +0,0 @@',
  ].join('\n');
  assert.deepEqual(lineChanges(diff), [
    { kind: 'added', from: 1, to: 2 },
    { kind: 'modified', from: 7, to: 7 },
    { kind: 'deleted', from: 12, to: 12 },
    { kind: 'modified', from: 15, to: 18 },
    { kind: 'deleted', from: 1, to: 1 },
  ]);
});
