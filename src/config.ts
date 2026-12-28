import { readConfig } from './api.ts';

/** `~/.config/dispatch/config.json`; every key is optional. */
export interface Config {
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  scrollback: number;
  /** Option acts as Meta (Alt-word jumps, Option+Enter); turn off to type characters like # or € with Option. */
  optionIsMeta: boolean;
  startDir: string | null;
  /** Dispatch's chip prompt (folder, branch, time) instead of the user's own; applies to new panes. */
  shortPrompt: boolean;
  cursorStyle: 'block' | 'bar' | 'underline';
  cursorBlink: boolean;
  /** System notification when a pane you are not watching goes to "needs you" or "done". */
  notifyClaude: boolean;
}

const DEFAULTS: Config = {
  fontFamily: '"JetBrains Mono", "SF Mono", Menlo, monospace',
  fontSize: 13,
  lineHeight: 1.2,
  scrollback: 10000,
  optionIsMeta: true,
  startDir: null,
  shortPrompt: true,
  cursorStyle: 'block',
  cursorBlink: true,
  notifyClaude: true,
};

export async function loadConfig(): Promise<Config> {
  try {
    return { ...DEFAULTS, ...JSON.parse(await readConfig()) };
  } catch {
    return DEFAULTS;
  }
}
