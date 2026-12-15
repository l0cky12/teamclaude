// Claude usage readings shared between linked instances (peers.js).
//
// Anthropic's usage endpoint allows about one read per access token every two
// minutes, and every machine holding that token shares the allowance (#97's premise test).
// Linked instances usually hold the same accounts with the same tokens, so
// when each probes on its own clock, the first one to read takes the slot and
// the others get 429 for as long as it keeps reading. Each proxy therefore
// publishes the last reading it holds for each Claude account at
// GET /teamclaude/usage-readings, and its prober asks the linked machines for
// theirs before reading upstream (prober.js). A reading under
// SHARED_READING_FRESH_MS old is used instead of a read of its own.
//
// A reading carries the time it was first read upstream, and keeps it when a
// machine passes on a copy, so a copy never looks newer than its source and
// two machines cannot hand one reading back and forth as new. No machine is
// chosen to read: whichever finds no fresh copy reads for itself, so when the
// one doing the reads goes offline, the next to look takes over.
//
// Only the normalized usage object is shared, never the raw payload: the raw
// payload holds the handles that spend a banked reset (oauth.js
// normalizeUsagePayload), and no token or credential is ever part of it.

import { peerRequest } from './peers.js';

// How old a shared reading may be and still stand in for a read of our own.
// The endpoint's allowance is about one read per two minutes, and a peer on a
// 120-second probe holds readings up to that old plus its cycle's length.
export const SHARED_READING_FRESH_MS = 3 * 60_000;
export const PEER_READINGS_TTL_MS = 15_000;
const PEER_TIMEOUT_MS = 3_000;
const MAX_CLOCK_SKEW_MS = 60_000;

/**
 * @typedef {{ accountUuid: string, orgUuid: string|null, orgName: string|null, readAt: number, usage: Record<string, any> }} SharedReading
 * @typedef {SharedReading & { peer: string }} PeerReading
 */

/**
 * Whether a shared reading is of this account: the same Anthropic account in
 * the same organization. Stricter than identity.js sameIdentity, which treats
 * an unknown organization as a match: a reading applied to the wrong account
 * shows one account's usage on another, so an org that cannot be compared is
 * no match.
 * @param {{ accountUuid?: string|null, orgUuid?: string|null, orgName?: string|null }} account
 * @param {{ accountUuid: string, orgUuid: string|null, orgName: string|null }} reading
 */
export function readingMatches(account, reading) {
  if (!account.accountUuid || account.accountUuid !== reading.accountUuid) return false;
  if (account.orgUuid && reading.orgUuid) return account.orgUuid === reading.orgUuid;
  if (account.orgName && reading.orgName) return account.orgName === reading.orgName;
  return false;
}

/**
 * The readings in a peer's /teamclaude/usage-readings reply that are well
 * formed. Anything else is dropped one entry at a time, so one bad row never
 * costs the rest.
 * @param {unknown} body  the parsed reply
 * @param {number} now
 * @returns {SharedReading[]}
 */
export function parseSharedReadings(body, now) {
  const rows = /** @type {any} */ (body)?.readings;
  if (!Array.isArray(rows)) return [];
  /** @type {SharedReading[]} */
  const out = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const { accountUuid, orgUuid, orgName, readAt, usage } = row;
    if (typeof accountUuid !== 'string' || !accountUuid) continue;
    if (!Number.isFinite(readAt) || readAt > now + MAX_CLOCK_SKEW_MS) continue;
    if (!usage || typeof usage !== 'object' || Array.isArray(usage) || 'error' in usage) continue;
    out.push({
      accountUuid,
      orgUuid: typeof orgUuid === 'string' && orgUuid ? orgUuid : null,
      orgName: typeof orgName === 'string' && orgName ? orgName : null,
      readAt: Math.min(readAt, now),
      usage,
    });
  }
  return out;
}

/**
 * Ask every linked machine for its readings, in parallel. A peer that is
 * down, slow, refuses the key or runs a version without the route adds
 * nothing; the rest still count.
 * @param {import('./peers.js').Peer[]} peers
 * @param {{ request?: typeof peerRequest, timeoutMs?: number, now?: () => number }} [opts]
 * @returns {Promise<PeerReading[]>}
 */
export async function readPeerUsage(peers, { request = peerRequest, timeoutMs = PEER_TIMEOUT_MS, now = Date.now } = {}) {
  const replies = await Promise.all(peers.map(async (peer) => {
    try {
      const { status, body } = await request(peer, 'usage-readings', { timeoutMs });
      if (status !== 200) return [];
      return parseSharedReadings(JSON.parse(body.toString('utf8')), now()).map(r => ({ ...r, peer: peer.name }));
    } catch {
      return [];
    }
  }));
  return replies.flat();
}

/**
 * The freshest reading of this account among the peers' that is newer than
 * `since` and younger than SHARED_READING_FRESH_MS, or null.
 * @param {PeerReading[]} readings
 * @param {any} account
 * @param {{ since: number, now: number }} opts
 * @returns {PeerReading|null}
 */
export function freshestReading(readings, account, { since, now }) {
  /** @type {PeerReading|null} */
  let best = null;
  for (const r of readings) {
    if (r.readAt <= since || now - r.readAt >= SHARED_READING_FRESH_MS) continue;
    if (!readingMatches(account, r)) continue;
    if (!best || r.readAt > best.readAt) best = r;
  }
  return best;
}
