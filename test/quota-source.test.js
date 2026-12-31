// GET /teamclaude/quota-source: the pool's limits averaged per provider, in the
// format T3 Code's "HTTP quota source" accepts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { buildQuotaSource } from '../src/quota-source.js';
import { setUpstreamProxy, resolveUpstreamProxy, resetUpstreamProxy } from '../src/upstream-proxy.js';

test.beforeEach(() => setUpstreamProxy(resolveUpstreamProxy({ upstreamProxy: false }, {})));
test.afterEach(() => resetUpstreamProxy());

const NOW = 1_000_000_000_000;
const HOUR = 3_600_000;
const iso = (/** @type {number} */ at) => new Date(at).toISOString();
const account = (/** @type {Record<string, any>} */ quota, /** @type {Record<string, any>} */ rest = {}) => ({ status: 'active', quota, ...rest });

test('each provider is one entry holding the average of its accounts', () => {
  const source = buildQuotaSource([
    account({ unified5h: 0.2, unified5hReset: NOW + 3 * HOUR, unified7d: 0.5, unified7dReset: NOW + 90 * HOUR }),
    account({ unified5h: 0.5, unified5hReset: NOW + HOUR, unified7d: 1, unified7dReset: NOW + 50 * HOUR }, { provider: 'anthropic' }),
    account({ unified7d: 0.333, unified7dReset: NOW + 9 * HOUR }, { provider: 'codex' }),
    account({ unified7d: 1, unified7dReset: NOW + 7 * HOUR }, { provider: 'grok' }),
  ], NOW);
  assert.deepEqual(source, {
    version: 1,
    accounts: [
      { id: 'anthropic', label: 'Claude', windows: [
        { id: 'five-hour', kind: 'session', label: '5-hour', usedPercent: 35, resetsAt: iso(NOW + HOUR) },
        { id: 'weekly', kind: 'weekly', label: 'Weekly', usedPercent: 75, resetsAt: iso(NOW + 50 * HOUR) },
      ] },
      { id: 'codex', label: 'Codex', windows: [
        { id: 'weekly', kind: 'weekly', label: 'Weekly', usedPercent: 33.3, resetsAt: iso(NOW + 9 * HOUR) },
      ] },
      { id: 'grok', label: 'Grok', windows: [
        { id: 'weekly', kind: 'weekly', label: 'Weekly', usedPercent: 100, resetsAt: iso(NOW + 7 * HOUR) },
      ] },
    ],
  });
});

test('an account that does not report a window is left out of its average, not counted as unused', () => {
  const [codex] = buildQuotaSource([
    account({ unified5h: 0.8, unified7d: 0.4 }, { provider: 'codex' }),
    account({ unified5h: null, unified7d: 0.6 }, { provider: 'codex' }),
  ], NOW).accounts;
  assert.deepEqual(codex.windows.map(w => w.usedPercent), [80, 50]);
});

test('disabled and signed-out accounts do not count', () => {
  const source = buildQuotaSource([
    account({ unified7d: 0.1 }),
    account({ unified7d: 0.9 }, { disabled: true }),
    account({ unified7d: 0.9 }, { status: 'error' }),
    account({ unified7d: 0.9 }, { status: 'error', provider: 'codex' }),
  ], NOW);
  assert.deepEqual(source.accounts.map(a => [a.id, a.windows[0].usedPercent]), [['anthropic', 10]]);
});

test('usage past a limit counts as 100%, and a missing or passed reset is omitted', () => {
  const [claude] = buildQuotaSource([
    account({ unified5h: 0, unified5hReset: null, unified7d: 1.4, unified7dReset: NOW - 1 }),
    account({ unified7d: 0.5 }),
  ], NOW).accounts;
  assert.deepEqual(claude.windows, [
    { id: 'five-hour', kind: 'session', label: '5-hour', usedPercent: 0 },
    { id: 'weekly', kind: 'weekly', label: 'Weekly', usedPercent: 75 },
  ]);
});

test('a pool with no readings answers an empty list', () => {
  assert.deepEqual(buildQuotaSource([account({}), { status: 'active' }], NOW), { version: 1, accounts: [] });
});

test('the endpoint clears expired windows first and names no account', async t => {
  const am = new AccountManager([
    { name: 'demo-a@example.com', type: 'oauth', accessToken: 'fake-a', refreshToken: 'fake-ra', expiresAt: Date.now() + HOUR },
    { name: 'demo-b@example.com', type: 'oauth', accessToken: 'fake-b', refreshToken: 'fake-rb', expiresAt: Date.now() + HOUR },
  ], 0.98);
  const reset = Date.now() + 24 * HOUR;
  Object.assign(am.accounts[0].quota, { unified7d: 0.25, unified7dReset: reset });
  Object.assign(am.accounts[1].quota, { unified7d: 0.95, unified7dReset: Date.now() - HOUR });
  const proxy = createProxyServer(am, { proxy: {}, upstream: 'http://127.0.0.1:1' });
  t.after(() => { proxy.closeAllConnections(); proxy.close(); });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', () => resolve(undefined)));
  const { port } = /** @type {import('node:net').AddressInfo} */ (proxy.address());

  const res = await fetch(`http://127.0.0.1:${port}/teamclaude/quota-source`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const text = await res.text();
  assert.ok(!text.includes('demo-'), 'no account name in the reply');
  assert.deepEqual(JSON.parse(text), {
    version: 1,
    accounts: [{ id: 'anthropic', label: 'Claude', windows: [
      { id: 'weekly', kind: 'weekly', label: 'Weekly', usedPercent: 25, resetsAt: iso(reset) },
    ] }],
  });
});

// T3 Code on another machine can only send its token as a bearer. trustLoopback
// off makes this loopback caller prove itself the way a remote one has to.
test('a proxy key is accepted as a bearer token, on this route only', async t => {
  const proxy = createProxyServer(new AccountManager([], 0.98), {
    proxy: {
      apiKey: 'tc-shared',
      trustLoopback: false,
      clientKeys: [{ name: 't3', key: 'tc-t3' }, { name: 'agent', key: 'tc-agent', scope: 'inference' }],
    },
    upstream: 'http://127.0.0.1:1',
  });
  t.after(() => { proxy.closeAllConnections(); proxy.close(); });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', () => resolve(undefined)));
  const { port } = /** @type {import('node:net').AddressInfo} */ (proxy.address());
  const status = async (/** @type {string} */ path, /** @type {Record<string, string>} */ headers, method = 'GET') => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers });
    await res.text();
    return res.status;
  };
  const SOURCE = '/teamclaude/quota-source';

  assert.equal(await status(SOURCE, { authorization: 'Bearer tc-shared' }), 200);
  assert.equal(await status(SOURCE, { authorization: 'bearer tc-t3' }), 200, 'a client key, and any case of the scheme');
  assert.equal(await status('/teamrouter/quota-source', { authorization: 'Bearer tc-t3' }), 200);
  assert.equal(await status(SOURCE, { 'x-api-key': 'tc-shared' }), 200);

  assert.equal(await status(SOURCE, {}), 401);
  assert.equal(await status(SOURCE, { authorization: 'Bearer wrong' }), 401);
  assert.equal(await status(SOURCE, { authorization: 'Basic tc-shared' }), 401);
  assert.equal(await status(SOURCE, { authorization: 'Bearer tc-agent' }), 403, 'an inference key reaches no control route');

  // Everywhere else the bearer is the client's own upstream credential.
  for (const path of ['/teamclaude/quota', '/teamclaude/status', '/v1/messages']) {
    assert.equal(await status(path, { authorization: 'Bearer tc-shared' }), 401, path);
  }
  assert.equal(await status(SOURCE, { authorization: 'Bearer tc-shared' }, 'POST'), 401);
});
