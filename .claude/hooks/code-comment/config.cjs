'use strict';

const fs = require('fs');
const path = require('path');

/**
 * The last line of defence, not the default config. The defaults live in
 * .claude/code-comment-config.json; this holds only what the hook cannot run
 * without, for the case where that file is missing or malformed.
 *
 * The set is exactly the keys whose absence breaks it: `ext`, `ignore` and
 * `rules` throw on a bare property access. `max` and `tabWidth` are here to
 * give the range checks in loadConfig a value to reset to. Every other key
 * degrades correctly on its own — an absent `measure` reads as "line", an
 * absent `scope` as "changed", and an absent `maxReported` only uncaps the
 * report, since slice(0, undefined) keeps the whole array — so adding them
 * here would duplicate the config for no gain.
 *
 * `ignore` is duplicated from the config despite that, because the severities
 * below block an edit: without the list, a degraded hook would fail an edit
 * over a long URL, which is the one thing this hook must never do. The config
 * file is authoritative and this copy matters only on the degraded path.
 */
const FALLBACK = {
  max: 80,
  tabWidth: 2,
  block: true,
  docMaxLines: 12,
  docRatio: 0.6,
  ext: ['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts'],
  skipTests: true,
  testPaths: ['\\.(test|spec)\\.[cm]?[jt]sx?$', '(^|/)__tests__/', '(^|/)tests?/'],
  ignore: [
    'https?://',
    '(eslint|jshint|stylelint)-(disable|enable)',
    '@ts-(ignore|expect-error|nocheck|check)',
    'prettier-ignore',
    '(istanbul|c8) ignore',
    'biome-ignore',
    '<reference\\s',
    'sourceMappingURL=',
    '@license',
  ],
  rules: {
    width: 'error',
    empty: 'error',
    'commented-code': 'error',
    'tsdoc-params': 'error',
    'todo-owner': 'off',
    'restates-code': 'off',
    'body-prose': 'off',
    'marker-orphan': 'off',
    'doc-bloat': 'off',
    'missing-doc': 'off',
    'incident-history': 'off',
    'pinned-version': 'off',
    shouting: 'off',
    'vague-todo': 'off',
  },
};

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    let arg = argv[i];
    if (!arg.startsWith('--')) continue;
    let val;
    const eq = arg.indexOf('=');
    if (eq !== -1) {
      val = arg.slice(eq + 1);
      arg = arg.slice(0, eq);
    }
    const next = () => (val !== undefined ? val : argv[++i]);
    switch (arg.slice(2)) {
      case 'max': out.max = Number(next()); break;
      case 'measure': out.measure = next(); break;
      case 'scope': out.scope = next(); break;
      case 'fix': out.fix = val === undefined ? true : val !== 'false'; break;
      case 'block': out.block = val === undefined ? true : val !== 'false'; break;
      case 'no-block': out.block = false; break;
      case 'tab-width': out.tabWidth = Number(next()); break;
      case 'ext':
        out.ext = String(next()).split(',').map((s) => s.trim()).filter(Boolean)
          .map((e) => (e.startsWith('.') ? e : `.${e}`));
        break;
      default: break;
    }
  }
  return out;
}

/**
 * Builds the effective config from four layers, each overriding the last:
 * the FALLBACK above, the project's checked-in code-comment-config.json,
 * a developer's optional code-comment-config.local.json, then CLI flags.
 *
 * The checked-in file carries the real defaults, so that a project's settings
 * can be read and changed in one schema-validated place rather than half in
 * JSON and half in this script. FALLBACK is not a second opinion on those
 * values; it only keeps the hook alive when that file cannot be read.
 *
 * The local layer exists because the checked-in file is a team decision
 * while comment taste is personal. It lets one developer raise a rule to
 * "error" or drop it to "off" for themselves without editing a shared file,
 * the same way settings.local.json overrides settings.json.
 *
 * `rules` merges key by key rather than wholesale, so a project that names
 * one rule keeps the rest instead of silently disabling every rule it did
 * not mention. The local layer merges the same way, so it can name a single
 * rule without restating the project's other choices.
 *
 * A missing or unreadable config file is not an error: the hook must never
 * block a session over its own configuration, so the layer is skipped.
 */
function loadConfig(projectDir, cli) {
  const read = (name) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(projectDir, '.claude', name), 'utf8'));
    } catch (_) {
      return {};
    }
  };
  const fileCfg = read('code-comment-config.json');
  const localCfg = read('code-comment-config.local.json');
  const cfg = { ...FALLBACK, ...fileCfg, ...localCfg, ...cli };
  cfg.rules = { ...FALLBACK.rules, ...(fileCfg.rules || {}), ...(localCfg.rules || {}) };
  if (!Number.isFinite(cfg.max) || cfg.max < 20) cfg.max = FALLBACK.max;
  if (!Number.isFinite(cfg.tabWidth) || cfg.tabWidth < 1) cfg.tabWidth = 2;
  if (!Number.isFinite(cfg.docMaxLines) || cfg.docMaxLines < 1) cfg.docMaxLines = FALLBACK.docMaxLines;
  if (!Number.isFinite(cfg.docRatio) || cfg.docRatio <= 0) cfg.docRatio = FALLBACK.docRatio;
  cfg.ignoreRe = compileRegexes([...cfg.ignore, ...(cfg.extraIgnore || [])]);
  cfg.markerRe = compileRegexes(cfg.markers || []);
  cfg.testRe = compileRegexes(cfg.testPaths || []);
  return cfg;
}

/**
 * A malformed pattern in a hand-edited config must not crash the hook, so a
 * bad one is dropped instead of thrown — the same "keep going" contract the
 * numeric keys get above.
 */
function compileRegexes(sources) {
  const out = [];
  for (const s of sources) {
    try {
      out.push(new RegExp(s, 'i'));
    } catch (_) {}
  }
  return out;
}

/**
 * Whether the hooks should leave this file alone because it is a test.
 *
 * Judged on the path RELATIVE to the project, never the absolute one: a
 * checkout that happens to live under a directory called `tests` would
 * otherwise silence the whole repository. Both hooks call this so neither can
 * disagree with the other about what counts as a test.
 */
function isTestPath(projectDir, filePath, cfg) {
  if (!cfg.skipTests) return false;
  const rel = path.relative(projectDir, filePath).split(path.sep).join('/');
  return cfg.testRe.some((re) => re.test(rel));
}

function severityOf(cfg, rule) {
  const sev = cfg.rules[rule];
  return sev === 'error' || sev === 'warn' ? sev : 'off';
}

module.exports = { parseArgs, loadConfig, severityOf, isTestPath };
