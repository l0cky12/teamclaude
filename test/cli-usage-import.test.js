// `teamclaude usage`: the preview, the import, running it again and undoing it,
// as someone runs them, on a config and a T3 Code cache in a temp directory.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { childEnvWithoutProxy } from '../test-helpers/env.js';

const cliPath = fileURLToPath(new URL('../src/index.js', import.meta.url));
const DAY = 24 * 60 * 60 * 1000;

/** @param {any} t */
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'tc-usage-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const now = Date.now();
  const since = now - 5 * DAY;
  const config = join(dir, 'teamclaude.json');
  const state = join(dir, 'teamclaude.state.json');
  const cache = join(dir, 't3-cache.json');
  await writeFile(config, JSON.stringify({ proxy: { port: 0, apiKey: 'tc-test' }, upstream: 'https://api.anthropic.com', accounts: [] }));
  await writeFile(state, JSON.stringify({ usageHistory: { v: 1, since, days: {}, hours: {} } }));
  /** @param {number} ts @param {string} id */
  const row = (ts, id) => [ts, 0, 0, 1_000_000, 0, 0, 0, 0, id, null, 0, null, null, 0, 1];
  const rows = [row(since - DAY, 'msg_1:req_1'), row(since - 2 * DAY, 'msg_2:req_2'), row(since + DAY, 'msg_3:req_3')];
  await writeFile(cache, JSON.stringify({ version: 22, baseId: 'b', models: ['claude-opus-5-5'], sessions: ['s'], files: { '/x.jsonl': { p: 'claude', r: rows, t: [] } } }));
  /** @type {NodeJS.ProcessEnv} */
  const env = childEnvWithoutProxy({ TEAMCLAUDE_CONFIG: config });
  delete env.TEAMROUTER_CONFIG;
  /** @param {...string} args */
  const run = (...args) => spawnSync(process.execPath, [cliPath, 'usage', ...args], { env, encoding: 'utf8', timeout: 20_000 });
  /** Without waiting for it to end. @param {...string} args */
  const start = (...args) => promisify(execFile)(process.execPath, [cliPath, 'usage', ...args], { env, timeout: 20_000 });
  return { env, start, since, dir, state, cache, imported: join(dir, 'teamclaude.usage-import.json'), run };
}

test('preview writes nothing, --apply saves, a second run adds nothing, undo removes it', async t => {
  const f = await fixture(t);
  const stateBefore = await readFile(f.state, 'utf8');
  const filesBefore = (await readdir(f.dir)).sort();

  const preview = f.run('import', '--from', f.cache);
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /1 responses came after that, or within the hour before it, and are left out/);
  assert.match(preview.stdout, /Would import:[\s\S]*Claude\s+2 responses\s+2\.00M tokens\s+\$8\.00/);
  assert.match(preview.stdout, /This was a preview; nothing was saved/);
  assert.deepEqual((await readdir(f.dir)).sort(), filesBefore);

  const apply = f.run('import', '--from', f.cache, '--apply');
  assert.equal(apply.status, 0, apply.stderr);
  assert.match(apply.stdout, /\nImported:/);
  const saved = await readFile(f.imported, 'utf8');

  const again = f.run('import', '--from', f.cache, '--apply');
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /2 were imported before[\s\S]*Nothing new to import/);
  assert.equal(await readFile(f.imported, 'utf8'), saved);
  assert.match(f.run().stdout, /Imported from T3 Code:[\s\S]*\$8\.00/);

  const undo = f.run('undo');
  assert.equal(undo.status, 0, undo.stderr);
  assert.deepEqual((await readdir(f.dir)).sort(), filesBefore);
  assert.equal(await readFile(f.state, 'utf8'), stateBefore, 'the recorded history was never written');
  assert.match(f.run('undo').stdout, /Nothing to undo/);
  assert.match(f.run().stdout, /No usage has been imported/);
});

test('imports started together all stay, and leave no lock behind', async t => {
  const f = await fixture(t);
  const caches = await Promise.all([1, 2, 3, 4].map(async i => {
    const path = join(f.dir, `t3-${i}.json`);
    const row = [f.since - i * DAY, 0, 0, i, 0, 0, 0, 0, `msg_c${i}:req`, null, 0, null, null, 0, 1];
    await writeFile(path, JSON.stringify({ version: 22, baseId: 'b', models: ['claude-opus-5-5'], sessions: ['s'], files: { '/x.jsonl': { p: 'claude', r: [row], t: [] } } }));
    return path;
  }));
  await Promise.all(caches.map(path => f.start('import', '--from', path, '--apply')));
  const saved = JSON.parse(await readFile(f.imported, 'utf8'));
  assert.equal(saved.ids.length, 4 * 8, 'one 8-character id per response');
  assert.deepEqual((await readdir(f.dir)).filter(n => n.endsWith('.lock')), []);
});

test('an import or an undo waits for the one that is running, and a preview does not have to', async t => {
  const f = await fixture(t);
  assert.equal(f.run('import', '--from', f.cache, '--apply').status, 0);
  const saved = await readFile(f.imported, 'utf8');
  // A lock this live process holds, as a running import would.
  f.env.TEAMCLAUDE_CONFIG_LOCK_WAIT_MS = '50';
  await writeFile(`${f.imported}.lock`, JSON.stringify({ pid: process.pid, at: Date.now() }));
  for (const args of [['import', '--from', f.cache, '--apply'], ['undo']]) {
    const busy = f.run(...args);
    assert.equal(busy.status, 1, args[0]);
    assert.match(busy.stderr, /another usage import or undo is running/);
  }
  assert.equal(await readFile(f.imported, 'utf8'), saved);
  assert.equal(f.run('import', '--from', f.cache).status, 0);
  await rm(`${f.imported}.lock`);
  assert.equal(f.run('undo').status, 0);
});

test('a response that ran for days before it was recorded is not imported as well', async t => {
  const f = await fixture(t);
  await writeFile(f.state, JSON.stringify({ usageHistory: { v: 1, since: f.since, firstStart: f.since - DAY, days: {}, hours: {} } }));
  const out = f.run('import', '--from', f.cache).stdout;
  assert.match(out, /2 responses came after that/);
  assert.match(out, /Would import:[\s\S]*Claude\s+1 responses/);
});

test('with nothing recorded, importing the same cache again changes nothing', async t => {
  const f = await fixture(t);
  await rm(f.state);
  const first = f.run('import', '--from', f.cache, '--apply');
  assert.match(first.stdout, /has no recorded usage[\s\S]*Imported:[\s\S]*3 responses/);
  const saved = await readFile(f.imported, 'utf8');
  // As if that had been run four days ago: then the newest response was yet to come.
  const four = JSON.parse(saved);
  four.until = f.since + DAY - 1;
  await writeFile(f.imported, JSON.stringify(four));
  const again = f.run('import', '--from', f.cache, '--apply');
  assert.match(again.stdout, /1 responses came after that[\s\S]*Nothing new to import/);
  assert.equal(await readFile(f.imported, 'utf8'), JSON.stringify(four));
});

test('a response the import held cannot tell from recorded ones is left out and said to be', async t => {
  const f = await fixture(t);
  assert.equal(f.run('import', '--from', f.cache, '--apply').status, 0);
  // An older state file is put back: recording began 3 days sooner, ten
  // minutes into a quarter hour plus the margin.
  const slot = 15 * 60 * 1000;
  const edge = Math.floor((f.since - 3 * DAY) / slot) * slot + 10 * 60 * 1000;
  await writeFile(f.state, JSON.stringify({ usageHistory: { v: 1, since: edge + 60 * 60 * 1000, days: {}, hours: {} } }));
  /** @param {number} ts @param {string} id */
  const row = (ts, id) => [ts, 0, 0, 1, 0, 0, 0, 0, id, null, 0, null, null, 0, 1];
  await writeFile(f.cache, JSON.stringify({ version: 22, baseId: 'b', models: ['claude-opus-5-5'], sessions: ['s'], files: { '/x.jsonl': { p: 'claude', t: [], r: [row(edge - 1, 'msg_8:r'), row(edge - DAY, 'msg_9:r')] } } }));
  const out = f.run('import', '--from', f.cache).stdout;
  assert.match(out, /1 are too close to that for the import held to tell apart/);
  assert.match(out, /Would import:[\s\S]*Claude\s+1 responses/);
});

test('a cache that cannot be read, or a mistyped command, fails and saves nothing', async t => {
  const f = await fixture(t);
  const filesBefore = (await readdir(f.dir)).sort();
  const missing = f.run('import', '--apply', '--from', join(f.dir, 'nope.json'));
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /nope\.json/);
  for (const args of [['improt'], ['import', '--aply'], ['undo', '--apply'], ['import', '--from']]) {
    const r = f.run(...args);
    assert.equal(r.status, 1, args.join(' '));
    assert.match(r.stderr, /Usage: teamclaude usage/);
  }
  assert.deepEqual((await readdir(f.dir)).sort(), filesBefore);
});

test('with nothing recorded and nothing to import, where the import stopped is still kept', async t => {
  const f = await fixture(t);
  await rm(f.state);
  const cache = JSON.parse(await readFile(f.cache, 'utf8'));
  const rows = cache.files['/x.jsonl'].r;
  const recent = [Date.now(), ...rows[0].slice(1)];
  cache.files['/x.jsonl'].r = [recent];
  await writeFile(f.cache, JSON.stringify(cache));

  assert.match(f.run('import', '--from', f.cache).stdout, /Nothing new to import/);
  assert.ok(!(await readdir(f.dir)).includes('teamclaude.usage-import.json'), 'a preview keeps nothing');
  assert.match(f.run('import', '--from', f.cache, '--apply').stdout, /Nothing new to import/);
  const kept = JSON.parse(await readFile(f.imported, 'utf8'));
  assert.ok(kept.until > 0 && kept.until < recent[0]);
  assert.match(f.run().stdout, /No usage has been imported/);

  // As if that had been run two days ago, with a response from since then.
  await writeFile(f.imported, JSON.stringify({ ...kept, until: f.since + 3 * DAY }));
  cache.files['/x.jsonl'].r = [...rows, [f.since + 4 * DAY, ...rows[0].slice(1, 8), 'msg_4:req_4', ...rows[0].slice(9)]];
  await writeFile(f.cache, JSON.stringify(cache));
  assert.match(f.run('import', '--from', f.cache, '--apply').stdout, /1 responses came after that[\s\S]*Imported:[\s\S]*3 responses/);
  assert.match(f.run('undo').stdout, /Removed/);
});

test('a recorded history that does not say when it began still limits the import', async t => {
  const f = await fixture(t);
  // A bare day may have begun 14 hours before it did in UTC: the day after `since`
  // keeps the older rows clear of that at any hour.
  const day = new Date(f.since + DAY).toISOString().slice(0, 10);
  await writeFile(f.state, JSON.stringify({ usageHistory: { v: 1, days: { [day]: [['anthropic', 'max', 'claude-opus-5-5', 1, 1, 0, 0, 0]] }, hours: {} } }));
  assert.match(f.run('import', '--from', f.cache).stdout, /Recorded usage covers from[\s\S]*1 responses came after that/);
});
