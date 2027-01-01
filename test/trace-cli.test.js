// `teamclaude traces` from set-up to deletion, through the real command with a
// throwaway home, and the units that keep it running.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { installTraceUnit, uninstallTraceUnit } from '../src/trace-service.js';

const ENTRY = new URL('../src/index.js', import.meta.url).pathname;
const skip = 'zstdCompressSync' in zlib ? false : 'needs Node 22.15 or later';

async function freePort() {
  const s = createServer().listen(0, '127.0.0.1');
  await once(s, 'listening');
  const { port } = /** @type {import('node:net').AddressInfo} */ (s.address());
  s.close();
  await once(s, 'close');
  return port;
}

test('traces: set up, collect, search, show, pause and delete', { skip }, async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'tc-traces-cli-'));
  const config = path.join(home, 'teamclaude.json');
  const listen = `127.0.0.1:${await freePort()}`;
  writeFileSync(config, JSON.stringify({ upstreamProxy: false, accounts: [], traces: { hub: { listen, dir: path.join(home, 'store'), readKey: 'tcr-reads', machines: [] } } }));
  const env = { PATH: home, HOME: home, TEAMCLAUDE_CONFIG: config, TEAMCLAUDE_DISABLE_AUTOUPDATE: '1' };
  const start = (/** @type {string[]} */ args) => spawn(process.execPath, [ENTRY, 'traces', ...args], { env, stdio: 'pipe' });
  /** @param {string[]} args @param {string} [input] */
  const run = async (args, input = '') => {
    const p = start(args);
    let out = '';
    let err = '';
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { err += d; });
    p.stdin.end(input);
    const [code] = await once(p, 'close');
    return { code, out, err };
  };
  const hub = start(['hub']);
  try {
    const [line] = await once(hub.stdout, 'data');
    assert.match(String(line), /Trace hub on/);

    const link = (await run(['add-machine', 'laptop'])).out;
    assert.match(link, /^http:\/\/127\.0\.0\.1:\d+\/#tcw-\S{40,}\n$/);
    assert.equal((await run(['connect'], 'http://192.168.1.2:3470/#tcw-x\n')).code, 1);
    // The hub reads its config again every few seconds; until then the new key is refused.
    let connected = await run(['connect'], link);
    while (connected.code !== 0) { assert.match(connected.err, /not known to this hub/); connected = await run(['connect'], link); }
    assert.equal((await run(['connect'], (await run(['read-link'])).out)).code, 0);

    const folder = path.join(home, '.claude/projects/-w');
    mkdirSync(folder, { recursive: true });
    const file = path.join(folder, 's.jsonl');
    writeFileSync(file, `${JSON.stringify({ type: 'user', uuid: 'u', timestamp: new Date().toISOString(), message: { content: 'a marker \u001b[31mred' } })}\n`);

    await run(['pause']);
    assert.match((await run(['collect', '--once'])).err, /paused/);
    await run(['resume']);
    assert.match((await run(['collect'])).err, /Collecting is off/);
    assert.match((await run(['collect', '--once'])).out, /claude 1 files, 0 excluded/);
    const waiting = path.join(home, '.codex/sessions/rollout-2026-01-01T00-00-00-0b0f7a30-6a55-4a8e-9a4a-2f5f7f0f2f11.jsonl');
    mkdirSync(path.dirname(waiting), { recursive: true });
    writeFileSync(waiting, `{"type":"session_meta","payload":"${'x'.repeat(3_000_000)}`);
    await run(['collect', '--once']);
    const status = (await run(['status'])).out;
    assert.match(status, /laptop[\s\S]*claude\s+1 active/);
    assert.match(status, /codex\s+1 files\s+3\.0 MB waiting/);

    // Without systemd, install is what turns the foreground collector on.
    assert.match((await run(['install'])).out, /no systemd here.*traces collect/);
    appendFileSync(file, `${JSON.stringify({ type: 'user', uuid: 'v', timestamp: new Date().toISOString(), message: { content: 'foreground' } })}\n`);
    const foreground = start(['collect']);
    const [collected] = await once(foreground.stdout, 'data');
    assert.match(String(collected), /Collected/);
    foreground.kill();
    await once(foreground, 'close');
    assert.match((await run(['uninstall'])).out, /Collecting is off/);
    assert.match((await run(['collect'])).err, /Collecting is off/);

    const found = (await run(['search', 'marker'])).out;
    const id = /#(\d+)/.exec(found)?.[1] ?? '';
    assert.match(found, /a marker/);
    const shown = (await run(['show', id])).out;
    assert.match(shown, /input: a marker/);
    assert.ok(!shown.includes('\u001b'));
    assert.match(JSON.parse((await run(['show', id, '--json'])).out).semconv, /v0\.1\.0$/);

    assert.match((await run(['delete', id])).out, /^Deleted 1/);
    await run(['collect', '--once']);
    assert.equal((await run(['search', 'marker'])).out, 'Nothing found.\n');
    assert.ok(existsSync(file));

    assert.match((await run(['exclude', 'client-work'])).out, /client-work/);
    assert.deepEqual(JSON.parse(readFileSync(config, 'utf8')).traces.exclude, ['client-work']);
    assert.equal((await run(['exclude', 'a'])).code, 1);
    assert.equal((await run(['nonsense'])).code, 1);
  } finally {
    hub.kill();
    await once(hub, 'close');
    rmSync(home, { recursive: true, force: true });
  }
});

test('the background units run the right command at low priority, and are removed whole', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'tc-traces-unit-'));
  const saved = process.env.XDG_CONFIG_HOME;
  delete process.env.XDG_CONFIG_HOME;
  try {
    /** @type {string[]} */
    const asked = [];
    const run = (/** @type {string[]} */ args) => { asked.push(args.join(' ')); return { code: 0, out: '' }; };
    const file = await installTraceUnit('collect', { home, run, exec: { node: '/n/node', entry: '/t/index.js' }, configPath: '/c.json' });
    const unit = readFileSync(file, 'utf8');
    assert.match(unit, /ExecStart=.*\/n\/node.* .*\/t\/index\.js.* traces collect\n/);
    assert.match(unit, /TEAMCLAUDE_CONFIG=\/c\.json/);
    assert.match(unit, /IOSchedulingClass=idle/);
    assert.deepEqual(asked, ['daemon-reload', 'enable teamclaude-traces-collect.service', 'restart teamclaude-traces-collect.service']);
    assert.equal(await uninstallTraceUnit('collect', { home, run }), true);
    assert.equal(existsSync(file), false);
    assert.equal(await uninstallTraceUnit('collect', { home, run }), false);
    await assert.rejects(installTraceUnit('hub', { home, run: () => ({ code: 1, out: 'no bus' }) }), /no bus/);
  } finally {
    if (saved !== undefined) process.env.XDG_CONFIG_HOME = saved;
    rmSync(home, { recursive: true, force: true });
  }
});
