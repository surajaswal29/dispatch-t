# Command blocks in the terminal

## Why

In a pane, a command's output runs straight into the next prompt, so it is hard to see where one
command ends and the next begins, and long output (`node --help`) floods the pane. Make each
command read as one unit, like Warp's blocks, and give long output a "read more" path.

## Goals

- Output stands out from what was typed: a coloured bar beside each finished command's output,
  green on exit 0 and red otherwise, and a thin separator above each command.
- The command row shows how long it ran and its result, for example `0.2s ✓` on the right.
- Long output (over 40 lines, our call) gets `312 lines · Copy · Open` on the command row. Open
  shows the whole output in the editor panel, read-only, with Monaco's search.

## Non-goals

- Hiding or folding lines inside the terminal. xterm.js cannot hide buffer lines; real folding
  is approach B (below), left for later.
- A Warp-style input editor. Parked until blocks are in.
- Blocks while a command still runs. A block draws when the command finishes, so dev servers
  and a live Claude session get no bar until they exit.

## Anti-goals

- Anything that changes what the terminal does: vim, Claude Code, dev servers and copy/paste
  must behave exactly as today.
- Slowing the prompt. No extra processes per prompt.

## Approaches

- **A. Decorations inside the terminal (chosen).** The shell marks where output starts and
  ends; the pane draws xterm decorations on those lines. Small, works everywhere, no folding.
- **B. A separate Blocks view** (like the ⌘E conversation view) with real Show more / Show less.
  True folding, but a bigger build, only for plain commands, and a second view to switch to.
- Dropped: rewriting or clearing the terminal to fold output, because it loses scrollback and
  breaks full-screen programs.

The user picked A.

## Design

1. **Shell** (`shell/zsh/.zshrc`): precmd prints `OSC 633;D;<exit code>` (VS Code's "command
   finished" mark) before the existing OSC 7. preexec keeps `OSC 633;C`. It works under any
   prompt theme, because it uses hooks, not `PROMPT`.
2. **Pane** (`src/pane.ts` plus a new `src/blocks.ts`): on `633;C`, register a marker at the
   cursor (output start) and note the time. On `633;D;n`, register an end marker and draw the
   block:
   - a separator and the right-side `0.2s ✓` / `✗ 1` on the command row (the line above the
     output start),
   - the green or red bar beside the output lines, drawn in the left padding gutter,
   - for output over 40 lines, the `N lines · Copy · Open` buttons on the command row.
   A command with no output gets only the separator and the status.
3. **Output text** for Copy and Open is read from the buffer between the two markers, joining
   wrapped lines.
4. **Reader** (`src/editor.ts`): a new `openText(title, text)` shows a read-only plaintext model
   in the existing editor panel.
5. **Cleanup**: when scrollback trims or ⌘K clears the lines, the markers are disposed and
   their decorations go with them.

## Left to the builder

- Exact styling of the bar, separator and chips, within the Tokyo Night theme tokens.
- Whether one tall decoration still renders once its first line scrolls off the top. If not,
  draw the bar in chunks so it stays visible.
- The command row for multi-line commands: "the line above the output start" is fine for one
  line. A wrapped or multi-line command may show the status one row low; that is acceptable.
