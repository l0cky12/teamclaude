// Insights for every machine at once: this proxy's usage history added to
// that of each linked instance (peers.js), for the dashboard's "All machines"
// view.
//
// Each proxy keeps only its own history (usage-history.js), so the sum is
// made when it is read: GET /teamclaude/insights?scope=all asks every peer for
// its own insights over the same range, in parallel, and adds the replies to
// this machine's. The peers are asked for their LOCAL view, never theirs with
// scope=all, so a ring of linked instances cannot ask itself in circles, and
// no machine's tokens are counted twice.
//
// The buckets are lined up by key. Hours are epoch hours and line up exactly.
// Days are each machine's local calendar day, so two machines in different
// time zones put a late-evening request on different days; the sum is right
// for the range, and per day it is as right as the zones are close. A bucket
// a peer has and this machine's axis does not (its clock is ahead across a
// day boundary) is left out of the series but still counted in the totals.
//
// A peer that cannot be read is listed with why, and the rest are summed
// without it: one laptop asleep should not blank the page.
//
// Nor should it slow the page. A machine that is off, or on a network that
// drops packets, answers only when its timeout runs out, and the sum used to
// wait for that on every read: eight seconds to open the page. A FleetCache
// (one per proxy) keeps each peer's last answer instead. A fresh one is
// reused, a failure is remembered for a while rather than asked again, and
// an answer that is not back within a short grace is read on in the
// background while the sum goes on without it (state `pending`; the page asks
// again in a moment). Without a cache every read asks every peer and waits.
//
// History imported from T3 Code (usage-import.js) is what RAN on a machine,
// and a machine's work may have gone through another's proxy, which recorded
// it. One proxy's import can so hold what another recorded. In the sum an
// import therefore counts only up to where the first of the machines counted
// began recording, not up to where its own did. That moment is known only
// once the peers have answered, so those with an import are asked twice:
// for their recorded history, then again with the moment.

import { peerRequest } from './peers.js';
import { dayKey, earliest } from './usage-history.js';

/** @typedef {import('./usage-history.js').Insights} Insights */
/** @typedef {import('./usage-history.js').Tally} Tally */
/** @typedef {import('./peers.js').Peer} Peer */
/**
 * One machine in the sum. `state` is `ok` when its insights were read, else
 * why not: `pending` (still being read; see FleetCache), `unreachable`,
 * `refused` (its key in `peers` is wrong), `outdated` (a proxy that keeps no
 * history) or `error`.
 * @typedef {{
 *   name: string, self: boolean, state: 'ok'|'pending'|'unreachable'|'refused'|'outdated'|'error', error?: string,
 *   since: number|null, tokens: number, requests: number, cost: number, unpricedTokens: number, values: number[],
 * }} FleetInstance
 * `splitDetail` is false when a machine counted is too old to send each
 * provider's and account's requests and cost per bucket: the sum of those
 * series would draw its share as nothing, so the page draws one series.
 * @typedef {Insights & { scope: 'all', instances: FleetInstance[], splitDetail: boolean }} FleetInsights
 */

/** How long one peer gets to answer before the sum goes on without it. */
export const FLEET_PEER_TIMEOUT_MS = 8_000;
/** How long a peer's answer is reused before the next read asks it again. */
export const FLEET_FRESH_MS = 30_000;
/** How long a read waits for a peer it has no fresh answer from. */
export const FLEET_GRACE_MS = 150;
/** How long a failed peer is left alone before it is asked again. */
export const FLEET_RETRY_MS = 15_000;

/**
 * The scope a GET /teamclaude/insights URL asks for: `all` for every linked
 * machine, else this one. Lenient, like insightsRange.
 * @param {string|undefined} url
 */
export function insightsScope(url) {
  const q = String(url || '').split('?')[1] || '';
  return new URLSearchParams(q).get('scope') === 'all' ? 'all' : 'local';
}

/** @param {unknown} v */
function num(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}

/** @param {any} t */
function tokensOf(t) {
  return num(t?.input) + num(t?.output) + num(t?.cacheRead) + num(t?.cacheWrite);
}

/**
 * Ask one peer for its own insights over `range`. `more` is further query
 * parameters about its imported history.
 * @param {Peer} peer
 * @param {string} range
 * @param {string} more
 * @param {typeof peerRequest} request
 * @param {number} timeoutMs
 * @returns {Promise<{ data: Insights|null, state: FleetInstance['state'], error?: string }>}
 */
async function readPeer(peer, range, more, request, timeoutMs) {
  let out;
  try {
    out = await request(peer, 'insights?range=' + encodeURIComponent(range) + more, { timeoutMs });
  } catch (err) {
    return { data: null, state: 'unreachable', error: /** @type {Error} */ (err).message };
  }
  if (out.status === 401 || out.status === 403) return { data: null, state: 'refused', error: `refused (${out.status}); check its key in peers` };
  if (out.status === 404) return { data: null, state: 'outdated', error: 'runs a proxy that keeps no usage history' };
  if (out.status !== 200) return { data: null, state: 'error', error: `answered ${out.status}` };
  let data;
  try { data = JSON.parse(out.body.toString('utf8')); } catch { return { data: null, state: 'error', error: 'answered something that is not JSON' }; }
  // A peer answers for the range it was asked, or names the one it did. A
  // different one cannot be added bucket for bucket.
  if (!data || typeof data !== 'object' || data.range !== range || !Array.isArray(data.buckets)) {
    return { data: null, state: 'error', error: 'answered for a different range' };
  }
  return { data, state: 'ok' };
}


/**
 * @typedef {{ data: Insights|null, state: FleetInstance['state'], error?: string }} PeerRead
 * @typedef {{ read?: PeerRead, at: number, inflight?: Promise<PeerRead> }} CacheEntry
 */

/**
 * What each peer last answered, per range, so a read does not have to wait for
 * the peers. One lives as long as the proxy; a peer is told apart by its name
 * and address, so editing `peers` in the config starts it over.
 */
export class FleetCache {
  /** @param {{ now?: () => number, freshMs?: number, graceMs?: number, retryMs?: number }} [opts] */
  constructor({ now = Date.now, freshMs = FLEET_FRESH_MS, graceMs = FLEET_GRACE_MS, retryMs = FLEET_RETRY_MS } = {}) {
    /** @type {Map<string, CacheEntry>} */
    this.entries = new Map();
    /**
     * Peers whose last read failed, by name and address: a machine that is
     * off is off for every range, so a range not yet read does not wait to
     * find that out again.
     * @type {Map<string, { read: PeerRead, at: number }>}
     */
    this.down = new Map();
    this.now = now;
    this.freshMs = freshMs;
    this.graceMs = graceMs;
    this.retryMs = retryMs;
  }

  /**
   * `peer`'s insights over `range`: the cached answer while it is fresh (or,
   * for a failure, while it is too soon to ask again), else a read that is
   * waited for at most the grace. A read that outlasts it carries on and lands
   * in the cache for the next one; this one gets the last answer if there was
   * one, or `pending`. A peer that has just failed is not asked, or waited
   * for, at all until its cooldown is over.
   * @param {Peer} peer
   * @param {string} range  what was asked for: answers are kept apart by it
   * @param {(peer: Peer, range: string) => Promise<PeerRead>} fetch  one real read
   * @returns {Promise<PeerRead>}
   */
  async read(peer, range, fetch) {
    const who = `${peer.name}\u0000${peer.url}`;
    const key = `${who}\u0000${range}`;
    let entry = this.entries.get(key);
    if (!entry) this.entries.set(key, entry = { at: 0 });
    const age = this.now() - entry.at;
    if (entry.read && age < (entry.read.state === 'ok' ? this.freshMs : this.retryMs)) return entry.read;
    // A machine that has just failed is off for every range: it is left
    // alone until the cooldown ends, not asked again for each range opened.
    const down = this.down.get(who);
    if (down && this.now() - down.at < this.retryMs) return down.read;
    if (!entry.inflight) {
      const e = entry;
      const started = this.now();
      /** @param {PeerRead} read */
      const land = read => {
        e.read = read;
        e.at = started;
        if (read.state === 'ok') this.down.delete(who);
        else if (read.state !== 'pending') this.down.set(who, { read, at: started });
        return read;
      };
      e.inflight = fetch(peer, range).then(land, err =>
        // fetch is readPeer, which catches. Anything else is a bug that
        // must not leave the peer pending for ever.
        land({ data: null, state: 'error', error: /** @type {Error} */ (err).message })
      ).finally(() => { e.inflight = undefined; });
    }
    /** @type {ReturnType<typeof setTimeout>|undefined} */
    let timer;
    const late = new Promise(resolve => { timer = setTimeout(() => resolve(null), this.graceMs); });
    try {
      const got = await Promise.race([entry.inflight, late]);
      if (got) return got;
    } finally {
      clearTimeout(timer);
    }
    // Still out. The last answer is real history even if it is a little old;
    // with none, say it is on its way rather than that the peer is down.
    return entry.read ?? down?.read ?? { data: null, state: 'pending' };
  }
}

/**
 * This machine's insights plus every peer's. Read now, and waited for, unless
 * a `cache` is given (the proxy's own).
 *
 * `local` gives this machine's insights over `range`, taking its imported
 * history only from before the moment it is passed (null: its own limit).
 * `coversFrom` is where this machine's recorded history covers from
 * (UsageHistory.coversFrom). `imported` counts imported
 * history in the figures, here and on the peers.
 * @param {{
 *   range: string, local: (importedBefore: number|null) => Insights, coversFrom: number|null, imported?: boolean,
 *   selfName: string, peers: Peer[], request?: typeof peerRequest, timeoutMs?: number, cache?: FleetCache,
 * }} opts
 * @returns {Promise<FleetInsights>}
 */
export async function fleetInsights({ range, local, coversFrom, imported = false, selfName, peers, request = peerRequest, timeoutMs = FLEET_PEER_TIMEOUT_MS, cache }) {
  /** @param {Peer} p @param {string} more */
  const ask = (p, more) => cache
    ? cache.read(p, range + more, q => readPeer(q, range, more, request, timeoutMs))
    : readPeer(p, range, more, request, timeoutMs);
  let recorded = await Promise.all(peers.map(p => ask(p, '')));
  // Null is an answer: nothing recorded. `since` is then the import's, which
  // must not limit itself. Only a peer too old to say has it stand in.
  /** @param {Insights|null} d */
  const start = d => (d?.coversFrom === undefined ? d?.since : d.coversFrom) ?? null;
  // Where each machine in the sum covers from, this one first. Only those in
  // it count: what one that cannot be read has recorded is not there to be
  // counted twice.
  let starts = [coversFrom, ...recorded.map(r => r.state === 'ok' ? start(r.data) : null)];
  const firstOf = () => starts.reduce((a, b) => earliest(a, b), null);
  let first = firstOf();
  /** @type {Insights} */
  let mine;
  // Each further round has a peer fewer, or a start that moved back because a
  // long response ended meanwhile. The bound is for a peer that never settles:
  // the last round leaves all imports out, as no limit is known to hold.
  for (let rounds = peers.length + 3; ; rounds--) {
    const read = await Promise.all(recorded.map(async (r, i) => {
      // A peer with no import, or from before there were any, has said it all.
      if (r.state !== 'ok' || !r.data?.imported || (!imported && start(r.data) === first)) return r;
      const again = await ask(peers[i], (first == null ? '' : `&importedBefore=${first}`) + (imported ? '&imported=1' : ''));
      // Not counting imports, the recorded figures stand by themselves; only
      // the note of how much was imported has to wait for the second answer.
      return imported || again.state === 'ok' ? again : { ...r, data: { ...r.data, imported: undefined } };
    }));
    recorded = read;
    mine = local(first);
    // The limit has to hold for the answers that are summed, not for the ones
    // it was worked out from. A peer lost since is out of the sum and no longer
    // limits the others.
    starts = [mine, ...read.map(r => r.state === 'ok' ? r.data : null)].map((d, i) => d && earliest(starts[i], start(d)));
    const now = firstOf();
    if (now === first || rounds === 0) break;
    first = rounds === 1 ? 1 : now;
  }
  return mergeInsights([
    { name: selfName, self: true, state: 'ok', data: mine },
    ...peers.map((p, i) => ({ name: p.name, self: false, ...recorded[i] })),
  ]);
}

/**
 * Add several machines' insights for one range into one. The first part is
 * this machine, and its buckets are the axis, except for `all`, whose axis
 * is every day any machine has, since each starts on its own first day.
 * @param {{ name: string, self: boolean, state: FleetInstance['state'], error?: string, data: Insights|null }[]} parts
 * @returns {FleetInsights}
 */
export function mergeInsights(parts) {
  const local = /** @type {Insights} */ (parts[0].data);
  const ok = parts.filter(p => p.state === 'ok' && p.data);
  /** @type {(string|number)[]} */
  let buckets = local.buckets.slice();
  if (local.range === 'all') {
    const all = new Set(buckets);
    for (const p of ok) for (const b of /** @type {Insights} */ (p.data).buckets) all.add(b);
    buckets = [...all].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
  }
  const n = buckets.length;
  const at = new Map(buckets.map((b, i) => [b, i]));
  const zeros = () => /** @type {number[]} */ (new Array(n).fill(0));

  const totals = { requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const requests = zeros();
  const kinds = { cacheRead: zeros(), cacheWrite: zeros(), input: zeros(), output: zeros() };
  const cost = { total: 0, values: zeros(), previous: /** @type {number|null} */ (0), unpricedTokens: 0 };
  /** @type {Tally|null} */
  let previous = { requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  /** @type {number|null} */
  let since = null;
  /** @type {string|null} */
  let sinceDay = null;
  /** @typedef {import('./usage-history.js').Series} Series */
  /** @type {Map<string, Series>} */
  const providers = new Map();
  /** @type {Map<string, Series & { account: string, imported?: boolean }>} */
  const accounts = new Map();
  let splitDetail = true;
  /** @type {import('./usage-history.js').ImportedSummary|undefined} */
  let imported;
  /** @returns {Omit<Series, 'provider'>} */
  const series = () => ({ tokens: 0, cost: 0, values: zeros(), requestValues: zeros(), costValues: zeros(), requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  /** @type {Map<string, any>} */
  const models = new Map();
  /** @type {FleetInstance[]} */
  const instances = [];

  for (const part of parts) {
    /** @type {FleetInstance} */
    const inst = { name: part.name, self: part.self, state: part.state, since: null, tokens: 0, requests: 0, cost: 0, unpricedTokens: 0, values: zeros() };
    if (part.error) inst.error = part.error;
    instances.push(inst);
    const d = /** @type {any} */ (part.data);
    if (part.state !== 'ok' || !d) continue;
    // Where each of this machine's buckets lands on the axis, or -1.
    const map = (Array.isArray(d.buckets) ? d.buckets : []).map((/** @type {string|number} */ b) => at.get(b) ?? -1);
    /** @param {unknown} vals @param {number[]} into */
    const addSeries = (vals, into) => {
      if (!Array.isArray(vals)) return;
      vals.forEach((v, j) => { const i = map[j]; if (i >= 0) into[i] += num(v); });
    };
    const t = d.totals || {};
    for (const k of /** @type {const} */ (['requests', 'input', 'output', 'cacheRead', 'cacheWrite'])) totals[k] += num(t[k]);
    inst.tokens = tokensOf(t);
    inst.requests = num(t.requests);
    inst.since = typeof d.since === 'number' ? d.since : null;
    if (inst.since != null && (since == null || inst.since < since)) since = inst.since;
    // Each machine's first day by its own clock: in different time zones the
    // earliest instant is not always the earliest day on the axis. So the sum's
    // since (hourly ranges) and sinceDay (daily ranges) may come from different
    // machines, and each is right for the ranges that read it.
    const firstDay = typeof d.sinceDay === 'string' ? d.sinceDay : inst.since != null ? dayKey(inst.since) : null;
    if (firstDay != null && (sinceDay == null || firstDay < sinceDay)) sinceDay = firstDay;
    addSeries(d.requests, requests);
    for (const k of /** @type {const} */ (['cacheRead', 'cacheWrite', 'input', 'output'])) {
      addSeries(d.kinds?.[k], kinds[k]);
      addSeries(d.kinds?.[k], inst.values);
    }
    // A machine that records nothing yet spent nothing in either period, so
    // it cannot hold back the comparison. One that recorded part of the
    // earlier period can: what it spent there is unknown, and the sum
    // without it would read as growth.
    if (inst.since != null) {
      if (d.previous && previous) {
        for (const k of /** @type {const} */ (['requests', 'input', 'output', 'cacheRead', 'cacheWrite'])) previous[k] += num(d.previous[k]);
      } else previous = null;
    }
    // A peer older than the cost estimate sends none: its tokens are counted
    // as unpriced rather than as free.
    if (d.cost && typeof d.cost === 'object') {
      inst.cost = num(d.cost.total);
      inst.unpricedTokens = num(d.cost.unpricedTokens);
      addSeries(d.cost.values, cost.values);
      if (cost.previous != null && inst.since != null) cost.previous += num(d.cost.previous);
    } else {
      inst.unpricedTokens = inst.tokens;
    }
    cost.total += inst.cost;
    cost.unpricedTokens += inst.unpricedTokens;
    if (d.imported && typeof d.imported === 'object') {
      const im = d.imported;
      imported ??= { included: local.imported?.included ?? im.included === true, since: null, sinceDay: null, requests: 0, tokens: 0, cost: 0, unpricedTokens: 0 };
      if (typeof im.since === 'number' && (imported.since == null || im.since < imported.since)) imported.since = im.since;
      if (typeof im.sinceDay === 'string' && (imported.sinceDay == null || im.sinceDay < imported.sinceDay)) imported.sinceDay = im.sinceDay;
      for (const k of /** @type {const} */ (['requests', 'tokens', 'cost', 'unpricedTokens'])) imported[k] += num(im[k]);
    }

    // A machine from before the per-provider counts sends a provider's
    // tokens and cost only. Its models have always carried their requests
    // and token kinds, so a provider's are summed from those instead of
    // being counted as zero, which would halve its requests and double its
    // cost per request in the Providers table.
    /** @type {Map<string, Record<string, number>>} */
    const fromModels = new Map();
    for (const m of Array.isArray(d.models) ? d.models : []) {
      let t = fromModels.get(m.provider);
      if (!t) fromModels.set(m.provider, t = { requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
      for (const k of Object.keys(t)) t[k] += num(m[k]);
    }
    /** @param {Omit<Series, 'provider'>} e @param {any} r @param {Record<string, number>|undefined} [fallback] */
    const addRow = (e, r, fallback) => {
      if (!Array.isArray(r.requestValues) || !Array.isArray(r.costValues)) splitDetail = false;
      e.tokens += num(r.tokens);
      e.cost += num(r.cost);
      const counts = typeof r.requests !== 'number' && fallback ? fallback : r;
      for (const k of /** @type {const} */ (['requests', 'input', 'output', 'cacheRead', 'cacheWrite'])) e[k] += num(counts[k]);
      addSeries(r.values, e.values);
      addSeries(r.requestValues, e.requestValues);
      addSeries(r.costValues, e.costValues);
    };
    for (const p of Array.isArray(d.providers) ? d.providers : []) {
      let e = providers.get(p.provider);
      if (!e) providers.set(p.provider, e = { provider: p.provider, ...series() });
      addRow(e, p, fromModels.get(p.provider));
    }
    // Accounts by provider and name: an account synced to several machines
    // (credential-sync.js) is one account, spending on each of them.
    for (const a of Array.isArray(d.accounts) ? d.accounts : []) {
      const key = a.provider + '\u0000' + a.account + (a.imported ? '\u0000imported' : '');
      let e = accounts.get(key);
      if (!e) accounts.set(key, e = { provider: a.provider, account: a.account, ...(a.imported ? { imported: true } : {}), ...series() });
      addRow(e, a);
    }
    for (const m of Array.isArray(d.models) ? d.models : []) {
      const key = m.provider + '\u0000' + m.model;
      let e = models.get(key);
      if (!e) models.set(key, e = { provider: m.provider, model: m.model, tokens: 0, requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: null, pricedRequests: 0 });
      e.tokens += num(m.tokens);
      e.requests += num(m.requests);
      e.input += num(m.input);
      e.output += num(m.output);
      e.cacheRead += num(m.cacheRead);
      e.cacheWrite += num(m.cacheWrite);
      // A machine that could not price the model (too old for the estimate,
      // or an older price table) adds requests the cost does not cover.
      if (typeof m.cost === 'number') {
        e.cost = (e.cost ?? 0) + num(m.cost);
        e.pricedRequests += typeof m.pricedRequests === 'number' ? m.pricedRequests : num(m.requests);
      }
    }
  }
  // `all` has nothing before it, on any machine, and a fleet that has
  // recorded nothing has no earlier period either.
  if (local.range === 'all' || since == null) previous = null;
  if (previous == null) cost.previous = null;

  /** @param {{ tokens: number }} x @param {{ tokens: number }} y */
  const byTokens = (x, y) => y.tokens - x.tokens;
  return {
    range: local.range,
    unit: local.unit,
    buckets,
    since,
    sinceDay,
    totals,
    previous,
    requests,
    kinds,
    cost,
    providers: [...providers.values()].sort(byTokens),
    accounts: [...accounts.values()].sort(byTokens),
    models: [...models.values()].sort(byTokens),
    scope: 'all',
    instances,
    splitDetail,
    ...(imported ? { imported } : {}),
  };
}
