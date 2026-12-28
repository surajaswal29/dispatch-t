# Command Blocks Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Each finished shell command reads as one block: status and time on its row, a green/red bar beside its output, and Copy / Open for long output.

**Architecture:** zsh marks output start (`OSC 633;C`, exists) and command end (`OSC 633;D;<exit>`, new). `TermPane` forwards both to a new `CommandBlocks` class that registers xterm markers and draws decorations. Open hands the output text to a new read-only `EditorPanel.openText`.

**Tech Stack:** TypeScript, xterm.js 6 (markers + decorations), Monaco, zsh, `node --test`.

**Spec:** `docs/superpowers/specs/2026-12-27-command-blocks-design.md`

## Global Constraints

- Long output means more than 40 lines (`LONG_OUTPUT_LINES = 40`).
- Blocks draw only when a command finishes (on `633;D`), never while it runs.
- No extra process per prompt; the shell change is one `printf` in the existing precmd hook.
- Terminal behaviour must not change: decorations are visual only, except the Copy / Open buttons.
- Colours come from the theme: `--green` exit 0, `--red` otherwise, `--text-dim` for status text.
- No commits unless the user asks (user rule overrides the skill's commit steps).
- Tests run with `node --test src/*.test.ts`; typecheck with `npx tsc --noEmit`.

## Review Focus

- `633;D` arrives with no prior `633;C` (first prompt of a new shell, or Ctrl+C at an empty prompt): draw nothing.
- Output scrolled out of scrollback or cleared with ⌘K before the command ends: disposed markers, draw nothing, no throw.
- Wrapped long lines: Copy / Open text joins wrapped rows back into one line.
- A command run inside the alternate screen (vim, less) ends: the block uses the normal buffer's markers only.
- A bad exit code payload (`633;D;abc` or `633;D`): treat as unknown, no status number, bar dim.

---

### Task 1: Shell end mark and pure block helpers

**Files:**
- Modify: `shell/zsh/.zshrc` (the `_dispatch_report_cwd` precmd area)
- Create: `src/blocks.ts`
- Test: `src/blocks.test.ts`

**Interfaces:**
- Produces (all exported from `src/blocks.ts`):
  - `LONG_OUTPUT_LINES = 40`
  - `parseCommandMark(data: string): { kind: 'start' } | { kind: 'end'; exitCode: number | null } | null`
  - `formatDuration(ms: number): string`
  - `blockStatus(exitCode: number | null, ms: number): string`
  - `interface BufferLines { getLine(y: number): { isWrapped: boolean; translateToString(trimRight?: boolean): string } | undefined }`
  - `outputText(buffer: BufferLines, start: number, end: number): string`

- [ ] **Step 1: Write the failing tests** in `src/blocks.test.ts`

```ts
test('reads command start and end marks', () => {
  assert.deepEqual(parseCommandMark('C'), { kind: 'start' });
  assert.deepEqual(parseCommandMark('D;0'), { kind: 'end', exitCode: 0 });
  assert.deepEqual(parseCommandMark('D;130'), { kind: 'end', exitCode: 130 });
  assert.deepEqual(parseCommandMark('D;abc'), { kind: 'end', exitCode: null });
  assert.deepEqual(parseCommandMark('D'), { kind: 'end', exitCode: null });
  assert.equal(parseCommandMark('A'), null);
});

test('formats how long a command ran', () => {
  assert.equal(formatDuration(180), '0.2s');
  assert.equal(formatDuration(9_940), '9.9s');
  assert.equal(formatDuration(12_400), '12s');
  assert.equal(formatDuration(125_000), '2m 5s');
});

test('shows time and result', () => {
  assert.equal(blockStatus(0, 180), '0.2s ✓');
  assert.equal(blockStatus(1, 1_400), '1.4s ✗ 1');
  assert.equal(blockStatus(null, 1_400), '1.4s');
});

test('joins wrapped rows and drops trailing blank rows', () => {
  const rows = [
    { isWrapped: false, text: 'first part ' },
    { isWrapped: true, text: 'continued' },
    { isWrapped: false, text: 'second' },
    { isWrapped: false, text: '' },
  ];
  const buffer = { getLine: (y: number) => rows[y] && { isWrapped: rows[y].isWrapped, translateToString: () => rows[y].text } };
  assert.equal(outputText(buffer, 0, 4), 'first part continued\nsecond');
});
```

- [ ] **Step 2: Run and see them fail**

Run: `node --test src/blocks.test.ts` — Expected: FAIL, module `./blocks.ts` not found.

- [ ] **Step 3: Implement the helpers in `src/blocks.ts`**

`formatDuration`: under 10 s one decimal (`0.2s`), under 60 s whole seconds (`12s`), else `Xm Ys`. `outputText` reads rows `start` to `end - 1`, appends a wrapped row to the previous row, trims each row right, then drops trailing empty rows.

- [ ] **Step 4: Add the end mark to the shell** in `shell/zsh/.zshrc`

Inside `_dispatch_report_cwd`, before the OSC 7 `printf`, capture `$?` as the function's first line (`local exit=$?`) and print `\e]633;D;%s\a` with it. Update the comment above it to say it also marks the command end.

- [ ] **Step 5: Run tests and the shell check**

Run: `node --test src/*.test.ts` — Expected: all pass.
Run: `zsh -f -c 'source shell/zsh/.zshrc 2>/dev/null; false; _dispatch_report_cwd' | cat -v` — Expected: output starts with `^[]633;D;1^G`.

---

### Task 2: Draw blocks in the terminal

**Files:**
- Modify: `src/blocks.ts` (add the class)
- Modify: `src/pane.ts:20-25` (PaneEvents), `src/pane.ts:89-92` (OSC 633 handler), constructor
- Modify: `src/workspace.ts:22` (`Pick` list) and `addPane` (pass the event through)
- Modify: `src/styles.css` (block styles, near `.pane-term .xterm`)

**Interfaces:**
- Consumes: Task 1's `parseCommandMark`, `blockStatus`, `outputText`, `LONG_OUTPUT_LINES`.
- Produces:
  - `class CommandBlocks { constructor(term: Terminal, onOutput: (text: string, action: 'copy' | 'open') => void); start(): void; end(exitCode: number | null): void }`
  - `PaneEvents.onOutput(text: string, action: 'copy' | 'open'): void`, also in `WorkspaceEvents` through the `Pick`.

- [ ] **Step 1: Implement `CommandBlocks`**

`start()`: if `term.buffer.active.type !== 'normal'`, ignore it; otherwise register a marker at the cursor (output start) and note `performance.now()`. `end()`: if there is no pending start, or the start marker is disposed, clear the state and return. Otherwise register the end marker and work out `lines = end.line - start.line`. Then register:
- the command row at `start.line - 1` (a marker with offset `-1` taken in `start()`): a full-width decoration whose element gets class `block-head`, a top border as the separator, and a right-side `span.block-status` with `blockStatus(...)`. When `lines > LONG_OUTPUT_LINES`, it also gets `N lines`, a `Copy` button and an `Open` button that call `onOutput(outputText(term.buffer.active, start.line, end.line), action)`.
- the output bar: a decoration at the start marker with `height: lines` (skip it when `lines === 0`). Its element gets class `block-bar ok` or `block-bar fail`, or `block-bar` when the exit code is null.
Set the element classes in `onRender`. Keep pointer events off everywhere except the buttons.

- [ ] **Step 2: Wire it into `TermPane`**

Create `this.blocks = new CommandBlocks(this.term, (text, action) => this.events.onOutput(text, action))` after `term.open`. In the 633 handler, keep `atPrompt = false` on start and call `blocks.start()` / `blocks.end(exitCode)` from `parseCommandMark`.

- [ ] **Step 3: Pass `onOutput` through `Workspace`**

Add `'onOutput'` to the `Pick` in `WorkspaceEvents` and pass `onOutput: this.events.onOutput` in `addPane`. In `src/main.ts`, add a temporary `onOutput: () => {}` so the typecheck passes; Task 3 replaces it.

- [ ] **Step 4: Style the blocks** in `src/styles.css`

`.block-bar` is a 2px line in the left padding gutter (negative `left`, so it sits outside the text). It uses `--green` when `.ok`, `--red` when `.fail`, and `--text-dim` otherwise. `.block-head` has a 1px top border in `--bg-hover`, and `.block-status` sits on the right in `--text-dim` at 11px. The buttons follow the existing small-button look.

- [ ] **Step 5: Typecheck and browser check**

Run: `npx tsc --noEmit` — Expected: no errors.
On the dev page (:1420), load xterm and `src/blocks.ts` with dynamic `import`, write into a test terminal: a short command (`C`, two lines, `D;0`), a failing one (`D;1`), a 60-line one, a `D` with no `C`, and a `C` followed by `term.clear()` and then `D;0`. Expected: green and red bars, status text, the long block shows `60 lines · Copy · Open`, and the last two draw nothing and throw nothing. Scroll so the 60-line block's first line is off the top. If the bar disappears, split it into chunks (as the spec allows).

---

### Task 3: Copy and Open the output

**Files:**
- Modify: `src/editor.ts` (new public method next to `openFile`)
- Modify: `src/main.ts` (the `Workspace` events object)

**Interfaces:**
- Consumes: `PaneEvents.onOutput` from Task 2.
- Produces: `EditorPanel.openText(title: string, text: string): void`

- [ ] **Step 1: Implement `openText`**

Use `replaceDocument(title, text, null, true)`, so the title shows `read-only` and save is blocked. Then show it in the plain editor the same way `openFile` does, and reveal line 1.

- [ ] **Step 2: Handle `onOutput` in `main.ts`**

`copy` calls the existing `copy(text)`, which shows the Copied toast. `open` calls `editor.openText('Command output', text)`.

- [ ] **Step 3: Verify**

Run: `npx tsc --noEmit` and `node --test src/*.test.ts` — Expected: no errors, all pass.
Browser: click Open on the 60-line test block. Expected: the editor panel shows the 60 lines with the title `Command output · read-only`, and ⌘F searches them.
