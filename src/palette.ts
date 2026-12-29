import { Fzf } from 'fzf';

import { escapeHtml } from './bar.ts';

export interface PaletteItem {
  label: string;
  detail?: string;
  /** `withMod` is true for ⌘Enter, so an item can offer a second action. */
  run(withMod: boolean): void;
}

interface Result {
  item: PaletteItem;
  positions: Set<number>;
}

const MAX_RESULTS = 50;

function highlight(text: string, positions: Set<number>): string {
  return [...text]
    .map((char, i) => (positions.has(i) ? `<mark>${escapeHtml(char)}</mark>` : escapeHtml(char)))
    .join('');
}

/** Fuzzy picker for quick-open and the command list: type to filter, arrows to move, Enter to run. */
export class Palette {
  private readonly input: HTMLInputElement;
  private readonly list: HTMLElement;
  private readonly hint: HTMLElement;
  private items: PaletteItem[] = [];
  private fzf: Fzf<PaletteItem[]> | null = null;
  private results: Result[] = [];
  private selected = 0;
  private ran = false;
  private answer: ((text: string) => void) | null = null;
  /** Items marked with Tab; Enter then hands them all to `runMany`. */
  private marked = new Set<PaletteItem>();
  private runMany: ((items: PaletteItem[]) => void) | null = null;

  constructor(
    private readonly dialog: HTMLDialogElement,
    onDismiss: () => void,
  ) {
    this.input = dialog.querySelector('input')!;
    this.list = dialog.querySelector('[role="listbox"]')!;
    this.hint = dialog.querySelector('.palette-hint')!;
    this.input.oninput = () => this.filter();
    this.input.onkeydown = (event) => this.handleKey(event);
    this.list.onclick = (event) => {
      const index = Number((event.target as HTMLElement).closest<HTMLElement>('[data-index]')?.dataset.index);
      if (!Number.isNaN(index)) this.run(index, event.metaKey);
    };
    dialog.addEventListener('close', () => {
      if (!this.ran) onDismiss();
    });
  }

  /** With `runMany`, Tab marks several items and Enter runs them together. */
  open(
    placeholder: string,
    hint: string,
    items: PaletteItem[],
    initialText = '',
    runMany: ((items: PaletteItem[]) => void) | null = null,
  ): void {
    this.items = items;
    this.marked = new Set();
    this.runMany = runMany;
    this.fzf = new Fzf(items, { selector: (item) => item.label, limit: MAX_RESULTS });
    this.ran = false;
    this.answer = null;
    this.input.value = initialText;
    this.input.placeholder = placeholder;
    this.hint.textContent = hint;
    if (!this.dialog.open) this.dialog.showModal();
    this.filter();
    this.input.focus();
  }

  /** Free-text mode: no list, Enter hands the typed text to `submit`. */
  ask(placeholder: string, hint: string, submit: (text: string) => void, initialText = ''): void {
    this.open(placeholder, hint, [], initialText);
    this.answer = submit;
  }

  private filter(): void {
    const query = this.input.value.trim();
    this.results = query
      ? this.fzf!.find(query).map((entry) => ({ item: entry.item, positions: entry.positions }))
      : this.items.slice(0, MAX_RESULTS).map((item) => ({ item, positions: new Set<number>() }));
    this.selected = 0;
    this.render();
  }

  private render(): void {
    this.list.innerHTML = this.results
      .map(
        ({ item, positions }, index) =>
          `<li role="option" id="palette-option-${index}" data-index="${index}" aria-selected="${index === this.selected}"${this.marked.has(item) ? ' class="marked"' : ''}>` +
          `<span>${highlight(item.label, positions)}</span>${item.detail ? `<small>${escapeHtml(item.detail)}</small>` : ''}</li>`,
      )
      .join('');
    this.input.setAttribute('aria-activedescendant', this.results.length ? `palette-option-${this.selected}` : '');
    this.list.children[this.selected]?.scrollIntoView({ block: 'nearest' });
  }

  private handleKey(event: KeyboardEvent): void {
    const moves: Record<string, number> = { ArrowDown: 1, ArrowUp: -1 };
    if (event.key in moves && this.results.length) {
      event.preventDefault();
      this.selected = (this.selected + moves[event.key] + this.results.length) % this.results.length;
      this.render();
    } else if (event.key === 'Tab' && this.runMany && this.results[this.selected]) {
      event.preventDefault();
      const item = this.results[this.selected].item;
      if (!this.marked.delete(item)) this.marked.add(item);
      this.render();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (this.answer) this.submitAnswer(this.answer);
      else if (this.marked.size && this.runMany) this.runAll(this.runMany);
      else this.run(this.selected, event.metaKey);
    }
  }

  private submitAnswer(submit: (text: string) => void): void {
    this.ran = true;
    this.dialog.close();
    submit(this.input.value);
  }

  private runAll(runMany: (items: PaletteItem[]) => void): void {
    this.ran = true;
    this.dialog.close();
    runMany([...this.marked]);
  }

  private run(index: number, withMod: boolean): void {
    const result = this.results[index];
    if (!result) return;
    this.ran = true;
    this.dialog.close();
    result.item.run(withMod);
  }
}
