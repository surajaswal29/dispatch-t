'use strict';

const { lineOf } = require('./text.cjs');

const CODE_START = /^(const|let|var|function|class|import|export|return|if|else|for|while|switch|case|try|catch|throw|await|async|new|delete)\b/;

/**
 * Decides whether a comment body is really commented-out code.
 *
 * Every test here demands punctuation or a keyword that prose does not
 * normally carry, because the cost of a wrong answer is asymmetric: a false
 * positive blocks an edit and sends Claude to delete a real comment. A
 * keyword alone is not enough for the same reason - see `opensAnExpression`.
 *
 * Backtick spans are removed before judging. A backtick is an explicit mark
 * that the text quotes code rather than being code, so documentation naming
 * a construct - `(a) => a` - reads as the prose it is. Stripping cannot hide
 * real code: a commented-out line holding a template literal still ends in
 * the semicolon that gives it away.
 */
function looksLikeCode(body) {
  if (!body || /^@\w/.test(body)) return false;
  const bare = body.replace(/`[^`]*`/g, '').trim();
  if (!bare || /^[-=*#~_\s]+$/.test(bare)) return false;
  if (/[{}]$/.test(bare)) return true;
  if (/;$/.test(bare) && !readsAsProse(bare)) return true;
  if (CODE_START.test(bare) && /[()={}[\].]/.test(bare) && opensAnExpression(bare)) return true;
  if (/^[\w.$]+\([^)]*\)\s*;?$/.test(bare)) return true;
  if (/=>/.test(bare)) return true;
  return false;
}

const PROSE_WORD = /\b(the|and|or|but|so|to|of|in|on|for|with|that|which|when|because|still|only|not|each|both|its|us|we)\b/i;

const CODE_SHAPE = /[\w$]\(|[\w$]\s*=[^=>]|=>|[\w$]\.[\w$]/;

/**
 * Decides whether a line ending in `;` is an English sentence wrapped at a
 * semicolon rather than a statement.
 *
 * A trailing `;` alone used to mean code, which misread every comment whose
 * author broke a sentence at a semicolon - "...cache them for this render's
 * counter;" - as a statement to delete. Three conditions have to agree before
 * the line is spared, because a wrong "prose" answer silently stops reporting
 * real commented-out code.
 *
 * The length floor keeps `this.foo = bar;` out: statements are short, and five
 * words is longer than any of them. CODE_SHAPE then vetoes anything carrying a
 * call, an assignment, an arrow or a dotted path, which is what keeps
 * `await this.repo.save(entity, { transaction: t });` detected despite its
 * length. Only then does a function word decide it, and the words listed are
 * the ones that do not double as identifiers - `is`, `it` and `new` are absent
 * on purpose, since `isNew` and `new Foo()` would match them.
 */
function readsAsProse(bare) {
  if (bare.split(/\s+/).filter(Boolean).length < 5) return false;
  if (CODE_SHAPE.test(bare)) return false;
  return PROSE_WORD.test(bare);
}

/**
 * Decides whether the text after an opening keyword carries on as an
 * expression rather than as English.
 *
 * `delete obj.prop` continues into a path, so it is a statement. `delete this
 * later (see the ticket)` continues into a second plain word, so it is a
 * sentence that happens to start with a keyword. Only a dotted path, a call,
 * a subscript, an assignment or the end of the line counts as continuing.
 */
function opensAnExpression(bare) {
  const rest = bare
    .replace(CODE_START, '')
    .replace(/^\s*(?:new|await|typeof|void)\b\s*/, '')
    .trim();
  return /^[\w.$]*\s*(?:[([=.]|$)/.test(rest);
}

function matchParen(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')' && --depth === 0) return i;
  }
  return -1;
}

/**
 * Reads the parameter names off the first signature at or below `from`.
 *
 * Returns null - meaning "do not judge this doc block" - whenever the shape
 * is anything the regexes cannot read confidently: no signature nearby, a
 * signature split across lines, or a destructured parameter, which has no
 * one name to match a tag against.
 *
 * Only a parameter that *opens* with a bracket is destructuring, so the
 * brackets inside `items: string[]` or a callback type stay readable. A
 * comma inside such a type splits into an extra entry, which is harmless:
 * a tag is judged by whether the signature has its name, so a spurious
 * extra name can never invent a finding.
 */
function signatureParams(lines, from) {
  for (let ln = from; ln < Math.min(lines.length, from + 3); ln++) {
    const text = lines[ln];
    if (!text || !text.trim()) continue;
    const open = text.indexOf('(');
    if (open === -1) return null;
    const close = matchParen(text, open);
    if (close === -1) return null;
    const inner = text.slice(open + 1, close);
    if (!inner.trim()) return [];
    const parts = inner.split(',');
    if (parts.some((p) => /^[{[]/.test(p.trim()))) return null;
    return parts
      .map((p) => {
        const m = p.trim().match(/^(?:\.\.\.)?([A-Za-z_$][\w$]*)/);
        return m && m[1];
      })
      .filter(Boolean);
  }
  return null;
}

/**
 * Line span of the body a doc block introduces, or null when there is none to measure.
 *
 * The body brace is the first one after the comment that closes on a LATER line and is not part of
 * the signature's parentheses. Both tests are needed, and each covers a case the other misses.
 * Without the line test, `useSeisSessionEdit`'s one-line `{ rows, onSaved }` reads as the whole
 * body — a 31-line doc over "1 line of code". Without the paren test, a parameter list destructured
 * across several lines reads as the body instead, so `useEventGridSync`'s doc was weighed against
 * its own 10-line argument list rather than the 600 lines it introduces.
 *
 * Inside parentheses a brace still opens the body when `=>` or `)` precedes it, because that is how
 * a function passed to `observer(...)`, `memo(...)` or `useCallback(...)` begins. Any other brace
 * there — a destructured parameter, a default value — is skipped together with everything inside it.
 * A brace after `<` or `:` opens a type literal, as in `Promise<{`, and is skipped the same way.
 *
 * Gives up rather than guesses: more than `gap` lines between the comment and the brace means the
 * two are not related, and an unbalanced file yields null. A missed span costs one unreported
 * finding; a wrong one reports a doc block as bloated against code that is not its own.
 */
function bodySpan(ctx, from, docEndLine, gap = 6) {
  const matchOf = (open) => {
    let depth = 0;
    for (const b of ctx.braces) {
      if (b.off < open.off) continue;
      depth += b.open ? 1 : -1;
      if (depth === 0) return b.off;
    }
    return null;
  };
  const parenDepth = (to) => {
    let d = 0;
    for (let i = from; i < to; i++) {
      if (ctx.src[i] === '(') d++;
      else if (ctx.src[i] === ')') d--;
    }
    return d;
  };
  const before = (off) => {
    let i = off - 1;
    while (i >= from && /\s/.test(ctx.src[i])) i--;
    return ctx.src.slice(Math.max(i - 1, 0), i + 1);
  };
  const opensFunctionBody = (off) => before(off).endsWith(')') || before(off) === '=>';
  const opensTypeLiteral = (off) => /[<:]$/.test(before(off));
  let skipTo = -1;
  for (const b of ctx.braces) {
    if (!b.open || b.off < from || b.off < skipTo) continue;
    const close = matchOf(b);
    if (close === null) return null;
    if ((parenDepth(b.off) > 0 && !opensFunctionBody(b.off)) || opensTypeLiteral(b.off)) {
      skipTo = close;
      continue;
    }
    const openLn = lineOf(ctx.starts, b.off);
    if (lineOf(ctx.starts, close) <= openLn) continue;
    if (openLn - docEndLine > gap) return null;
    return { declLn: openLn, lines: lineOf(ctx.starts, close) - openLn + 1 };
  }
  return null;
}

/**
 * Rebuilds the stack of open blocks at `offset` and labels each one.
 *
 * A head ending in `)`, optionally followed by a return type, is a function
 * unless a control keyword opens it. The return type is what makes a
 * TypeScript method body visible: `async sync(dto: Dto): Promise<void> {`
 * ends in `>`, so matching only `)` would read an entire NestJS service as
 * having no function bodies at all. Balanced `{...}` groups on the line are
 * collapsed first, so an inline object type like `Promise<{ a: A; b: B }>`
 * does not hide the signature. When that type wraps, the body brace sits on a
 * line that starts with `}>`, which counts as a function too.
 *
 * A leading `}` is stripped before the control test, so the `catch` in
 * `} catch (err) {` is still seen as a control keyword rather than as a
 * signature ending in `)`.
 */
function blockStack(ctx, offset) {
  const stack = [];
  for (const b of ctx.braces) {
    if (b.off >= offset) break;
    if (b.open) {
      const ln = lineOf(ctx.starts, b.off);
      let head = ctx.src.slice(ctx.starts[ln], b.off).trim();
      while (/\{[^{}]*\}/.test(head)) head = head.replace(/\{[^{}]*\}/g, 'T');
      const keyword = head.replace(/^\}\s*/, '');
      const control = /^(if|else|for|while|switch|do|try|catch|finally)\b/.test(keyword)
        || /\b(if|for|while|switch)\s*\([^)]*\)\s*$/.test(head);
      const fn = /\bfunction\b/.test(head) || /=>\s*$/.test(head)
        || /^\}\s*>/.test(head)
        || (/\)\s*(?::\s*[^{;]+)?$/.test(head) && !control);
      stack.push({ ln, fn });
    } else {
      stack.pop();
    }
  }
  return stack;
}

module.exports = {
  CODE_START,
  looksLikeCode,
  opensAnExpression,
  matchParen,
  signatureParams,
  bodySpan,
  blockStack,
};
