// Collection from session files to the hub, over HTTP and real files: every
// line once whatever is interrupted, nothing excluded on the hub, and only the
// right key opens what is there.

import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { createCollector } from '../src/trace-collector.js';
import { toSpans } from '../src/trace-export.js';
import { createTraceHub } from '../src/trace-hub.js';
import { HubError, askHub } from '../src/trace-net.js';
import { createRedactor } from '../src/trace-redact.js';
import { openTraceStore } from '../src/trace-store.js';

// The hub needs SQLite and zstd from Node itself. CI's Node 20 has neither.
const skip = 'zstdCompressSync' in zlib ? false : 'needs Node 22.15 or later';
const NOW = Date.now();
const at = (/** @type {number} */ s) => new Date(NOW - 3600_000 + s * 1000).toISOString();
const gigabytes = (/** @type {number} */ n) => () => n * 1024 ** 3;

/** @typedef {Awaited<ReturnType<typeof setUp>>} World */

async function setUp() {
  const home = mkdtempSync(path.join(tmpdir(), 'tc-traces-'));
  const dir = path.join(home, 'hub');
  let free = 100;
  let now = NOW;
  let store = await openTraceStore(dir, { now: () => now, free: () => gigabytes(free)() });
  const server = createTraceHub({ store: new Proxy({}, { get: (_t, k) => { const v = /** @type {any} */ (store)[k]; return typeof v === 'function' ? v.bind(store) : v; } }), keys: () => ({ readKey: 'read', machines: [{ name: 'one', key: 'first' }, { name: 'two', key: 'second' }] }) });
  await new Promise(resolve => { server.listen(0, '127.0.0.1', () => resolve(undefined)); });
  const url = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`;
  return {
    home, dir, url,
    get store() { return store; },
    setFree(/** @type {number} */ gb) { free = gb; },
    setNow(/** @type {number} */ ms) { now = ms; },
    async restartHub() { store.close(); store = await openTraceStore(dir, { now: () => now, free: () => gigabytes(free)() }); },
    /** @param {{ exclude?: string[], key?: string, ask?: typeof askHub, now?: () => number, threads?: any, stopped?: () => boolean }} [o] */
    collector({ exclude = [], key = 'first', ...rest } = {}) {
      return createCollector({ home, hub: { url, key }, redactor: createRedactor({ exclude }), ...rest });
    },
    read: (/** @type {string} */ route, /** @type {object} */ options = {}) => askHub({ url, key: 'read' }, route, options),
    async end() {
      await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
      store.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

/** @param {string} name @param {(t: World) => Promise<void>} body */
function world(name, body) {
  test(name, { skip }, async () => {
    const saved = { ...process.env };
    for (const k of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'GROK_HOME']) delete process.env[k];
    const t = await setUp();
    try { await body(t); } finally { await t.end(); Object.assign(process.env, saved); }
  });
}

/** @param {number} n @param {string} text */
const said = (n, text, cwd = '/work') => `${JSON.stringify({ type: 'user', uuid: `u${n}`, timestamp: at(n), cwd, message: { content: text } })}\n`;
/** @param {number} n @param {string} name @param {object} input */
const used = (n, name, input) => `${JSON.stringify({ type: 'assistant', uuid: `a${n}`, timestamp: at(n), message: { id: `m${n}`, model: 'x', usage: { input_tokens: 1, output_tokens: 2 }, content: [{ type: 'tool_use', id: `t${n}`, name, input }] } })}\n`;

/** @param {World} t @param {string} name @param {string} [content] */
function claudeFile(t, name, content = '') {
  const file = path.join(t.home, '.claude/projects/-work', name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
}

/** @param {World} t */
const texts = async t => {
  /** @type {string[]} */
  const out = [];
  const visit = (/** @type {any} */ c) => { for (const s of c.steps) visitStep(s); for (const h of c.helpers) visit(h); };
  const visitStep = (/** @type {any} */ s) => { out.push(...s.texts.map((/** @type {any} */ x) => x.text)); s.steps.forEach(visitStep); (s.helpers ?? []).forEach(visit); };
  for (const c of await t.read('/v1/conversations')) visit(await t.read(`/v1/conversation?id=${c.id}`));
  return out;
};

world('a conversation arrives once, with its helper under the call that started it', async t => {
  claudeFile(t, 's1.jsonl', said(1, 'please look') + used(2, 'Agent', { prompt: 'go' }));
  claudeFile(t, 's1/subagents/agent-h.jsonl', said(3, 'go') + used(4, 'Bash', { command: 'ls' }));
  claudeFile(t, 's1/subagents/agent-h.meta.json', JSON.stringify({ description: 'Helper', toolUseId: 't2' }));
  await t.collector().pass();
  await t.collector().pass();
  const list = await t.read('/v1/conversations');
  assert.equal(list.length, 1);
  const c = await t.read(`/v1/conversation?id=${list[0].id}`);
  assert.deepEqual(c.steps.map((/** @type {any} */ s) => s.kind), ['user']);
  const call = c.steps[0].steps[0].steps[0];
  assert.deepEqual([call.name, call.helpers.length, call.helpers[0].title], ['Agent', 1, 'Helper']);
  assert.deepEqual(await texts(t), ['please look', '{"prompt":"go"}', 'go', '{"command":"ls"}']);

  const { spans } = toSpans(c);
  const byId = new Map(spans.map(s => [s.spanId, s]));
  const bash = spans.find(s => s.attributes['gen_ai.tool.name'] === 'Bash');
  /** @type {string[]} */
  const above = [];
  for (let s = bash; s; s = byId.get(s.parentSpanId ?? '')) above.push(s.name);
  assert.deepEqual(above, ['execute_tool Bash', 'chat x', 'invoke_agent', 'invoke_agent claude', 'execute_tool Agent', 'chat x', 'invoke_agent', 'invoke_agent claude']);
});

world('a line still being written waits until it is finished', async t => {
  const whole = said(2, 'second');
  const file = claudeFile(t, 's.jsonl', said(1, 'first') + whole.slice(0, 30));
  const c = t.collector();
  await c.pass();
  assert.deepEqual(await texts(t), ['first']);
  appendFileSync(file, whole.slice(30));
  await c.pass();
  assert.deepEqual(await texts(t), ['first', 'second']);
});

world('a last line that never got its newline is taken once the file is quiet, and what follows is not lost', async t => {
  const file = claudeFile(t, 's.jsonl', said(1, 'first').trimEnd());
  utimesSync(file, new Date(NOW - 3600_000), new Date(NOW - 3600_000));
  const c = t.collector();
  await c.pass();
  appendFileSync(file, `\n${said(2, 'second')}`);
  await c.pass();
  assert.deepEqual(await texts(t), ['first', 'second']);
});

world('stopped anywhere, a copy goes on without loss or doubles', async t => {
  const lines = Array.from({ length: 40 }, (_, i) => said(i, `line ${i} ${'x'.repeat(150_000)}`));
  claudeFile(t, 's.jsonl', lines.join(''));
  // Killed after an answer was lost: the hub stored the lines, the collector never heard.
  let calls = 0;
  /** @type {typeof askHub} */
  const cut = async (hub, route, options) => {
    const answer = await askHub(hub, route, options);
    if (route === '/v1/append' && ++calls === 2) throw Object.assign(new Error('gone'), { code: 'ECONNRESET' });
    return answer;
  };
  const c = t.collector({ ask: cut });
  await assert.rejects(c.pass(), /gone/);
  const partly = (await t.read('/v1/status')).apps[0].lines;
  assert.ok(partly > 0 && partly < 40, String(partly));
  await t.restartHub();
  await c.pass();
  await t.collector().pass();
  assert.equal((await t.read('/v1/status')).apps[0].lines, 40);
  assert.deepEqual((await texts(t)).map(x => x.replace(/ x+$/, '')), lines.map((_, i) => `line ${i}`));
});

world('two collectors at once store every line once', async t => {
  for (let f = 0; f < 5; f++) claudeFile(t, `s${f}.jsonl`, Array.from({ length: 20 }, (_, i) => said(i, `${f}:${i}`)).join(''));
  await Promise.all([t.collector().pass(), t.collector().pass()]);
  const found = await texts(t);
  assert.equal(found.length, 100);
  assert.equal(new Set(found).size, 100);
});

world('a file that was replaced is read again from its start', async t => {
  const file = claudeFile(t, 's.jsonl', said(1, 'old one') + said(2, 'old two'));
  const c = t.collector();
  await c.pass();
  writeFileSync(file, said(3, 'new and longer than what was there before') + said(4, 'new two') + said(5, 'new three'));
  await c.pass();
  assert.deepEqual(await texts(t), ['new and longer than what was there before', 'new two', 'new three']);
});

world('a file replaced by one of the same size is read again', async t => {
  const file = claudeFile(t, 's.jsonl', said(1, 'old'));
  const c = t.collector();
  await c.pass();
  writeFileSync(file, said(1, 'new'));
  utimesSync(file, new Date(NOW + 5000), new Date(NOW + 5000));
  await c.pass();
  assert.deepEqual(await texts(t), ['new']);
  writeFileSync(file, said(1, 'two'));
  await t.collector().pass();
  assert.deepEqual(await texts(t), ['two']);
});

world('a Codex file moved to the archive is the same conversation', async t => {
  const name = 'rollout-2030-01-01T00-00-00-0b0f7a30-6a55-4a8e-9a4a-2f5f7f0f2f11.jsonl';
  const line = (/** @type {object} */ r) => `${JSON.stringify({ timestamp: at(1), ...r })}\n`;
  const from = path.join(t.home, '.codex/sessions/2030/01/01');
  mkdirSync(from, { recursive: true });
  mkdirSync(path.join(t.home, '.codex/archived_sessions'), { recursive: true });
  writeFileSync(path.join(from, name), line({ type: 'session_meta', payload: { id: 'x', cwd: '/work' } }) + line({ type: 'event_msg', payload: { type: 'user_message', message: 'hello' } }));
  const c = t.collector();
  await c.pass();
  renameSync(path.join(from, name), path.join(t.home, '.codex/archived_sessions', name));
  await c.pass();
  assert.deepEqual(await texts(t), ['hello']);
});

world('planted credentials do not reach the hub, nor the disk under it', async t => {
  const secret = ['sk-', 'ant-api03-', 'Zz9'.repeat(12)].join('');
  claudeFile(t, 's.jsonl', said(1, `use ${secret} now`) + used(2, 'Bash', { command: `curl -H "x-api-key: ${secret}"` }));
  let sent = '';
  const report = await t.collector({ ask: (hub, route, options) => { sent += options?.body ?? ''; return askHub(hub, route, options); } }).pass();
  assert.ok(sent.includes('[REDACTED]') && !sent.includes(secret));
  assert.equal(report.secrets, 2);
  assert.deepEqual((await texts(t))[0], 'use [REDACTED] now');
});

world('a conversation that ran in an excluded folder, or used a tool there, is never sent, nor are its helpers', async t => {
  claudeFile(t, 'ran.jsonl', said(1, 'private one', '/home/me/Client-Work'));
  claudeFile(t, 'used.jsonl', said(1, 'private two') + used(2, 'Read', { file_path: '/home/me/client-work/names.csv' }));
  claudeFile(t, 'used/subagents/agent-h.jsonl', said(3, 'private helper'));
  claudeFile(t, 'named.jsonl', said(1, 'keep this') + said(2, 'folders: a, client-work, b'));
  let sent = '';
  /** @type {typeof askHub} */
  const ask = (hub, route, options) => { if (route === '/v1/append') sent += options?.body; return askHub(hub, route, options); };
  const c = t.collector({ exclude: ['client-work'], ask });
  const report = await c.pass();
  assert.ok(!/private|client-work/i.test(sent));
  assert.equal(report.apps.claude.excluded, 3);
  assert.deepEqual(await texts(t), ['keep this', '[WITHHELD: excluded folder]']);
});

world('an excluded folder written with JSON escapes is excluded too', async t => {
  claudeFile(t, 'cwd.jsonl', said(1, 'private', '/work/client-work').replace('client', '\\u0063lient'));
  claudeFile(t, 'tool.jsonl', said(1, 'private') + used(2, 'Bash', { command: 'cd /client-work' }).replace('client', 'cl\\u0069ent'));
  const report = await t.collector({ exclude: ['client-work'] }).pass();
  assert.equal(report.apps.claude.excluded, 2);
  assert.deepEqual(await texts(t), []);
});

world('one that touches an excluded folder later is taken off the hub, and stays off', async t => {
  const file = claudeFile(t, 's.jsonl', said(1, 'findable'));
  const c = t.collector({ exclude: ['client-work'] });
  await c.pass();
  assert.equal((await t.read('/v1/search?q=findable')).length, 1);
  appendFileSync(file, used(2, 'Bash', { command: 'cd ~/client-work' }));
  await c.pass();
  appendFileSync(file, said(3, 'findable again'));
  await c.pass();
  await t.collector({ exclude: ['client-work'] }).pass();
  assert.deepEqual(await t.read('/v1/search?q=findable'), []);
  assert.deepEqual(await t.read('/v1/conversations'), []);
  assert.ok(!onDisk(t).includes('findable'));
});

world('a new excluded folder takes earlier conversations off, and an allowed one brings them back', async t => {
  claudeFile(t, 'a.jsonl', said(1, 'about a', '/projects/alpha'));
  claudeFile(t, 'b.jsonl', said(1, 'about b', '/projects/beta'));
  await t.collector().pass();
  await t.collector({ exclude: ['alpha'] }).pass();
  assert.deepEqual(await texts(t), ['about b']);
  await t.collector({ exclude: ['beta'] }).pass();
  assert.deepEqual(await texts(t), ['about a']);
});

world('after a new excluded folder, what a kept conversation said about it is withheld on the hub too', async t => {
  const file = claudeFile(t, 's.jsonl', said(1, 'keep this') + said(2, 'folders: alpha, beta'));
  await t.collector().pass();
  await t.collector({ exclude: ['alpha'] }).pass();
  assert.deepEqual(await texts(t), ['keep this', '[WITHHELD: excluded folder]']);
  assert.deepEqual(await t.read('/v1/search?q=alpha'), []);
  await t.collector({ exclude: ['gamma'] }).pass();
  assert.deepEqual(await texts(t), ['keep this', 'folders: alpha, beta']);
  appendFileSync(file, said(3, 'more'));
  await t.collector({ exclude: ['gamma'] }).pass();
  assert.equal((await t.read('/v1/status')).apps[0].lines, 3);
});

world('a line too long to take is left out with a note, and an excluded folder in it still counts', async t => {
  const long = (/** @type {string} */ end) => said(2, 'x'.repeat(65 * 1024 * 1024) + end);
  claudeFile(t, 'plain.jsonl', said(1, 'before') + long('') + said(3, 'after'));
  claudeFile(t, 'named.jsonl', said(1, 'private') + long(' ~/client-work '));
  const report = await t.collector({ exclude: ['client-work'] }).pass();
  assert.equal(report.apps.claude.excluded, 1);
  assert.deepEqual(await texts(t), ['before', 'after']);
  assert.deepEqual((await t.read('/v1/status')).unknown.map((/** @type {any} */ u) => u.type), ['too long']);
});

world('a helper that does not say yet whose it is waits, and follows an excluded chat', async t => {
  const id = (/** @type {number} */ n) => `0b0f7a30-6a55-4a8e-9a4a-2f5f7f0f2f1${n}`;
  const dir = path.join(t.home, '.codex/sessions');
  mkdirSync(dir, { recursive: true });
  const meta = (/** @type {object} */ payload) => `${JSON.stringify({ type: 'session_meta', timestamp: at(1), payload })}\n`;
  const message = `${JSON.stringify({ type: 'event_msg', timestamp: at(2), payload: { type: 'user_message', message: 'private' } })}\n`;
  writeFileSync(path.join(dir, `rollout-1-${id(1)}.jsonl`), meta({ id: id(1), cwd: '/client-work' }));
  const helper = path.join(dir, `rollout-2-${id(2)}.jsonl`);
  const first = meta({ id: id(2), cwd: '/work', parent_thread_id: id(1) });
  writeFileSync(helper, first.slice(0, 40));
  const grok = path.join(t.home, '.grok/sessions/work/g1');
  mkdirSync(grok, { recursive: true });
  writeFileSync(path.join(grok, 'updates.jsonl'), `${JSON.stringify({ private: 1 })}\n`);
  const below = first.replaceAll(id(2), id(3)).replaceAll(id(1), id(2)) + message;
  writeFileSync(path.join(dir, `rollout-3-${id(3)}.jsonl`), below);
  let sent = '';
  const c = t.collector({ exclude: ['client-work'], ask: (hub, route, options) => { if (route === '/v1/append') sent += options?.body; return askHub(hub, route, options); } });
  const report = await c.pass();
  assert.equal(report.apps.codex.waiting, 40 + below.length);
  assert.ok(report.apps.grok.waiting > 0);
  writeFileSync(helper, first + message);
  writeFileSync(path.join(grok, 'summary.json'), JSON.stringify({ info: { cwd: '/client-work' } }));
  const { apps } = await c.pass();
  assert.deepEqual([apps.codex.excluded, apps.grok.excluded, sent], [3, 1, '']);
  assert.deepEqual(await t.read('/v1/conversations'), []);
});

world('a file attached from an excluded folder, or a move into one, excludes the conversation', async t => {
  const line = (/** @type {object} */ r) => `${JSON.stringify({ timestamp: at(1), ...r })}\n`;
  claudeFile(t, 'attached.jsonl', line({ type: 'attachment', attachment: { type: 'file', filename: '/client-work/a', content: { file: { content: 'private' } } } }));
  claudeFile(t, 'moved.jsonl', said(1, 'private') + line({ type: 'relocated', relocatedCwd: '/client-work' }));
  claudeFile(t, 'worktree.jsonl', said(1, 'private') + line({ type: 'worktree-state', worktreeSession: { originalCwd: '/client-work' } }));
  const dir = path.join(t.home, '.codex/sessions');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'rollout-1-0b0f7a30-6a55-4a8e-9a4a-2f5f7f0f2f11.jsonl'), line({ type: 'session_meta', payload: { id: 'x' } })
    + line({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', id: 'i', content: [{ type: 'mention', name: 'a', path: '/client-work/a' }, { type: 'text', text: 'private' }] } } }));
  const { apps } = await t.collector({ exclude: ['client-work'] }).pass();
  assert.deepEqual([apps.claude.excluded, apps.codex.excluded], [3, 1]);
  assert.ok(!onDisk(t).includes('private'));
});

world('what stands beside a file is followed after its last line: a new title arrives, an excluded folder takes it off', async t => {
  const dir = path.join(t.home, '.grok/sessions/work/g1');
  mkdirSync(dir, { recursive: true });
  const summary = (/** @type {object} */ s) => writeFileSync(path.join(dir, 'summary.json'), JSON.stringify(s));
  writeFileSync(path.join(dir, 'updates.jsonl'), `${JSON.stringify({ params: { update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'hello' } } } })}\n`);
  summary({ info: { cwd: '/work' } });
  let appends = 0;
  const c = t.collector({ exclude: ['client-work'], ask: (hub, route, options) => { if (route === '/v1/append') appends++; return askHub(hub, route, options); } });
  await c.pass();
  summary({ info: { cwd: '/work' }, generated_title: 'Named later' });
  await c.pass();
  await c.pass();
  assert.deepEqual([(await t.read('/v1/conversations'))[0].title, appends, await texts(t)], ['Named later', 2, ['hello']]);
  summary({ info: { cwd: '/client-work' }, generated_title: 'Named later' });
  await c.pass();
  assert.deepEqual(await t.read('/v1/conversations'), []);
  assert.ok(!onDisk(t).includes('Named later'));
});

world('excluding a chat takes off the helpers whose files are gone', async t => {
  const file = claudeFile(t, 's.jsonl', said(1, 'findable chat'));
  const helper = claudeFile(t, 's/subagents/agent-h.jsonl', said(2, 'findable helper'));
  await t.collector({ exclude: ['client-work'] }).pass();
  rmSync(helper);
  appendFileSync(file, used(3, 'Bash', { command: 'cd ~/client-work' }));
  await t.collector({ exclude: ['client-work'] }).pass();
  assert.deepEqual(await t.read('/v1/search?q=findable'), []);
  assert.ok(!onDisk(t).includes('findable'));
});

world('a helper that appears after its chat was deleted is not collected, by a collector that did not hear of it either', async t => {
  const chat = claudeFile(t, 's.jsonl', said(1, 'findable chat'));
  const helper = claudeFile(t, 's/subagents/agent-h.jsonl', said(2, 'findable helper'));
  const c = t.collector();
  await c.pass();
  const [{ id }] = await t.read('/v1/conversations');
  await t.read(`/v1/conversation?id=${id}`, { method: 'DELETE' });
  claudeFile(t, 's/subagents/agent-late.jsonl', said(3, 'findable late'));
  await c.pass();
  rmSync(chat);
  rmSync(helper);
  claudeFile(t, 's/subagents/agent-later.jsonl', said(4, 'findable later'));
  await t.collector().pass();
  assert.deepEqual(await t.read('/v1/search?q=findable'), []);
});

world('a helper whose chat was never here is listed, and deleting it holds for the ones after it', async t => {
  claudeFile(t, 's/subagents/agent-a.jsonl', said(1, 'findable a'));
  await t.collector().pass();
  const [{ id }] = await t.read('/v1/conversations');
  assert.deepEqual(await t.read(`/v1/conversation?id=${id}`, { method: 'DELETE' }), { deleted: 1 });
  claudeFile(t, 's/subagents/agent-b.jsonl', said(2, 'findable b'));
  await t.collector().pass();
  assert.deepEqual(await t.read('/v1/conversations'), []);
});

world('a deleted conversation is gone from the disk and is not collected again', async t => {
  const file = claudeFile(t, 's.jsonl', said(1, 'forgetme please'));
  claudeFile(t, 's/subagents/agent-h.jsonl', said(2, 'forgetme helper'));
  // Enough words that the index is in several parts, where a deleted one could stay behind.
  for (let f = 0; f < 30; f++) claudeFile(t, `other${f}.jsonl`, said(f, Array.from({ length: 2000 }, (_, i) => `w${f}x${i}`).join(' ')));
  const before = readFileSync(file);
  await t.collector().pass();
  const [{ id }] = await t.read('/v1/search?q=forgetme%20please');
  assert.deepEqual(await t.read(`/v1/conversation?id=${id}`, { method: 'DELETE' }), { deleted: 2 });
  assert.ok(!onDisk(t).includes('forgetme'));
  assert.deepEqual(readFileSync(file), before);
  appendFileSync(file, said(3, 'forgetme more'));
  claudeFile(t, 's/subagents/agent-late.jsonl', said(4, 'forgetme late'));
  await t.collector().pass();
  assert.deepEqual(await t.read('/v1/search?q=forgetme'), []);
});

world('conversations past their time are removed with what T3 Code said of them, and not collected again', async t => {
  claudeFile(t, 's.jsonl', said(1, 'long ago'));
  const threads = async () => ({ state: 'ok', threads: [{ conversation: 's', title: 'findable title' }, { conversation: 'never-collected', title: 'findable other' }] });
  await t.collector({ threads }).pass();
  assert.equal((await t.read('/v1/conversations'))[0].title, 'findable title');
  assert.ok(!onDisk(t).includes('findable other'));
  t.setNow(NOW + 364 * 86_400_000);
  assert.equal(t.store.expire(365), 0);
  t.setNow(NOW + 366 * 86_400_000);
  assert.equal(t.store.expire(365), 1);
  await t.collector({ threads }).pass();
  assert.ok(!onDisk(t).includes('findable'));
  assert.deepEqual(await t.read('/v1/conversations'), []);
});

world('a computer\'s key adds its own conversations and reads none', async t => {
  claudeFile(t, 's.jsonl', said(1, 'mine'));
  await t.collector().pass();
  const [{ id }] = await t.read('/v1/conversations');
  for (const key of ['first', 'second']) {
    for (const route of ['/v1/status', '/v1/conversations', '/v1/search?q=mine', `/v1/conversation?id=${id}`]) {
      await assert.rejects(askHub({ url: t.url, key }, route), e => e instanceof HubError && e.status === 404);
    }
    await assert.rejects(askHub({ url: t.url, key }, `/v1/conversation?id=${id}`, { method: 'DELETE' }), e => e instanceof HubError && e.status === 404);
  }
  assert.deepEqual(await askHub({ url: t.url, key: 'second' }, '/v1/positions'), []);
  await assert.rejects(askHub({ url: t.url, key: 'read' }, '/v1/positions'), e => e instanceof HubError && e.status === 404);
  for (const key of ['', 'other']) await assert.rejects(askHub({ url: t.url, key }, '/v1/status'), e => e instanceof HubError && e.status === 401);
  // The same conversation id on another computer is another conversation.
  await t.collector({ key: 'second' }).pass();
  assert.deepEqual((await t.read('/v1/conversations')).map((/** @type {any} */ c) => c.machine).sort(), ['one', 'two']);
});

world('the hub refuses what it cannot read, and takes nothing when its disk is nearly full', async t => {
  const post = (/** @type {string} */ route, /** @type {string} */ body) => askHub({ url: t.url, key: 'first' }, route, { method: 'POST', body });
  const bad = (/** @type {unknown} */ e) => e instanceof HubError && e.status === 400;
  for (const body of ['', 'x\n', '{}\n', '{"app":"claude","conversation":"c","start":5,"end":2,"before":"","after":"","rules":"","withheld":0,"beside":""}\n', '{"app":"other","conversation":"c","start":0,"end":2,"before":"","after":"","rules":"","withheld":0,"beside":""}\n0 {}\n']) await assert.rejects(post('/v1/append', body), bad, body);
  await assert.rejects(post('/v1/mark', '{}'), bad);
  await assert.rejects(post('/v1/threads', '{}'), bad);
  claudeFile(t, 's.jsonl', said(1, 'later'));
  t.setFree(1);
  await assert.rejects(t.collector().pass(), e => e instanceof HubError && e.status === 507);
  t.setFree(100);
  await t.collector().pass();
  assert.deepEqual(await texts(t), ['later']);
});

world('only the owner can read the store', async t => {
  claudeFile(t, 's.jsonl', said(1, 'x'));
  await t.collector().pass();
  assert.equal(statSync(t.dir).mode & 0o777, 0o700);
  for (const f of readdirSync(t.dir)) assert.equal(statSync(path.join(t.dir, f)).mode & 0o777, 0o600, f);
});

world('what T3 Code knows is kept, a chat deleted there included, unless its title names an excluded folder', async t => {
  claudeFile(t, 'kept.jsonl', said(1, 'kept text'));
  claudeFile(t, 'hidden.jsonl', said(1, 'hidden text'));
  const fact = { deleted: false, prs: [], runs: 1, failedRuns: 0, added: 1, removed: 0, byAgent: false };
  const threads = async () => ({ state: 'ok', threads: [{ ...fact, conversation: 'kept', title: null, deleted: true, prs: [['me/x#1', 'merged']] }, { ...fact, conversation: 'hidden', title: 'Client-Work plan' }] });
  await t.collector({ exclude: ['client-work'], threads }).pass();
  const [c, ...others] = await t.read('/v1/conversations');
  assert.deepEqual([c.thread.deleted, c.thread.prs, others.length], [true, [['me/x#1', 'merged']], 0]);
  assert.deepEqual(await texts(t), ['kept text']);
});

world('search words are only words', async t => {
  claudeFile(t, 's.jsonl', said(1, 'the needle OR (this) "that"'));
  await t.collector().pass();
  const [hit] = await t.read(`/v1/search?q=${encodeURIComponent('needle')}`);
  assert.match(hit.snippet, /needle/);
  for (const q of ['"', 'needle*', 'NOT', 'a AND', '(', 'text:needle', '']) assert.ok(Array.isArray(await t.read(`/v1/search?q=${encodeURIComponent(q)}`)), q);
});

/** @param {World} t  every byte the hub has on disk */
function onDisk(t) {
  return readdirSync(t.dir).map(f => readFileSync(path.join(t.dir, f)).toString('latin1')).join('');
}
