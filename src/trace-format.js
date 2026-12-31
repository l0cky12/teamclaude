// What a trace is, shared by the collector, the hub and the per-app adapters.
//
// A conversation is one session file: a chat, or a helper (subagent) the chat
// started, which names its parent. Its steps come from the lines of that file.
// An adapter reads one line at a time and says what it adds to which step, so
// a step whose start and end are lines apart (a tool call and its result) is
// built by merging, and reading a line twice gives the same step.
//
// Where a trace leaves TeamClaude as JSON it uses the names of OpenTelemetry's
// GenAI conventions. Those are still in development and rename things, so the
// version is pinned here and written into every export.

import { createHash } from 'node:crypto';

export const SEMCONV = 'https://github.com/open-telemetry/semantic-conventions-genai/tree/v0.1.0';

/** Raised when an adapter reads something differently: the hub then rebuilds its steps from the stored lines. */
export const READER_VERSION = 1;

/** @typedef {'claude'|'codex'|'grok'} App */
/** @typedef {'user'|'model'|'tool'|'error'|'event'} StepKind */
/** @typedef {'ok'|'error'|'denied'|'interrupted'} StepStatus */
/** Tokens. `input` is what was read outside the cache; `reasoning` is part of `output`.
 * @typedef {{ input: number, output: number, cacheRead: number, cacheWrite: number, reasoning: number }} StepUsage */
/** @typedef {{ part: 'input'|'output'|'thinking', text: string }} StepText */
/**
 * What one line says about one step. Absent fields leave the step as it is.
 * @typedef {{ id: string, kind: StepKind, parent?: string, name?: string, start?: number, end?: number,
 *   model?: string, effort?: string, status?: StepStatus, error?: string, usage?: StepUsage, texts?: StepText[] }} StepPatch
 */
/** @typedef {{ title?: string, cwd?: string, parent?: string, parentStep?: string, prs?: string[] }} Facts */
/** What one line holds. `unknown` names a record type the adapter has no rule for.
 * @typedef {{ steps?: StepPatch[], facts?: Facts, unknown?: string }} Reading */
/** What an adapter remembers between lines. Stored as JSON next to the position in the file.
 * @typedef {Record<string, any>} ReadState */
/** @typedef {{ conversation: string, parent?: string }} Identity */
/** `beside` reads what the app keeps in other files. Null means one that belongs there is missing or half written.
 * @typedef {{
 *   app: App,
 *   provider: string,
 *   roots: (home: string) => string[],
 *   identify: (relative: string) => Identity|null,
 *   beside: (file: string) => Facts|null,
 *   touched: (record: any) => unknown[],
 *   read: (record: any, at: number, state: ReadState) => Reading,
 * }} Adapter
 */

/** The head of an append: which file, and which of its bytes the lines came from.
 * @typedef {{ app: App, conversation: string, start: number, end: number, before: string, after: string,
 *   rules: string, withheld: number, beside: string, reset?: boolean, facts?: Facts }} AppendHead `withheld` counts the texts an excluded folder kept out; `beside` is a mark of `facts`. No lines, and an end at the start, sends only new facts. */
/** One line of a session file and the byte it starts at there.
 * @typedef {{ at: number, text: string }} Line */

/** The largest single line taken. A longer one is replaced by a note of its size. */
export const MAX_LINE_BYTES = 64 * 1024 * 1024;
/** What an unpacked append may hold: one line of the largest size, plus its head. */
export const MAX_APPEND_BYTES = MAX_LINE_BYTES * 2;
/** The record that stands in for a line over MAX_LINE_BYTES. */
export const OVERSIZE = 'teamclaude.oversize';

const MARK_BYTES = 1024;

/**
 * A short hash of the bytes just before a position. If they changed, the file
 * was replaced and the position means nothing.
 * @param {Buffer} bytes  the file up to the position, or at least its last 1024 bytes
 */
export function markOf(bytes) {
  return createHash('sha256').update(bytes.subarray(Math.max(0, bytes.length - MARK_BYTES))).digest('hex').slice(0, 24);
}
markOf.bytes = MARK_BYTES;

/** @param {Line[]} lines */
export function packLines(lines) {
  return lines.map(l => `${l.at} ${l.text}\n`).join('');
}

/** @param {string} packed @returns {Line[]} */
export function unpackLines(packed) {
  const out = [];
  for (const row of packed.split('\n')) {
    if (!row) continue;
    const gap = row.indexOf(' ');
    const at = Number(row.slice(0, gap));
    if (gap < 1 || !Number.isSafeInteger(at) || at < 0) throw new Error('A stored line has no position');
    out.push({ at, text: row.slice(gap + 1) });
  }
  return out;
}

/** @param {AppendHead} head @param {Line[]} lines */
export function encodeAppend(head, lines) {
  return `${JSON.stringify(head)}\n${packLines(lines)}`;
}

/** @param {string} body @returns {{ head: any, lines: Line[] }} */
export function decodeAppend(body) {
  const cut = body.indexOf('\n');
  if (cut < 0) throw new Error('No head');
  return { head: JSON.parse(body.slice(0, cut)), lines: unpackLines(body.slice(cut + 1)) };
}

/** Milliseconds from any of the time forms the apps write, or undefined.
 * @param {unknown} value */
export function timeOf(value) {
  const n = typeof value === 'number' ? (value < 1e11 ? value * 1000 : value) : Date.parse(String(value ?? ''));
  return n > 1e12 ? Math.round(n) : undefined;
}

/** @param {unknown} value */
export function asText(value) {
  return typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value);
}

/** Texts that say something, in order. @param {[StepText['part'], unknown][]} parts @returns {StepText[]} */
export function textsOf(parts) {
  return parts.flatMap(([part, value]) => { const text = asText(value); return text ? [{ part, text }] : []; });
}

/**
 * What went wrong, as one of a few words, from an HTTP status and the app's own label.
 * @param {number|undefined} status @param {string} [label]
 */
export function errorType(status, label = '') {
  if (status === 429 || /rate.?limit|usage.?limit|exhausted/i.test(label)) return 'limit';
  if (status === 529 || /overload/i.test(label)) return 'overloaded';
  if (status === 401 || status === 403 || /auth/i.test(label)) return 'sign_in';
  if (status === 404 || /not_found/i.test(label)) return 'model_not_found';
  if (status && status >= 500) return 'server';
  if (!status || /network|connect|timeout|stream/i.test(label)) return 'connection';
  return 'other';
}
