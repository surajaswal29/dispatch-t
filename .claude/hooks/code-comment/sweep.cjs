#!/usr/bin/env node
/**
 * Claude Code Stop hook: re-checks comments in every file that changed this
 * session, closing the gap the PostToolUse hook structurally cannot cover.
 *
 * index.cjs is wired to the Edit|Write|MultiEdit matcher and reads the file it
 * should check out of `tool_input.file_path`. A file written by Bash — a
 * heredoc, `sed -i`, a python one-liner, a codemod — matches no such tool and
 * carries no such field, so it is never checked. Adding Bash to that matcher
 * would not help: the payload has `command`, not a path, so the hook would
 * return immediately. The honest place to catch those files is once, at the end
 * of the turn, against the one source that knows what actually changed: git.
 *
 * Wire it up in .claude/settings.json:
 *   "Stop": [{ "hooks": [{ "type": "command",
 *     "command": "node \"$CLAUDE_PROJECT_DIR/.claude/hooks/code-comment/sweep.cjs\"" }] }]
 *
 * Config and CLI flags are index.cjs's, read through the same loadConfig, so
 * the two hooks can never disagree about which rules are on. `scope` is the one
 * exception: it is ignored here, because this hook derives its own scope.
 *
 * Only lines ADDED since HEAD are reported. The repository predates these rules
 * and is full of comments that would now fail them; blocking a turn over a line
 * nobody touched would make the hook impossible to live with, and blocking over
 * a line nobody CAN fix would loop it.
 *
 * Exit codes: 0 = ok, 2 = violations on new lines (stderr goes to Claude), and
 * 1 is never used deliberately — any internal error is swallowed to 0, because
 * a comment checker must not be able to strand a turn.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const { JS_LIKE } = require('./constants.cjs');
const { parseArgs, loadConfig, isTestPath } = require('./config.cjs');
const { lineStarts, lineOf } = require('./text.cjs');
const { findComments } = require('./comments.cjs');
const { runRules } = require('./rules.cjs');
const { emit, report } = require('./report.cjs');

/** Enough for any real turn; a sweep of thousands of files would outlive the hook timeout. */
const MAX_FILES = 300;

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}

/**
 * Paths git reports as changed against HEAD, including untracked files.
 *
 * `-uall` matters: without it an untracked DIRECTORY is reported as one entry,
 * and every new file inside it would be swept up as a single unreadable path.
 * Deletions are dropped — there is nothing left to read. A rename is taken at
 * its destination, which is the file that now exists.
 */
function changedPaths(cwd) {
  const out = git(cwd, ['status', '--porcelain=v1', '-uall']);
  const paths = [];
  for (const line of out.split('\n')) {
    if (line.length < 4) continue;
    const status = line.slice(0, 2);
    if (status === ' D' || status === 'D ' || status === 'DD') continue;
    let file = line.slice(3);
    const arrow = file.indexOf(' -> ');
    if (arrow !== -1) file = file.slice(arrow + 4);
    if (file.startsWith('"') && file.endsWith('"')) {
      try {
        file = JSON.parse(file);
      } catch (_) {
        continue;
      }
    }
    paths.push({ file, untracked: status === '??' });
  }
  return paths;
}

/**
 * The 0-based line ranges this file gained since HEAD, or null for "all of it".
 *
 * `-U0` asks for no context, so every line a hunk reports on its `+` side is one
 * that is genuinely new rather than merely adjacent to a change. A hunk with a
 * zero count is a pure deletion and contributes nothing.
 */
function addedRanges(cwd, file, untracked) {
  if (untracked) return null;
  let diff;
  try {
    diff = git(cwd, ['diff', '-U0', 'HEAD', '--', file]);
  } catch (_) {
    return null;
  }
  const ranges = [];
  for (const line of diff.split('\n')) {
    if (!line.startsWith('@@')) continue;
    const m = /\+(\d+)(?:,(\d+))?/.exec(line);
    if (!m) continue;
    const start = Number(m[1]);
    const count = m[2] === undefined ? 1 : Number(m[2]);
    if (count > 0) ranges.push([start - 1, start + count - 2]);
  }
  return ranges;
}

/** Findings on the given file's new lines, already filtered to this config's rules. */
function checkFile(absolute, ranges, cfg, projectDir) {
  const src = fs.readFileSync(absolute, 'utf8');
  const starts = lineStarts(src);
  const ext = path.extname(absolute).toLowerCase();
  const { comments, braces } = findComments(src, JS_LIKE.has(ext));
  const lines = src.split(/\r?\n/);

  return runRules({
    src,
    lines,
    starts,
    comments,
    braces,
    cfg,
    isTest: isTestPath(projectDir, absolute, cfg),
    inScope: (ln) => !ranges || ranges.some(([a, b]) => ln >= a && ln <= b),
    commentLines: (cm) => {
      const out = [];
      const l0 = lineOf(starts, cm.start);
      const l1 = lineOf(starts, Math.max(cm.start, cm.end - 1));
      for (let ln = l0; ln <= l1; ln++) {
        const text = lines[ln];
        const ls = starts[ln];
        out.push({
          ln,
          text,
          seg: text.slice(Math.max(cm.start, ls) - ls, Math.min(cm.end, ls + text.length) - ls),
          before: text.slice(0, Math.max(cm.start, ls) - ls),
        });
      }
      return out;
    },
  });
}

/**
 * Steps:
 * 1. Refuse to run a second time in one turn. Claude Code re-fires Stop after a
 *    blocked stop, so without this a finding Claude cannot resolve — one on a
 *    generated file, say — would block forever instead of once.
 * 2. Ask git what changed. No repository means no way to tell new from old, and
 *    reporting a repository's entire comment history is worse than silence.
 * 3. Check each changed file against only its new lines.
 * 4. Block only on errors. Warnings ride the user-facing notice, as in index.cjs.
 */
function main() {
  let payload;
  try {
    payload = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
  } catch (_) {
    return 0;
  }

  // @step - 1
  if (payload.stop_hook_active) return 0;

  const projectDir = process.env.CLAUDE_PROJECT_DIR || payload.cwd || process.cwd();
  const cfg = loadConfig(projectDir, parseArgs(process.argv.slice(2)));

  // @step - 2
  let changed;
  try {
    changed = changedPaths(projectDir);
  } catch (_) {
    return 0;
  }
  if (changed.length > MAX_FILES) return 0;

  // @step - 3
  const byFile = [];
  for (const { file, untracked } of changed) {
    if (!cfg.ext.includes(path.extname(file).toLowerCase())) continue;
    const absolute = path.join(projectDir, file);
    if (!fs.existsSync(absolute)) continue;

    let findings;
    try {
      const ranges = addedRanges(projectDir, file, untracked);
      if (ranges && ranges.length === 0) continue;
      findings = checkFile(absolute, ranges, cfg, projectDir);
    } catch (_) {
      continue;
    }
    if (findings.length) byFile.push({ rel: file, findings });
  }
  if (!byFile.length) return 0;

  // @step - 4
  const errors = byFile.map((f) => ({ ...f, findings: f.findings.filter((v) => v.severity === 'error') }));
  const blocking = cfg.block === false ? [] : errors.filter((f) => f.findings.length);
  const total = byFile.reduce((n, f) => n + f.findings.length, 0);

  const summary = `[code-comment] sweep: ${total} issue(s) on newly written lines in`
    + ` ${byFile.length} file(s)${blocking.length ? '' : ' (not blocking)'}.`;
  emit(
    blocking.length
      ? summary
      : `${summary}\n${byFile.map((f) => report(f.findings, cfg, f.rel, '')).join('\n')}`,
    cfg.bell && blocking.length > 0,
  );

  if (!blocking.length) return 0;

  const lead = '[code-comment] These files changed without passing through Edit/Write, so the'
    + ' per-edit hook never saw them. Only lines added since HEAD are listed.';
  process.stderr.write(
    `${lead}\n${blocking.map((f) => report(f.findings, cfg, f.rel, '')).join('\n')}`,
  );
  return 2;
}

try {
  process.exitCode = main();
} catch (err) {
  process.stderr.write(`[code-comment] sweep error (ignored): ${err && err.message}\n`);
  process.exitCode = 0;
}
