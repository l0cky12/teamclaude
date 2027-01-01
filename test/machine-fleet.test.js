// Every machine on one page: asking linked instances without waiting for the
// ones that are off, taking only what is understood from their answers, what
// the page says about each state, and the two routes over real HTTP.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import { changeDashboardSetting } from '../src/config-ops.js';
import { renderDashboardHtml } from '../src/dashboard.js';
import { MachineFleet, askMachine, cleanSnapshot, pathTo } from '../src/machine-fleet.js';
import { containerRows, machineAge, machineAmount, machineLine, machinePercent, machineRow, machinesView, machineTiles, machineUptime } from '../src/machine-page.js';
import { createProxyServer } from '../src/server.js';
import { setUpstreamProxy, resolveUpstreamProxy, resetUpstreamProxy } from '../src/upstream-proxy.js';

test.beforeEach(() => setUpstreamProxy(resolveUpstreamProxy({ upstreamProxy: false }, {})));
test.afterEach(() => resetUpstreamProxy());

/** @returns {any} */
const snapshot = (/** @type {any} */ o = {}) => ({
  enabled: true, ageSeconds: 4, kind: 'linux', os: 'Debian 13', runsOn: '', network: 'ethernet', cores: 8, cpu: 12.3,
  history: new Array(60).fill(10), memory: { used: 4 * 1024 ** 3, total: 16 * 1024 ** 3 }, disk: { used: 50 * 1024 ** 3, total: 100 * 1024 ** 3 },
  temperature: 55, uptimeSeconds: 100_000, threads: { running: 2, total: 1200 }, docker: 'off', ...o,
});
/** @returns {any} */
const machine = (/** @type {any} */ o = {}) => ({ name: 'desk', self: false, state: 'ok', seenSeconds: 0, path: { type: 'lan' }, snapshot: snapshot(), ...o });
const answer = (/** @type {any} */ body, status = 200) => ({ status, body: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)) });
const PEER = { name: 'server', url: 'http://100.64.0.2:3456', apiKey: 'k' };

test('each way a linked machine can answer has its own state', async () => {
  const ask = (/** @type {any} */ out) => askMachine(PEER, async () => { if (out instanceof Error) throw out; return out; });
  assert.equal((await ask(answer(snapshot()))).state, 'ok');
  assert.equal((await ask(answer({ enabled: false }))).state, 'off');
  assert.equal((await ask(answer({ enabled: true, ageSeconds: null }))).state, 'waiting');
  assert.equal((await ask(answer({}, 404))).state, 'outdated');
  assert.equal((await ask(answer({}, 401))).state, 'refused');
  assert.equal((await ask(answer({}, 403))).state, 'refused');
  assert.equal((await ask(answer({}, 502))).state, 'down');
  assert.equal((await ask(answer({}, 500))).state, 'error');
  assert.equal((await ask(answer('<html>'))).state, 'error');
  assert.equal((await ask(answer({ enabled: true, kind: 'toaster', ageSeconds: 1 }))).state, 'error');
  assert.equal((await ask(new Error('timed out'))).state, 'down');
});

test('from another machine\'s answer only what is known is taken, within bounds', () => {
  const s = cleanSnapshot(snapshot({
    os: 'x'.repeat(5000), cpu: 900, memory: { used: 'lots', total: 1 }, disk: 'denied', temperature: 'made-up', threads: { running: 1 },
    history: [...new Array(500).fill(5), 'x', -1], secret: 'y', network: '<b>',
    docker: new Array(5000).fill({ name: 'a\u202eb\n', state: 'exploded', cpu: null, network: 7, env: 'z' }),
  }));
  assert.ok(s);
  assert.equal(s.os.length, 100);
  assert.deepEqual([s.cpu, s.memory, s.disk, s.temperature, s.threads, s.network], ['failed', 'failed', 'denied', 'failed', 'failed', 'failed']);
  assert.equal(s.history.length, 60);
  assert.deepEqual(s.history.slice(-3), [5, null, null]);
  assert.equal('secret' in s, false);
  assert.ok(Array.isArray(s.docker));
  assert.equal(s.docker.length, 200);
  assert.deepEqual(s.docker[0], { name: 'a b ', state: 'stopped', network: '', cpu: 'failed', memory: 'failed', since: '' });
  for (const bad of [null, 5, 'x', {}, { enabled: true }]) assert.equal(cleanSnapshot(bad), null);
});

test('how a machine is reached, with and without Tailscale to ask', () => {
  const ts = (/** @type {any} */ o) => ({ Peer: { k: { TailscaleIPs: ['100.64.0.2'], DNSName: 'server.tail.ts.net.', Online: true, ...o } } });
  assert.deepEqual(pathTo(PEER.url, ts({ Active: true, CurAddr: '1.2.3.4:5' })), { type: 'tailscale-direct', online: true });
  assert.deepEqual(pathTo('http://server:3456', ts({ Active: true, CurAddr: '' })), { type: 'tailscale-relayed', online: true });
  assert.deepEqual(pathTo(PEER.url, ts({ Active: false, CurAddr: '' })), { type: 'tailscale', online: true }, 'an idle path is not called relayed');
  assert.deepEqual(pathTo(PEER.url, ts({ Online: false })), { type: 'tailscale', online: false });
  assert.deepEqual(pathTo(PEER.url, null), { type: 'tailscale' });
  assert.deepEqual(pathTo('https://a.tail.ts.net', null), { type: 'tailscale' });
  assert.deepEqual(pathTo('http://192.168.1.5:1', null), { type: 'lan' });
  assert.deepEqual(pathTo('http://localhost:1', null), { type: 'local' });
  assert.deepEqual(pathTo('https://example.com', null), { type: 'remote' });
});

/** A fleet of `server`, whose request the test answers. */
function fleet(/** @type {(peer: any) => Promise<any>} */ request, /** @type {any} */ self = { enabled: false }) {
  let at = 1_000_000;
  let asked = 0;
  const config = { instanceName: 'desk', peers: [PEER] };
  const f = new MachineFleet(config, { snapshot: () => self }, { now: () => at, graceMs: 0, tailscale: async () => null, request: async p => { asked++; return request(p); } });
  return { f, config, pass: (/** @type {number} */ ms) => { at += ms; }, asked: () => asked };
}
const settled = () => new Promise(resolve => setImmediate(resolve));

test('a machine that never answers does not hold up the page', async () => {
  const { f, pass, asked } = fleet(() => new Promise(() => {}));
  const [self, server] = await f.list();
  assert.deepEqual([self.name, self.self, self.state], ['desk', true, 'off']);
  assert.deepEqual([server.state, server.seenSeconds, server.snapshot], ['checking', null, null]);
  pass(60_000);
  await f.list();
  assert.equal(asked(), 1, 'it is not asked again while the first is out');
});

test('a machine that goes down keeps its last readings and their age, and comes back', async () => {
  let up = true;
  const { f, pass } = fleet(async () => { if (!up) throw new Error('refused'); return answer(snapshot()); });
  await f.list(); await settled();
  let server = (await f.list())[1];
  assert.deepEqual([server.state, server.snapshot?.ageSeconds, server.seenSeconds], ['ok', 4, 0]);
  up = false;
  pass(7_200_000);
  await f.list(); await settled();
  server = (await f.list())[1];
  assert.deepEqual([server.state, server.snapshot?.ageSeconds, server.seenSeconds], ['down', 7204, 7200]);
  up = true;
  pass(10_000);
  await f.list(); await settled();
  assert.equal((await f.list())[1].state, 'ok');
});

test('an answer is reused, turning monitoring off drops old readings, and another address starts over', async () => {
  /** @type {any} */
  let says = snapshot();
  const { f, config, pass, asked } = fleet(async () => answer(says));
  await f.list(); await settled();
  await f.list();
  assert.equal(asked(), 1);
  says = { enabled: false };
  pass(10_000);
  await f.list(); await settled();
  assert.deepEqual((await f.list()).map(m => [m.state, m.snapshot]), [['off', null], ['off', null]]);
  config.peers = [{ ...PEER, url: 'http://100.64.0.3:1' }];
  await f.list();
  assert.equal(asked(), 3);
  config.peers = [];
  assert.equal((await f.list()).length, 1);
});

test('the other machines are watched only while monitoring is on here', () => {
  const { f, config, asked } = fleet(async () => answer(snapshot()));
  f.sync();
  assert.deepEqual([f.timer, asked()], [undefined, 0]);
  Object.assign(config, { machines: { enabled: true } });
  f.sync();
  assert.ok(f.timer);
  assert.equal(asked(), 1);
  Object.assign(config, { machines: { enabled: false } });
  f.sync();
  assert.equal(f.timer, undefined);
});

test('figures as people read them', () => {
  assert.deepEqual([1, 45, 120, 7200, 200_000].map(machineAge), ['1 second', '45 seconds', '2 minutes', '2 hours', '2 days']);
  assert.deepEqual([59, 7260, 100_000].map(machineUptime), ['0m', '2h 1m', '1d 3h']);
  assert.deepEqual([0, 0.04, 9.94, 9.96, 100].map(machinePercent), ['0%', '0.0%', '9.9%', '10%', '100%']);
  assert.equal(machineAmount({ used: 4 * 1024 ** 3, total: 2 * 1024 ** 4 }), '0.0 of 2.0 TiB');
  assert.equal(machineLine([0, 10, null, 20], 20, 20), 'M0.00 20.00h.01L33.33 10.00M100.00 0.00h.01', 'a gap breaks the line');
});

test('a missing reading is a dash and a reason, never a zero', () => {
  const row = machineRow(machine({ snapshot: snapshot({ cpu: 'host-mounts', memory: 'host-mounts', temperature: 'none', uptimeSeconds: 'host-mounts', threads: 'schema' }) }));
  assert.deepEqual([row.cpu.text, row.memory.text, row.uptime.text, row.running, row.total], ['–', '–', '–', '–', '']);
  assert.equal(row.memory.percent, undefined, 'and no empty bar');
  assert.equal(row.temperature.text, 'No sensor');
  const facts = Object.fromEntries(row.facts);
  assert.match(facts.RAM, /docs\/machines\.md/);
  assert.equal(row.note, 'Linux box. CPU and RAM need extra Docker mounts, see details', 'said without opening the row');
  assert.match(facts['T3 threads'], /does not know/);
  const zero = machineRow(machine({ snapshot: snapshot({ cpu: 0, threads: { running: 0, total: 0 } }) }));
  assert.deepEqual([zero.cpu.text, zero.running, zero.total], ['0%', '0', '0'], 'a real zero is shown as one');
});

test('a virtual network is not mistaken for a virtual machine', () => {
  const row = machineRow(machine({ snapshot: snapshot({ network: 'virtual' }) }));
  assert.deepEqual([row.network, row.note], ['Virtual network', 'Linux box']);
});

test('down, stale, off, outdated and refused are said differently', () => {
  const said = (/** @type {any} */ o) => { const r = machineRow(machine(o)); return [r.status, r.note]; };
  assert.deepEqual(said({}), ['Up', 'Linux box']);
  assert.deepEqual(said({ state: 'down', seenSeconds: 7200 }), ['Down', 'Seen 2 hours ago']);
  assert.deepEqual(said({ state: 'down', seenSeconds: null, snapshot: null }), ['Down', 'Never answered. Check its address in Settings']);
  assert.deepEqual(said({ snapshot: snapshot({ ageSeconds: 300 }) }), ['Stale', 'Read 5 minutes ago']);
  assert.deepEqual(said({ state: 'off', snapshot: null }), ['Up', 'Monitoring is off. Turn it on in its own dashboard']);
  assert.deepEqual(said({ self: true, state: 'off', snapshot: null }), ['Up', 'Monitoring is off. Turn it on above']);
  assert.deepEqual(said({ state: 'outdated', snapshot: null }), ['Up', 'Its TeamRouter is too old for readings. Update it there']);
  assert.deepEqual(said({ state: 'refused', snapshot: null }), ['Up', 'Its key is not accepted']);
  assert.deepEqual(said({ state: 'checking', snapshot: null }), ['Checking', 'No answer yet']);
  const down = machineRow(machine({ state: 'down', seenSeconds: 9, path: { type: 'tailscale', online: true } }));
  assert.match(down.facts[0][1], /computer is on/);
  const address = (/** @type {any} */ o) => machineRow(machine({ state: 'down', ...o })).facts.some(f => f[0] === 'Address');
  assert.deepEqual([address({ seenSeconds: null, snapshot: null }), address({ seenSeconds: 9 })], [true, false], 'only one that never answered may have a wrong address');
  assert.deepEqual([down.cpu.text, down.memory.text, down.running, down.total, down.history.length], ['–', '25%', '–', '1,200', 0], 'its last RAM stays, its CPU does not');
});

test('the alerts and the groups leave out what is not current', () => {
  const v = machinesView([
    machine({ self: true }),
    machine({ name: 'off', state: 'down', seenSeconds: 7200 }),
    machine({ name: 'full', snapshot: snapshot({ kind: 'windows', disk: { used: 919, total: 1000 }, threads: 'none' }) }),
  ]);
  assert.deepEqual(v.alerts, ['off is down. Last seen 2 hours ago.', 'full’s disk is 92% full.']);
  const g = Object.fromEntries(v.groups.map(x => [x.key, x]));
  assert.deepEqual([g.linux.count, g.linux.threads], ['1 / 2 up', '2 / 2,400 threads']);
  assert.deepEqual([g.macos.count, g.macos.rows.length], ['None', 0]);
  assert.equal(g.unknown, undefined);
  assert.equal(machinesView([machine({ state: 'down', snapshot: null })]).groups.at(-1)?.key, 'unknown', 'one never seen has a place too');
  assert.equal(machinesView(new Array(9).fill(machine({ state: 'down' }))).alerts.at(-1), 'And 5 more.');
});

const GIB = 1024 ** 3;
const tilesOf = (/** @type {any[]} */ machines) => Object.fromEntries(machineTiles(machines).map(t => [t.key, t]));

test('the averages weigh each machine by its cores and bytes', () => {
  const t = tilesOf([
    machine({ name: 'big', snapshot: snapshot({ cores: 30, cpu: 10, history: [null, 10], memory: { used: 10 * GIB, total: 90 * GIB }, disk: { used: 0, total: 1500 * GIB } }) }),
    machine({ name: 'small', snapshot: snapshot({ cores: 10, cpu: 90, history: [null, 90], memory: { used: 10 * GIB, total: 10 * GIB }, disk: { used: 500 * GIB, total: 500 * GIB } }) }),
  ]);
  // The plain means of the percentages would be 50%, 55.6% and 50%.
  assert.deepEqual([t.cpu.value, t.cpu.note], ['30.0%', '40 logical cores']);
  assert.deepEqual([t.memory.value, t.memory.note], ['20.0%', '80.0 GiB available']);
  assert.deepEqual([t.disk.value, t.disk.note], ['25.0%', '1.5 TiB available']);
  assert.deepEqual(t.cpu.history, [null, 30]);
});

test('the averages count only current readings, and say how many machines gave one', () => {
  const busy = { cpu: 100, memory: { used: 1, total: 1 }, disk: { used: 1, total: 1 } };
  const t = tilesOf([
    machine({ name: 'a' }),
    machine({ name: 'gone', state: 'down', snapshot: snapshot(busy) }),
    machine({ name: 'late', snapshot: snapshot({ ...busy, ageSeconds: 61 }) }),
    machine({ name: 'blind', snapshot: snapshot({ cpu: 'host-mounts', cores: 0, memory: 'host-mounts' }) }),
    machine({ name: 'new', state: 'checking', snapshot: null }),
  ]);
  assert.deepEqual([t.online.value, t.online.of, t.online.note], ['3', '5', '1 offline · 1 checking']);
  assert.deepEqual(t.online.ticks?.map(m => [m.name, m.tone]), [['a', 'up'], ['gone', 'down'], ['late', 'warn'], ['blind', 'up'], ['new', 'idle']]);
  assert.deepEqual([t.cpu.value, t.cpu.note], ['12.3%', '8 logical cores · 1 of 3 online']);
  assert.deepEqual([t.memory.value, t.memory.note], ['25.0%', '12.0 GiB available · 1 of 3 online']);
  assert.deepEqual([t.disk.value, t.disk.note], ['50.0%', '100.0 GiB available · 2 of 3 online']);
  assert.deepEqual([t.threads.value, t.threads.of, t.threads.note], ['4', '4,800', 'Running / total · 4 hosts']);
  const none = tilesOf([machine({ state: 'off', snapshot: null })]);
  assert.deepEqual([none.online.value, none.threads.value, none.cpu.value, none.cpu.note, none.memory.percent], ['1', '–', '–', 'No current reading', undefined], 'nothing read is not 0%');
});

test('a guest is counted once: in its host when that is read, else by itself', () => {
  const guest = machine({ name: 'ct', snapshot: snapshot({ kind: 'lxc', runsOn: ' Desk ', cores: 4, cpu: 100 }) });
  const nested = machine({ name: 'inner', snapshot: snapshot({ kind: 'lxc', runsOn: 'ct', cores: 2, cpu: 100 }) });
  assert.deepEqual([tilesOf([machine(), guest, nested]).cpu.value, tilesOf([machine(), guest, nested]).cpu.note], ['12.3%', '8 logical cores']);
  assert.equal(tilesOf([machine({ state: 'down' }), guest]).cpu.note, '4 logical cores');
  const t = tilesOf([machine({ snapshot: snapshot({ cpu: 'failed' }) }), guest]);
  assert.deepEqual([t.cpu.note, t.memory.note], ['4 logical cores · 1 of 2 online', '12.0 GiB available'], 'each figure on its own');
  assert.equal(tilesOf([machine({ snapshot: snapshot({ runsOn: 'desk' }) })]).cpu.note, '8 logical cores', 'naming itself hides nothing');
});

test('containers name their machine, are folded away, and stopped ones come last', () => {
  const c = (/** @type {any} */ o) => ({ name: 'web', state: 'up', network: 'shop_default', cpu: 1, memory: { used: 1, total: 4 }, since: '4 days', ...o });
  const m = machine({ snapshot: snapshot({ docker: [c({}), c({ name: 'old', state: 'stopped', cpu: 'none', memory: 'none' }), c({ name: 'bad', state: 'restarting', since: 'About an hour' })] }) });
  const v = machinesView([m, machine({ name: 'b', snapshot: snapshot({ docker: [c({ name: 'b1', network: 'host' })] }) })]);
  const docker = v.groups.find(g => g.key === 'docker');
  assert.equal(docker?.open, false);
  assert.equal(docker?.count, '2 / 4 up');
  assert.deepEqual(docker?.rows.map(r => [r.name, r.status, r.note, r.network, r.uptime.text]), [
    ['web', 'Up', 'On desk', 'Own network', '4d'], ['bad', 'Restarting', 'On desk', 'Own network', '1h'],
    ['b1', 'Up', 'On b', 'Host', '4d'], ['old', 'Stopped', 'On desk', 'Own network', '–'],
  ]);
  assert.deepEqual(v.alerts, ['bad on desk keeps restarting.']);
  assert.equal(containerRows({ ...m, state: 'down' })[0].status, 'Unknown', 'nobody knows, once its machine is down');
});

test('the page script runs with these functions written into it', () => {
  const html = renderDashboardHtml();
  assert.ok(html.includes('id="page-machines"'));
  assert.ok(html.includes("pages: ['machines']"));
  const script = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].at(-1)?.[1] ?? '';
  assert.doesNotThrow(() => new Function(script));
  // On their own, with only the constants the page gives them.
  const from = script.indexOf('var MACHINE_STALE_SECONDS');
  const consts = script.slice(from, script.indexOf('\n', script.indexOf('var MACHINE_GROUPS')));
  const start = script.indexOf('function machineCount');
  const view = new Function('machines', `${consts}\n${script.slice(start, script.indexOf('function drawMachines'))}\nreturn machinesView(machines);`);
  assert.deepEqual(view([machine()]), machinesView([machine()]));
});

test('the setting turns it on and off and keeps the rest', () => {
  /** @type {any} */
  const config = { machines: { docker: true } };
  changeDashboardSetting(config, { setting: 'machines', value: true });
  assert.deepEqual(config.machines, { docker: true, enabled: true });
  assert.throws(() => changeDashboardSetting(config, { setting: 'machines', value: 'yes' }));
});

test('both routes need the proxy key, and two linked proxies see each other', async () => {
  /** @type {import('node:http').Server[]} */
  const open = [];
  const start = async (/** @type {any} */ config, /** @type {any} */ snap) => {
    const am = new AccountManager([{ name: 'a', type: 'apikey', apiKey: 'sk-demo-1' }], 0.98);
    config = { upstream: 'http://127.0.0.1:2', proxy: { apiKey: 'op', clientKeys: [{ name: 'tenant', key: 'client' }] }, ...config };
    const f = new MachineFleet(config, { snapshot: () => snap }, { tailscale: async () => null, graceMs: 10_000 });
    const s = createProxyServer(am, config, { machines: { snapshot: () => snap, list: () => f.list() } });
    open.push(s);
    await new Promise(resolve => s.listen(0, '127.0.0.1', () => resolve(null)));
    return `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (s.address()).port}`;
  };
  const get = (/** @type {string} */ url, /** @type {string} */ key) => fetch(url, { headers: { 'x-api-key': key } });
  try {
    const server = await start({ instanceName: 'server' }, snapshot({ kind: 'vm' }));
    const desk = await start({ instanceName: 'desk', peers: [{ name: 'server', url: server, apiKey: 'op' }, { name: 'wrong', url: server, apiKey: 'client' }] }, { enabled: false });
    for (const route of ['machine', 'machines']) {
      const refused = await get(`${desk}/teamclaude/${route}`, 'client');
      assert.equal(refused.status, 403);
      await refused.body?.cancel();
    }
    const res = await get(`${desk}/teamclaude/machines`, 'op');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const { machines } = /** @type {any} */ (await res.json());
    assert.deepEqual(machines.map((/** @type {any} */ m) => [m.name, m.state, m.snapshot?.kind]), [['desk', 'off', undefined], ['server', 'ok', 'vm'], ['wrong', 'refused', undefined]]);
    const relayed = /** @type {any} */ (await (await get(`${desk}/teamclaude/peers/server/machines`, 'op')).json());
    assert.equal(relayed.machines[0].name, 'server', 'the instance picker shows that machine\'s own page');
  } finally {
    for (const s of open) { s.closeAllConnections(); s.close(); }
  }
});

test('the page offers the one command that adds a machine, and holds no link until asked', () => {
  const html = renderDashboardHtml();
  assert.match(html, /id="machAdd"[^>]*>Add a machine</);
  assert.ok(html.includes('npm install -g --prefix ~/.local github:l0cky12/teamclaude && ~/.local/bin/teamclaude join'));
  assert.match(html, /id="machAddBox"[^>]*><\/div>/);
});
