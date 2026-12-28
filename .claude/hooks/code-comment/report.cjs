'use strict';

const { RULES } = require('./rules.cjs');
const { fixLine } = require('./fix.cjs');

/**
 * Builds the one-line notice the user sees in the transcript.
 *
 * The stderr report is addressed to Claude and says how to fix each finding;
 * this says what happened and what the user can change, which is the only
 * decision left to them. A PostToolUse hook cannot ask a question, so the
 * offer has to be stated rather than prompted.
 *
 * The auto-wrap offer is counted by actually running `fixLine`, so it never
 * promises a fix that `fix: true` would then decline to make.
 */
function buildNotice(findings, cfg, rel, fixedCount) {
  const parts = [];
  if (fixedCount) parts.push(`auto-wrapped ${fixedCount} comment line(s) in ${rel}`);
  if (findings.length) {
    const counts = RULES
      .map((r) => [r.id, findings.filter((f) => f.rule === r.id).length])
      .filter((pair) => pair[1] > 0)
      .map((pair) => `${pair[0]} (${pair[1]})`);
    parts.push(`${findings.length} issue(s) in ${rel}: ${counts.join(', ')}`);
  }
  if (!parts.length) return '';

  const msg = [`[code-comment] ${parts.join('; ')}.`];
  const wrappable = cfg.fix
    ? 0
    : findings.filter((f) => f.rule === 'width' && fixLine(f, cfg)).length;
  if (wrappable) {
    msg.push(`${wrappable} can be auto-wrapped: set "fix": true in`
      + ' .claude/code-comment-config.json.');
  }
  if (findings.length > wrappable && findings.some((f) => f.severity === 'error')) {
    msg.push('The rest need an explanation written; Claude has the instructions.');
  }
  return msg.join(' ');
}

/**
 * Writes the user-facing channel as JSON on stdout.
 *
 * Claude Code parses stdout JSON on every exit code, so this rides alongside
 * the exit 2 that blocks the edit rather than replacing it. Nothing is
 * written when there is nothing to say, which keeps a clean run silent.
 */
function emit(systemMessage, bell) {
  const out = {};
  if (systemMessage) out.systemMessage = systemMessage;
  if (bell) out.terminalSequence = String.fromCharCode(7);
  if (Object.keys(out).length) process.stdout.write(`${JSON.stringify(out)}\n`);
}

/**
 * Renders one severity's findings, grouped so each rule states its fix once
 * instead of repeating it against every line.
 */
function report(findings, cfg, rel, lead) {
  const msg = [`[code-comment] ${findings.length} finding(s) in ${rel}:`];
  for (const rule of RULES) {
    const mine = findings.filter((f) => f.rule === rule.id).sort((a, b) => a.ln - b.ln);
    if (!mine.length) continue;
    msg.push('', `  ${rule.id} (${mine.length}) — ${rule.headline(cfg)}`);
    for (const f of mine.slice(0, cfg.maxReported)) {
      const text = f.text.trim();
      const preview = text.length > 100 ? `${text.slice(0, 97)}...` : text;
      msg.push(`    L${f.ln + 1}${f.note ? ` (${f.note})` : ''}: ${preview}`);
    }
    if (mine.length > cfg.maxReported) {
      msg.push(`    ...and ${mine.length - cfg.maxReported} more.`);
    }
    for (const d of rule.detail || []) msg.push(`    - ${d}`);
  }
  return `${lead ? `${lead}\n` : ''}${msg.join('\n')}\n`;
}

module.exports = { buildNotice, emit, report };
