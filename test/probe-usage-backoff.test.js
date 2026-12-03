// The quota probe waits out a 429 from Anthropic's usage endpoint (#72): the
// background cycle and a card's Refresh quota button both leave the account
// alone until the server's Retry-After or the probe's own backoff has passed.
// A fake clock drives every wait; nothing sleeps.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import { Prober, usageBackoffMs, retryClock, USAGE_BACKOFF_BASE_MS, USAGE_BACKOFF_MAX_MS } from '../src/prober.js';
import { rememberResetReading } from '../src/reset-readings.js';
import { createProxyServer } from '../src/server.js';

const MIN = 60_000;

function oauth(name, extra = {}) {
  return { name, type: 'oauth', accessToken: 't-' + name, expiresAt: Date.now() + 3600_000, ...extra };
}

/** A prober over `accounts` with a pinned clock and a scripted usage endpoint. */
function setup(accounts, answer) {
  const am = new AccountManager(accounts, 0.98);
  const clock = { t: Date.now() };
  const calls = [];
  const probeFn = async cred => { calls.push(cred); return answer(cred, clock.t); };
  const prober = new Prober(am, { jitterMs: () => 0, intervalMs: 0, probeFn, now: () => clock.t, log: () => {} });
  return { am, clock, calls, prober };
}

const limited = (retryAt = null) => ({ error: 'HTTP 429: Rate limited. Please try again later.', status: 429, retryAt });
const reading = { fiveHour: { utilization: 0.4, resetAt: 1 } };

test('a 429 with Retry-After holds the account until then, for the cycle and the button', async () => {
  let retryAt = 0;
  const { am, clock, calls, prober } = setup([oauth('a')], (_c, now) => { retryAt = now + 10 * MIN; return limited(retryAt); });

  await prober.probeAll();
  assert.equal(calls.length, 1);
  assert.equal(prober.getStatus().accounts[0].retryAt, retryAt);
  assert.equal(prober.getStatus().accounts[0].status, 'error');

  clock.t += 9 * MIN;
  await prober.probeAll();
  const refused = await prober.probeOne(am.accounts[0]);
  assert.equal(calls.length, 1, 'neither the cycle nor the button may ask again before Retry-After');
  assert.deepEqual(refused, { probed: false, reason: `rate limited; try again at ${retryClock(retryAt)}` });

  clock.t = retryAt;
  await prober.probeAll();
  assert.equal(calls.length, 2, 'the wait is over: the cycle asks again');
});

test('without Retry-After the backoff doubles from one minute to its cap', async () => {
  const { clock, calls, prober } = setup([oauth('a')], () => limited());
  const waits = [];
  for (let i = 0; i < 7; i++) {
    await prober.probeAll();
    const at = prober.getStatus().accounts[0].retryAt;
    waits.push(at - clock.t);
    clock.t = at;
  }
  assert.equal(calls.length, 7, 'one read per expired wait, never one in between');
  assert.deepEqual(waits, [1, 2, 4, 8, 16, 30, 30].map(m => m * MIN));
  assert.equal(usageBackoffMs(1), USAGE_BACKOFF_BASE_MS);
  assert.equal(usageBackoffMs(50), USAGE_BACKOFF_MAX_MS);
});

test('a Retry-After of 0 still waits out the backoff', async () => {
  const { clock, calls, prober } = setup([oauth('a')], (_c, now) => limited(now));
  await prober.probeAll();
  assert.equal(prober.getStatus().accounts[0].retryAt, clock.t + MIN);
  clock.t += MIN - 1;
  await prober.probeAll();
  assert.equal(calls.length, 1);
});

test('a short Retry-After does not cut the backoff, a long one extends it', async () => {
  let next = 0;
  const { clock, prober } = setup([oauth('a')], () => limited(next));
  next = clock.t + 5_000;
  await prober.probeAll();
  assert.equal(prober.getStatus().accounts[0].retryAt, clock.t + MIN);
  clock.t += MIN;
  next = clock.t + 45 * MIN;
  await prober.probeAll();
  assert.equal(prober.getStatus().accounts[0].retryAt, next);
});

test('a success clears the backoff, so the next 429 starts again at one minute', async () => {
  let fail = true;
  const { am, clock, calls, prober } = setup([oauth('a')], () => (fail ? limited() : reading));
  for (let i = 0; i < 3; i++) {
    await prober.probeAll();
    clock.t = prober.getStatus().accounts[0].retryAt;
  }
  fail = false;
  await prober.probeAll();
  assert.equal(prober.getStatus().accounts[0].retryAt, null);
  assert.equal(prober.getStatus().accounts[0].status, 'ok');
  assert.equal(am.accounts[0].quota.unified5h, 0.4);

  const ok = await prober.probeOne(am.accounts[0]);
  assert.equal(ok.probed, true, 'nothing holds the button back after a success');

  fail = true;
  await prober.probeAll();
  assert.equal(prober.getStatus().accounts[0].retryAt - clock.t, MIN);
  assert.equal(calls.length, 6);
});

test('one rate-limited account does not hold back the rest of the fleet', async () => {
  const { calls, prober } = setup([oauth('a'), oauth('b')], cred => (cred === 't-a' ? limited() : reading));
  await prober.probeAll();
  await prober.probeAll();
  assert.deepEqual(calls, ['t-a', 't-b', 't-b']);
  const [a, b] = prober.getStatus().accounts;
  assert.equal(typeof a.retryAt, 'number');
  assert.equal(b.retryAt, null);
});

test('a 429 on the retry after a 401 is held the same way', async () => {
  let n = 0;
  const { calls, prober } = setup([oauth('a')], () => (++n === 1 ? { error: 'HTTP 401', status: 401 } : limited()));
  await prober.probeAll();
  assert.equal(calls.length, 2);
  await prober.probeAll();
  assert.equal(calls.length, 2);
  assert.equal(typeof prober.getStatus().accounts[0].retryAt, 'number');
});

test('a 429 skips the profile read; any other refusal still makes it', async () => {
  for (const [answer, expected] of [[limited(), 0], [{ error: 'HTTP 403', status: 403 }, 1]]) {
    const am = new AccountManager([oauth('a')], 0.98);
    let profileReads = 0;
    const prober = new Prober(am, {
      jitterMs: () => 0,
      intervalMs: 0, probeFn: async () => answer, now: () => Date.now(), log: () => {},
      profileFn: async () => { profileReads++; return null; },
    });
    await prober.probeAll();
    assert.equal(profileReads, expected, `after HTTP ${answer.status}`);
  }
});

test('a Retry-After the banked-resets reader recorded holds the probe too', async () => {
  const { am, clock, calls, prober } = setup([oauth('a')], () => reading);
  const retryAt = clock.t + 5 * MIN;
  rememberResetReading(am.accounts[0], 'claude', limited(retryAt), clock.t);
  await prober.probeAll();
  const refused = await prober.probeOne(am.accounts[0]);
  assert.equal(calls.length, 0);
  assert.equal(refused.probed, false);
  assert.equal(prober.getStatus().accounts[0].retryAt, retryAt);
  clock.t = retryAt;
  await prober.probeAll();
  assert.equal(calls.length, 1);
});

test('accounts the usage endpoint never reads carry a null retryAt', async () => {
  const { prober } = setup([{ name: 'k', type: 'apikey', apiKey: 'sk-demo-1' }], () => reading);
  assert.equal(prober.getStatus().accounts[0].retryAt, null);
});

test('retryClock rounds up to the next whole minute', () => {
  assert.equal(retryClock(new Date(2000, 0, 1, 14, 3, 30).getTime()), '14:04');
  assert.equal(retryClock(new Date(2000, 0, 1, 9, 5, 0).getTime()), '09:05');
});

test('the Refresh quota route answers 409 with the time, and reaches no upstream', async () => {
  const { am, calls, prober } = setup([oauth('a')], () => limited());
  const proxy = createProxyServer(am, { proxy: { apiKey: 'secret' }, upstream: 'http://127.0.0.1:9', upstreamProxy: false }, {
    probeQuota: () => prober.probeAll(),
    probeAccountQuota: account => prober.probeOne(account),
  });
  try {
    const port = await new Promise(resolve => proxy.listen(0, '127.0.0.1', () => resolve(proxy.address().port)));
    const post = () => fetch(`http://127.0.0.1:${port}/teamclaude/probe`, {
      method: 'POST', headers: { 'x-api-key': 'secret', 'content-type': 'application/json' }, body: JSON.stringify({ account: 'a' }),
    });
    let res = await post();
    assert.equal(res.status, 502, 'the first click reaches upstream and reports its 429');
    res = await post();
    assert.equal(res.status, 409);
    const retryAt = prober.getStatus().accounts[0].retryAt;
    assert.deepEqual(await res.json(), { ok: false, account: 'a', error: `rate limited; try again at ${retryClock(retryAt)}` });
    assert.equal(calls.length, 1);
  } finally {
    proxy.close();
  }
});
