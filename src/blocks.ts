import type { IDecoration, IMarker, Terminal } from '@xterm/xterm';

/** Output longer than this gets Copy, Open and Send on its command row. */
export const LONG_OUTPUT_LINES = 40;
/** xterm hides a decoration once its first row scrolls off the top, so the bar is drawn in short pieces. */
const BAR_CHUNK_ROWS = 3;

export type CommandMark = { kind: 'start' } | { kind: 'end'; exitCode: number | null };

/** OSC 633 payloads from shell/zsh/.zshrc: `C` when a command starts, `D;<exit code>` when it ends. */
export function parseCommandMark(data: string): CommandMark | null {
  if (data === 'C') return { kind: 'start' };
  if (data !== 'D' && !data.startsWith('D;')) return null;
  const code = data.slice(2);
  return { kind: 'end', exitCode: /^\d+$/.test(code) ? Number(code) : null };
}

export function formatDuration(ms: number): string {
  const seconds = ms / 1000;
  if (seconds < 10) return `${seconds.toFixed(1)}s`;
  if (seconds < 60) return `${Math.floor(seconds)}s`;
  return `${Math.floor(seconds / 60)}m ${Math.floor(seconds % 60)}s`;
}

/** Whole seconds, so the label ticks once a second instead of showing tenths. */
export function runningStatus(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  return seconds < 60 ? `running ${seconds}s` : `running ${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

export function blockStatus(exitCode: number | null, ms: number): string {
  const time = formatDuration(ms);
  if (exitCode === null) return time;
  return exitCode === 0 ? `${time} ✓` : `${time} ✗ ${exitCode}`;
}

/** The part of xterm's buffer `outputText` reads, so tests can pass plain rows. */
export interface BufferLines {
  getLine(y: number): { isWrapped: boolean; translateToString(trimRight?: boolean): string } | undefined;
}

/** Rows `start` to `end - 1` as text, with rows the terminal wrapped joined back into one line. */
export function outputText(buffer: BufferLines, start: number, end: number): string {
  const lines: string[] = [];
  for (let y = start; y < end; y++) {
    const row = buffer.getLine(y);
    if (!row) break;
    const text = row.translateToString(false);
    if (row.isWrapped && lines.length) lines[lines.length - 1] += text;
    else lines.push(text);
  }
  const trimmed = lines.map((line) => line.trimEnd());
  while (trimmed.length && !trimmed[trimmed.length - 1]) trimmed.pop();
  return trimmed.join('\n');
}

/** The command row ⌘↑ / ⌘↓ scrolls to from viewport top `top`; null when there is none that way. */
export function jumpTarget(commandRows: number[], top: number, direction: 1 | -1): number | null {
  const rows = direction === 1 ? commandRows.filter((row) => row > top) : commandRows.filter((row) => row < top);
  if (!rows.length) return null;
  return direction === 1 ? Math.min(...rows) : Math.max(...rows);
}

export type OutputAction = 'copy' | 'open' | 'send';

/**
 * Draws each finished command as a block: a separator above the next prompt, the time and result
 * on the command row, and a green or red bar beside the output. Decorations only; the terminal's
 * text and input are untouched, apart from the Copy, Open and Send buttons on long output.
 */
export class CommandBlocks {
  private pending: { head: IMarker; output: IMarker; startedAt: number; running?: IDecoration } | null = null;
  /** Command rows for ⌘↑ / ⌘↓; xterm disposes a marker once its row leaves the scrollback. */
  private commands: IMarker[] = [];
  // Plain fields, not parameter properties: node --test strips types and cannot run those.
  private readonly term: Terminal;
  private readonly onOutput: (text: string, action: OutputAction) => void;

  constructor(term: Terminal, onOutput: (text: string, action: OutputAction) => void) {
    this.term = term;
    this.onOutput = onOutput;
  }

  /**
   * Runs on OSC 633;C, after Enter, so the cursor sits on the first output row and the command just
   * above it. The command row shows a running timer until `end`, so a command that never exits (a
   * REPL, a dev server) looks busy rather than broken.
   */
  start(): void {
    this.dropPending();
    if (this.term.buffer.active.type !== 'normal') return;
    const output = this.term.registerMarker(0);
    const head = this.term.registerMarker(-1);
    if (!output || !head) return;
    const startedAt = performance.now();
    this.commands.push(head);
    this.pending = { head, output, startedAt, running: this.drawRunning(head, startedAt) };
  }

  /**
   * Runs on OSC 633;D, before the next prompt is drawn, so the cursor marks where the output ends.
   * Draws nothing when no command started (first prompt, Ctrl+C at the prompt), when the rows were
   * cleared or trimmed, or when a full-screen program still holds the screen.
   */
  end(exitCode: number | null): void {
    const pending = this.pending;
    this.pending = null;
    if (!pending) return;
    const { head, output, startedAt } = pending;
    pending.running?.dispose();
    const end = this.term.buffer.active.type === 'normal' ? this.term.registerMarker(0) : undefined;
    if (!end || head.isDisposed || output.isDisposed || end.line < output.line) {
      head.dispose();
      output.dispose();
      end?.dispose();
      return;
    }
    const lines = end.line - output.line;
    this.drawHead(head, blockStatus(exitCode, performance.now() - startedAt), lines, output, end);
    this.drawBar(output, lines, exitCode);
    this.drawSeparator(end);
  }

  /** Scrolls the previous or next command row to the top; past the last command, back to the prompt. */
  jump(direction: 1 | -1): void {
    this.commands = this.commands.filter((marker) => !marker.isDisposed);
    const buffer = this.term.buffer.active;
    const row = jumpTarget(
      this.commands.map((marker) => marker.line),
      buffer.viewportY,
      direction,
    );
    if (row !== null) this.term.scrollToLine(row);
    else if (direction === 1) this.term.scrollToBottom();
  }

  private dropPending(): void {
    this.pending?.running?.dispose();
    this.pending?.head.dispose();
    this.pending?.output.dispose();
    this.pending = null;
  }

  /** The timer stops when the label is disposed: on command end, or when its row is cleared or trimmed. */
  private drawRunning(head: IMarker, startedAt: number): IDecoration | undefined {
    const decoration = this.term.registerDecoration({ marker: head, anchor: 'right', width: 20 });
    if (!decoration) return undefined;
    const tick = () => {
      const label = decoration.element?.querySelector('.block-running');
      if (label) label.textContent = runningStatus(performance.now() - startedAt);
    };
    decoration.onRender((element) => {
      if (!element.childElementCount) {
        element.classList.add('block-head');
        element.innerHTML = '<div><span class="block-running"></span></div>';
      }
      tick();
    });
    const timer = setInterval(tick, 1000);
    decoration.onDispose(() => clearInterval(timer));
    return decoration;
  }

  private drawHead(head: IMarker, status: string, lines: number, output: IMarker, end: IMarker): void {
    const long = lines > LONG_OUTPUT_LINES;
    const width = status.length + (long ? `${lines} lines  Copy  Open  Send  `.length : 0) + 2;
    const decoration = this.term.registerDecoration({
      marker: head,
      anchor: 'right',
      width: Math.min(width, this.term.cols),
    });
    decoration?.onRender((element) => {
      if (element.childElementCount) return;
      element.classList.add('block-head');
      const row = document.createElement('div');
      if (long) {
        const count = document.createElement('span');
        count.textContent = `${lines} lines`;
        row.append(
          count,
          this.button('Copy', 'copy', output, end),
          this.button('Open', 'open', output, end),
          this.button('Send', 'send', output, end),
        );
      }
      const result = document.createElement('span');
      result.textContent = status;
      row.append(result);
      element.append(row);
    });
  }

  private button(label: string, action: OutputAction, output: IMarker, end: IMarker): HTMLButtonElement {
    const button = document.createElement('button');
    button.textContent = label;
    button.onclick = () => this.onOutput(outputText(this.term.buffer.active, output.line, end.line), action);
    return button;
  }

  private drawBar(output: IMarker, lines: number, exitCode: number | null): void {
    const tone = exitCode === null ? '' : exitCode === 0 ? 'ok' : 'fail';
    for (let offset = 0; offset < lines; offset += BAR_CHUNK_ROWS) {
      const marker = offset === 0 ? output : this.term.registerMarker(output.line + offset - this.cursorLine());
      if (!marker) continue;
      const decoration = this.term.registerDecoration({ marker, height: Math.min(BAR_CHUNK_ROWS, lines - offset) });
      decoration?.onRender((element) => element.classList.add('block-bar', ...(tone ? [tone] : [])));
    }
  }

  private drawSeparator(end: IMarker): void {
    const decoration = this.term.registerDecoration({ marker: end, width: this.term.cols });
    decoration?.onRender((element) => element.classList.add('block-separator'));
  }

  /** `registerMarker` takes an offset from the cursor row, so absolute rows go through this. */
  private cursorLine(): number {
    const buffer = this.term.buffer.active;
    return buffer.baseY + buffer.cursorY;
  }
}
