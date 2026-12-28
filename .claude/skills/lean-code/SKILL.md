---
name: lean-code
description: >
  Write fewer, genuine comments and only the tests that can actually catch a regression, and ship the
  smallest diff that solves the problem. Use when writing or modifying any code in this repo, when a
  diff/PR feels padded with narration comments or duplicate test cases, when asked to "keep it lean",
  "don't over-comment", "don't over-test", "just make it work", or when reviewing a change for bloat.
  Overrides every blanket "JSDoc on every function" rule in .claude/ (guidelines, CLAUDE.md, skills).
allowed-tools: Read, Edit, Write, Glob, Grep, Bash, AskUserQuestion
---

# Lean Code

Three rules: **comment only what the code can't say**, **test only what can break**, **ship the smallest
correct diff**.

**Announce at start:** "Using lean-code."

---

## Precedence

This skill **overrides** any rule in `.claude/` that requires a JSDoc comment on every function, hook,
component, method, or POM method. Known locations, already reworded to point here:

- `CLAUDE.md` — Key frontend rule #1
- `guidelines/frontend.md` §12 and checklist #10
- `guidelines/backend.md` §12 and checklist #6
- `guidelines/playwright-testing.md` — POM rules
- `skills/execute-plan`, `skills/implement-design` — agent templates and compliance checklists
- `skills/code-review/references/checklist.md` — §8 and the POM section

If you find another one, this skill still wins.

Everything else in those guidelines still applies in full — type safety, org scoping, permission checks,
transactions, color tokens, `t()` for user-facing text, responsiveness, POST-for-mutations. **Lean means
fewer words, never fewer safeguards.**

---

## Rule 1 — Comments

A comment earns its place only if deleting it would lose information. Default to none.

### Who a comment is for

Comments are for the **next developer who opens the file** — someone who never saw this conversation, the
ticket, or the PR. They are not for the person reviewing this change. Reasoning about _why you made this
change_ goes in the PR description or the chat, never in the code.

### Delete on sight

```typescript
// BAD — restates the signature
/** Gets the student by id. */
async getStudentById(id: string): Promise<Student> {}

// BAD — narrates the code
// Loop through goals and push active ones
goals.forEach((g) => { if (g.active) active.push(g); });

// BAD — section banner
// ============ HELPERS ============

// BAD — changelog / attribution / history (git already knows)
// Added by Manish 2026-04-02 for ticket 5120
// Updated: now also handles archived students
// Previously this read from the event field list; it now reads from the goal.

// BAD — explains the change to the reviewer
// This fixes the bug where archived students showed up. We now filter first.

// BAD — argues against an alternative nobody proposed
// We don't use $lookup here because it would be slower and also harder to read, and
// a separate query keeps the pipeline simple, which matters because ...

// BAD — ASCII diagram / numbered steps restating visible control flow
//   request ──► validate ──► if archived ──► reject
//                                  └──────► save

// BAD — incident narrative, Sentry IDs, perf numbers
// Sentry SERVER-4F2 fired 1.2k times on 2026-09-12; p95 dropped from 900ms to 120ms after this.

// BAD — commented-out code
// const oldTotal = trials.length;

// BAD — dangling TODO with no owner or ticket
// TODO: fix this later
```

### Keep

```typescript
// GOOD — why, not what
// Deep copy: the API response object is reused by SWR's cache, mutating it corrupts other subscribers.
const next = goals.map((g) => ({ ...g }));

// GOOD — non-obvious invariant
// `update()` uses findOneAndReplace — pass the FULL document, partials drop fields.

// GOOD — external constraint with a reference (a link, not the story)
// Mongo 9 reports collation on existing indexes; comparator ignores it. See PR #6402.

// GOOD — a real unit that isn't in the type
/** Timeout in ms. 8s, matching the ALB idle timeout — longer and the client sees a 504 first. */
const REQUEST_TIMEOUT = 8000;

// GOOD — actionable TODO
// TODO(#6327): replace with the design-system token once the palette lands.
```

A "why not X" comment is only worth keeping when a teammate would plausibly change the code to X and break
it.

### JSDoc test

Write JSDoc only when at least one is true:

1. The function has a **side effect or precondition** the signature doesn't reveal
   (mutates an argument, requires a transaction session, must run inside a lock, is not idempotent).
2. Its **name would otherwise mislead** — e.g. `update()` that replaces, `get()` that creates on miss.
3. It's a **shared/exported utility** consumed across workspaces where callers can't see the body.
4. There's a **non-obvious contract**: null-vs-empty semantics, ordering guarantees, or a throw a caller
   wouldn't expect. A standard `NotFoundException` / `ForbiddenException` doesn't count.

If none apply, a good name is the documentation. Rename instead of explaining. Small private helpers
never get JSDoc.

### When editing existing code

- Don't mass-delete existing comments — out of scope, noisy diff.
- Do delete a comment in a block you're already rewriting if it's now wrong or redundant.
- **Never leave a stale comment** describing behaviour you just changed. That's a bug.

---

## Rule 2 — Tests

Write the test that would have caught the bug. Don't write the rest.

### Worth a test

| Case                                                                                                   | Why                                        |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------------ |
| Every **branch with real logic** — the condition that decides money, permissions, dates, or data shape | Where regressions live                     |
| **Bug regression** — one test reproducing the reported failure                                         | Highest value per line                     |
| **Boundaries** — empty list, zero, first/last day of period, timezone rollover, concurrent write       | Where off-by-ones hide                     |
| **Permission / org-scoping** on a new endpoint                                                         | Security; cheap to test, expensive to miss |
| **Contract shape** the client depends on (a new DTO field, a renamed key)                              | Cross-workspace breakage                   |

### Not worth a test

- Getters, setters, pass-through wrappers, plain re-exports.
- Framework behaviour — that NestJS routes, that Mongoose saves, that class-validator rejects a bad type.
- Tests whose assertions only prove the mock was configured (`expect(mock).toHaveBeenCalled()` and nothing else).
- The same logic re-tested through N permutations — one representative case plus the boundary is enough.
- Snapshots of markup that change on every design tweak.
- A separate test per field when one case can assert the whole object.

### Shape

- One `describe` per unit, flat. No nested `describe` scaffolding for two tests.
- Test names state the behaviour: `rejects a trial for an archived student`, not `test update 2`.
- Prefer one integration test over five mock-heavy unit tests when the wiring is the risky part.
- Reuse existing `testUtils` / fixtures / POMs — see `guidelines/backend.md` §14 and
  `guidelines/playwright-testing.md`. Don't build new test infrastructure for one spec.

### Default when the ask doesn't mention tests

Add tests for new **business logic, endpoints, and bug fixes**. Skip them for styling, copy, config,
type-only changes, and refactors that keep behaviour identical — say in one line that you skipped and why.

### Running tests

**Run only the tests you touched.** Both suites are fast: `node --test src/<file>.test.ts` for TypeScript and
`cargo test <module>` (from `src-tauri/`) for Rust. When the user hands you a failing test to fix, run
**only that test**, then the touched file's suite once before reporting.

**Telling the user is your responsibility.** Whenever you change code that a spec covers, or add or change a
spec, end your hand-back by asking the user to run it. Name the exact command and spec paths (e.g.
`cd server && npx jest src/tests/specs/utils/mongoose-index-equal-patch.spec.ts`) and say why they need to run it. Never hand back
changed code without doing this.

---

## Rule 3 — Speed

### Smallest correct diff

- Change what was asked. No drive-by renames, reformatting, or "while I'm here" refactors.
- No abstraction until the third caller. Two copies beat one wrong interface.
- No config flags, options objects, or extensibility hooks nobody requested.
- No defensive try/catch that swallows an error into a log line — let it throw to the existing handler.
- Reuse first: check `src/format.ts` (pure helpers), `src/ui.ts`, `src/api.ts` and the existing
  `src-tauri/src/*.rs` commands before writing anything new.

### Move fast on the tooling

1. **`code-graph query` before Read** — structure at ~11x fewer tokens. Read only for function bodies.
2. **Read the domain doc** in `.claude/docs/` before exploring; it's there to prevent traversal.
3. **Batch independent tool calls** in one message — parallel greps, parallel agent dispatch.
4. **Don't re-read a file you just edited** to confirm the edit landed.
5. **Verify narrowly**: `npx tsc --noEmit` in the touched workspace (`npm run build` for `shared/`). Tests only
   as described in Rule 2 → Running tests.
6. **Ask only blocking questions.** If a reasonable default exists, take it and state the assumption in one line.

### Don't sacrifice

Speed never justifies skipping: `permissionService.verify()` on mutations, org/user scoping, transactions on
multi-document writes, `t()` for user-facing text, color tokens over hex, PHI never in logs. In `medicaid/`
also: parameterized SQL only, every write in `withTransaction()` with its audit row, Idempotency-Key on POST
routes. These are correctness, not polish.

---

## Self-check before handing back

1. Would deleting each comment lose information for a developer who never saw this conversation? → If not,
   delete it.
2. Comment density — count added comment lines against all added lines:
   ```bash
   git diff -U0 | grep -E '^\+[^+]' | grep -cE '^\+\s*(//|/\*|\*)'   # added comment lines
   git diff -U0 | grep -cE '^\+[^+]'                                 # all added lines
   ```
   Over ~10% in production code means you're narrating — trim.
3. Does any comment describe behaviour I changed? → Fix it or delete it.
4. Can every test fail for a real reason? → If not, delete it.
5. Is anything in the diff outside what was asked? → Revert it.
6. Did I keep every safeguard from the workspace guidelines? → Required.
7. Did I change code a spec covers, or change a spec? → Ask the user to run it, with the exact command.
