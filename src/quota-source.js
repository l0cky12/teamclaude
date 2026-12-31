// The pool's limits in the shape T3 Code reads (GET /teamclaude/quota-source).
//
// T3 Code's Usage page can show limits from any address that answers its "HTTP
// quota source" format: accounts, each with percentage windows and a reset
// time. The accounts here are not the configured ones but one per provider, so
// a pool of twenty Claude accounts is one entry instead of twenty.
//
// The percentage is a plain average. /teamclaude/quota weights by plan size,
// but only the Claude tiers it knows have a weight: a pool of other seats, or
// any Codex or Grok account, would have no figure at all.
//
// T3 rejects the whole reply when one field is out of range, so everything
// here is bounded before it is sent. No account name or email is included.

import { PROVIDERS, providerOf } from './provider.js';

/** @typedef {{ id: string, kind: 'session'|'weekly', label: string, usedPercent: number, resetsAt?: string }} QuotaWindow */
/** @typedef {{ version: 1, accounts: { id: string, label: string, windows: QuotaWindow[] }[] }} QuotaSource */

/** @type {{ id: string, kind: 'session'|'weekly', label: string, used: string, reset: string }[]} */
const WINDOWS = [
  { id: 'five-hour', kind: 'session', label: '5-hour', used: 'unified5h', reset: 'unified5hReset' },
  { id: 'weekly', kind: 'weekly', label: 'Weekly', used: 'unified7d', reset: 'unified7dReset' },
];

/**
 * One window averaged over the accounts that report it, or null when none does.
 * `resetsAt` is the first reset still ahead: when some of the pool comes back,
 * not all of it.
 * @param {Record<string, any>[]} accounts
 * @param {typeof WINDOWS[number]} window
 * @param {number} now
 * @returns {QuotaWindow|null}
 */
function pooledWindow(accounts, window, now) {
  const readings = accounts.map(a => a.quota?.[window.used]).filter(used => Number.isFinite(used));
  if (!readings.length) return null;
  // An account past its limit (extra usage) reads over 1. It has no less left
  // than one at its limit, so it must not weigh more.
  const total = readings.reduce((sum, used) => sum + Math.max(0, Math.min(1, used)), 0);
  const resets = accounts
    .filter(a => Number.isFinite(a.quota?.[window.used]))
    .map(a => a.quota[window.reset])
    .filter(at => Number.isFinite(at) && at > now);
  return {
    id: window.id,
    kind: window.kind,
    label: window.label,
    usedPercent: Math.round(total / readings.length * 1000) / 10,
    ...(resets.length ? { resetsAt: new Date(Math.min(...resets)).toISOString() } : {}),
  };
}

/**
 * The reply of GET /teamclaude/quota-source. A disabled account, and one that
 * needs a new sign-in, is left out: the pool cannot spend what it has left.
 * @param {Record<string, any>[]} accounts The manager's accounts, with expired windows already cleared.
 * @param {number} [now]
 * @returns {QuotaSource}
 */
export function buildQuotaSource(accounts, now = Date.now()) {
  const usable = accounts.filter(a => !a.disabled && a.status !== 'error');
  return {
    version: 1,
    accounts: Object.values(PROVIDERS).flatMap(({ id, label }) => {
      const pool = usable.filter(a => providerOf(a) === id);
      const windows = WINDOWS.flatMap(window => pooledWindow(pool, window, now) ?? []);
      return windows.length ? [{ id, label: id === 'anthropic' ? 'Claude' : label, windows }] : [];
    }),
  };
}
