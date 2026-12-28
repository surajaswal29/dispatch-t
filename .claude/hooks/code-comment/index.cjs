#!/usr/bin/env node
/**
 * Claude Code PostToolUse hook: checks code comments (inline //, block
 * comments, JSDoc/TSDoc) against a set of rules, each of which a project
 * turns on, off or down to a warning in its own config.
 *
 * Wire it up in .claude/settings.json on the Edit|Write|MultiEdit matcher:
 *   node "$CLAUDE_PROJECT_DIR/.claude/hooks/code-comment/index.cjs"
 *
 * Config, each layer overriding the last: the FALLBACK in config.cjs,
 * .claude/code-comment-config.json, .claude/code-comment-config.local.json,
 * then the CLI flags below. The checked-in JSON holds the defaults; the
 * FALLBACK covers only the case where it cannot be read.
 *   --max <n>          Max columns (default 80)
 *   --measure <mode>   "line"    = whole line width incl. indent/code (default)
 *                      "comment" = only the comment's own width
 *   --scope <scope>    "changed" = only the lines Claude just wrote (default)
 *                      "file"    = the whole file
 *   --fix              Auto-wrap over-long comments; other rules only report
 *   --tab-width <n>    Columns per tab (default 2)
 *   --ext <list>       Comma-separated extensions, e.g. ".ts,.tsx,.java"
 *
 * Modules: constants (tokenizer sets), config (flags + files), text (line and
 * width helpers), comments (the tokenizer), scope (which lines changed), code
 * (is-this-code heuristics), rules (the checks), fix (rewrapping), report
 * (the notice Claude receives).
 *
 * Exit codes: 0 = ok, 2 = violations (stderr goes to Claude so it fixes
 * them), 1 = internal error (shown to the user, never blocks the session).
 */
'use strict';

const fs = require('fs');
const path = require('path');

const { JS_LIKE } = require('./constants.cjs');
const { parseArgs, loadConfig, isTestPath } = require('./config.cjs');
const { lineStarts, lineOf } = require('./text.cjs');
const { findComments } = require('./comments.cjs');
const { changedRanges } = require('./scope.cjs');
const { runRules } = require('./rules.cjs');
const { fixLine, fixEmpty } = require('./fix.cjs');
const { buildNotice, emit, report } = require('./report.cjs');

/**
 * The rules that can be repaired mechanically, by rule id.
 *
 * Only these two have an answer that does not have to be written by hand. Every
 * other rule reports a judgement - why a choice was made, which name is right,
 * what to cut - and a hook inventing that text would be worse than silence.
 * `commented-code` and `tsdoc-params` are deliberately absent despite looking
 * fixable: both would DELETE source on a false positive.
 */
const FIXERS = {
  width: (v, cfg) => fixLine(v, cfg),
  empty: (v, cfg, lines) => fixEmpty(v, lines),
};

function main() {
  let payload;
  try {
    payload = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
  } catch (_) {
    return 0;
  }
  const toolName = payload.tool_name || '';
  const input = payload.tool_input || {};
  const filePath = input.file_path;
  if (!filePath || !fs.existsSync(filePath)) return 0;

  const projectDir = process.env.CLAUDE_PROJECT_DIR || payload.cwd || process.cwd();
  const cfg = loadConfig(projectDir, parseArgs(process.argv.slice(2)));
  const ext = path.extname(filePath).toLowerCase();
  if (!cfg.ext.includes(ext)) return 0;

  const src = fs.readFileSync(filePath, 'utf8');
  const starts = lineStarts(src);
  const ranges = changedRanges(toolName, input, src, starts, cfg.scope);
  if (ranges && ranges.length === 0) return 0;

  const { comments, braces } = findComments(src, JS_LIKE.has(ext));
  const lines = src.split(/\r?\n/);
  const ctx = {
    src,
    lines,
    starts,
    comments,
    braces,
    cfg,
    isTest: isTestPath(projectDir, filePath, cfg),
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
  };

  let findings = runRules(ctx);
  if (!findings.length) return 0;

  let fixedCount = 0;
  if (cfg.fix) {
    const eol = src.includes('\r\n') ? '\r\n' : '\n';
    const out = lines.slice();
    const fixable = findings.filter((f) => FIXERS[f.rule]).sort((a, b) => a.ln - b.ln);
    const others = findings.filter((f) => !FIXERS[f.rule]);
    const kept = [];
    for (const v of [...fixable].reverse()) {
      const repl = FIXERS[v.rule](v, cfg, out);
      if (repl) {
        const taken = v.span ? v.span[1] - v.span[0] + 1 : 1;
        out.splice(v.ln, taken, ...repl);
        kept.forEach((r) => { r.ln += repl.length - taken; });
        fixedCount++;
      } else {
        kept.push({ ...v });
      }
    }
    if (fixedCount) fs.writeFileSync(filePath, out.join(eol));
    findings = [...kept.reverse(), ...others];
  }

  const rel = path.relative(projectDir, filePath) || filePath;
  const errors = findings.filter((f) => f.severity === 'error');
  const blocks = cfg.block !== false && errors.length > 0;

  const shown = blocks ? findings.filter((f) => f.severity === 'warn') : findings;
  let message = buildNotice(findings, cfg, rel, fixedCount);
  if (shown.length) message += `\n${report(shown, cfg, rel, '')}`;
  emit(message, cfg.bell && blocks);

  if (!blocks) return 0;

  const lead = fixedCount
    ? `[code-comment] Auto-fixed ${fixedCount} comment(s) in ${rel}; the file`
      + ' changed on disk, so re-read it before editing again.'
    : '';
  process.stderr.write(report(errors, cfg, rel, lead));
  return 2;
}

try {
  process.exitCode = main();
} catch (err) {
  process.stderr.write(`[code-comment] hook error (ignored): ${err && err.message}\n`);
  process.exitCode = 1;
}
