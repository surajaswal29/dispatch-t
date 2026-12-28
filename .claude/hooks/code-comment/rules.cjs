'use strict';

const { severityOf } = require('./config.cjs');
const { width, lineOf, bodyOf, wordsOf } = require('./text.cjs');
const { looksLikeCode, matchParen, signatureParams, bodySpan, blockStack } = require('./code.cjs');

/**
 * Width is the one rule that measures the rendered line rather than the
 * comment's meaning, so it keeps its own pass over every comment line.
 *
 * Steps:
 * 1. Walk all lines of a block comment, tracking fenced code and @example
 *    regions, which are reported but never auto-wrapped.
 * 2. Only then apply the scope filter, so step 1's state stays correct in
 *    changed-scope mode.
 * 3. Skip anything unwrappable: an ignore-pattern match, or a single word
 *    already too long for the room left by its own indent.
 */
function widthRule(ctx) {
  const { cfg, lines, starts } = ctx;
  const found = new Map();

  for (const cm of ctx.comments) {
    const l0 = lineOf(starts, cm.start);
    const l1 = lineOf(starts, Math.max(cm.start, cm.end - 1));
    let inFence = false;
    let inExample = false;

    for (let ln = l0; ln <= l1; ln++) {
      const text = lines[ln];
      const ls = starts[ln];
      const segStart = Math.max(cm.start, ls) - ls;
      const segEnd = Math.min(cm.end, ls + text.length) - ls;
      const seg = text.slice(segStart, segEnd);
      const before = text.slice(0, segStart);

      // @case - 1
      let noFix = false;
      if (cm.kind === 'block') {
        const body = seg.replace(/^\/\*+|^\s*\*(?!\/)/, '').trim();
        if (/^```/.test(body)) { inFence = !inFence; noFix = true; }
        if (/^@example\b/.test(body)) inExample = true;
        else if (/^@\w/.test(body)) inExample = false;
        if (inFence || inExample) noFix = true;
      }

      // @case - 2
      if (!ctx.inScope(ln)) continue;

      const w = cfg.measure === 'comment'
        ? width(before + seg, cfg.tabWidth) - width(before, cfg.tabWidth)
        : width(text, cfg.tabWidth);
      if (w <= cfg.max) continue;
      if (cfg.ignoreRe.some((re) => re.test(seg))) continue;

      // @case - 3
      const lead = seg.match(/^(\/\/+|\/\*+|\s*\*(?!\/))?\s*/)[0];
      const leadW = cfg.measure === 'comment'
        ? width(lead, cfg.tabWidth)
        : width(before + lead, cfg.tabWidth);
      const longest = Math.max(0, ...seg.slice(lead.length).split(/\s+/).map((x) => [...x].length));
      if (leadW + longest > cfg.max) continue;

      const prev = found.get(ln);
      const trailing = (prev && prev.trailing) || (ln === l0 && before.trim() !== '');
      found.set(ln, {
        ln,
        width: w,
        kind: cm.kind,
        trailing,
        noFix: (prev && prev.noFix) || noFix,
        text,
        note: `${w} cols${trailing ? ', trailing' : ''}`,
      });
    }
  }
  return [...found.values()];
}

/**
 * A comment with no text anywhere in it says nothing; judged per comment
 * so a blank " *" spacer inside a real doc block survives.
 *
 * `span` is the whole comment's line range, and `alone` says the comment is the
 * only thing on those lines. The fixer needs both: a block comment can be empty
 * across several lines, and a `//` sharing a line with code cannot be deleted
 * without taking the code with it.
 */
function emptyRule(ctx) {
  const out = [];
  for (const cm of ctx.comments) {
    const cls = ctx.commentLines(cm);
    if (cls.some((l) => bodyOf(l.seg))) continue;
    const first = cls[0];
    if (!ctx.inScope(first.ln)) continue;
    const last = cls[cls.length - 1];
    out.push({
      ln: first.ln,
      text: first.text,
      span: [first.ln, last.ln],
      alone: !first.before.trim(),
    });
  }
  return out;
}

/**
 * Skips TSDoc blocks outright, because nobody comments code out inside the
 * documentation of the thing below it - but they do write sentences that end
 * in `;`, list items numbered `3.`, and `{@link name}` tags that close on
 * `}`, all of which the code test reads as a statement. The asymmetry decides
 * it: flagging a doc line sends Claude to delete real documentation, while
 * missing a rare commented-out line inside a doc block costs nothing. An
 * `@example` is documentation too, so the same skip keeps it intact.
 */
function commentedCodeRule(ctx) {
  const out = [];
  for (const cm of ctx.comments) {
    if (cm.kind === 'block' && ctx.src.startsWith('/**', cm.start)) continue;
    for (const l of ctx.commentLines(cm)) {
      if (!ctx.inScope(l.ln)) continue;
      if (looksLikeCode(bodyOf(l.seg))) out.push({ ln: l.ln, text: l.text });
    }
  }
  return out;
}

function tsdocParamsRule(ctx) {
  const out = [];
  for (const cm of ctx.comments) {
    if (cm.kind !== 'block') continue;
    const cls = ctx.commentLines(cm);
    const tags = [];
    for (const l of cls) {
      const m = bodyOf(l.seg).match(/^@param\s+(?:\{[^}]*\}\s*)?([A-Za-z_$][\w$]*)/);
      if (m) tags.push({ ln: l.ln, name: m[1], text: l.text });
    }
    if (!tags.length) continue;
    const params = signatureParams(ctx.lines, cls[cls.length - 1].ln + 1);
    if (!params) continue;
    for (const tag of tags) {
      if (params.includes(tag.name) || !ctx.inScope(tag.ln)) continue;
      out.push({ ln: tag.ln, text: tag.text, note: `no parameter named "${tag.name}"` });
    }
  }
  return out;
}

const TODO_RE = /\b(TODO|FIXME|HACK|XXX)\b/;
const TODO_OWNED_RE = /\b(TODO|FIXME|HACK|XXX)\s*[(@]/;
const TICKET_RE = /\b[A-Z][A-Z0-9]+-\d+\b/;

function todoOwnerRule(ctx) {
  const out = [];
  for (const cm of ctx.comments) {
    for (const l of ctx.commentLines(cm)) {
      if (!ctx.inScope(l.ln)) continue;
      const body = bodyOf(l.seg);
      if (!TODO_RE.test(body)) continue;
      if (TODO_OWNED_RE.test(body) || TICKET_RE.test(body)) continue;
      out.push({ ln: l.ln, text: l.text });
    }
  }
  return out;
}

/**
 * Flags a comment whose words are all already spelled out by the line below
 * it, which is the shape of a comment that restates code instead of
 * explaining it. One extra word is enough to clear the rule, on the view
 * that the extra word is where the reason lives.
 */
function restatesCodeRule(ctx) {
  const out = [];
  for (const cm of ctx.comments) {
    if (cm.kind !== 'line') continue;
    const l = ctx.commentLines(cm)[0];
    if (!ctx.inScope(l.ln) || l.before.trim()) continue;
    const said = wordsOf(bodyOf(l.seg));
    if (!said.length) continue;
    const next = ctx.lines[l.ln + 1];
    if (!next || !next.trim() || next.trim().startsWith('//')) continue;
    const code = new Set(wordsOf(next.replace(/([a-z0-9])([A-Z])/g, '$1 $2')));
    if (said.every((w) => code.has(w))) out.push({ ln: l.ln, text: l.text });
  }
  return out;
}

function isMarker(ctx, body) {
  return ctx.cfg.markerRe.some((re) => re.test(body));
}

const KEYWORD_DECL = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|enum|abstract|readonly|public|private|protected|static|get|set)\b/;

const MEMBER_DECL =
  /^\s*\*?(?!(?:if|for|while|switch|return|catch|default|super|typeof|void|await|yield|throw)\b)[A-Za-z_$][\w$]*\s*(?:([(<]|=\s*(?:async\s*)?\()|:)/;

const OPENS_BODY_RE = /^\s*(?:\{|=>|:)/;

/**
 * Whether this comment is a `/**` block documenting the declaration under it.
 *
 * The convention asks for one doc block directly above the function, method, hook or effect — and
 * an inner `const handleX = useCallback(...)` is a function like any other, so its doc already
 * satisfies the rule. Judging every comment by "is it inside a function body?" read those inner
 * docs as narration, and hoisting them produced a 104-line doc introducing one hook, which is the
 * shape this rule exists to prevent.
 *
 * Narration stays reportable: a `//` run, a bare `/* *\/` comment and a `/**` block above a
 * statement are not doc blocks. For `name(` or `name = (`, what follows the matching `)` decides,
 * matched across lines so wrapped arguments are not read as wrapped parameters: `{`, `=>` or a
 * return type opens a body; `;`, `,` or `.then` means a call the block merely sits on. A `name:`
 * property is still judged by its trailing semicolon, control heads such as `if (` and `return (`
 * are statements however they end, and a local `const` is left to `documentsDeclaration`.
 */
function docBlockAboveDeclaration(ctx, cm) {
  if (cm.kind !== 'block' || !ctx.src.startsWith('/**', cm.start)) return false;
  let ln = lineOf(ctx.starts, Math.max(cm.start, cm.end - 1)) + 1;
  while (ln < ctx.lines.length && !ctx.lines[ln].trim()) ln++;
  if (ln >= ctx.lines.length) return false;
  const line = ctx.lines[ln];
  if (KEYWORD_DECL.test(line)) return true;
  const m = line.match(MEMBER_DECL);
  if (!m) return false;
  const open = m[1] ? line.indexOf('(') : -1;
  if (open === -1) return !/;\s*$/.test(line);
  const close = matchParen(ctx.src, ctx.starts[ln] + open);
  if (close === -1) return !/;\s*$/.test(line);
  return OPENS_BODY_RE.test(ctx.src.slice(close + 1, close + 80));
}

const DOCUMENTS_FN_RE = [
  /^(export\s+)?(async\s+)?function\b/,
  /^(const|let|var)\s+[\w$]+\s*(:[^=]+?)?=\s*(async\s*)?(\([^)]*\)|[\w$]+)\s*=>/,
  /^(const|let|var)\s+[\w$]+\s*(:[^=]+?)?=\s*(React\.)?use[A-Z]\w*\s*(<[^(]*>)?\s*\(/,
  /^(React\.)?use[A-Z]\w*\s*(<[^(]*>)?\s*\(/,
];

const JSX_ATTR_RE = /^[a-zA-Z_$][\w$]*(=(\{[\s\S]*\}|"[^"]*"|'[^']*'))?\s*\/?>?$/;

/**
 * The first code line a comment block introduces, skipping blank lines and any
 * comment lines between. `''` when the block introduces nothing.
 */
function introducedLine(ctx, cm) {
  const lines = ctx.commentLines(cm);
  const last = lines[lines.length - 1];
  for (let i = last.ln + 1; i < ctx.lines.length; i++) {
    const t = ctx.lines[i].trim();
    if (!t || t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) continue;
    return t;
  }
  return '';
}

/**
 * Whether a comment documents the thing directly beneath it rather than
 * narrating the body it happens to sit in.
 *
 * Three shapes qualify, all prescribed rather than merely tolerated: a `/**`
 * block above any declaration (`docBlockAboveDeclaration`); a doc block above a
 * nested function, hook or effect, which is what this rule's own headline
 * tells you to write; and a comment on a single JSX attribute, whose reason is
 * only legible beside the prop it explains. Hoisting any of them into the
 * enclosing function's doc block separates the reason from what it explains.
 */
function documentsDeclaration(ctx, cm) {
  if (docBlockAboveDeclaration(ctx, cm)) return true;
  const next = introducedLine(ctx, cm);
  if (!next) return false;
  return DOCUMENTS_FN_RE.some((re) => re.test(next)) || JSX_ATTR_RE.test(next);
}

/**
 * Flags narration inside a function body, where the project's convention puts
 * one doc block above the function and leaves only navigation markers below.
 *
 * Test files are exempt under `skipTests`, because a spec's body IS its
 * documentation: Arrange/Act/Assert labels and the one-line reason a case
 * exists have nowhere better to live, and hoisting them above the `it()` would
 * separate each from the assertion it explains. Only this rule is exempted —
 * `width` and the rest still run on tests.
 */
function bodyProseRule(ctx) {
  const out = [];
  if (ctx.isTest) return out;
  for (const cm of ctx.comments) {
    if (documentsDeclaration(ctx, cm)) continue;
    for (const l of ctx.commentLines(cm)) {
      if (!ctx.inScope(l.ln)) continue;
      const body = bodyOf(l.seg);
      if (!body || isMarker(ctx, body) || looksLikeCode(body)) continue;
      if (!blockStack(ctx, cm.start).some((f) => f.fn)) continue;
      out.push({ ln: l.ln, text: l.text });
    }
  }
  return out;
}

/**
 * Walks up from a function's opening brace to the line its declaration starts
 * on, by balancing the parameter list backwards.
 *
 * A method whose parameters wrap puts its doc block above the signature, not
 * above the brace, so looking one line up from the brace lands in the middle
 * of the parameter list and reports an orphan that is not one. The walk stops
 * after 20 lines, so a stray parenthesis inside a string can cost a missed
 * finding but never an unbounded scan.
 *
 * Braces are balanced too, because a wrapping `Promise<{ ... }>` return type
 * puts the body brace on a `}> {` line with no parenthesis to climb from. The
 * body's own trailing `{` is left out, or it would end the walk at once.
 */
function declarationLine(lines, ln) {
  let depth = 0;
  for (let i = ln; i >= 0 && ln - i < 20; i--) {
    const text = i === ln ? lines[i].replace(/\{\s*$/, '') : lines[i];
    for (const ch of text) {
      if (ch === ')' || ch === '}') depth++;
      else if (ch === '(' || ch === '{') depth--;
    }
    if (depth <= 0) return i;
  }
  return ln;
}

const CONTINUES_UP = /(?:[([{,=]|=>)\s*$/;

/**
 * Whether a doc block closes directly above this function, looking past the
 * call that wraps it.
 *
 * `const load = useCallback(async (ids) => {` puts the doc above the `const`,
 * but the function the marker sits in is the arrow, whose declaration line is
 * the `useCallback(` argument line. Stopping there finds no `*\/` and reports
 * an orphan under every hook in the codebase. A line that cannot end a
 * statement - one closing on `(`, `,`, `=` or `=>` - therefore continues the
 * walk to the line its own parameter list starts on, which steps out one
 * wrapper per iteration. The 20-line guard bounds a file whose braces the
 * tokenizer read wrongly.
 */
function hasDocAbove(ctx, fn) {
  let ln = declarationLine(ctx.lines, fn.ln) - 1;
  for (let guard = 0; ln >= 0 && guard < 20; guard++) {
    const text = ctx.lines[ln].trim();
    if (!text) { ln--; continue; }
    if (text.endsWith('*/')) return true;
    if (!CONTINUES_UP.test(text)) return false;
    ln = declarationLine(ctx.lines, ln) - 1;
  }
  return false;
}

/**
 * A navigation marker is only navigation if there is something to navigate
 * back to, so this looks for a doc block closing above an enclosing function.
 * A marker outside any function is left alone rather than guessed about.
 *
 * Every enclosing function counts, not just the innermost. A `Steps:` list is
 * written once above the function a reader enters, while the markers that
 * point back to it sit wherever the steps happen to run - inside a `flatMap`
 * callback, an object-literal method, an effect. Demanding the doc on the
 * nearest brace would reject exactly the structure the convention asks for.
 */
function markerOrphanRule(ctx) {
  const out = [];
  for (const cm of ctx.comments) {
    for (const l of ctx.commentLines(cm)) {
      if (!ctx.inScope(l.ln) || !isMarker(ctx, bodyOf(l.seg))) continue;
      const fns = blockStack(ctx, cm.start).filter((f) => f.fn);
      if (!fns.length || fns.some((fn) => hasDocAbove(ctx, fn))) continue;
      out.push({ ln: l.ln, text: l.text });
    }
  }
  return out;
}

/**
 * Flags a doc block long enough to be worth shortening, judged against the code it introduces.
 *
 * Two conditions, because either alone is wrong. A bare line cap punishes the doc that earns its
 * length: `useSeisSessionEdit` spends 31 lines on a 113-line hook, and every line of it is load
 * bearing. A bare ratio punishes the opposite — a two-line function deserves a two-line comment,
 * and nothing is gained by reporting it. Only a block that is BOTH over the cap and outweighs its
 * own code is the shape a reader actually trips over: `docMaxLines` sets the floor, `docRatio` the
 * proportion.
 *
 * Only `/**` blocks count. A run of `//` lines is judged by `body-prose`, and an unattached block
 * has no code to weigh against, so `bodySpan` returning null drops the finding rather than
 * inventing a denominator.
 *
 * Blank ` *` spacers, the opening `/**` and the closing `*\/` are not content and do not count
 * toward the cap, so reformatting a block never changes whether it fires.
 */
function docBloatRule(ctx) {
  const { cfg, lines, starts } = ctx;
  const out = [];
  for (const cm of ctx.comments) {
    if (cm.kind !== 'block' || !ctx.src.startsWith('/**', cm.start)) continue;
    const l0 = lineOf(starts, cm.start);
    if (!ctx.inScope(l0)) continue;

    const content = ctx.commentLines(cm).filter((l) => bodyOf(l.seg)).length;
    if (content <= cfg.docMaxLines) continue;

    const l1 = lineOf(starts, Math.max(cm.start, cm.end - 1));
    const span = bodySpan(ctx, cm.end, l1);
    if (!span || content <= span.lines * cfg.docRatio) continue;

    out.push({
      ln: l0,
      text: lines[l0],
      note: `${content} doc lines over ${span.lines} lines of code`,
    });
  }
  return out;
}

const EXPORTED_DECL = /^\s*export\s+(?!type\b|interface\b|enum\b)/;

/**
 * Flags an exported function that has no doc block above it.
 *
 * This is the only rule that scans declarations rather than comments, so it
 * is the only one that can fire on code carrying no comment at all - which
 * is exactly the gap the comment rules cannot see.
 *
 * It judges a single line, which keeps it cheap but deliberately narrow: a
 * line ending in `;` is a bodiless overload or a re-export, `type`,
 * `interface` and `enum` are excluded outright, and an expression-bodied
 * arrow such as `export const f = (a) => a;` is missed rather than risked.
 * Missing one costs nothing; inventing one blocks an edit.
 */
function missingDocRule(ctx) {
  const out = [];
  for (let ln = 0; ln < ctx.lines.length; ln++) {
    const text = ctx.lines[ln];
    if (!EXPORTED_DECL.test(text)) continue;
    if (!/\bfunction\b|=>/.test(text) || /;\s*$/.test(text)) continue;
    if (!ctx.inScope(ln)) continue;
    let above = ln - 1;
    while (above >= 0 && !ctx.lines[above].trim()) above--;
    if (above >= 0 && ctx.lines[above].includes('*/')) continue;
    out.push({ ln, text });
  }
  return out;
}

/**
 * Builds a rule that flags every in-scope comment line whose prose matches `test`.
 *
 * Navigation markers and lines matching an `ignore` pattern are skipped, so a URL or
 * a lint directive never trips a prose rule.
 */
function proseRule(test) {
  return (ctx) => {
    const out = [];
    for (const cm of ctx.comments) {
      for (const l of ctx.commentLines(cm)) {
        if (!ctx.inScope(l.ln)) continue;
        const body = bodyOf(l.seg);
        if (!body || isMarker(ctx, body) || ctx.cfg.ignoreRe.some((re) => re.test(l.seg))) continue;
        const note = test(body);
        if (note) out.push({ ln: l.ln, text: l.text, note });
      }
    }
    return out;
  };
}

const MONTH_RE = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{1,2}\b/i;
const ISO_DATE_RE = /\b20[2-3]\d-\d{2}-\d{2}\b/;

/** Quoted text is example data being documented, not narration, so it is not judged. */
const unquoted = (body) => body.replace(/"[^"]*"/g, '""');
const INCIDENT_RE = new RegExp(
  '\\b(we (discovered|found|noticed|hit|saw|measured|confirmed)|was (discovered|observed|reported)'
    + '|(measured|confirmed|verified|tested|reproduced) (live|in prod\\w*)|incident|post-?mortem'
    + '|root cause was|at the time|pre-migration|before the (migration|fix|bump))\\b',
  'i',
);

/** Incident-report voice: dates, discovery narration and "confirmed live" belong in an ADR or ticket. */
const incidentHistoryRule = proseRule((raw) => {
  const body = unquoted(raw);
  return MONTH_RE.test(body) || ISO_DATE_RE.test(body) || INCIDENT_RE.test(body) ? 'reads as incident history' : '';
});

const MODEL_ID_RE = /\b(gemini|gpt|claude|llama|mistral)-[a-z0-9.-]*\d[a-z0-9.-]*/i;
const SEMVER_RE = /\bv?(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\b/;
const VERIFIED_AGAINST_RE = /\b(verified|tested|confirmed) (against|on|with)\b/i;

/** Pinned model ids, library versions and "verified against" stamps go stale; a test should hold them instead. */
const pinnedVersionRule = proseRule((raw) => {
  const body = unquoted(raw);
  return MODEL_ID_RE.test(body) || SEMVER_RE.test(body) || VERIFIED_AGAINST_RE.test(body) ? 'pins a version or model' : '';
});

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const SHOUT_RE = /\b[A-Z]{2,}(?:\s+[A-Z]{2,}){2,}\b/;

/** Emphasis by punctuation, emoji or all-caps phrases; a calm sentence carries the reason better. */
const shoutingRule = proseRule((body) =>
  /!{2,}/.test(body) || EMOJI_RE.test(body) || SHOUT_RE.test(body) ? 'uses shouting or emoji' : '');

/** A TODO needs the change, the reason and the removal condition; fewer than four words cannot hold them. */
const vagueTodoRule = proseRule((body) => {
  const m = body.match(/\b(?:TODO|FIXME|HACK|XXX)\b\s*(?:\([^)]*\))?:?\s*(.*)$/);
  return m && m[1].trim().split(/\s+/).filter(Boolean).length < 4 ? 'TODO names no change or condition' : '';
});

/**
 * Each headline is written as an instruction because exit 2 feeds this text
 * straight back to Claude as the fix to carry out, not as a diagnostic to
 * read.
 */
const RULES = [
  {
    id: 'width',
    check: widthRule,
    headline: (cfg) => `rewrap so no ${cfg.measure === 'comment' ? 'comment text' : 'line'}`
      + ` exceeds ${cfg.max} columns; keep the meaning and do not change code.`,
    detail: [
      'JSDoc/TSDoc: continue on new " * " lines; indent wrapped @tag descriptions 2 extra spaces.',
      '// comments: split into consecutive // lines at the same indentation.',
      'Trailing comments: move them onto their own line(s) above the code they describe.',
    ],
  },
  { id: 'empty', check: emptyRule, headline: () => 'delete these empty comments.' },
  {
    id: 'commented-code',
    check: commentedCodeRule,
    headline: () => 'delete this commented-out code, or restore it as code that runs.',
  },
  {
    id: 'tsdoc-params',
    check: tsdocParamsRule,
    headline: () => 'rename these @param tags to match the signature, or drop the stale ones.',
  },
  {
    id: 'todo-owner',
    check: todoOwnerRule,
    headline: () => 'add an owner as TODO(name) or a ticket id such as ABC-123.',
  },
  {
    id: 'restates-code',
    check: restatesCodeRule,
    headline: () => 'replace with why the line exists, or delete it and let the code speak.',
  },
  {
    id: 'body-prose',
    check: bodyProseRule,
    headline: () => 'move this explanation into one doc block above the function; leave only'
      + ' navigation markers in the body.',
  },
  {
    id: 'marker-orphan',
    check: markerOrphanRule,
    headline: () => 'add the doc block above the function that this marker points back to.',
  },
  {
    id: 'doc-bloat',
    check: docBloatRule,
    headline: (cfg) => `shorten this doc block; it runs over ${cfg.docMaxLines} lines and says more`
      + ' than the code below it. Keep every reason the code cannot state itself.',
    detail: [
      'Cut narration: symptoms already fixed, cross-references, and restating what a step does.',
      'Keep: why a choice was made, what breaks without it, and any ordering requirement.',
      'One or two lines per numbered step, so a @step marker is worth jumping back to.',
    ],
  },
  {
    id: 'incident-history',
    check: incidentHistoryRule,
    headline: () => 'rewrite as the durable decision only; drop dates, discovery narration and "confirmed live".',
    detail: ['Long history belongs in an ADR, the docs or the ticket, not above the code.'],
  },
  {
    id: 'pinned-version',
    check: pinnedVersionRule,
    headline: () => 'drop the pinned model/library version, or guard the assumption with a test instead.',
  },
  {
    id: 'shouting',
    check: shoutingRule,
    headline: () => 'rewrite in calm professional English: no "!!", emoji or ALL-CAPS phrases.',
  },
  {
    id: 'vague-todo',
    check: vagueTodoRule,
    headline: () => 'say what must change, why, and what condition lets the TODO be removed.',
  },
  {
    id: 'missing-doc',
    check: missingDocRule,
    headline: () => 'add a doc block above this exported function saying why it exists.',
  },
];

function runRules(ctx) {
  const findings = [];
  for (const rule of RULES) {
    const severity = severityOf(ctx.cfg, rule.id);
    if (severity === 'off') continue;
    for (const f of rule.check(ctx)) findings.push({ ...f, rule: rule.id, severity });
  }
  return findings;
}

module.exports = { RULES, runRules };
