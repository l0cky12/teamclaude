// "All machines" on the Insights page (fleet-insights.js): this proxy's usage
// history added to each linked instance's, and GET /teamclaude/insights?scope=all
// reading them over real HTTP.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mergeInsights, fleetInsights, insightsScope, FleetCache } from '../src/fleet-insights.js';
import { UsageHistory, insightsImported, insightsImportedBefore } from '../src/usage-history.js';
import { UsageImport } from '../src/usage-import.js';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { setUpstreamProxy, resolveUpstreamProxy, resetUpstreamProxy } from '../src/upstream-proxy.js';

test.beforeEach(() => setUpstreamProxy(resolveUpstreamProxy({ upstreamProxy: false }, {})));
test.afterEach(() => resetUpstreamProxy());

const usage = (/** @type {Record<string, number>} */ o = {}) => ({ input_tokens: 1_000_000, output_tokens: 0, ...o });

/** A history with one fixed clock, so two of them agree on what today is. */
function history(/** @type {number} */ now) {
  return new UsageHistory({ now: () => now });
}

test('the scope a URL asks for', () => {
  assert.equal(insightsScope('/teamclaude/insights?range=7d&scope=all'), 'all');
  assert.equal(insightsScope('/teamclaude/insights?scope=ALL'), 'local');
  assert.equal(insightsScope('/teamclaude/insights'), 'local');
  assert.equal(insightsScope(undefined), 'local');
});

test('two machines\' insights add up, bucket by bucket, per account and per model', () => {
  const now = Date.now();
  const desk = history(now);
  const server = history(now);
  desk.record({ provider: 'anthropic', account: 'max', model: 'claude-opus-5-5', usage: usage() });
  server.record({ provider: 'anthropic', account: 'max', model: 'claude-opus-5-5', usage: usage() });
  server.record({ provider: 'codex', account: 'chatgpt', model: 'gpt-5', usage: usage() });
  const m = mergeInsights([
    { name: 'desk', self: true, state: 'ok', data: desk.insights('7d') },
    { name: 'server', self: false, state: 'ok', data: JSON.parse(JSON.stringify(server.insights('7d'))) },
  ]);
  assert.equal(m.scope, 'all');
  assert.equal(m.range, '7d');
  assert.equal(m.buckets.length, 7);
  assert.equal(m.totals.requests, 3);
  assert.equal(m.totals.input, 3_000_000);
  assert.equal(m.requests[6], 3);
  assert.equal(m.kinds.input[6], 3_000_000);
  // Opus 5.5 at $4 twice, gpt-5 at $1.25.
  assert.equal(m.cost.total, 9.25);
  assert.equal(m.cost.values[6], 9.25);
  // The same account on two machines is one account.
  assert.deepEqual(m.accounts.map(a => [a.provider, a.account, a.tokens, a.requests, a.cost]),
    [['anthropic', 'max', 2_000_000, 2, 8], ['codex', 'chatgpt', 1_000_000, 1, 1.25]]);
  assert.deepEqual(m.models.map(x => [x.model, x.tokens, x.input, x.cost]),
    [['claude-opus-5-5', 2_000_000, 2_000_000, 8], ['gpt-5', 1_000_000, 1_000_000, 1.25]]);
  assert.deepEqual(m.providers.map(p => [p.provider, p.tokens]), [['anthropic', 2_000_000], ['codex', 1_000_000]]);
  assert.deepEqual(m.instances.map(i => [i.name, i.self, i.state, i.tokens, i.requests, i.cost, i.values[6]]),
    [['desk', true, 'ok', 1_000_000, 1, 4, 1_000_000], ['server', false, 'ok', 2_000_000, 2, 5.25, 2_000_000]]);
  assert.equal(m.previous, null, 'neither machine reaches back over the week before');
});

test('a machine that could not be read is listed with why, and the rest are summed without it', () => {
  const now = Date.now();
  const desk = history(now);
  desk.record({ provider: 'anthropic', account: 'max', model: 'claude-opus-5-5', usage: usage() });
  const m = mergeInsights([
    { name: 'desk', self: true, state: 'ok', data: desk.insights('24h') },
    { name: 'laptop', self: false, state: 'unreachable', error: 'connect ECONNREFUSED', data: null },
  ]);
  assert.equal(m.totals.requests, 1);
  assert.deepEqual(m.instances.map(i => [i.name, i.state, i.error, i.tokens]),
    [['desk', 'ok', undefined, 1_000_000], ['laptop', 'unreachable', 'connect ECONNREFUSED', 0]]);
});

test('a peer older than the cost estimate counts its tokens as unpriced, not free', () => {
  const now = Date.now();
  const desk = history(now);
  const old = history(now);
  old.record({ provider: 'anthropic', account: 'max', model: 'claude-opus-5-5', usage: usage() });
  const oldReply = /** @type {any} */ (JSON.parse(JSON.stringify(old.insights('7d'))));
  delete oldReply.cost;
  for (const k of ['providers', 'accounts', 'models']) for (const e of oldReply[k]) delete e.cost;
  const m = mergeInsights([
    { name: 'desk', self: true, state: 'ok', data: desk.insights('7d') },
    { name: 'old', self: false, state: 'ok', data: oldReply },
  ]);
  assert.equal(m.cost.total, 0);
  assert.equal(m.cost.unpricedTokens, 1_000_000);
  assert.equal(m.models[0].cost, null);
  assert.equal(m.totals.requests, 1);
});

test('all time runs from the first day any machine recorded, on every machine', () => {
  const now = Date.now();
  const desk = history(now);
  desk.record({ provider: 'anthropic', account: 'a', model: 'x', usage: usage() });
  const local = desk.insights('all');
  // A peer that began three days earlier.
  const peer = { ...JSON.parse(JSON.stringify(local)), buckets: ['2000-01-01', '2000-01-02', '2000-01-03', ...local.buckets], since: 1 };
  for (const k of ['requests']) peer[k] = [1, 0, 0, ...local[k]];
  peer.kinds = { cacheRead: [0, 0, 0, 0], cacheWrite: [0, 0, 0, 0], input: [5, 0, 0, ...local.kinds.input], output: [0, 0, 0, 0] };
  const m = mergeInsights([
    { name: 'desk', self: true, state: 'ok', data: local },
    { name: 'peer', self: false, state: 'ok', data: peer },
  ]);
  assert.deepEqual(m.buckets.slice(0, 3), ['2000-01-01', '2000-01-02', '2000-01-03']);
  assert.equal(m.buckets.length, local.buckets.length + 3);
  assert.equal(m.kinds.input[0], 5, 'the peer\'s first day');
  assert.equal(m.kinds.input[3], 2_000_000, 'today, from both');
  assert.equal(m.since, 1);
  assert.equal(m.previous, null);
});

test('the period before is compared only when every machine that recorded reaches back over it', () => {
  const now = Date.now();
  const a = history(now);
  const b = history(now);
  a.record({ provider: 'anthropic', account: 'a', model: 'x', usage: usage() });
  const withPrev = { ...a.insights('7d'), previous: { requests: 4, input: 10, output: 0, cacheRead: 0, cacheWrite: 0 }, cost: { total: 0, values: [], previous: 2, unpricedTokens: 0 } };
  const quiet = b.insights('7d');
  assert.equal(quiet.since, null);
  const m = mergeInsights([
    { name: 'a', self: true, state: 'ok', data: withPrev },
    { name: 'quiet', self: false, state: 'ok', data: quiet },
  ]);
  assert.equal(m.previous?.requests, 4, 'a machine that recorded nothing cannot hold it back');
  assert.equal(m.cost.previous, 2);
  b.record({ provider: 'anthropic', account: 'b', model: 'x', usage: usage() });
  const partial = mergeInsights([
    { name: 'a', self: true, state: 'ok', data: withPrev },
    { name: 'new', self: false, state: 'ok', data: b.insights('7d') },
  ]);
  assert.equal(partial.previous, null, 'one that began recording inside the week before can');
  assert.equal(partial.cost.previous, null);
});

test('each peer is asked for its own view of the same range, never for everyone\'s', async () => {
  const now = Date.now();
  const desk = history(now);
  const peerHistory = history(now);
  peerHistory.record({ provider: 'codex', account: 'cx', model: 'gpt-5', usage: usage() });
  /** @type {string[]} */
  const asked = [];
  /** @type {any} */
  const request = async (/** @type {any} */ peer, /** @type {string} */ rest) => {
    asked.push(`${peer.name}:${rest}`);
    if (peer.name === 'ok') return { status: 200, body: Buffer.from(JSON.stringify(peerHistory.insights('90d'))) };
    if (peer.name === 'old') return { status: 404, body: Buffer.from('{}') };
    if (peer.name === 'badkey') return { status: 401, body: Buffer.from('{}') };
    if (peer.name === 'wrong') return { status: 200, body: Buffer.from(JSON.stringify(peerHistory.insights('7d'))) };
    if (peer.name === 'html') return { status: 200, body: Buffer.from('<html>') };
    throw new Error('timed out');
  };
  const peers = ['ok', 'old', 'badkey', 'wrong', 'html', 'down'].map(name => ({ name, url: 'http://h:1', apiKey: 'k' }));
  const m = await fleetInsights({ range: '90d', local: () => desk.insights('90d'), coversFrom: desk.coversFrom, selfName: 'desk', peers, request });
  assert.deepEqual(asked, peers.map(p => `${p.name}:insights?range=90d`));
  assert.deepEqual(m.instances.map(i => [i.name, i.state]),
    [['desk', 'ok'], ['ok', 'ok'], ['old', 'outdated'], ['badkey', 'refused'], ['wrong', 'error'], ['html', 'error'], ['down', 'unreachable']]);
  assert.equal(m.totals.requests, 1);
});

/** @param {import('node:http').Server} server */
function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(/** @type {import('node:net').AddressInfo} */ (server.address()).port)));
}

test('GET /teamclaude/insights?scope=all reads a linked proxy over HTTP, operator only', async t => {
  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'm1', type: 'message', usage: { input_tokens: 1_000_000, output_tokens: 0 } }));
  });
  const upstreamPort = await listen(upstream);
  const upstreamUrl = `http://127.0.0.1:${upstreamPort}`;

  const serverAm = new AccountManager([{ name: 'shared', type: 'apikey', apiKey: 'fake' }], 0.98);
  const serverProxy = createProxyServer(serverAm, { proxy: { apiKey: 'server-key' }, upstream: upstreamUrl });
  const serverPort = await listen(serverProxy);

  const deskAm = new AccountManager([{ name: 'shared', type: 'apikey', apiKey: 'fake' }], 0.98);
  const deskConfig = {
    instanceName: 'desk',
    proxy: { apiKey: 'desk-key', clientKeys: [{ name: 'ci', key: 'ci-key' }] },
    upstream: upstreamUrl,
    peers: [
      { name: 'server', url: `http://127.0.0.1:${serverPort}`, apiKey: 'server-key' },
      { name: 'asleep', url: 'http://127.0.0.1:1', apiKey: 'x' },
    ],
  };
  const deskProxy = createProxyServer(deskAm, deskConfig);
  const deskPort = await listen(deskProxy);
  t.after(() => {
    for (const s of [deskProxy, serverProxy, upstream]) { s.closeAllConnections(); s.close(); }
  });

  const send = async (/** @type {number} */ port, /** @type {string} */ key) => {
    const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': key },
      body: JSON.stringify({ model: 'claude-opus-5-5', max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    await res.text();
  };
  await send(deskPort, 'desk-key');
  await send(serverPort, 'server-key');
  await send(serverPort, 'server-key');

  const local = await (await fetch(`http://127.0.0.1:${deskPort}/teamclaude/insights?range=24h`, { headers: { 'x-api-key': 'desk-key' } })).json();
  assert.equal(local.scope, undefined, 'this machine alone, as before');
  assert.equal(local.totals.requests, 1);
  assert.equal(local.cost.total, 4, 'a million Opus 5.5 input tokens');

  const res = await fetch(`http://127.0.0.1:${deskPort}/teamclaude/insights?range=24h&scope=all`, { headers: { 'x-api-key': 'desk-key' } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const all = await res.json();
  assert.equal(all.scope, 'all');
  assert.equal(all.totals.requests, 3);
  assert.equal(all.requests[23], 3);
  assert.equal(all.cost.total, 12);
  assert.deepEqual(all.accounts.map((/** @type {any} */ a) => [a.account, a.requests]), [['shared', 3]]);
  assert.deepEqual(all.instances.map((/** @type {any} */ i) => [i.name, i.self, i.state, i.requests]),
    [['desk', true, 'ok', 1], ['server', false, 'ok', 2], ['asleep', false, 'unreachable', 0]]);

  const refused = await fetch(`http://127.0.0.1:${deskPort}/teamclaude/insights?range=24h&scope=all`, { headers: { 'x-api-key': 'ci-key' } });
  assert.equal(refused.status, 403, 'a client key does not reach linked instances');
  await refused.text();
  const clientLocal = await fetch(`http://127.0.0.1:${deskPort}/teamclaude/insights?range=24h`, { headers: { 'x-api-key': 'ci-key' } });
  assert.equal(clientLocal.status, 200, 'but still reads this machine\'s');
  await clientLocal.text();
});

test('requests and cost per bucket add up across machines, and a machine too old to send them says so', () => {
  const now = Date.now();
  const desk = history(now);
  const server = history(now);
  desk.record({ provider: 'anthropic', account: 'max', model: 'claude-opus-5-5', usage: usage() });
  server.record({ provider: 'anthropic', account: 'max', model: 'claude-opus-5-5', usage: usage() });
  const both = mergeInsights([
    { name: 'desk', self: true, state: 'ok', data: desk.insights('7d') },
    { name: 'server', self: false, state: 'ok', data: JSON.parse(JSON.stringify(server.insights('7d'))) },
  ]);
  assert.equal(both.splitDetail, true);
  assert.equal(both.providers[0].requestValues.at(-1), 2);
  assert.equal(both.accounts[0].requests, 2);
  assert.ok(Math.abs(both.providers[0].costValues.at(-1) - 2 * desk.insights('7d').providers[0].cost) < 1e-9);
  // A peer from before the per-bucket arrays: summed for what it has, and the
  // page is told to draw one total rather than a share of nothing.
  // The shape the previous version sent: a provider is its tokens and cost
  // only, an account adds its requests, and the models carry the rest.
  const old = JSON.parse(JSON.stringify(server.insights('7d')));
  old.providers = old.providers.map((/** @type {any} */ p) => ({ provider: p.provider, tokens: p.tokens, cost: p.cost, values: p.values }));
  old.accounts = old.accounts.map((/** @type {any} */ a) => ({ provider: a.provider, account: a.account, tokens: a.tokens, requests: a.requests, cost: a.cost, values: a.values }));
  const mixed = mergeInsights([
    { name: 'desk', self: true, state: 'ok', data: desk.insights('7d') },
    { name: 'server', self: false, state: 'ok', data: old },
  ]);
  assert.equal(mixed.splitDetail, false);
  for (const k of ['tokens', 'requests', 'input', 'output', 'cacheRead', 'cacheWrite']) {
    assert.equal(mixed.providers[0][k], both.providers[0][k], `${k}: the old machine's taken from its models`);
  }
});

test('a model\'s priced requests count only the machines that priced it', () => {
  const now = Date.now();
  const desk = history(now);
  desk.record({ provider: 'anthropic', account: 'max', model: 'claude-opus-5-5', usage: usage() });
  const mine = desk.insights('7d');
  assert.equal(mine.models[0].pricedRequests, 1);
  assert.equal(mine.sinceDay, mine.buckets[mine.buckets.length - 1]);
  // A peer too old for the estimate: its model has no cost and no pricedRequests.
  const old = JSON.parse(JSON.stringify(mine));
  delete old.cost;
  old.models = old.models.map((/** @type {any} */ m) => ({ ...m, cost: null, pricedRequests: undefined }));
  const m = mergeInsights([
    { name: 'desk', self: true, state: 'ok', data: mine },
    { name: 'old', self: false, state: 'ok', data: old },
  ]);
  assert.equal(m.models[0].requests, 2);
  assert.equal(m.models[0].pricedRequests, 1);
  assert.equal(m.sinceDay, mine.sinceDay);
});

test('a fleet in two time zones starts its days at the earliest first day of any machine', () => {
  // The answering machine began on the 6th by its clock; a laptop in another
  // zone began on the 5th by its own, at a later instant.
  const at = Date.now();
  const desk = history(at);
  desk.record({ provider: 'anthropic', account: 'max', model: 'claude-opus-5-5', usage: usage() });
  const mine = { ...desk.insights('7d'), sinceDay: '2026-11-06', since: 1000 };
  const laptop = { ...JSON.parse(JSON.stringify(desk.insights('7d'))), sinceDay: '2026-11-05', since: 2000 };
  const m = mergeInsights([
    { name: 'desk', self: true, state: 'ok', data: mine },
    { name: 'laptop', self: false, state: 'ok', data: laptop },
  ]);
  assert.equal(m.since, 1000);
  assert.equal(m.sinceDay, '2026-11-05');
});

// FleetCache: reading the fleet must not wait for a machine that is slow or off.

/** A read the test finishes by hand. */
function deferred() {
  /** @type {(v: any) => void} */
  let resolve = () => {};
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

const peer = { name: 'laptop', url: 'http://h:1', apiKey: 'k' };
const okRead = (/** @type {number} */ n = 1) => ({ data: /** @type {any} */ ({ marker: n }), state: /** @type {const} */ ('ok') });
const downRead = { data: null, state: /** @type {const} */ ('unreachable'), error: 'timed out' };

test('FleetCache reuses a fresh answer and asks again once it is old', async () => {
  let clock = 1_000;
  const cache = new FleetCache({ now: () => clock, freshMs: 100, retryMs: 50, graceMs: 0 });
  let asked = 0;
  const fetch = async () => okRead(++asked);
  assert.equal((await cache.read(peer, '30d', fetch)).data.marker, 1);
  clock += 99;
  assert.equal((await cache.read(peer, '30d', fetch)).data.marker, 1, 'still fresh: not asked again');
  clock += 2;
  assert.equal((await cache.read(peer, '30d', fetch)).data.marker, 2, 'old: asked again');
  assert.equal(asked, 2);
});

test('FleetCache keeps ranges and peers apart', async () => {
  const cache = new FleetCache({ graceMs: 0 });
  /** @type {string[]} */
  const asked = [];
  const fetch = async (/** @type {any} */ p, /** @type {string} */ range) => { asked.push(`${p.name}@${p.url}:${range}`); return okRead(); };
  await cache.read(peer, '7d', fetch);
  await cache.read(peer, '30d', fetch);
  await cache.read({ ...peer, url: 'http://elsewhere:1' }, '7d', fetch);
  await cache.read(peer, '7d', fetch);
  assert.deepEqual(asked, ['laptop@http://h:1:7d', 'laptop@http://h:1:30d', 'laptop@http://elsewhere:1:7d']);
});

test('FleetCache does not wait for a slow peer: pending now, the answer on the next read', async () => {
  const cache = new FleetCache({ graceMs: 0 });
  const slow = deferred();
  let asked = 0;
  const fetch = () => { asked++; return /** @type {Promise<any>} */ (slow.promise); };
  assert.deepEqual(await cache.read(peer, '30d', fetch), { data: null, state: 'pending' });
  assert.deepEqual(await cache.read(peer, '30d', fetch), { data: null, state: 'pending' });
  assert.equal(asked, 1, 'one read in flight, not one per page load');
  slow.resolve(okRead(7));
  assert.equal((await cache.read(peer, '30d', fetch)).data.marker, 7);
  assert.equal(asked, 1);
});

test('FleetCache remembers a failure instead of waiting for it again', async () => {
  let clock = 0;
  const cache = new FleetCache({ now: () => clock, retryMs: 50, graceMs: 0 });
  let asked = 0;
  const fetch = async () => { asked++; return downRead; };
  assert.equal((await cache.read(peer, '30d', fetch)).state, 'unreachable');
  clock += 49;
  assert.equal((await cache.read(peer, '30d', fetch)).state, 'unreachable');
  assert.equal(asked, 1, 'too soon to ask a failed peer again');
  clock += 2;
  await cache.read(peer, '30d', fetch);
  assert.equal(asked, 2);
});

test('FleetCache serves the last good answer while an old one is being refreshed', async () => {
  let clock = 0;
  const cache = new FleetCache({ now: () => clock, freshMs: 10, graceMs: 0 });
  await cache.read(peer, '30d', async () => okRead(1));
  clock += 11;
  const refresh = deferred();
  const got = await cache.read(peer, '30d', () => /** @type {Promise<any>} */ (refresh.promise));
  assert.equal(got.state, 'ok');
  assert.equal(got.data.marker, 1, 'the old answer, not a gap, while the new one is on its way');
  refresh.resolve(okRead(2));
  assert.equal((await cache.read(peer, '30d', async () => okRead(3))).data.marker, 2);
});

test('FleetCache takes a refresh that throws as an error, never as pending for ever', async () => {
  const cache = new FleetCache({ graceMs: 0 });
  const got = await cache.read(peer, '30d', async () => { throw new Error('boom'); });
  assert.deepEqual([got.state, got.error], ['error', 'boom']);
});

test('FleetCache leaves a peer that has just failed alone for every range until the cooldown ends', async () => {
  let clock = 0;
  const cache = new FleetCache({ now: () => clock, retryMs: 50, graceMs: 0 });
  assert.equal((await cache.read(peer, '7d', async () => downRead)).state, 'unreachable');
  /** @type {string[]} */
  const asked = [];
  const slow = deferred();
  const fetch = (/** @type {any} */ _p, /** @type {string} */ range) => { asked.push(range); return /** @type {Promise<any>} */ (slow.promise); };
  assert.equal((await cache.read(peer, '30d', fetch)).state, 'unreachable', 'down for every range, said at once');
  assert.deepEqual(asked, [], 'and not contacted while it cools down');

  clock += 51;
  assert.equal((await cache.read(peer, '30d', fetch)).state, 'unreachable', 'cooldown over: asked again, the last failure stands meanwhile');
  assert.deepEqual(asked, ['30d']);
  slow.resolve(okRead(5));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await cache.read(peer, '30d', async () => okRead(6))).data.marker, 5);
  assert.equal((await cache.read(peer, '90d', async () => okRead(7))).data.marker, 7, 'back up: no longer treated as down');
});

test('fleetInsights with a cache sums what answered and lists the peer still being read', async () => {
  const now = Date.now();
  const desk = history(now);
  const peerHistory = history(now);
  peerHistory.record({ provider: 'codex', account: 'cx', model: 'gpt-5', usage: usage() });
  const hang = deferred();
  /** @type {any} */
  const request = async (/** @type {any} */ p) => {
    if (p.name === 'quick') return { status: 200, body: Buffer.from(JSON.stringify(peerHistory.insights('30d'))) };
    return hang.promise;
  };
  const cache = new FleetCache({ graceMs: 0 });
  const peers = [{ name: 'quick', url: 'http://h:1', apiKey: 'k' }, { name: 'slow', url: 'http://h:2', apiKey: 'k' }];
  const m = await fleetInsights({ range: '30d', local: () => desk.insights('30d'), coversFrom: desk.coversFrom, selfName: 'desk', peers, request, cache });
  assert.deepEqual(m.instances.map(i => [i.name, i.state]), [['desk', 'ok'], ['quick', 'ok'], ['slow', 'pending']]);
  assert.equal(m.totals.requests, 1, 'the peer that answered is counted, the one still out is not');
  hang.resolve({ status: 404, body: Buffer.from('{}') });
});

/** One imported million Opus 5.5 tokens from three days before `now`. */
function importedHistory(/** @type {number} */ now, /** @type {string} */ id) {
  const im = new UsageImport();
  im.add([{ id, ts: now - 3 * 24 * 60 * 60 * 1000, provider: 'anthropic', model: 'claude-opus-5-5', tally: { requests: 1, input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 } }], now);
  return im;
}

test('imported history adds up across machines, and a machine without any adds none', () => {
  const now = Date.now();
  const opts = (/** @type {string} */ id) => {
    const h = history(now);
    h.record({ provider: 'anthropic', account: 'max', model: 'claude-opus-5-5', usage: usage() });
    return JSON.parse(JSON.stringify(h.insights('7d', { imported: importedHistory(now, id).toHistory(h.since, { now: () => now }), include: true })));
  };
  const plain = history(now);
  plain.record({ provider: 'anthropic', account: 'max', model: 'claude-opus-5-5', usage: usage() });
  const m = mergeInsights([
    { name: 'desk', self: true, state: 'ok', data: opts('aaaaaaaa') },
    { name: 'server', self: false, state: 'ok', data: opts('bbbbbbbb') },
    { name: 'old', self: false, state: 'ok', data: JSON.parse(JSON.stringify(plain.insights('7d'))) },
  ]);
  assert.equal(m.totals.requests, 5);
  assert.equal(m.imported?.included, true);
  assert.equal(m.imported?.requests, 2);
  assert.equal(m.imported?.tokens, 2_000_000);
  assert.equal(m.imported?.cost, 8);
  assert.deepEqual(m.accounts.map(a => [a.account, a.requests]), [['max', 3], ['(imported)', 2]]);
});

/**
 * A machine as its own proxy answers for it: what it recorded, and an import.
 * @param {number} now
 * @param {{ began: number|null, imported?: number[] }} what  when it recorded
 *   its one response, and when the responses in its import were
 */
function machine(now, { began, imported }) {
  let at = began ?? now;
  const h = new UsageHistory({ now: () => at });
  if (began != null) h.record({ provider: 'anthropic', account: 'max', model: 'claude-opus-5-5', usage: usage() });
  at = now;
  const im = imported && new UsageImport();
  im?.add((imported ?? []).map((ts, i) => ({ id: `${ts}`.slice(-7) + i, ts, provider: 'anthropic', model: 'claude-opus-5-5', tally: { requests: 1, input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 } })), began ?? now);
  /** @param {number|null} before @param {boolean} include */
  const insights = (before, include) => h.insights('30d', { imported: im?.toHistory(before == null ? h.since : Math.min(before, h.since ?? before)), include });
  return {
    since: h.since,
    insights,
    /** @param {string} path */
    answer: path => ({ status: 200, body: Buffer.from(JSON.stringify(insights(insightsImportedBefore(path), insightsImported(path)))) }),
  };
}

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

test('a machine\'s import counts only up to where the first machine began recording', async () => {
  const now = Date.now();
  // The desk recorded a response ten days ago that ran on the laptop, whose
  // own proxy began only two days ago: the laptop's import holds it too.
  const desk = machine(now, { began: now - 10 * DAY });
  const laptop = machine(now, { began: now - 2 * DAY, imported: [now - 10 * DAY, now - 20 * DAY] });
  const peers = [{ name: 'laptop', url: 'http://h:1', apiKey: 'k' }];
  /** @type {string[]} */
  const asked = [];
  /** @param {boolean} imported */
  const read = imported => fleetInsights({
    range: '30d', local: before => desk.insights(before, imported), coversFrom: desk.since, imported, selfName: 'desk', peers,
    request: async (_peer, path) => { asked.push(path); return laptop.answer(path); },
  });
  const counted = await read(true);
  assert.equal(counted.totals.requests, 3, 'one recorded on each, and the one from before either');
  assert.deepEqual([counted.imported?.included, counted.imported?.requests], [true, 1]);
  assert.deepEqual(asked.splice(0), ['insights?range=30d', `insights?range=30d&importedBefore=${desk.since}&imported=1`]);

  const beside = await read(false);
  assert.equal(beside.totals.requests, 2);
  assert.deepEqual([beside.imported?.included, beside.imported?.requests], [false, 1], 'the note says what the switch would add');

  // The other way round, it is this machine's import that has to stop early.
  const m = await fleetInsights({
    range: '30d', local: before => laptop.insights(before, true), coversFrom: laptop.since, imported: true, selfName: 'laptop',
    peers: [{ name: 'desk', url: 'http://h:2', apiKey: 'k' }], request: async (_peer, path) => desk.answer(path),
  });
  assert.equal(m.totals.requests, 3);
});

test('a machine that cannot be read, or has recorded nothing, does not cut another\'s import short', async () => {
  const now = Date.now();
  const desk = machine(now, { began: now - 2 * DAY, imported: [now - 10 * DAY] });
  const m = await fleetInsights({
    range: '30d', local: before => desk.insights(before, true), coversFrom: desk.since, imported: true, selfName: 'desk',
    peers: [{ name: 'down', url: 'http://h:1', apiKey: 'k' }, { name: 'new', url: 'http://h:2', apiKey: 'k' }],
    request: async (peer, path) => {
      if (peer.name === 'down') throw new Error('timed out');
      return machine(now, { began: null }).answer(path);
    },
  });
  assert.equal(m.totals.requests, 2);
});

test('peers are asked twice only when they have an import to limit, and answers of a kind are kept apart', async () => {
  const now = Date.now();
  const desk = machine(now, { began: now - 5 * DAY });
  /** @type {Record<string, ReturnType<typeof machine>>} */
  const linked = { plain: machine(now, { began: now - DAY }), importer: machine(now, { began: now - 2 * DAY, imported: [now - 20 * DAY] }) };
  /** @type {string[]} */
  const asked = [];
  const cache = new FleetCache({ graceMs: 1000 });
  /** @param {boolean} imported */
  const read = imported => fleetInsights({
    range: '30d', local: before => desk.insights(before, imported), coversFrom: desk.since, imported, selfName: 'desk', cache,
    peers: Object.keys(linked).map(name => ({ name, url: `http://${name}`, apiKey: 'k' })),
    request: async (peer, path) => { asked.push(`${peer.name}:${path.slice('insights?range=30d'.length)}`); return linked[peer.name].answer(path); },
  });
  const limit = `&importedBefore=${desk.since}`;
  assert.equal((await read(false)).totals.requests, 3);
  assert.deepEqual(asked.splice(0), ['plain:', 'importer:', `importer:${limit}`]);
  assert.equal((await read(true)).totals.requests, 4);
  assert.deepEqual(asked.splice(0), [`importer:${limit}&imported=1`], 'the rest is remembered from the first read');
});

test('recorded figures do not wait for the note of what was imported', async () => {
  const now = Date.now();
  const desk = machine(now, { began: now - 5 * DAY });
  const importer = machine(now, { began: now - 2 * DAY, imported: [now - 20 * DAY] });
  /** @param {boolean} imported */
  const read = imported => fleetInsights({
    range: '30d', local: before => desk.insights(before, imported), coversFrom: desk.since, imported, selfName: 'desk',
    peers: [{ name: 'importer', url: 'http://h:1', apiKey: 'k' }],
    request: async (_peer, path) => { if (path.includes('importedBefore')) throw new Error('timed out'); return importer.answer(path); },
  });
  const off = await read(false);
  assert.deepEqual([off.instances[1].state, off.totals.requests, off.imported], ['ok', 2, undefined]);
  const on = await read(true);
  assert.deepEqual([on.instances[1].state, on.totals.requests], ['unreachable', 1], 'figures without its import would pass for ones with it');
});

test('a machine lost between the two answers no longer limits the others\' imports', async () => {
  const now = Date.now();
  const desk = machine(now, { began: now - DAY, imported: [now - 20 * DAY, now - 8 * DAY] });
  /** @type {Record<string, ReturnType<typeof machine>>} */
  const linked = {
    server: machine(now, { began: now - 2 * DAY, imported: [now - 21 * DAY, now - 7 * DAY] }),
    lost: machine(now, { began: now - 10 * DAY, imported: [now - 25 * DAY] }),
  };
  const m = await fleetInsights({
    range: '30d', local: before => desk.insights(before, true), coversFrom: desk.since, imported: true, selfName: 'desk',
    peers: Object.keys(linked).map(name => ({ name, url: `http://${name}`, apiKey: 'k' })),
    request: async (peer, path) => {
      if (peer.name === 'lost' && path.includes('importedBefore')) throw new Error('timed out');
      return linked[peer.name].answer(path);
    },
  });
  assert.deepEqual(m.instances.map(i => [i.name, i.state, i.requests]), [['desk', 'ok', 3], ['server', 'ok', 3], ['lost', 'unreachable', 0]]);
});

test('a machine\'s import stops where another\'s earliest recorded response began, not where it ended', async () => {
  const now = Date.now();
  const laptop = machine(now, { began: now - 2 * DAY, imported: [now - 10 * DAY] });
  const h = new UsageHistory({ now: () => now - 10 * DAY + 5 * HOUR });
  h.record({ provider: 'anthropic', account: 'max', model: 'claude-opus-5-5', usage: usage(), startedAt: now - 10 * DAY });
  const server = new UsageHistory({ now: () => now });
  server.restore(h.exportState());
  const m = await fleetInsights({
    range: '30d', local: before => laptop.insights(before, true), coversFrom: laptop.since, imported: true, selfName: 'laptop',
    peers: [{ name: 'server', url: 'http://h:1', apiKey: 'k' }],
    request: async () => ({ status: 200, body: Buffer.from(JSON.stringify(server.insights('30d'))) }),
  });
  assert.equal(m.totals.requests, 2);
});

test('a machine too old to say where its history covers from still limits the others\' imports', async () => {
  const now = Date.now();
  const laptop = machine(now, { began: now - 2 * DAY, imported: [now - 10 * DAY, now - 20 * DAY] });
  const older = JSON.parse(machine(now, { began: now - 15 * DAY }).answer('').body.toString());
  delete older.coversFrom;
  const m = await fleetInsights({
    range: '30d', local: before => laptop.insights(before, true), coversFrom: laptop.since, imported: true, selfName: 'laptop',
    peers: [{ name: 'old', url: 'http://h:1', apiKey: 'k' }],
    request: async () => ({ status: 200, body: Buffer.from(JSON.stringify(older)) }),
  });
  assert.equal(m.totals.requests, 3, 'one recorded on each, and the import from before both');
});

test('a long response that ends while the machines are being read still limits every import', async () => {
  const now = Date.now();
  const importer = () => machine(now, { began: now - 2 * DAY, imported: [now - 10 * DAY, now - 20 * DAY] });
  // What the other machine says before and after its response of 15 days ago,
  // which the import may hold too, is booked.
  const before = machine(now, { began: now - DAY, imported: [now - 25 * DAY] });
  const after = machine(now, { began: now - 15 * DAY, imported: [now - 25 * DAY] });
  const want = [1 + 1, 1 + 1];

  const laptop = importer();
  /** @type {string[]} */
  const asked = [];
  const peerMoved = await fleetInsights({
    range: '30d', local: b => laptop.insights(b, true), coversFrom: laptop.since, imported: true, selfName: 'laptop',
    peers: [{ name: 'server', url: 'http://h:1', apiKey: 'k' }],
    request: async (_peer, path) => { asked.push(path); return (asked.length === 1 ? before : after).answer(path); },
  });
  assert.deepEqual(peerMoved.instances.map(i => i.requests), want);
  assert.equal(asked.length, 3);

  let booked = false;
  const selfMoved = await fleetInsights({
    range: '30d', local: b => (booked ? after : before).insights(b, true), coversFrom: before.since, imported: true, selfName: 'server',
    peers: [{ name: 'laptop', url: 'http://h:1', apiKey: 'k' }],
    request: async (_peer, path) => { booked = true; return laptop.answer(path); },
  });
  assert.deepEqual(selfMoved.instances.map(i => i.requests), want);
});

test('a peer that covers from ever earlier does not keep the read going for ever', async () => {
  const now = Date.now();
  const desk = machine(now, { began: now - DAY, imported: [now - 7 * DAY] });
  let began = now - DAY;
  const m = await fleetInsights({
    range: '30d', local: b => desk.insights(b, true), coversFrom: desk.since, imported: true, selfName: 'desk',
    peers: [{ name: 'odd', url: 'http://h:1', apiKey: 'k' }],
    request: async (_peer, path) => machine(now, { began: began -= DAY, imported: [now - 20 * DAY] }).answer(path),
  });
  assert.deepEqual(m.instances.map(i => [i.state, i.requests]), [['ok', 1], ['ok', 1]], 'with no limit that holds, no import is counted');
});

test('an import on a machine that has recorded nothing is counted', async () => {
  const now = Date.now();
  const idle = machine(now, { began: null, imported: [now - 5 * DAY] });
  const desk = machine(now, { began: now - 2 * DAY });
  /** @param {ReturnType<typeof machine>} self @param {ReturnType<typeof machine>} other */
  const read = async (self, other) => (await fleetInsights({
    range: '30d', local: b => self.insights(b, true), coversFrom: self.since, imported: true, selfName: 'self',
    peers: [{ name: 'other', url: 'http://h:1', apiKey: 'k' }], request: async (_peer, path) => other.answer(path),
  })).instances.map(i => i.requests);
  assert.deepEqual(await read(idle, machine(now, { began: null })), [1, 0]);
  assert.deepEqual(await read(idle, desk), [1, 1]);
  assert.deepEqual(await read(desk, idle), [1, 1]);
});
