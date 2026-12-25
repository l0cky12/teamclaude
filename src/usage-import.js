// Usage from before this proxy was recording, read out of T3 Code.
//
// The usage history (usage-history.js) starts on the day the proxy first
// booked a response. What Claude Code and Codex did on this machine before
// that is still known to T3 Code, which reads the CLIs' own session logs and
// keeps a row per response for about 90 days, longer than the logs last. No
// provider will report it: a Claude or ChatGPT subscription has no API that
// says what was spent per day and model. `teamclaude usage import` copies the
// earlier part of it here.
//
// Only responses from before recording began are taken. A later day cannot be
// filled in the same way without counting twice, because the two sources count
// different things: T3 has what RAN on this machine, the proxy what it
// HANDLED, which includes other machines' work and leaves out work this
// machine sent through another proxy. Neither contains the other, and the
// proxy keeps no response ids to match them by.
//
// "Before" stops an hour short of the first recorded response. The proxy books
// a response when its stream closes and T3 dates it by when the CLI logged it,
// which for a long one is earlier: up to the very moment recording began, the
// same response could be in both.
//
// The import lives in a file of its own beside the state file, and only the
// CLI writes it. The running server rewrites the state file every minute, so
// an import into that would race it. As a separate file, undo is deleting it,
// the recorded history is never touched, and a version that does not know the
// file ignores it.
//
// Rows are kept per 15-minute slot of UTC rather than per day, so the server
// can put them on its own local days: the command may run on a host in one
// time zone for a proxy in a container in another. Every time zone in use is
// a whole number of quarter hours from UTC.
//
// Each response counted leaves a short hash of its id in the file. That is what
// makes a second import safe: T3 drops old rows as it goes, and a forked
// session repeats its parent's responses, so neither the slots nor their
// totals can say whether a response is already in.

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { writeJsonAtomic } from './config.js';
import { UsageHistory } from './usage-history.js';

/** @typedef {import('./usage-history.js').Tally} Tally */
/**
 * One response as T3 recorded it, in this proxy's terms. `id` is a short hash.
 * @typedef {{ id: string, ts: number, provider: 'anthropic'|'codex', model: string, tally: Tally }} ImportedResponse
 */
/**
 * What a source held: the responses, and how many were left out because the
 * history has no place for them, by reason.
 * @typedef {{ responses: ImportedResponse[], repeats: number, skipped: Record<string, number>, warnings: string[] }} SourceUsage
 */
/**
 * One slot row as saved: `[provider, model, requests, input, output, cacheRead, cacheWrite]`.
 * @typedef {[string, string, number, number, number, number, number]} SlotRow
 */
/**
 * The saved form. `until` is where the last import stopped, `slots`
 * is slot number → its rows as one JSON string (as in the state file), and `ids`
 * is every imported response's hash, ID_LENGTH characters each, end to end.
 * @typedef {{ v: number, source: 't3', until: number, slots: Record<string, string>, ids: string }} SavedImport
 */

/** The account imported rows are booked under: T3 does not know which one it was. */
export const IMPORTED_ACCOUNT = '(imported)';
/** The version of T3's usage cache this reads. Its rows are positional, so another version is refused. */
export const T3_CACHE_VERSION = 22;

/**
 * How long before recording began the import stops: longer than one response
 * takes from the first part the CLI logs to the end of its stream, and than
 * two linked machines' clocks differ.
 */
export const IMPORT_MARGIN_MS = 60 * 60 * 1000;

const SLOT_MS = 15 * 60 * 1000;
const SAVED_VERSION = 1;
const ID_LENGTH = 8;

/** A source or import file that cannot be used, with a message fit to print. */
export class UsageImportError extends Error {}

/** Where T3 Code keeps its usage cache on this machine. */
export function defaultT3CachePath() {
  return join(homedir(), '.t3', 'userdata', `usage-scan-cache-v${T3_CACHE_VERSION}.json`);
}

/** @param {unknown} v */
function count(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}

/** @param {string} s */
function shortId(s) {
  return createHash('sha256').update(s).digest('base64url').slice(0, ID_LENGTH);
}

/**
 * What tells one response from another across files and imports. A Codex fork
 * repeats its parent's responses under its own session id, so there it is the
 * response id alone. A row T3 has no id for is known by all it does say.
 * @param {string} provider
 * @param {unknown[]} row
 * @param {string} model
 * @param {unknown} session
 */
function responseKey(provider, row, model, session) {
  const key = row[8];
  if (typeof key !== 'string') return JSON.stringify([provider, model, session, row[0], ...row.slice(3, 8)]);
  if (provider === 'codex') {
    let last;
    try { last = JSON.parse(key).at(-1); } catch { /* not the array form: the key is used whole */ }
    if (typeof last === 'string' && last.startsWith('resp_')) return `codex:${last}`;
  }
  return `${provider}:${key}`;
}

/**
 * The files T3 still counts, by an overlay's `order`: `[start, count]` ranges
 * over every path, the base cache's first and then the overlay's new ones. A
 * path no range covers is a log T3 has dropped since it wrote the base. Null
 * when the list makes no sense, which T3 answers by keeping every file.
 * @template T
 * @param {Map<string, T>} files
 * @param {unknown} order
 * @returns {Map<string, T>|null}
 */
function inOrder(files, order) {
  if (!Array.isArray(order)) return null;
  const all = [...files];
  /** @type {Map<string, T>} */
  const kept = new Map();
  for (const range of order) {
    if (!Array.isArray(range) || range.length !== 2 || !range.every(Number.isInteger)) return null;
    const [start, n] = range;
    if (start < 0 || n <= 0 || start + n > all.length) return null;
    for (const [path, file] of all.slice(start, start + n)) kept.set(path, file);
  }
  return kept;
}

/**
 * Each CLI's own vendor's models, by name. A CLI pointed at another vendor's
 * model spent nothing at its own.
 * @type {Record<string, RegExp>}
 */
const OWN_MODELS = { claude: /^claude-/i, codex: /^(gpt-|o\d|codex-|chatgpt-)[^/]*$/i };

/**
 * The responses in T3's usage cache. `overlay` is its `.changes` file, which
 * holds newer versions of some of the files, says which files are left, and
 * applies only to the cache it was written against.
 *
 * A row is `[ms, model, session, uncached input, cached input, cache writes,
 * output, reasoning, id, …]`, with `model` and `session` indexes into lists.
 * @param {any} cache
 * @param {any} [overlay]
 * @returns {SourceUsage}
 */
export function readT3Usage(cache, overlay = null) {
  if (!cache || typeof cache !== 'object' || !cache.files || typeof cache.files !== 'object') {
    throw new UsageImportError('not a T3 Code usage cache');
  }
  if (cache.version !== T3_CACHE_VERSION) {
    throw new UsageImportError(`a T3 Code usage cache of version ${cache.version}; this reads version ${T3_CACHE_VERSION} only`);
  }
  /** @type {string[]} */
  const warnings = [];
  /** @type {Map<string, { file: any, from: any }>} */
  let files = new Map();
  for (const [path, file] of Object.entries(cache.files)) files.set(path, { file, from: cache });
  if (overlay) {
    if (overlay.version === cache.version && overlay.baseId === cache.baseId && overlay.files) {
      for (const [path, file] of Object.entries(overlay.files)) files.set(path, { file, from: overlay });
      if (overlay.order !== undefined) {
        const kept = inOrder(files, overlay.order);
        if (kept) files = kept;
        else warnings.push('its .changes file does not say clearly which session logs are left, so all of them were read');
      }
    } else {
      warnings.push('its .changes file belongs to another version of the cache and was not used');
    }
  }

  /** @type {Map<string, ImportedResponse>} */
  const byId = new Map();
  /** @type {Record<string, number>} */
  const skipped = {};
  /** @param {string} why */
  const skip = why => { skipped[why] = (skipped[why] ?? 0) + 1; };
  let repeats = 0;
  for (const { file, from } of files.values()) {
    const source = file?.p;
    for (const row of [...(Array.isArray(file?.r) ? file.r : []), ...(Array.isArray(file?.t) ? file.t : [])]) {
      if (!Array.isArray(row) || !Number.isFinite(row[0])) { skip('unreadable'); continue; }
      const model = from.models?.[row[1]];
      if (typeof model !== 'string' || !model) { skip('no model'); continue; }
      // Grok's too: T3 keeps rows for it but leaves nearly all of them out of
      // its own totals, so there is nothing to check them against.
      if (source !== 'claude' && source !== 'codex') { skip(`${source}`); continue; }
      if (!OWN_MODELS[source].test(model)) { skip('other vendors\' models'); continue; }
      const id = shortId(responseKey(source, row, model, from.sessions?.[row[2]]));
      const written = count(row[5]);
      /** @type {ImportedResponse} */
      const got = {
        id, ts: row[0], provider: source === 'claude' ? 'anthropic' : 'codex', model,
        tally: {
          requests: 1,
          // A Codex cache write is counted as input, as the proxy counts it
          // (responses-usage.js).
          input: count(row[3]) + (source === 'codex' ? written : 0),
          output: count(row[6]),
          cacheRead: count(row[4]),
          cacheWrite: source === 'codex' ? 0 : written,
        },
      };
      const seen = byId.get(id);
      if (!seen) { byId.set(id, got); continue; }
      // The same response again, from a fork or a streamed response logged in
      // parts: the earliest copy says when it happened, the fullest how much.
      repeats++;
      if (got.ts < seen.ts) { seen.ts = got.ts; seen.model = got.model; }
      for (const k of /** @type {const} */ (['input', 'output', 'cacheRead', 'cacheWrite'])) {
        seen.tally[k] = Math.max(seen.tally[k], got.tally[k]);
      }
    }
  }
  return { responses: [...byId.values()], repeats, skipped, warnings };
}

/**
 * Read T3's cache file and the `.changes` file beside it.
 * @param {string} path
 */
export async function loadT3Usage(path) {
  /** @param {string} p */
  const read = async p => {
    let text;
    try { text = await readFile(p, 'utf-8'); } catch (err) {
      throw new UsageImportError(`cannot read ${p}: ${/** @type {Error} */ (err).message}`);
    }
    try { return JSON.parse(text); } catch { throw new UsageImportError(`${p} is not valid JSON`); }
  };
  const cache = await read(path);
  const changes = `${path}.changes`;
  const overlay = existsSync(changes) ? await read(changes) : null;
  try {
    return readT3Usage(cache, overlay);
  } catch (err) {
    if (err instanceof UsageImportError) throw new UsageImportError(`${path} is ${err.message}`);
    throw err;
  }
}

/** An import as held in memory: what the file says, and how to add to it. */
export class UsageImport {
  constructor() {
    /** @type {Map<number, Map<string, { provider: string, model: string, tally: Tally }>>} slot number → rows */
    this.slots = new Map();
    /** @type {Set<string>} */
    this.ids = new Set();
    this.until = 0;
  }

  /**
   * @param {number} slot
   * @param {string} provider
   * @param {string} model
   * @param {Tally} t
   */
  _add(slot, provider, model, t) {
    let rows = this.slots.get(slot);
    if (!rows) this.slots.set(slot, rows = new Map());
    const key = `${provider}\u0000${model}`;
    let row = rows.get(key);
    if (!row) rows.set(key, row = { provider, model, tally: { requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
    for (const k of /** @type {const} */ (['requests', 'input', 'output', 'cacheRead', 'cacheWrite'])) row.tally[k] += t[k];
  }

  /**
   * The moment to import up to, given where the recorded history covers from
   * (UsageHistory.coversFrom). With nothing recorded, the first import settles
   * it and later ones keep to it, so that importing again brings in no more.
   * @param {number|null} coversFrom
   * @param {{ now?: () => number }} [opts]
   */
  limit(coversFrom, { now = Date.now } = {}) {
    return coversFrom != null ? coversFrom - IMPORT_MARGIN_MS : this.until || now() - IMPORT_MARGIN_MS;
  }

  /**
   * Take in the responses from before `until` (see `limit`) that are not in
   * already. Nothing is ever taken out, so importing again after T3 has
   * dropped its oldest rows keeps them here.
   *
   * Once the import reaches past `until`, the slot `until` falls in may mix
   * both sides of it, and toHistory() leaves the whole slot out. What would go
   * in it is not taken either, or it would be reported and never counted.
   * @param {ImportedResponse[]} responses
   * @param {number} until
   * @returns {{ added: ImportedResponse[], already: number, recorded: number, straddling: number }}
   *   `recorded` is how many are not from before `until`, `straddling` how
   *   many are but share a slot with it
   */
  add(responses, until) {
    // Where an import that found nothing stopped says nothing about its slots.
    if (!this.ids.size) this.until = 0;
    const whole = this.until > until ? Math.floor(until / SLOT_MS) * SLOT_MS : until;
    /** @type {ImportedResponse[]} */
    const added = [];
    let already = 0;
    let recorded = 0;
    let straddling = 0;
    for (const r of responses) {
      if (r.ts >= until) { recorded++; continue; }
      if (r.ts >= whole) { straddling++; continue; }
      if (this.ids.has(r.id)) { already++; continue; }
      this.ids.add(r.id);
      this._add(Math.floor(r.ts / SLOT_MS), r.provider, r.model, r.tally);
      added.push(r);
    }
    // The first import settles it even when it finds nothing (see `limit`).
    if (added.length || !this.until) this.until = Math.max(this.until, until);
    return { added, already, recorded, straddling };
  }

  /**
   * The import as a usage history, on this process's local days, for
   * UsageHistory.insights() to count or to report beside its own.
   *
   * `coversFrom` is where the recorded history covers from, on this proxy or on
   * any other it is summed with. It can be earlier than it was at import (a state file
   * restored from a backup, a linked machine that began sooner), and what a
   * proxy has recorded wins: a slot it may cover any part of is left out.
   * @param {number|null} coversFrom
   * @param {{ now?: () => number }} [opts]
   */
  toHistory(coversFrom, { now = Date.now } = {}) {
    const history = new UsageHistory({ now });
    const until = coversFrom == null ? Infinity : coversFrom - IMPORT_MARGIN_MS;
    for (const [slot, rows] of this.slots) {
      const start = slot * SLOT_MS;
      if (start >= until || (start + SLOT_MS > until && this.until > until)) continue;
      for (const { provider, model, tally } of rows.values()) history.book(start, { provider, account: IMPORTED_ACCOUNT, model, tally, imported: true });
    }
    return history;
  }

  /** @returns {SavedImport} */
  toJSON() {
    /** @type {Record<string, string>} */
    const slots = {};
    for (const [slot, rows] of [...this.slots].sort((a, b) => a[0] - b[0])) {
      slots[slot] = JSON.stringify([...rows.values()].map(({ provider, model, tally: t }) =>
        /** @type {SlotRow} */ ([provider, model, t.requests, t.input, t.output, t.cacheRead, t.cacheWrite])));
    }
    return { v: SAVED_VERSION, source: 't3', until: this.until, slots, ids: [...this.ids].join('') };
  }

  /**
   * Strict, unlike the state file's restore: a file read as empty would let
   * the next import write over it.
   * @param {unknown} saved
   */
  static fromJSON(saved) {
    const s = /** @type {Partial<SavedImport>|null} */ (saved);
    if (!s || typeof s !== 'object' || s.v !== SAVED_VERSION) throw new UsageImportError('not a usage import this version can read');
    if (typeof s.until !== 'number' || !s.slots || typeof s.slots !== 'object' || typeof s.ids !== 'string' || s.ids.length % ID_LENGTH) {
      throw new UsageImportError('a damaged usage import');
    }
    const out = new UsageImport();
    let requests = 0;
    out.until = s.until;
    for (let i = 0; i < s.ids.length; i += ID_LENGTH) out.ids.add(s.ids.slice(i, i + ID_LENGTH));
    for (const [slot, text] of Object.entries(s.slots)) {
      let rows;
      try { rows = JSON.parse(text); } catch { rows = null; }
      if (!Number.isInteger(Number(slot)) || !Array.isArray(rows)) throw new UsageImportError('a damaged usage import');
      for (const r of rows) {
        if (!Array.isArray(r) || typeof r[0] !== 'string' || typeof r[1] !== 'string' || !Number.isSafeInteger(r[2]) || r[2] < 1) throw new UsageImportError('a damaged usage import');
        out._add(Number(slot), r[0], r[1], { requests: r[2], input: count(r[3]), output: count(r[4]), cacheRead: count(r[5]), cacheWrite: count(r[6]) });
        requests += r[2];
      }
    }
    // Every response in the rows has its id, and one without would be taken
    // in, and counted, a second time.
    if (requests !== out.ids.size) throw new UsageImportError('a damaged usage import');
    return out;
  }
}

/**
 * The import saved at `path`, or null when there is none.
 * @param {string} path
 */
export async function loadUsageImport(path) {
  let text;
  try { text = await readFile(path, 'utf-8'); } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') return null;
    throw new UsageImportError(`cannot read ${path}: ${/** @type {Error} */ (err).message}`);
  }
  try { return UsageImport.fromJSON(JSON.parse(text)); } catch (err) {
    throw new UsageImportError(`${path} is ${err instanceof UsageImportError ? err.message : 'not valid JSON'}`);
  }
}

/**
 * @param {string} path
 * @param {UsageImport} imported
 */
export async function saveUsageImport(path, imported) {
  await writeJsonAtomic(path, imported.toJSON(), { space: 0 });
}

/** @param {string} path */
export async function removeUsageImport(path) {
  await rm(path, { force: true });
}

/**
 * The import for a running server: read again only when the file has changed,
 * so an import or an undo shows on the next read without a restart. A file
 * that cannot be used is reported once and counts as none.
 * @param {string} path
 * @param {{ warn?: (message: string) => void }} [opts]
 * @returns {() => Promise<UsageImport|null>}
 */
export function createUsageImportReader(path, { warn = message => console.error(`[TeamClaude] ${message}`) } = {}) {
  /** @type {string|null} */
  let version = null;
  /** @type {UsageImport|null} */
  let held = null;
  return async () => {
    /** @type {string} */
    let current;
    try {
      const s = await stat(path);
      current = `${s.ino}:${s.mtimeMs}:${s.size}`;
    } catch {
      version = null;
      return held = null;
    }
    if (current !== version) {
      try {
        const read = await loadUsageImport(path);
        // One that found nothing only marks where later ones are to stop.
        held = read?.ids.size ? read : null;
      } catch (err) {
        warn(`Imported usage left out: ${/** @type {Error} */ (err).message}`);
        held = null;
      }
      version = current;
    }
    return held;
  };
}
