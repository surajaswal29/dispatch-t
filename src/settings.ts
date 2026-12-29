import { readConfig, writeConfig } from './api.ts';
import type { Config } from './config.ts';

type Field = { key: keyof Config; kind: 'text' | 'select' | 'number' | 'checkbox' };

const FIELDS: Field[] = [
  { key: 'fontFamily', kind: 'text' },
  { key: 'fontSize', kind: 'number' },
  { key: 'lineHeight', kind: 'number' },
  { key: 'cursorStyle', kind: 'select' },
  { key: 'cursorBlink', kind: 'checkbox' },
  { key: 'scrollback', kind: 'number' },
  { key: 'optionIsMeta', kind: 'checkbox' },
  { key: 'shortPrompt', kind: 'checkbox' },
  { key: 'startDir', kind: 'text' },
  { key: 'notifyClaude', kind: 'checkbox' },
];

/**
 * The Settings dialog over `~/.config/dispatch/config.json`. Saving keeps keys it does not know,
 * updates `config` in place (every pane and the editor share that object), then calls `onSave`.
 */
export function bindSettings(dialog: HTMLDialogElement, config: Config, onSave: () => void): () => void {
  const form = dialog.querySelector('form')!;
  const input = (key: keyof Config) => form.elements.namedItem(key) as HTMLInputElement;
  const error = dialog.querySelector<HTMLElement>('.settings-error')!;

  form.onsubmit = async (event) => {
    if (event.submitter?.getAttribute('value') !== 'save') return;
    event.preventDefault();
    if (!form.reportValidity()) return;
    const values: Partial<Record<keyof Config, unknown>> = {};
    for (const { key, kind } of FIELDS) {
      const field = input(key);
      if (kind === 'checkbox') values[key] = field.checked;
      else if (kind === 'number') values[key] = field.valueAsNumber;
      else values[key] = field.value.trim() || (key === 'startDir' ? null : config[key]);
    }
    try {
      const saved = JSON.parse(await readConfig()) as Record<string, unknown>;
      await writeConfig(JSON.stringify({ ...saved, ...values }, null, 2));
    } catch (failure) {
      error.textContent = `Could not save: ${failure}`;
      return;
    }
    Object.assign(config, values);
    dialog.close();
    onSave();
  };

  return () => {
    for (const { key, kind } of FIELDS) {
      const field = input(key);
      if (kind === 'checkbox') field.checked = Boolean(config[key]);
      else field.value = String(config[key] ?? '');
    }
    error.textContent = '';
    dialog.showModal();
  };
}
