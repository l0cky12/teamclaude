// A 429 from the usage endpoint is a delay, not a failure (#74). The probe row
// carries `retryAt` while the account waits it out; these pin how the
// dashboard, `teamclaude status` and the TUI's log say so, and that the last
// good bars stay drawn meanwhile.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderStatus, probeRetryAt, clockText, rateLimitedProbeText, rateLimitedProbeLines } from '../src/status-renderer.js';
import {
  renderDashboardHtml, refreshQuotaOutcome, quotaProbeNote, refreshQuotaButtonState, accountNotes, lastQuotaReadAt,
  accountMeters, quotaRow, quotaMeter, scopedWeeklyRows, statesWindows, quotaSection, WINDOW_RESET_TEXT,
} from '../src/dashboard.js';

// A fixed instant: every time below is relative to it, so nothing reads the clock.
const NOW = Date.parse('2026-07-03T12:00:00Z');
const FUTURE = NOW + 30 * 60_000;
const PAST = NOW - 60_000;

// ── the shared rule ──────────────────────────────────────────────────────────

test('probeRetryAt is the retry time only while it is still ahead', () => {
  assert.equal(probeRetryAt({ retryAt: FUTURE }, NOW), FUTURE);
  assert.equal(probeRetryAt({ retryAt: PAST }, NOW), null, 'a limit that has run out');
  assert.equal(probeRetryAt({ retryAt: NOW }, NOW), null, 'the retry time itself is free again');
  assert.equal(probeRetryAt({ retryAt: null }, NOW), null);
  assert.equal(probeRetryAt({}, NOW), null, 'a server without #72 sends no field');
  assert.equal(probeRetryAt(null, NOW), null);
  assert.equal(probeRetryAt({ retryAt: new Date(FUTURE).toISOString() }, NOW), FUTURE, 'an ISO string reads the same');
  assert.equal(probeRetryAt({ retryAt: 'soon' }, NOW), null);
});

test('clockText gives an hour and minutes', () => {
  assert.match(clockText(FUTURE), /\d{1,2}.\d{2}/);
});

// ── teamclaude status and the TUI ────────────────────────────────────────────

function statusWithProbeRow(row, enabled = true) {
  return {
    currentAccount: 'demo-a',
    probe: { enabled, intervalSeconds: 300, accounts: [{ name: 'demo-a', ...row }] },
    accounts: [{ name: 'demo-a', type: 'oauth', priority: 0, status: 'active', quota: { unified7d: 0.4, unified7dReset: NOW + 86_400_000 }, usage: {} }],
  };
}

test('the status probe line says rate limited with the retry time, not the raw 429', () => {
  const row = { status: 'error', error: 'HTTP 429: Rate limited. Please try again later.', lastProbedAt: new Date(NOW - 120_000).toISOString(), durationMs: 80, retryAt: FUTURE };
  const out = renderStatus(statusWithProbeRow(row), { color: false, now: NOW });
  assert.match(out, new RegExp(`Probe\\s+rate limited, retry at ${clockText(FUTURE)} \\(last tried 2m ago\\)`));
  assert.doesNotMatch(out, /HTTP 429/);
});

test('the status probe line says the wait with the periodic probe off too', () => {
  const row = { status: 'error', error: 'HTTP 429: Rate limited.', retryAt: FUTURE };
  const out = renderStatus(statusWithProbeRow(row, false), { color: false, now: NOW });
  assert.match(out, new RegExp(`Probe\\s+rate limited, retry at ${clockText(FUTURE)}`));
});

test('the status probe line is yellow when coloured', () => {
  const out = renderStatus(statusWithProbeRow({ status: 'error', error: 'HTTP 429', retryAt: FUTURE }), { color: true, now: NOW });
  assert.ok(out.includes(`\x1b[33mrate limited, retry at ${clockText(FUTURE)}`));
});

test('once the retry time passes, or with none, the probe line is what it was', () => {
  for (const retryAt of [PAST, null, undefined]) {
    const row = { status: 'error', error: 'HTTP 429: Rate limited.', lastProbedAt: new Date(NOW - 60_000).toISOString(), durationMs: 80, ...(retryAt === undefined ? {} : { retryAt }) };
    const out = renderStatus(statusWithProbeRow(row), { color: false, now: NOW });
    assert.match(out, /Probe\s+error 1m ago, 80ms, HTTP 429: Rate limited\./, String(retryAt));
  }
});

test('rateLimitedProbeText and the TUI log lines name only the accounts still waiting', () => {
  assert.equal(rateLimitedProbeText({ retryAt: FUTURE }, NOW), `rate limited, retry at ${clockText(FUTURE)}`);
  assert.equal(rateLimitedProbeText({ retryAt: PAST }, NOW), null);
  assert.equal(rateLimitedProbeText(null, NOW), null);
  const probe = { accounts: [
    { name: 'demo-a', status: 'error', retryAt: FUTURE },
    { name: 'demo-b', status: 'ok', retryAt: null },
    { name: 'demo-c', status: 'error', retryAt: PAST },
    { name: 'demo-d', status: 'ok' },
  ] };
  assert.deepEqual(rateLimitedProbeLines(probe, NOW), [`Rate limited, retry at ${clockText(FUTURE)} · demo-a`], 'the time first, where a narrow terminal still shows it');
  assert.deepEqual(rateLimitedProbeLines(null, NOW), [], 'no prober, no lines');
  assert.deepEqual(rateLimitedProbeLines({ accounts: [{ name: 'x\u001b[31m', retryAt: FUTURE }] }, NOW).length, 1);
  assert.doesNotMatch(rateLimitedProbeLines({ accounts: [{ name: 'x\u001b[31m', retryAt: FUTURE }] }, NOW)[0], /\u001b/, 'a name cannot paint the log');
});

// ── the dashboard: the refresh button's answer ───────────────────────────────

test('refreshQuotaOutcome reads a 409 rate-limit refusal as a yellow delay with its time', () => {
  const out = refreshQuotaOutcome({ ok: false, account: 'demo-a', error: 'rate limited; try again at 09:02' }, 409);
  assert.deepEqual(out, { kind: 'warn', text: 'Rate limited · retrying at 09:02', rateLimited: true });
  assert.equal(refreshQuotaOutcome({ ok: false, error: 'rate limited; try again at 9:02 PM' }, 409).text, 'Rate limited · retrying at 9:02 PM');
});

test('refreshQuotaOutcome prefers a retryAt in the body to the words', () => {
  const out = refreshQuotaOutcome({ ok: false, error: 'rate limited; try again at 01:23', retryAt: FUTURE }, 409);
  assert.equal(out.text, 'Rate limited · retrying at ' + clockText(FUTURE));
});

test('refreshQuotaOutcome reads the probe hitting a 429 as a delay too', () => {
  const out = refreshQuotaOutcome({ ok: false, account: 'demo-a', status: 'error', error: 'HTTP 429: Rate limited. Please try again later.' }, 502);
  assert.deepEqual(out, { kind: 'warn', text: 'Rate limited · try again later', rateLimited: true });
});

test('refreshQuotaOutcome keeps other failures red', () => {
  assert.deepEqual(refreshQuotaOutcome({ ok: false, error: 'the account is disabled' }, 409),
    { kind: 'error', text: 'quota refresh failed: the account is disabled' }, 'a 409 for another reason');
  assert.equal(refreshQuotaOutcome({ ok: false, error: 'HTTP 500: upstream' }, 502).kind, 'error');
  assert.equal(refreshQuotaOutcome({ ok: false, error: 'not HTTP 429 at the start' }, 502).kind, 'error');
  assert.equal(refreshQuotaOutcome(null).kind, 'error');
  assert.deepEqual(refreshQuotaOutcome({ ok: true }, 200), { kind: 'ok', text: 'quota refreshed' });
});

// ── the dashboard: the row's note and button ─────────────────────────────────

const READ_AT = NOW - 12 * 60_000;
const READ = { provider: 'anthropic', name: 'demo-a', quota: { unified5h: 0.3, unified5hReset: NOW + 3_600_000, unified5hSeenAt: READ_AT - 60_000, unified7d: 0.4, unified7dReset: NOW + 86_400_000, unified7dSeenAt: READ_AT } };

test('lastQuotaReadAt is the newest window reading', () => {
  assert.equal(lastQuotaReadAt(READ), READ_AT);
  assert.equal(lastQuotaReadAt({ quota: { unified7dFableSeenAt: 5, unified7dSonnetSeenAt: 9 } }), 9);
  assert.equal(lastQuotaReadAt({ quota: {} }), null);
  assert.equal(lastQuotaReadAt(null), null);
});

test('quotaProbeNote is a yellow retry time with the age of the bars, only while it is ahead', () => {
  assert.deepEqual(quotaProbeNote(READ, { status: 'error', retryAt: FUTURE }, NOW), {
    kind: 'warn', retryAt: FUTURE, rateLimited: true,
    text: 'Rate limited · retrying at ' + clockText(FUTURE) + ' · last read 12m ago',
  });
  assert.equal(quotaProbeNote({ quota: {} }, { retryAt: FUTURE }, NOW).text, 'Rate limited · retrying at ' + clockText(FUTURE), 'no reading, no age');
  assert.equal(quotaProbeNote(READ, { status: 'error', retryAt: PAST }, NOW), null);
  assert.equal(quotaProbeNote(READ, { status: 'error', error: 'HTTP 429' }, NOW), null, 'missing');
  assert.equal(quotaProbeNote(READ, null, NOW), null);
});

test('refreshQuotaButtonState greys the button out until the retry time', () => {
  assert.deepEqual(refreshQuotaButtonState({ status: 'error', retryAt: FUTURE }, NOW), {
    disabled: true, text: 'Refresh at ' + clockText(FUTURE),
    title: 'Rate limited: the usage endpoint can be read again at ' + clockText(FUTURE),
  });
  const live = { disabled: false, text: 'Refresh quota', title: null };
  assert.deepEqual(refreshQuotaButtonState({ status: 'error', retryAt: PAST }, NOW), live, 'past');
  assert.deepEqual(refreshQuotaButtonState({ status: 'ok' }, NOW), live, 'missing');
  assert.deepEqual(refreshQuotaButtonState(null, NOW), live);
  assert.deepEqual(refreshQuotaButtonState({ status: 'running', retryAt: FUTURE }, NOW), { disabled: true, text: 'Refreshing…', title: null });
});

test('accountNotes drops the button\'s own rate-limit note once the probe row says it', () => {
  const probe = { kind: 'warn', text: 'Rate limited · retrying at 09:02', rateLimited: true };
  const limited = { kind: 'warn', text: '12:00 · Rate limited · try again later', rateLimited: true };
  const switched = { kind: 'ok', text: '12:00 · switched to demo-a', rateLimited: false };
  assert.deepEqual(accountNotes(limited, probe), [probe]);
  assert.deepEqual(accountNotes(switched, probe), [probe, switched]);
  assert.deepEqual(accountNotes(limited, null), [limited], 'a server without #72: the button\'s note is all there is');
  assert.deepEqual(accountNotes(null, null), []);
});

test('a rate-limited quota row keeps drawing its last bars, with the note and the greyed button', () => {
  const row = quotaRow(READ, { now: NOW, columns: [1, 2, 0], probe: { name: 'demo-a', status: 'error', error: 'HTTP 429: Rate limited.', retryAt: FUTURE } });
  assert.deepEqual(row.cells.map(c => c && c.left), [0.7, 0.6, null], 'the last good figures');
  assert.equal(row.cells[1].seenAt, READ_AT, 'each with when it was read');
  assert.equal(row.probeNote.kind, 'warn');
  assert.equal(row.refreshButton.disabled, true);
  assert.deepEqual(row.drawerActions, ['refresh'], 'still offered, greyed out, where it was');

  const clear = quotaRow(READ, { now: NOW, columns: [1, 2, 0], probe: { name: 'demo-a', status: 'ok', retryAt: null } });
  assert.equal(clear.probeNote, null);
  assert.equal(clear.refreshButton.disabled, false);
});

// ── the dashboard: a 5-hour window that reset unread ─────────────────────────

test('a 5-hour window that reset unread says so in place of a bare "?"', () => {
  const reset = accountMeters({ provider: 'anthropic', quota: { unified5h: null, sessionWindowStated: true, unified7d: 0.4, unified7dReset: NOW + 86_400_000 } }, undefined, NOW);
  assert.equal(reset.slots[1].left, null);
  assert.equal(reset.slots[1].note, WINDOW_RESET_TEXT);
  assert.equal(WINDOW_RESET_TEXT, 'Reset · not read since');
  const row = quotaRow({ provider: 'anthropic', name: 'demo-a', quota: { unified5h: null, sessionWindowStated: true, unified7d: 0.4 } }, { now: NOW, columns: [1, 2, 0] });
  assert.deepEqual(row.cells[0].reset, { kind: 'note', at: null, text: WINDOW_RESET_TEXT });

  const never = accountMeters({ provider: 'anthropic', quota: { unified5h: null, unified7d: 0.4 } }, undefined, NOW);
  assert.equal(never.slots[1].note, undefined, 'never read is still "no reading yet"');
  const live = accountMeters({ provider: 'anthropic', quota: { unified5h: 0.2, sessionWindowStated: true, unified7d: 0.4 } }, undefined, NOW);
  assert.equal(live.slots[1].note, undefined);
});

test('an empty weekly window still speaks for the 5-hour meter', () => {
  const m = accountMeters({ provider: 'anthropic', quota: { unified5h: null, sessionWindowStated: true, unified7d: 1, unified7dReset: NOW + 86_400_000 } }, undefined, NOW);
  assert.equal(m.slots[1].note, 'Weekly limit empty');
});

test('quotaMeter keeps when a reading was taken, and only for a reading', () => {
  assert.equal(quotaMeter('x', 0.2, null, 1234).seenAt, 1234);
  assert.equal('seenAt' in quotaMeter('x', 0.2, null), false, 'the shape is unchanged without one');
  assert.equal('seenAt' in quotaMeter('x', null, null, 1234), false, 'no figure, no age');
});

// ── the page carries what it uses ────────────────────────────────────────────

test('the page ships the rate-limit helpers and the reset wording', () => {
  const html = renderDashboardHtml();
  for (const fn of [probeRetryAt, clockText, refreshQuotaOutcome, quotaProbeNote, refreshQuotaButtonState, accountNotes, lastQuotaReadAt, statesWindows, scopedWeeklyRows]) {
    assert.ok(html.includes(fn.toString()), `${fn.name} not serialized into the page`);
  }
  assert.ok(html.includes(`var WINDOW_RESET_TEXT = ${JSON.stringify(WINDOW_RESET_TEXT)};`));
});

// ── end to end with the probe's own rows (#72) ───────────────────────────────

test('the probe\'s own rate-limited row and 409 read as a delay in every view', async () => {
  const { AccountManager } = await import('../src/account-manager.js');
  const { Prober } = await import('../src/prober.js');
  const t = Date.now();
  const am = new AccountManager([{ name: 'demo-a', type: 'oauth', accessToken: 't-demo', expiresAt: t + 3600_000 }], 0.98);
  const prober = new Prober(am, {
    intervalMs: 0, now: () => t, log: () => {},
    probeFn: async () => ({ error: 'HTTP 429: Rate limited. Please try again later.', status: 429, retryAt: null }),
  });
  const first = await prober.probeOne(am.accounts[0]);
  assert.equal(first.probed, true);
  // What the button's request answers on that first 429: the server's 502.
  assert.equal(refreshQuotaOutcome({ ok: false, status: first.status.status, error: first.status.error }, 502).kind, 'warn');

  const row = prober.getStatus().accounts[0];
  assert.ok(row.retryAt > t);
  const note = quotaProbeNote(am.accounts[0], row, t);
  assert.equal(note.text.startsWith('Rate limited · retrying at ' + clockText(row.retryAt)), true);
  assert.equal(refreshQuotaButtonState(row, t).disabled, true);
  assert.equal(rateLimitedProbeLines({ accounts: [row] }, t).length, 1);

  // The button again while the wait lasts: the server's 409.
  const second = await prober.probeOne(am.accounts[0]);
  assert.equal(second.probed, false);
  const out = refreshQuotaOutcome({ ok: false, account: 'demo-a', error: second.reason }, 409);
  assert.equal(out.kind, 'warn');
  assert.match(out.text, /^Rate limited · retrying at \d{2}:\d{2}$/);

  // Once the wait is over, nothing holds the account.
  const after = row.retryAt;
  assert.equal(refreshQuotaButtonState(row, after).disabled, false);
  assert.equal(quotaProbeNote(am.accounts[0], row, after), null);
});

// ── review round 1: both windows reset unread, and every reading's age ──────

test('an account whose 5-hour and weekly windows both reset unread still shows both, each saying so', () => {
  // What _clearExpiredQuotas leaves once both resets pass: no readings, the plan's word kept.
  const quota = { unified5h: null, unified7d: null, sessionWindowStated: true, weeklyWindowStated: true };
  assert.equal(statesWindows(quota), true);
  const m = accountMeters({ provider: 'anthropic', quota }, undefined, NOW);
  assert.equal(m.text, null, 'not "quota unknown"');
  assert.equal(m.slots[1].note, WINDOW_RESET_TEXT);
  assert.equal(m.slots[2].note, WINDOW_RESET_TEXT);
  const section = quotaSection('anthropic', [{ account: { provider: 'anthropic', name: 'demo-a', quota } }], { now: NOW });
  assert.deepEqual(section.columns.map(c => c.label), ['5-hour limit', '7-day limit'], 'the windowed columns, not a token column');
  assert.deepEqual(section.rows[0].cells.map(c => c.reset.text), [WINDOW_RESET_TEXT, WINDOW_RESET_TEXT]);

  assert.equal(statesWindows({}), false, 'never read: unknown, as before');
  assert.equal(statesWindows({ sessionWindowStated: false, weeklyWindowStated: null }), false);
  const week = accountMeters({ provider: 'anthropic', quota: { unified5h: 0.2, unified7d: null, weeklyWindowStated: null } }, undefined, NOW);
  assert.equal(week.slots[2].note, undefined, 'a weekly window never read is still unread, not reset');
});

test('family readings carry their own age, which can differ from the newest', () => {
  const quota = {
    unified5h: 0.1, unified5hSeenAt: NOW - 60_000, unified7d: 0.2, unified7dSeenAt: NOW - 60_000,
    unified7dFable: 0.5, unified7dFableSeenAt: NOW - 3 * 3600_000, unified7dSonnet: 0.3, unified7dSonnetSeenAt: NOW - 2 * 3600_000,
  };
  const m = accountMeters({ provider: 'anthropic', quota }, undefined, NOW);
  assert.equal(m.slots[0].seenAt, NOW - 3 * 3600_000, 'Fable');
  assert.equal(m.extra[0].seenAt, NOW - 2 * 3600_000, 'Sonnet');
  assert.equal(lastQuotaReadAt({ quota }), NOW - 60_000, 'the note gives the newest; each bar its own');
  const row = quotaRow({ provider: 'anthropic', name: 'demo-a', quota }, { now: NOW, columns: [1, 2, 0] });
  assert.deepEqual(row.cells.map(c => c.seenAt), [NOW - 60_000, NOW - 60_000, NOW - 3 * 3600_000]);
  assert.equal(row.extra[0].seenAt, NOW - 2 * 3600_000);
});

test('a listed family bucket takes the dedicated field\'s time only while it is the same reading', () => {
  const rows = scopedWeeklyRows({
    scopedWeekly: { fable: { utilization: 0.5, resetAt: 1 }, opus: { utilization: 0.4, resetAt: 2 }, haiku: { utilization: 0.1, resetAt: 3, seenAt: 77 } },
    unified7dFable: 0.5, unified7dFableSeenAt: 99,
  });
  const by = Object.fromEntries(rows.map(r => [r.family, r.seenAt]));
  assert.deepEqual(by, { fable: 99, haiku: 77, opus: undefined });
  const moved = scopedWeeklyRows({ scopedWeekly: { fable: { utilization: 0.5, resetAt: 1 } }, unified7dFable: 0.6, unified7dFableSeenAt: 99 });
  assert.equal(moved[0].seenAt, undefined, 'headers moved the field on: its time is not this reading\'s');
});
