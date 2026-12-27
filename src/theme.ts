import type { ITheme } from '@xterm/xterm';
import type * as Monaco from 'monaco-editor';

/** Tokyo Night palette; `styles.css` mirrors these as CSS tokens for the app chrome. */
export const TOKYO_NIGHT = {
  bg: '#1a1b26',
  bgDark: '#16161e',
  bgHighlight: '#292e42',
  selection: '#33467c',
  fg: '#c0caf5',
  fgDark: '#a9b1d6',
  comment: '#565f89',
  gutter: '#3b4261',
  black: '#15161e',
  terminalBlack: '#414868',
  red: '#f7768e',
  green: '#9ece6a',
  yellow: '#e0af68',
  orange: '#ff9e64',
  blue: '#7aa2f7',
  magenta: '#bb9af7',
  cyan: '#7dcfff',
  teal: '#2ac3de',
};

const c = TOKYO_NIGHT;

export const TERMINAL_THEME: ITheme = {
  background: c.bg,
  foreground: c.fg,
  cursor: c.fg,
  cursorAccent: c.bg,
  selectionBackground: c.selection,
  black: c.black,
  red: c.red,
  green: c.green,
  yellow: c.yellow,
  blue: c.blue,
  magenta: c.magenta,
  cyan: c.cyan,
  white: c.fgDark,
  brightBlack: c.terminalBlack,
  brightRed: c.red,
  brightGreen: c.green,
  brightYellow: c.yellow,
  brightBlue: c.blue,
  brightMagenta: c.magenta,
  brightCyan: c.cyan,
  brightWhite: c.fg,
};

export const MONACO_THEME_NAME = 'tokyo-night';

const strip = (hex: string) => hex.slice(1);

export function registerMonacoTheme(monaco: typeof Monaco): void {
  monaco.editor.defineTheme(MONACO_THEME_NAME, {
    base: 'vs-dark',
    inherit: true,
    rules: [
      { token: 'comment', foreground: strip(c.comment), fontStyle: 'italic' },
      { token: 'keyword', foreground: strip(c.magenta) },
      { token: 'string', foreground: strip(c.green) },
      { token: 'number', foreground: strip(c.orange) },
      { token: 'type', foreground: strip(c.teal) },
      { token: 'function', foreground: strip(c.blue) },
      { token: 'variable', foreground: strip(c.fg) },
      { token: 'delimiter', foreground: strip(c.cyan) },
      { token: 'tag', foreground: strip(c.red) },
      { token: 'attribute.name', foreground: strip(c.magenta) },
    ],
    colors: {
      'editor.background': c.bg,
      'editor.foreground': c.fg,
      'editorLineNumber.foreground': c.gutter,
      'editorLineNumber.activeForeground': c.fgDark,
      'editor.selectionBackground': c.selection,
      'editor.lineHighlightBackground': '#1e202e',
      'editorCursor.foreground': c.fg,
      'editorIndentGuide.background1': c.bgHighlight,
      'diffEditor.insertedTextBackground': '#9ece6a26',
      'diffEditor.removedTextBackground': '#f7768e26',
      'minimap.background': c.bg,
      'scrollbarSlider.background': '#292e4280',
    },
  });
}
