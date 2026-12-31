// The apps traces are read from. Adding one is a new adapter and a line here.

import { claude } from './trace-claude.js';
import { codex } from './trace-codex.js';
import { grok } from './trace-grok.js';
import { OVERSIZE } from './trace-format.js';

/** @typedef {import('./trace-format.js').Adapter} Adapter */

export const ADAPTERS = [claude, codex, grok];

/** @param {unknown} app @returns {Adapter|undefined} */
export function adapterFor(app) {
  return ADAPTERS.find(a => a.app === app);
}

/**
 * What a stored line says. A line that is not JSON, or that an adapter fails
 * on, is counted like an unknown record: it must not stop the ones after it.
 * @param {Adapter} adapter
 * @param {import('./trace-format.js').Line} line
 * @param {import('./trace-format.js').ReadState} state
 * @returns {import('./trace-format.js').Reading}
 */
export function readLine(adapter, line, state) {
  let record;
  try { record = JSON.parse(line.text); } catch { return { unknown: 'not JSON' }; }
  if (!record || typeof record !== 'object') return { unknown: 'not a record' };
  if (record.type === OVERSIZE) return { unknown: 'too long' };
  try { return adapter.read(record, line.at, state); } catch { return { unknown: `unreadable ${String(record.type).slice(0, 40)}` }; }
}
