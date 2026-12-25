// The history imported from T3 Code (usage-import.js): what is read out of its
// cache, what is kept of it, and that importing twice, or undoing it, does
// what it says.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HISTORY_ROW_CAP, UsageHistory } from '../src/usage-history.js';
import {
  IMPORTED_ACCOUNT, IMPORT_MARGIN_MS, UsageImport, UsageImportError, createUsageImportReader, loadT3Usage, loadUsageImport,
  readT3Usage, removeUsageImport, saveUsageImport,
} from '../src/usage-import.js';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const MODELS = ['claude-opus-5-5', 'gpt-6-astra', 'grok-4.6', 'anthropic/claude-opus-4.8'];
const [OPUS, GPT, GROK, OTHER] = MODELS.keys();

/**
 * One row the way T3 lays it out.
 * @param {{ ts: number, model?: number, session?: number, input?: number, cached?: number, written?: number, output?: number, id?: string|null, written1h?: number }} r
 */
function row({ ts, model = OPUS, session = 0, input = 0, cached = 0, written = 0, output = 0, id = null, written1h = 0 }) {
  return [ts, model, session, input, cached, written, output, 0, id, null, 0, null, null, written1h, 1];
}

/** @param {string} session @param {string} resp */
const codexId = (session, resp) => JSON.stringify(['codex', session, resp]);

/** @param {Record<string, any>} files */
function cache(files, more = {}) {
  return { version: 22, baseId: 'base', models: MODELS, sessions: ['s0', 's1'], files, ...more };
}

/** @param {any} t */
async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'tc-usage-import-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** @param {UsageImport} imported @param {number|null} since @param {number} now */
function totals(imported, since, now) {
  return imported.toHistory(since, { now: () => now }).insights('all').totals;
}

test('a T3 row becomes a response in the proxy\'s terms', () => {
  const ts = Date.now() - DAY;
  const { responses } = readT3Usage(cache({
    a: { p: 'claude', r: [row({ ts, input: 1, cached: 20, written: 300, written1h: 100, output: 4000, id: 'msg_1:req_1' })] },
    b: { p: 'codex', r: [], t: [row({ ts, model: GPT, input: 1, cached: 20, written: 300, output: 4000, id: codexId('s0', 'resp_1') })] },
  }));
  assert.deepEqual(responses.map(r => [r.provider, r.model, r.tally]), [
    // Cache writes already hold the one-hour share.
    ['anthropic', 'claude-opus-5-5', { requests: 1, input: 1, output: 4000, cacheRead: 20, cacheWrite: 300 }],
    // The proxy counts a Codex cache write as input.
    ['codex', 'gpt-6-astra', { requests: 1, input: 301, output: 4000, cacheRead: 20, cacheWrite: 0 }],
  ]);
});

test('a forked session\'s copies count once, at the earliest time and the fullest size', () => {
  const ts = Date.now() - DAY;
  const out = readT3Usage(cache({
    fork: { p: 'codex', r: [row({ ts: ts + HOUR, model: GPT, session: 1, input: 10, output: 9, id: codexId('s1', 'resp_1') })] },
    parent: { p: 'codex', r: [row({ ts, model: GPT, input: 10, output: 7, id: codexId('s0', 'resp_1') })] },
    claude: { p: 'claude', r: [row({ ts, output: 5, id: 'msg_1:req_1' }), row({ ts, output: 50, id: 'msg_1:req_1' })] },
  }));
  assert.equal(out.repeats, 2);
  assert.deepEqual(out.responses.map(r => [r.ts, r.tally.input, r.tally.output]), [[ts, 10, 9], [ts, 0, 50]]);
});

test('rows without an id are told apart by what they say', () => {
  const ts = Date.now() - DAY;
  const { responses } = readT3Usage(cache({
    a: { p: 'codex', r: [row({ ts, model: GPT, input: 1 }), row({ ts, model: GPT, input: 2 })] },
    b: { p: 'codex', r: [row({ ts, model: GPT, input: 1 })] },
  }));
  assert.equal(responses.length, 2);
});

test('two models that say the same thing at the same moment are two responses, id or not', () => {
  const ts = Date.now() - DAY;
  const { responses, repeats } = readT3Usage(cache({
    a: { p: 'codex', r: [row({ ts, model: 0, input: 1 }), row({ ts, model: 1, input: 1 })] },
  }, { models: ['gpt-6-astra', 'gpt-5.6-codex'] }));
  assert.deepEqual([responses.map(r => r.model), repeats], [['gpt-6-astra', 'gpt-5.6-codex'], 0]);
});

test('each CLI brings in its own vendor\'s models only, whatever another vendor calls its own', () => {
  const ts = Date.now() - DAY;
  const models = ['gpt-6-astra', 'codex-auto-review', 'o5-mini', 'deepseek-chat', 'anthropic/claude-opus-4.8', 'claude-opus-5-5', 'glm-5'];
  const rows = models.map((_, model) => row({ ts, model, input: model + 1 }));
  const { responses, skipped } = readT3Usage(cache({ a: { p: 'codex', r: rows }, b: { p: 'claude', r: rows } }, { models }));
  assert.deepEqual(responses.map(r => [r.provider, r.model]), [
    ['codex', 'gpt-6-astra'], ['codex', 'codex-auto-review'], ['codex', 'o5-mini'], ['anthropic', 'claude-opus-5-5'],
  ]);
  assert.deepEqual(skipped, { 'other vendors\' models': 10 });
});

test('other providers, other vendors\' models and unreadable rows are left out, and counted', () => {
  const ts = Date.now() - DAY;
  const { responses, skipped } = readT3Usage(cache({
    a: { p: 'grok', r: [row({ ts, model: GROK, id: 'g' })] },
    b: { p: 'codex', r: [row({ ts, model: OTHER, id: codexId('s0', 'resp_1') }), 'junk', row({ ts, model: 99, id: 'x' })] },
    c: { p: 'claude', r: [row({ ts, model: GPT, id: 'msg_1:req_1' })] },
  }));
  assert.equal(responses.length, 0);
  assert.deepEqual(skipped, { grok: 1, 'other vendors\' models': 2, unreadable: 1, 'no model': 1 });
});

test('the .changes file replaces the files it names, through its own model list, and only on its own cache', () => {
  const ts = Date.now() - DAY;
  const base = cache({
    a: { p: 'claude', r: [row({ ts, output: 1, id: 'msg_1:req_1' })] },
    b: { p: 'claude', r: [row({ ts, output: 2, id: 'msg_2:req_2' })] },
  });
  const changes = { version: 22, baseId: 'base', models: ['claude-sonnet-5'], sessions: ['s'], files: { a: { p: 'claude', r: [row({ ts, output: 7, id: 'msg_3:req_3' })] } } };
  const got = readT3Usage(base, changes);
  assert.deepEqual(got.responses.map(r => [r.model, r.tally.output]).sort(), [['claude-opus-5-5', 2], ['claude-sonnet-5', 7]]);
  assert.deepEqual(got.warnings, []);

  const stale = readT3Usage(base, { ...changes, baseId: 'another' });
  assert.deepEqual(stale.responses.map(r => r.tally.output), [1, 2]);
  assert.equal(stale.warnings.length, 1);
});

test('a log T3 has dropped since it wrote the cache is dropped here too, by the order in .changes', () => {
  const ts = Date.now() - DAY;
  /** @param {number} output */
  const file = output => ({ p: 'claude', r: [row({ ts, output, id: `msg_${output}:req` })] });
  const base = cache({ a: file(1), b: file(2), c: file(3) });
  /** @param {unknown} order */
  const read = order => {
    const { responses, warnings } = readT3Usage(base, { version: 22, baseId: 'base', models: MODELS, sessions: ['s'], files: { b: file(20), d: file(4) }, order });
    return [responses.map(r => r.tally.output), warnings.length];
  };
  // Places 0 to 2 are the cache's own files and 3 the one .changes adds; b is
  // the newer copy in its old place.
  assert.deepEqual(read([[3, 1], [0, 2]]), [[4, 1, 20], 0]);
  assert.deepEqual(read([]), [[], 0], 'every log is gone');
  for (const bad of ['x', [[0]], [[0, 5]], [[-1, 1]], [[0, 0]], [[0.5, 1]], [null]]) {
    assert.deepEqual(read(bad), [[1, 20, 3, 4], 1], `${JSON.stringify(bad)}: read them all, and say so`);
  }
});

test('a cache of another version is refused, not misread', async t => {
  assert.throws(() => readT3Usage(cache({}, { version: 23 })), UsageImportError);
  assert.throws(() => readT3Usage(null), UsageImportError);
  const path = join(await tempDir(t), 'cache.json');
  await assert.rejects(loadT3Usage(path), UsageImportError);
  await writeFile(path, '{');
  await assert.rejects(loadT3Usage(path), UsageImportError);
});

test('only what came an hour or more before recording began is taken, to the millisecond', () => {
  const now = Date.now();
  const since = now - DAY;
  const { responses } = readT3Usage(cache({ a: { p: 'claude', r: [
    row({ ts: since - IMPORT_MARGIN_MS - 1, output: 1, id: 'msg_1:req_1' }),
    row({ ts: since - IMPORT_MARGIN_MS, output: 10, id: 'msg_2:req_2' }),
    row({ ts: since, output: 100, id: 'msg_3:req_3' }),
  ] } }));
  const imported = new UsageImport();
  const { added, already, recorded } = imported.add(responses, imported.limit(since));
  assert.deepEqual([added.length, already, recorded], [1, 0, 2]);
  assert.equal(totals(imported, since, now).output, 1);
});

test('a second import adds nothing, and one after T3 dropped its old rows takes nothing out', () => {
  const now = Date.now();
  const since = now - DAY;
  const parent = row({ ts: since - 2 * DAY, model: GPT, input: 3, id: codexId('s0', 'resp_1') });
  const fork = row({ ts: since - DAY, model: GPT, session: 1, input: 3, id: codexId('s1', 'resp_1') });
  const late = row({ ts: since - DAY, output: 5, id: 'msg_9:req_9' });
  const imported = new UsageImport();
  imported.add(readT3Usage(cache({ a: { p: 'codex', r: [parent] }, b: { p: 'codex', r: [fork] } })).responses, imported.limit(since));
  const before = JSON.stringify(imported);
  const again = imported.add(readT3Usage(cache({ a: { p: 'codex', r: [parent] }, b: { p: 'codex', r: [fork] } })).responses, imported.limit(since));
  assert.deepEqual([again.added.length, again.already], [0, 1]);
  assert.equal(JSON.stringify(imported), before);

  // The parent's rows are gone; the fork's copy of them is not a new response.
  const pruned = imported.add(readT3Usage(cache({ b: { p: 'codex', r: [fork] }, c: { p: 'claude', r: [late] } })).responses, imported.limit(since));
  assert.deepEqual([pruned.added.length, pruned.already], [1, 1]);
  assert.deepEqual(totals(imported, since, now), { requests: 2, input: 3, output: 5, cacheRead: 0, cacheWrite: 0 });
});

test('usage the proxy recorded wins when its history turns out to reach further back', () => {
  const now = Date.now();
  const slot = Math.floor((now - 5 * DAY) / (15 * MIN)) * 15 * MIN;
  const imported = new UsageImport();
  imported.add(readT3Usage(cache({ a: { p: 'claude', r: [
    row({ ts: slot - 1, output: 1, id: 'msg_1:req_1' }),
    row({ ts: slot + MIN, output: 10, id: 'msg_2:req_2' }),
    row({ ts: slot + DAY, output: 100, id: 'msg_3:req_3' }),
  ] } })).responses, imported.limit(now - DAY));
  assert.equal(totals(imported, now - DAY, now).output, 111);
  assert.equal(totals(imported, slot + 2 * MIN + IMPORT_MARGIN_MS, now).output, 1, 'the quarter hour the import has to stop in is left out whole');
  assert.equal(totals(imported, null, now).output, 111, 'with nothing recorded, all of it stands');
});

test('with nothing recorded the first import settles where to stop, until recording begins', () => {
  const now = Date.now();
  const rows = readT3Usage(cache({ a: { p: 'claude', r: [
    row({ ts: now - 2 * HOUR, output: 1, id: 'msg_1:req_1' }),
    row({ ts: now + HOUR, output: 10, id: 'msg_2:req_2' }),
  ] } })).responses;
  const imported = new UsageImport();
  const later = () => now + DAY;
  assert.equal(imported.add(rows, imported.limit(null, { now: () => now })).added.length, 1);
  const before = JSON.stringify(imported);
  assert.equal(imported.add(rows, imported.limit(null, { now: later })).added.length, 0, 'a day later, the same cache');
  assert.equal(JSON.stringify(imported), before);
  assert.equal(imported.add(rows, imported.limit(now + DAY)).added.length, 1, 'recording began after it');
});

test('what add() takes is what toHistory() counts, also once recording covers more than it did', () => {
  const now = Date.now();
  const slot = Math.floor((now - 5 * DAY) / (15 * MIN)) * 15 * MIN;
  const recorded = slot + 10 * MIN + IMPORT_MARGIN_MS;
  const imported = new UsageImport();
  imported.add(readT3Usage(cache({ a: { p: 'claude', r: [row({ ts: now - 3 * DAY, output: 100, id: 'msg_1:req_1' })] } })).responses, imported.limit(now - DAY));
  assert.equal(totals(imported, recorded, now).output, 0);
  const more = readT3Usage(cache({ a: { p: 'claude', r: [
    row({ ts: slot - 1, output: 1, id: 'msg_2:req_2' }),
    row({ ts: slot + MIN, output: 10, id: 'msg_3:req_3' }),
    row({ ts: slot + 11 * MIN, output: 1000, id: 'msg_4:req_4' }),
  ] } })).responses;
  const r = imported.add(more, imported.limit(recorded));
  assert.deepEqual([r.added.map(x => x.tally.output), r.straddling, r.recorded], [[1], 1, 1]);
  assert.equal(totals(imported, recorded, now).output, 1);
});

test('imported rows land on the reading process\'s own days, whichever zone imported them', () => {
  const saved = process.env.TZ;
  const now = Date.UTC(2026, 2, 20, 12);
  const imported = new UsageImport();
  // 01:40 UTC on the 10th: still the 9th in Chicago, 07:25 on the 10th in Kathmandu.
  imported.add(readT3Usage(cache({ a: { p: 'claude', r: [row({ ts: Date.UTC(2026, 2, 10, 1, 40), output: 1, id: 'msg_1:req_1' })] } })).responses, imported.limit(now));
  /** @param {string} tz */
  const day = tz => { process.env.TZ = tz; return imported.toHistory(null, { now: () => now }).insights('all').sinceDay; };
  try {
    assert.equal(day('UTC'), '2026-03-10');
    assert.equal(day('America/Chicago'), '2026-03-09');
    assert.equal(day('Asia/Kathmandu'), '2026-03-10');
  } finally {
    if (saved === undefined) delete process.env.TZ; else process.env.TZ = saved;
  }
});

test('imported usage is marked as imported, under no real account, and counted only when asked', () => {
  const now = Date.now();
  const history = new UsageHistory({ now: () => now });
  history.record({ provider: 'anthropic', account: 'max', model: 'claude-opus-5-5', usage: { input_tokens: 1_000_000, output_tokens: 0 } });
  const saved = JSON.stringify(history);
  const imported = new UsageImport();
  imported.add(readT3Usage(cache({ a: { p: 'claude', r: [row({ ts: now - 3 * DAY, input: 1_000_000, id: 'msg_1:req_1' })] } })).responses, imported.limit(now));
  const old = imported.toHistory(now, { now: () => now });

  const beside = history.insights('7d', { imported: old });
  assert.equal(beside.totals.requests, 1);
  assert.equal(beside.cost.total, 4);
  assert.deepEqual([beside.imported?.included, beside.imported?.requests, beside.imported?.tokens, beside.imported?.cost], [false, 1, 1_000_000, 4]);

  const counted = history.insights('7d', { imported: old, include: true });
  assert.equal(counted.totals.requests, 2);
  assert.equal(counted.cost.total, 8);
  assert.equal(counted.imported?.included, true);
  assert.equal(counted.since, old.since);
  assert.deepEqual(counted.accounts.map(a => a.account).sort(), [IMPORTED_ACCOUNT, 'max']);

  assert.equal(history.insights('7d').imported, undefined);
  assert.equal(JSON.stringify(history), saved, 'the recorded history itself is never changed');
});

test('an account someone named "(imported)" keeps its own usage', () => {
  const now = Date.now();
  const history = new UsageHistory({ now: () => now });
  history.record({ provider: 'anthropic', account: IMPORTED_ACCOUNT, model: 'claude-opus-5-5', usage: { input_tokens: 1, output_tokens: 0 } });
  const imported = new UsageImport();
  imported.add(readT3Usage(cache({ a: { p: 'claude', r: [row({ ts: now - 3 * DAY, input: 20, id: 'msg_1:req_1' })] } })).responses, imported.limit(now));
  const d = history.insights('7d', { imported: imported.toHistory(now, { now: () => now }), include: true });
  assert.deepEqual(d.accounts.map(a => [a.account, a.imported, a.tokens]), [[IMPORTED_ACCOUNT, true, 20], [IMPORTED_ACCOUNT, undefined, 1]]);
});

test('an import keeps its models and their prices on a day the recorded history filled', () => {
  const noon = new Date();
  noon.setDate(noon.getDate() - 2);
  noon.setHours(12, 0, 0, 0);
  const since = noon.getTime();
  let now = since;
  const history = new UsageHistory({ now: () => now });
  for (let i = 0; i < HISTORY_ROW_CAP; i++) history.record({ provider: 'anthropic', account: `a${i}`, model: 'claude-opus-5-5', usage: { input_tokens: 1, output_tokens: 0 } });
  now = Date.now();
  const imported = new UsageImport();
  imported.add(readT3Usage(cache({ a: { p: 'claude', r: [row({ ts: since - 5 * HOUR, input: 1_000_000, id: 'msg_1:req_1' })] } })).responses, imported.limit(since));
  const d = history.insights('7d', { imported: imported.toHistory(since, { now: () => now }), include: true });
  assert.equal(d.accounts.find(a => a.imported)?.cost, 4);
  assert.deepEqual([d.models.map(m => m.model), d.cost.unpricedTokens], [['claude-opus-5-5'], 0]);
});

test('an import survives its file, and a damaged file is an error rather than an empty import', async t => {
  const dir = await tempDir(t);
  const path = join(dir, 'import.json');
  assert.equal(await loadUsageImport(path), null);
  const now = Date.now();
  const imported = new UsageImport();
  imported.add(readT3Usage(cache({ a: { p: 'claude', r: [row({ ts: now - DAY, output: 1, id: 'msg_1:req_1' }), row({ ts: now - 2 * DAY, output: 2, id: 'msg_2:req_2' })] } })).responses, imported.limit(now));
  await saveUsageImport(path, imported);
  assert.ok(!(await readFile(path, 'utf-8')).includes('msg_'), 'no response id is written out');
  assert.equal(JSON.stringify(await loadUsageImport(path)), JSON.stringify(imported));

  for (const bad of ['{', '{}', '{"v":2}', '{"v":1,"until":1,"slots":{},"ids":"abc"}', '{"v":1,"until":1,"slots":{"5":"nope"},"ids":""}',
    JSON.stringify({ ...imported.toJSON(), ids: '' }), JSON.stringify({ ...imported.toJSON(), slots: {} }),
    '{"v":1,"until":1,"slots":{"5":"[[\\"anthropic\\",\\"claude-opus-5-5\\",0,10,0,0,0]]"},"ids":""}']) {
    await writeFile(path, bad);
    await assert.rejects(loadUsageImport(path), UsageImportError, bad);
  }
});

test('a running server sees an import and an undo without a restart, and says once that a file is damaged', async t => {
  const path = join(await tempDir(t), 'import.json');
  /** @type {string[]} */
  const warnings = [];
  const read = createUsageImportReader(path, { warn: m => warnings.push(m) });
  assert.equal(await read(), null);
  const now = Date.now();
  const imported = new UsageImport();
  imported.add(readT3Usage(cache({ a: { p: 'claude', r: [row({ ts: now - DAY, id: 'msg_1:req_1' })] } })).responses, imported.limit(now));
  await saveUsageImport(path, imported);
  const first = await read();
  assert.equal(first?.ids.size, 1);
  assert.equal(await read(), first, 'an unchanged file is not read again');
  await removeUsageImport(path);
  assert.equal(await read(), null);
  const empty = new UsageImport();
  empty.add([], empty.limit(null));
  await saveUsageImport(path, empty);
  assert.equal(await read(), null, 'one that found nothing is not shown as an import');
  await removeUsageImport(path);
  await writeFile(path, 'junk');
  assert.equal(await read(), null);
  assert.equal(await read(), null);
  assert.equal(warnings.length, 1);
  assert.deepEqual(await readdir(join(path, '..')), ['import.json']);
});

test('where an import that found nothing stopped keeps nothing out once recording says where to stop', () => {
  const ten = Date.UTC(2026, 2, 10, 10, 10);
  const imported = new UsageImport();
  imported.add([], imported.limit(null, { now: () => ten + DAY }));
  const { responses } = readT3Usage(cache({ a: { p: 'claude', r: [row({ ts: ten - 69 * 60 * 1000, output: 1, id: 'msg_1:req_1' })] } }));
  const { added, straddling } = imported.add(responses, imported.limit(ten));
  assert.deepEqual([added.length, straddling], [1, 0]);
  assert.equal(imported.toHistory(ten, { now: () => ten + DAY }).insights('all').totals.requests, 1);
});
