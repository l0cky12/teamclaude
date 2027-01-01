// What must not leave this computer: credentials, and anything about a folder
// the operator excluded. Runs in the collector, before a line is sent.
//
// Two rules for excluded folders. A conversation that ran in one, or used a
// tool on one, is not collected at all (`touches`). Any other text that names
// one, such as a listing of every project, is withheld as a whole and the
// conversation is kept: what follows the name could be a file's contents.
//
// Credentials are found by their known shapes, by the name they are assigned
// to, and by value for the ones TeamClaude itself holds. That catches what is
// recognisable. A bare password in a sentence is not, and docs/traces.md says
// so rather than promising otherwise.

import { createHash } from 'node:crypto';

export const REDACTED = '[REDACTED]';
export const WITHHELD = '[WITHHELD: excluded folder]';

const PASSWORD_NAME = '(?:passw(?:or)?d|passphrase|pwd|secret)';
const NAME = '(?:passw(?:or)?d|passphrase|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credentials?|auth(?:orization)?|cookie)';

const QUOTE = '(\\\\{0,3}["\'])';
// How a shell puts a quote inside quotes: '\\'' or '"'"'. The text goes on after it.
const GOES_ON = '\\2(?:\\\\{1,4}\\2|\\\\{0,3}"\\2\\\\{0,3}")\\2';
// The rest of a text after the quote in group 2, spaces and escaped quotes included, or of the line when the quote is never closed.
const TO_QUOTE = `(?:${GOES_ON}|(?!\\2)(?:\\\\.|[^\\r\\n])){4,2000}?((?!${GOES_ON})\\2|(?=[\\r\\n]|$))`;
const QUOTED = `${QUOTE}(?!\\$|%[sdv]|\\{\\{)${TO_QUOTE}`;

// Every pattern is bounded or anchored on a literal: these run over lines of many megabytes.
/** @type {[RegExp, string][]} */
const PATTERNS = [
  [/-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----|$)/g, REDACTED],
  [/\b(?:sk|rk|pk)[-_][A-Za-z0-9_-]{16,}/g, REDACTED],
  [/\b(?:gh[pousr]_|github_pat_|glpat-|npm_|pypi-|hf_|xai-|gsk_|dckr_pat_|tskey-|shpat_|dop_v1_|lin_api_|ntn_|AGE-SECRET-KEY-)[A-Za-z0-9_-]{12,}/g, REDACTED],
  [/\bxox[a-z]-[A-Za-z0-9-]{10,}|\bxapp-[A-Za-z0-9-]{10,}/g, REDACTED],
  [/\b(?:AKIA|ASIA|AROA)[0-9A-Z]{16}\b/g, REDACTED],
  [/\bAIza[A-Za-z0-9_-]{30,}|\bya29\.[A-Za-z0-9_-]{20,}|\bGOCSPX-[A-Za-z0-9_-]{20,}/g, REDACTED],
  [/\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g, REDACTED],
  [/\btc[rwm]?-[A-Za-z0-9_-]{24,}/g, REDACTED],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?/g, REDACTED],
  [/\b((?:proxy-)?authorization\\{0,3}["']?\s{0,4}:\s{0,4}\\{0,3}["']?)(?![$`]|string\b|undefined\b|null\b)(?:digest\s[^\r\n]{4,2000}|[^\r\n"'\\]{4,})/gi, `$1${REDACTED}`],
  [/\b(x-[a-z-]{0,40}(?:key|token|secret|auth)\\{0,3}["']?\s{0,4}:\s{0,4}\\{0,3}["']?)(?![$`])[^\r\n"'\\]{6,}/gi, `$1${REDACTED}`],
  [/\b(bearer|basic)(\s+)[A-Za-z0-9._~+/=-]{12,}/gi, `$1$2${REDACTED}`],
  [/\b((?:set-)?cookie["']?\s*:\s*["']?)[^\r\n"']{8,}/gi, `$1${REDACTED}`],
  [/(:\/\/[^\s/:@"']{0,100}:)[^\s/@"']{1,200}@/g, `$1${REDACTED}@`],
  [/([?&](?:key|code|sig|signature|auth|pass|token|[a-z_]{1,30}(?:token|key|secret))=)[^\s&"'#<>\\]{6,}/gi, `$1${REDACTED}`],
  [new RegExp(`(\\s(?:-u|--user)[\\s=]{0,5}${QUOTE}[^:"'\\r\\n]{1,100}:)${TO_QUOTE}`, 'g'), `$1${REDACTED}$3`],
  [/(\s(?:-u|--user)[\s=]\s{0,4}[^\s:"']{1,100}:)[^\s"']{4,200}/g, `$1${REDACTED}`],
  [new RegExp(`(--?(?:[a-z]{1,20}-)?${NAME}(?:\\s{1,4}|=))${QUOTED}`, 'gi'), `$1$2${REDACTED}$3`],
  [new RegExp(`(${PASSWORD_NAME}[A-Za-z0-9_]{0,30}["'\\\\]{0,3}\\s{0,4}[:=]\\s{0,4})${QUOTED}`, 'gi'), `$1$2${REDACTED}$3`],
  // "password: several words" on a line of its own, as in YAML.
  [new RegExp(`^([ \\t-]{0,40}[\\w.-]{0,40}${PASSWORD_NAME}[\\w-]{0,30}:[ \\t]{1,4})(?!["'$\\[{])[^\\r\\n]{4,}`, 'gim'), `$1${REDACTED}`],
  [new RegExp(`(--?(?:[a-z]{1,20}-)?${NAME}(?:\\s+|=)["']?)(?![-$<{])[^\\s"']{4,}`, 'gi'), `$1${REDACTED}`],
];

// NAME=value and "name": "value", which also match ordinary code. A password is
// taken at its word; for the other names the value has to look generated.
const ASSIGNED = new RegExp(`(${NAME}[A-Za-z0-9_]{0,30}["'\\\\]{0,3}\\s{0,4}[:=]\\s{0,4}["'\\\\]{0,3})([^\\s"'\\\\,;{}()<>]{6,})`, 'gi');
const PASSWORD = new RegExp(`^${PASSWORD_NAME}`, 'i');
const NOT_A_VALUE = /^(?:\$|%|process\.|env\.|os\.|\[REDACTED|string\b|undefined|null|true|false|function|await\b|new\b|this\.|config\.)/;
const SECRET_FIELD = new RegExp(`${NAME}$`, 'i');

/** @param {string} value */
function looksGenerated(value) {
  return value.length >= 12 && /\d/.test(value) && /[a-z]/i.test(value) && !/^[\d.:/-]+$/.test(value) && !/^[~./]/.test(value);
}

/** @param {string} text */
export function removeSecrets(text) {
  let out = text;
  for (const [pattern, into] of PATTERNS) out = out.replace(pattern, into);
  return out.replace(ASSIGNED, (all, name, value) =>
    NOT_A_VALUE.test(value) || !(PASSWORD.test(name) || looksGenerated(value)) ? all : name + REDACTED);
}

/** The values stored under a secret's name anywhere in a config, so they are caught in any spelling.
 * @param {unknown} value @param {boolean} [named] @returns {string[]} */
export function secretsIn(value, named = false) {
  if (typeof value === 'string') return named && value.length >= 12 ? [value] : [];
  if (Array.isArray(value)) return value.flatMap(v => secretsIn(v, named));
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([k, v]) => secretsIn(v, /(?:token|key|password|passwordHash|secret|cookie)$/i.test(k)));
}

/** @param {string} text */
const escaped = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A pattern for a text as it stands, and as JSON within JSON writes it: tool arguments are often such a string.
 * @param {string} text */
function inAnyJson(text) {
  return [...text].map(c => {
    if (c === '\\') return '\\\\+';
    if (c === '/') return '\\\\*/';
    if (c === '"') return '\\\\*"';
    if (c < '\x7f') return escaped(c);
    const codes = [...new Set([c, c.toUpperCase()])].map(v => v.split('').map(u => `\\\\+u${u.charCodeAt(0).toString(16).padStart(4, '0')}`).join(''));
    return `(?:${[escaped(c), ...codes].join('|')})`;
  }).join('');
}

const ESCAPED_ASCII = /\\+u00([2-7][0-9a-f])/gi;
/** Raised when folders are recognised in more forms, so what was collected before is looked at again. */
const MATCHING = 2;

/**
 * @param {{ exclude?: string[], secrets?: string[] }} rules
 *   `exclude` holds parts of paths, matched in any case.
 */
export function createRedactor({ exclude = [], secrets = [] } = {}) {
  const parts = [...new Set(exclude.map(p => p.trim().toLowerCase()).filter(Boolean))].sort();
  const short = parts.find(p => p.length < 3);
  if (short) throw new Error(`traces.exclude: "${short}" is too short and would match almost everything`);
  const names = parts.length ? new RegExp(parts.map(inAnyJson).join('|'), 'i') : null;
  const known = secrets.length ? new RegExp([...new Set(secrets)].sort((a, b) => b.length - a.length).map(escaped).join('|'), 'g') : null;

  /** Whether a text names an excluded folder. JSON may write any letter as an escape, at any depth. @param {string} text */
  const named = text => !!names && (names.test(text)
    || (text.includes('u00') || text.includes('U00')) && names.test(text.replace(ESCAPED_ASCII, (_all, hex) => String.fromCharCode(parseInt(hex, 16)))));

  /** @param {any} value @param {{ secrets: number, withheld: number }} count @param {boolean} secretField @returns {any} */
  const walk = (value, count, secretField) => {
    if (typeof value === 'string') {
      if (named(value)) { count.withheld++; return WITHHELD; }
      if (secretField && value.length >= 6) { count.secrets++; return REDACTED; }
      const out = removeSecrets(known ? value.replace(known, REDACTED) : value);
      if (out !== value) count.secrets++;
      return out;
    }
    if (Array.isArray(value)) return value.map(v => walk(v, count, secretField));
    if (!value || typeof value !== 'object') return value;
    /** @type {[string, any][]} */
    const entries = Object.entries(value).map(([k, v]) => [walk(k, count, false), walk(v, count, SECRET_FIELD.test(k))]);
    return Object.fromEntries(entries);
  };

  /** The value with secrets and excluded text replaced. @template T @param {T} value
   * @returns {{ value: T, secrets: number, withheld: number }} */
  const clean = value => {
    const count = { secrets: 0, withheld: 0 };
    return { value: walk(value, count, false), ...count };
  };

  return {
    clean,

    /** Changes when the excluded folders or the way they are found do, so earlier decisions can be made again. */
    rules: createHash('sha256').update(JSON.stringify([MATCHING, parts])).digest('hex').slice(0, 16),

    /** Whether any of these values names an excluded folder. @param {unknown} values */
    touches(values) {
      return named(typeof values === 'string' ? values : JSON.stringify(values) ?? '');
    },

    /** A line of a session file. One that is not JSON is cleaned as plain text.
     * @param {string} text @returns {{ text: string, secrets: number, withheld: number }} */
    cleanLine(text) {
      let record;
      try { record = JSON.parse(text); } catch { const { value, ...count } = clean(text); return { text: value, ...count }; }
      const { value, ...count } = clean(record);
      return { text: count.secrets || count.withheld ? JSON.stringify(value) : text, ...count };
    },
  };
}
