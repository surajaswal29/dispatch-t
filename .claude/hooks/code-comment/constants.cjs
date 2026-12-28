'use strict';

/**
 * Tokenizer constants. These are not configuration: they describe what the
 * comment finder understands, so a project cannot vary them without also
 * changing the parser.
 *
 * `JS_LIKE` is deliberately separate from the configurable `ext` list. `ext`
 * decides which files the hook opens; this decides which of them get
 * JavaScript-aware scanning, where string and regex literals are recognised
 * so a URL or a regex is not mistaken for a comment. Adding an extension to
 * `ext` alone means that file is scanned by the naive path, not that the
 * parser learned a new language.
 */
const JS_LIKE = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts']);

/**
 * Keywords after which a `/` opens a regex literal rather than dividing.
 * The tokenizer needs this to tell `return /re/` from `a / b`, since the two
 * are indistinguishable without knowing what precedes the slash.
 */
const REGEX_KEYWORDS = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void',
  'throw', 'case', 'do', 'else', 'yield', 'await',
]);

module.exports = { JS_LIKE, REGEX_KEYWORDS };
