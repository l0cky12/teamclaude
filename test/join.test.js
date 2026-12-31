import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { closedPort, spawnServer } from '../test-helpers/spawn-server.js';
import { instanceLink } from '../src/dashboard.js';
import { JoinError, joinFleet, placeOnList, prepareConfig } from '../src/join.js';

// `teamclaude join`: against stand-ins for what it does to this machine, then
// against two real proxies through the real command.

const HUB = 'http://100.64.0.1:3456';
const LINK = instanceLink(HUB, 'tc-hub-key');

/**
 * A hub that lists peers, and this machine. `calls` is what was asked, in order.
 * @param {{ config?: any, listed?: any[], hubStatus?: number, up?: boolean, service?: boolean, manager?: boolean, relay?: number }} [opts]
 */
function world({ config = { proxy: { port: 3456, apiKey: 'tc-new-key' }, instanceName: 'newbox' }, listed = [], hubStatus = 200, up = false, service = false, manager = true, relay = 200 } = {}) {
  /** @type {string[]} */ const calls = [];
  const w = { calls, config, listed, updates: 0 };
  const reply = (/** @type {number} */ status, /** @type {any} */ json) => ({ status, body: Buffer.from(JSON.stringify(json)) });
  const host = {
    load: async () => JSON.parse(JSON.stringify(w.config)),
    update: async (/** @type {(c: any) => void} */ change) => { w.updates++; change(w.config); return JSON.parse(JSON.stringify(w.config)); },
    isUp: async () => up,
    hasService: async () => service,
    startService: manager ? async () => { calls.push('service'); } : null,
    reload: async () => { calls.push('reload'); },
    addresses: () => ['http://100.64.0.2:3456'],
    pause: async () => {},
    log: () => {},
    request: async (/** @type {any} */ peer, /** @type {string} */ route, /** @type {any} */ opts = {}) => {
      if (peer.url !== HUB) { assert.equal(peer.apiKey, 'tc-new-key'); return reply(200, { enabled: true }); }
      assert.equal(peer.apiKey, 'tc-hub-key');
      if (!hubStatus) throw new Error('connect ECONNREFUSED');
      if (hubStatus !== 200) return reply(hubStatus, {});
      if (route === 'peer-links') return reply(200, { peers: listed });
      calls.push(route);
      if (route === 'peer-links/add') { listed.push(JSON.parse(opts.body)); return reply(200, { ok: true }); }
      return reply(relay, relay === 200 ? { enabled: true } : { error: 'newbox is unreachable (timed out)' });
    },
  };
  return { w, host };
}

test('join turns monitoring on, starts the service and has the other machine list this one', async () => {
  const { w, host } = world();
  assert.deepEqual(await joinFleet({ link: LINK }, host), { name: 'newbox', url: 'http://100.64.0.2:3456' });
  assert.deepEqual(w.calls, ['service', 'peer-links/add', 'peers/newbox/machine']);
  assert.deepEqual(w.listed, [{ name: 'newbox', url: 'http://100.64.0.2:3456', apiKey: 'tc-new-key' }]);
  assert.equal(w.config.machines.enabled, true);
  assert.equal(w.config.proxy.host, '0.0.0.0');
  assert.doesNotMatch(JSON.stringify(w.config), /tc-hub-key/, 'the other machine\'s key is not kept');
});

test('a second join restarts the service and does not list the machine twice', async () => {
  const { w, host } = world({ listed: [{ name: 'called-this', url: 'http://100.64.0.2:3456' }], up: true, service: true });
  assert.equal((await joinFleet({ link: LINK }, host)).name, 'called-this');
  assert.deepEqual(w.calls, ['service', 'peers/called-this/machine']);
});

test('a link that cannot work changes nothing on this machine', async () => {
  for (const [opts, link, says] of /** @type {[any, string, RegExp][]} */ ([
    [{}, 'hello', /not a link/],
    [{ hubStatus: 0 }, LINK, /Nothing answers/],
    [{ hubStatus: 401 }, LINK, /refused the key/],
    [{ hubStatus: 403 }, LINK, /refused the key/],
    [{ hubStatus: 404 }, LINK, /Update it first/],
    [{ config: { proxy: { port: 3456, apiKey: 'tc-hub-key' } } }, LINK, /this machine's own/],
  ])) {
    const { w, host } = world(opts);
    await assert.rejects(joinFleet({ link }, host), (err) => err instanceof JoinError && says.test(err.message));
    assert.equal(w.updates, 0, String(says));
    assert.deepEqual(w.calls, []);
  }
  const { w, host } = world();
  await assert.rejects(joinFleet({ link: LINK, name: 'no spaces' }, host), /up to 64 letters/);
  assert.equal(w.updates, 0);
});

test('a proxy that runs without the service is reloaded, or has to be restarted to listen', async () => {
  const running = world({ up: true, config: { proxy: { port: 3456, host: '0.0.0.0', apiKey: 'tc-new-key' }, instanceName: 'newbox' } });
  await joinFleet({ link: LINK }, running.host);
  assert.equal(running.w.calls[0], 'reload');
  assert.ok(!running.w.calls.includes('service'));

  const loopback = world({ up: true });
  await assert.rejects(joinFleet({ link: LINK }, loopback.host), /Restart it/);
  assert.deepEqual(loopback.w.listed, []);
});

test('without a service manager the settings are saved and the rest is explained', async () => {
  const { w, host } = world({ manager: false });
  await assert.rejects(joinFleet({ link: LINK }, host), /teamclaude server/);
  assert.equal(w.config.machines.enabled, true);
  assert.deepEqual(w.listed, []);
});

test('a machine the other one cannot reach is reported, not called done', async () => {
  const { host } = world({ relay: 502 });
  await assert.rejects(joinFleet({ link: LINK }, host), /cannot read it at http:\/\/100\.64\.0\.2:3456: newbox is unreachable.*firewall/s);
});

test('prepareConfig keeps what is set and opens only a loopback address', () => {
  const kept = { proxy: { host: '100.64.0.2' }, machines: { runsOn: 'pve' }, autoUpdate: true };
  assert.deepEqual(prepareConfig(kept), { listens: false });
  assert.deepEqual(kept, { proxy: { host: '100.64.0.2' }, machines: { runsOn: 'pve', enabled: true }, autoUpdate: true });
  /** @type {any} */ const fresh = {};
  assert.deepEqual(prepareConfig(fresh), { listens: true });
  assert.equal(fresh.autoUpdate, false);
});

test('a name that belongs to another address is not taken over', () => {
  assert.throws(() => placeOnList([{ name: 'desk', url: 'http://100.64.0.9:3456' }], { name: 'desk', url: 'http://100.64.0.2:3456' }), /--name/);
});

/**
 * Run the real CLI as the machine `desk` is, with a home of its own so no real
 * unit is read or written.
 * @param {any} desk @param {string[]} args @param {{ input?: string, path?: string }} [opts]
 */
async function cli(desk, args, { input = '', path = '' } = {}) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/index.js', import.meta.url)), ...args], {
    env: { ...process.env, TEAMCLAUDE_CONFIG: desk.configPath, TEAMROUTER_CONFIG: desk.configPath, HOME: desk.dir, XDG_CONFIG_HOME: desk.dir, PATH: path + process.env.PATH },
  });
  let out = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { out += d; });
  child.stdin.end(input);
  const code = await new Promise(resolve => child.once('close', resolve));
  return { code, out };
}

/** Two real proxies, `hub` and `desk`, for as long as `run` takes. @param {(hub: any, desk: any) => Promise<void>} run */
async function withPair(run) {
  const deadPort = await closedPort();
  const start = (/** @type {string} */ name) => spawnServer({
    config: () => ({
      proxy: { apiKey: `tc-${name}-key`, host: '0.0.0.0' }, instanceName: name,
      upstream: `http://127.0.0.1:${deadPort}`, upstreamProxy: false, autoUpdate: false, accounts: [],
    }),
  });
  const hub = await start('hub');
  let desk;
  try {
    desk = await start('desk');
    await run(hub, desk);
  } finally {
    await desk?.stop();
    await hub.stop();
  }
}

const joinArgs = (/** @type {any} */ desk) => ['join', '--address', `http://127.0.0.1:${desk.port}`];
const linkTo = (/** @type {any} */ hub) => instanceLink(`http://127.0.0.1:${hub.port}`, 'tc-hub-key') + '\n';

test('the real command links one real proxy to another, and keeps the link out of its output', () => withPair(async (hub, desk) => {
  const { code, out } = await cli(desk, joinArgs(desk), { input: linkTo(hub) });
  assert.equal(code, 0, out);
  assert.match(out, /as "desk"/);
  assert.doesNotMatch(out, /tc-(hub|desk)-key/);

  const res = await fetch(`http://127.0.0.1:${hub.port}/teamclaude/peers/desk/machine`, { headers: { 'x-api-key': 'tc-hub-key' } });
  assert.equal((await res.json()).enabled, true);
  assert.doesNotMatch(await readFile(desk.configPath, 'utf8'), /tc-hub-key/);
}));

// The service step through the real command: only systemctl and loginctl are
// stand-ins, which write down what they were asked. The proxy a restart would
// start is the one already running.
test('the real command installs the service through systemd', { skip: process.platform !== 'linux' }, () => withPair(async (hub, desk) => {
  const bin = join(desk.dir, 'bin'), log = join(desk.dir, 'asked'), unit = join(desk.dir, 'systemd', 'user', 'teamclaude.service');
  await mkdir(bin);
  for (const name of ['systemctl', 'loginctl']) await writeFile(join(bin, name), `#!/bin/sh\necho ${name} "$@" >> '${log}'\n`, { mode: 0o755 });
  await mkdir(join(desk.dir, 'systemd', 'user'), { recursive: true });
  await writeFile(unit, 'an earlier install');

  // Its running proxy takes the new settings when the service restarts, which
  // the stand-in does not do: turn monitoring on the way the page would.
  const on = await fetch(`http://127.0.0.1:${desk.port}/teamclaude/dashboard-setting`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'tc-desk-key' }, body: JSON.stringify({ setting: 'machines', value: true }),
  });
  assert.equal(on.status, 200);

  const { code, out } = await cli(desk, joinArgs(desk), { input: linkTo(hub), path: bin + delimiter });
  assert.equal(code, 0, out);
  const asked = await readFile(log, 'utf8');
  assert.match(asked, /systemctl --user restart teamclaude\.service/);
  assert.match(asked, /loginctl enable-linger/);
  assert.match(await readFile(unit, 'utf8'), /server --headless/);
}));

test('a bad link given to the real command leaves no service behind', () => withPair(async (_hub, desk) => {
  const before = await readFile(desk.configPath, 'utf8');
  const { code, out } = await cli(desk, ['join'], { input: 'nonsense\n' });
  assert.equal(code, 1);
  assert.match(out, /That is not a link/);
  assert.equal(await readFile(desk.configPath, 'utf8'), before);
  await assert.rejects(access(join(desk.dir, 'systemd')));
}));
