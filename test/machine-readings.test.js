// The readings behind the Machines page: each parser against output captured
// from a real machine (names removed), and what is said when a file is
// missing, malformed or about some other machine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  cgroupMemory, countCpus, cpuPercent, defaultInterface, diskUse, linuxLoad, linuxNetwork, linuxPlace, linuxTemperature,
  looksVirtual, macNetwork, parseMeminfo, parseProcStat, parseUptime, parseVmStat, parseWindowsFacts, shiftedIds,
} from '../src/machine-readings.js';
import { DockerReader, parseContainer, parseStats, socketGet } from '../src/machine-docker.js';
import { countThreads } from '../src/machine-threads.js';
import { MachineMonitor, HISTORY_MINUTES } from '../src/machine-monitor.js';

const STAT = `cpu  38398636 2119295 9243436 245578700 5085721 0 163096 0 353661 0
cpu0 2592539 128925 665772 17471192 448580 0 20985 0 16620 0
cpu1 2592539 128925 665772 17471192 448580 0 20985 0 16620 0
intr 1 2 3
`;
const MEMINFO = `MemTotal:       15818468 kB
MemFree:         3898320 kB
MemAvailable:   13023652 kB
`;
const ROUTE = `Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT
wlan0\t00000000\t0101020A\t0003\t0\t0\t600\t00000000\t0\t0\t0
enp0s31f6\t00000000\t0101020A\t0003\t0\t0\t100\t00000000\t0\t0\t0
docker0\t000011AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0
`;

/** File reads answered from a table; a directory's names come from the paths under it. */
function files(/** @type {Record<string, string>} */ table) {
  return {
    text: async (/** @type {string} */ p) => table[p] ?? null,
    exists: async (/** @type {string} */ p) => Object.keys(table).some(k => k === p || k.startsWith(p + '/')),
    list: async (/** @type {string} */ p) => [...new Set(Object.keys(table).filter(k => k.startsWith(p + '/')).map(k => k.slice(p.length + 1).split('/')[0]))],
  };
}

test('CPU ticks: waiting for a disk is idle, guest time is not counted twice', () => {
  const t = parseProcStat(STAT);
  assert.equal(t?.total, 38398636 + 2119295 + 9243436 + 245578700 + 5085721 + 163096);
  assert.equal(t?.busy, 38398636 + 2119295 + 9243436 + 163096);
  for (const bad of [null, '', 'cpu  a b c d', 'cpu  1 2']) assert.equal(parseProcStat(bad), null);
});

test('CPU percent needs time to have passed and a counter that went forward', () => {
  assert.equal(cpuPercent({ busy: 10, total: 100 }, { busy: 35, total: 200 }), 25);
  assert.equal(cpuPercent({ busy: 10, total: 100 }, { busy: 10, total: 100 }), null);
  assert.equal(cpuPercent({ busy: 10, total: 100 }, { busy: 5, total: 200 }), null);
});

test('memory in use is what is not available, so cache does not count', () => {
  assert.deepEqual(parseMeminfo(MEMINFO), { used: (15818468 - 13023652) * 1024, total: 15818468 * 1024 });
  assert.equal(parseMeminfo('MemTotal: 5 kB\n'), null, 'no MemAvailable: not guessed');
  assert.equal(parseMeminfo(null), null);
  assert.equal(parseUptime('216342.55 1.0\n'), 216342.55);
  assert.equal(parseUptime('x'), null);
});

test('the cpuset list counts single CPUs and ranges', () => {
  assert.equal(countCpus('0,2,4-11\n'), 10);
  assert.equal(countCpus(''), 0);
});

test('the default route with the lowest metric is the connection', async () => {
  assert.equal(defaultInterface(ROUTE), 'enp0s31f6');
  assert.equal(defaultInterface('Iface\n'), null);
  const net = '/sys/class/net/enp0s31f6';
  assert.equal(await linuxNetwork(files({ '/proc/net/route': ROUTE, [net + '/device/x']: '' })), 'ethernet');
  assert.equal(await linuxNetwork(files({ '/proc/net/route': ROUTE, [net + '/device/x']: '', [net + '/wireless/x']: '' })), 'wifi');
  assert.equal(await linuxNetwork(files({ '/proc/net/route': ROUTE })), 'virtual');
  assert.equal(await linuxNetwork(files({})), 'none');
});

test('the CPU sensor is picked by name, never a drive or a network card', async () => {
  const hw = '/sys/class/hwmon';
  const other = { [hw + '/hwmon0/name']: 'nvme\n', [hw + '/hwmon0/temp1_input']: '91000\n' };
  assert.equal(await linuxTemperature(files(other)), 'none');
  assert.equal(await linuxTemperature(files({
    ...other, [hw + '/hwmon1/name']: 'coretemp\n',
    [hw + '/hwmon1/temp1_input']: '58000\n', [hw + '/hwmon1/temp1_label']: 'Package id 0\n',
    [hw + '/hwmon1/temp2_input']: '66000\n', [hw + '/hwmon1/temp2_label']: 'Core 0\n',
  })), 58);
  assert.equal(await linuxTemperature(files({ [hw + '/hwmon2/name']: 'k10temp', [hw + '/hwmon2/temp1_input']: '80500', [hw + '/hwmon2/temp1_label']: 'Tctl' })), 80.5);
  assert.equal(await linuxTemperature(files({ [hw + '/hwmon2/name']: 'cpu_thermal', [hw + '/hwmon2/temp1_input']: 'garbage' })), 'none');
  assert.equal(await linuxTemperature(files({})), 'none');
});

const SHIFTED = '         0     100000      65536\n';
const LXC = {
  '/.dockerenv': '', '/proc/self/uid_map': SHIFTED,
  '/proc/uptime': '217192.10 1.0\n', '/proc/meminfo': 'MemTotal: 64260000 kB\nMemAvailable: 30000000 kB\n', '/proc/stat': STAT,
};
const HOST = {
  '/host/cgroup/memory.current': '7343095808\n', '/host/cgroup/memory.max': 'max\n',
  '/host/cgroup/memory.stat': 'anon 1\ninactive_file 1185280000\nactive_file 1487970304\nslab_reclaimable 205250792\n',
  '/host/cgroup/cpu.stat': 'usage_usec 195945598\nuser_usec 1\n', '/host/cgroup/cpuset.cpus.effective': '0,2,4-11\n',
  '/host/proc/meminfo': 'MemTotal:       32768000 kB\n',
  '/host/proc/1/stat': '1 (sys temd) x) S 0 1 1 0 -1 4194560 4620 79390 159 384 20 24 99 94 20 0 1 0 17700 24141824 3294\n',
};

test('Docker inside LXC never shows the machine around it', async () => {
  const at = await linuxPlace(files(LXC));
  assert.deepEqual(at, { kind: 'lxc', container: true, scope: 'blocked' });
  assert.deepEqual(await linuxLoad(at.scope, 0, files(LXC)), { cpu: 'host-mounts', cores: 0, memory: 'host-mounts', uptimeSeconds: 'host-mounts' });
});

test('with the LXC\'s own files mounted, its figures are read from those', async () => {
  const f = files({ ...LXC, ...HOST });
  const at = await linuxPlace(f);
  assert.equal(at.scope, 'cgroup');
  const r = await linuxLoad(at.scope, 5_000, f);
  assert.equal(r.cores, 10);
  assert.deepEqual(r.cpu, { busy: 195945598, total: 5_000 * 1000 * 10 });
  assert.deepEqual(r.memory, { used: 7343095808 - 1185280000 - 1487970304 - 205250792, total: 32768000 * 1024 });
  assert.equal(r.uptimeSeconds, 217192.10 - 177);
  assert.equal(cgroupMemory('5', 'nothing', 'max', null), null, 'an unknown layout is no reading');
});

test('a plain container, a rootless one, a native LXC and a virtual machine are told apart', async () => {
  const box = { '/proc/cpuinfo': 'flags\t: fpu vme\n', '/sys/class/dmi/id/sys_vendor': 'Dell Inc.\n' };
  assert.deepEqual(await linuxPlace(files(box)), { kind: 'linux', container: false, scope: 'proc' });
  assert.deepEqual(await linuxPlace(files({ ...box, '/.dockerenv': '', '/proc/self/uid_map': '0 0 4294967295\n' })), { kind: 'linux', container: true, scope: 'proc' });
  assert.equal(shiftedIds('0 1000 1\n1 100000 65536\n'), false, 'rootless Docker sees the real /proc');
  assert.equal(shiftedIds(null), false);
  assert.deepEqual(await linuxPlace(files({ ...box, '/run/systemd/container': 'lxc\n' })), { kind: 'lxc', container: false, scope: 'proc' });
  assert.equal((await linuxPlace(files({ '/proc/cpuinfo': 'flags\t: fpu hypervisor lm\n' }))).kind, 'vm');
  assert.equal(looksVirtual(null, 'QEMU Standard PC'), true);
});

test('Windows: the adapter of the default route, and a real PC running Hyper-V is not a VM', () => {
  const pc = { route: true, media: 'Native 802.11', hardware: true, maker: 'Dell Inc.', model: 'Precision 5690' };
  assert.deepEqual(parseWindowsFacts(JSON.stringify(pc)), { network: 'wifi', virtual: false });
  assert.equal(parseWindowsFacts(JSON.stringify({ ...pc, media: '802.3' })).network, 'ethernet');
  assert.equal(parseWindowsFacts(JSON.stringify({ ...pc, media: 'Unspecified', hardware: false })).network, 'virtual');
  assert.equal(parseWindowsFacts(JSON.stringify({ ...pc, route: false })).network, 'none');
  assert.equal(parseWindowsFacts(JSON.stringify({ ...pc, maker: 'Microsoft Corporation', model: 'Virtual Machine' })).virtual, true);
  for (const bad of [null, '', 'Get-NetRoute : Access denied', 'null']) assert.equal(parseWindowsFacts(bad).virtual, false);
  assert.equal(parseWindowsFacts('oops').network, 'failed');
});

test('macOS: memory and network from what its tools print', () => {
  const vm = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                               10000.
Pages wired down:                         20000.
Pages purgeable:                           1000.
Anonymous pages:                          50000.
Pages occupied by compressor:              3000.
`;
  assert.deepEqual(parseVmStat(vm, 1e10), { used: 72000 * 16384, total: 1e10 });
  assert.equal(parseVmStat('nope', 1e10), null);
  const ports = 'Hardware Port: Ethernet\nDevice: en0\n\nHardware Port: Wi-Fi\nDevice: en1\n';
  assert.equal(macNetwork('  interface: en1\n', ports), 'wifi');
  assert.equal(macNetwork('  interface: en0\n', ports), 'ethernet');
  assert.equal(macNetwork('  interface: utun3\n', ports), 'virtual');
  assert.equal(macNetwork(null, null), 'none');
});

test('a disk that cannot be read is a reason, not a zero', async () => {
  const d = await diskUse(tmpdir());
  assert.ok(typeof d === 'object' && d.total > 0);
  assert.equal(await diskUse('/no/such/place/at/all'), 'failed');
});

const STATS = (/** @type {number} */ used, /** @type {string} */ read) => ({
  read, cpu_stats: { cpu_usage: { total_usage: used }, online_cpus: 14 },
  memory_stats: { usage: 20512768, limit: 16198111232, stats: { inactive_file: 557056 } },
});

test('a container\'s state, network and time come from the list alone', () => {
  const c = (/** @type {string} */ State, /** @type {string} */ Status) => parseContainer({ Id: 'a', Names: ['/web'], State, Status, HostConfig: { NetworkMode: 'host' } });
  assert.deepEqual(c('running', 'Up 4 days (healthy)'), { id: 'a', name: 'web', state: 'up', network: 'host', since: '4 days' });
  assert.equal(c('running', 'Up 2 hours (unhealthy)').state, 'unhealthy');
  assert.equal(c('running', 'Up 2 seconds (health: starting)').since, '2 seconds');
  assert.equal(c('restarting', 'Restarting (1) 5 seconds ago').since, '5 seconds');
  assert.deepEqual([c('exited', 'Exited (137) 3 weeks ago').state, c('exited', 'Exited (137) 3 weeks ago').since], ['stopped', '3 weeks']);
  assert.equal(parseContainer(null).state, 'stopped');
});

test('container CPU is a share of the whole machine, between two readings', async () => {
  let n = 0;
  /** @type {string[]} */
  const asked = [];
  const reader = new DockerReader('x', async p => {
    asked.push(p);
    if (p.startsWith('/containers/json')) return [{ Id: 'old', Names: ['/a-old'], State: 'exited', Status: 'Exited (0) 2 days ago' }, { Id: 'web', Names: ['/web'], State: 'running', Status: 'Up 1 hour' }];
    // Half of one core for ten seconds.
    return STATS(5e9 * n, new Date(10_000 * n++).toISOString());
  });
  const first = await reader.read(4);
  assert.ok(Array.isArray(first));
  assert.deepEqual(first.map(c => [c.name, c.cpu]), [['web', 'waiting'], ['a-old', 'none']], 'running first, no figure yet');
  assert.deepEqual(first[0].memory, { used: 20512768 - 557056, total: 16198111232 });
  const second = await reader.read(4);
  assert.ok(Array.isArray(second));
  assert.equal(second[0].cpu, 12.5);
  assert.ok(asked.every(p => p === '/containers/json?all=1' || p === '/containers/web/stats?stream=false&one-shot=1'), 'nothing else is asked, and nothing of a stopped one');
  assert.deepEqual(parseStats({}), { memory: 'failed', mark: null });
});

test('a stuck Docker does not hold the round: what is left is not asked for', async () => {
  let clock = 0, asked = 0;
  const list = Array.from({ length: 40 }, (_, i) => ({ Id: `c${i}`, Names: [`/c${i}`], State: 'running', Status: 'Up 1 hour' }));
  const out = await new DockerReader('x', async p => {
    if (p.startsWith('/containers/json')) return list;
    asked++;
    clock += 10_000;
    throw new Error('timed out');
  }, () => clock).read(4);
  assert.ok(Array.isArray(out));
  assert.ok(asked < 8, `${asked} were asked`);
  assert.equal(out.length, 40, 'they are still listed');
  assert.ok(out.every(c => c.cpu === 'failed' && c.memory === 'failed'));
});

test('a Docker socket that is missing, shut or odd says so', async () => {
  const fails = (/** @type {string} */ code) => new DockerReader('x', async () => { throw Object.assign(new Error(code), { code }); }).read(1);
  assert.equal(await fails('ENOENT'), 'none');
  assert.equal(await fails('EACCES'), 'denied');
  assert.equal(await fails('ECONNREFUSED'), 'failed');
  assert.equal(await new DockerReader('x', async () => ({ message: 'no' })).read(1), 'failed');
  if (process.platform === 'win32') return;
  const dir = await mkdtemp(path.join(tmpdir(), 'tc-sock-'));
  const server = http.createServer((req, res) => { res.statusCode = req.url === '/ok' ? 200 : 500; res.end('{"a":1}'); });
  try {
    await new Promise(resolve => server.listen(path.join(dir, 's'), () => resolve(null)));
    assert.deepEqual(await socketGet(path.join(dir, 's'), '/ok'), { a: 1 });
    await assert.rejects(socketGet(path.join(dir, 's'), '/no'), /answered 500/);
  } finally {
    server.close();
    await rm(dir, { recursive: true });
  }
});

test('T3 threads are counted from its database, and never by guessing', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'tc-t3-'));
  const data = path.join(home, 'userdata');
  const file = path.join(data, 'statev2.sqlite');
  try {
    assert.equal(await countThreads(home), 'none');
    await mkdir(data);
    await writeFile(file, 'not a database, and long enough to be looked at');
    assert.equal(await countThreads(home), 'stopped', 'nothing has it open');
    assert.deepEqual(await readdir(data), ['statev2.sqlite'], 'and no file was made beside it');
    await rm(file);
    const name = 'node:sqlite';
    /** @type {any} */
    const sqlite = await import(name).catch(() => null);
    if (!sqlite) {
      await writeFile(file, 'x');
      await writeFile(file + '-shm', '');
      assert.equal(await countThreads(home), 'unsupported');
      t.diagnostic('this Node has no node:sqlite');
      return;
    }
    const db = new sqlite.DatabaseSync(file);
    try {
      db.exec('pragma journal_mode=wal; create table something_else (id text)');
      assert.equal(await countThreads(home), 'schema');
      db.exec(`create table orchestration_v2_projection_threads (thread_id text, deleted_at text, archived_at text);
        create table orchestration_v2_projection_runs (thread_id text, status text)`);
      assert.deepEqual(await countThreads(home), { running: 0, total: 0 });
      db.exec(`insert into orchestration_v2_projection_threads values ('a',null,null),('b',null,null),('gone','x',null),('kept',null,'x');
        insert into orchestration_v2_projection_runs values ('a','running'),('a','running'),('b','completed'),('gone','running')`);
      assert.deepEqual(await countThreads(home), { running: 1, total: 2 });
    } finally {
      db.close();
    }
    await writeFile(file, 'broken'.repeat(200));
    await writeFile(file + '-shm', '');
    assert.equal(await countThreads(home), 'failed');
  } finally {
    await rm(home, { recursive: true });
  }
});

/** A monitor whose readings are handed to it. */
function monitor(/** @type {any} */ machines, /** @type {any} */ opts = {}) {
  let at = 60_000_000;
  let busy = 0;
  const config = { machines };
  const m = new MachineMonitor(config, {
    now: () => at,
    read: async () => ({ kind: 'linux', os: 'Linux', runsOn: '', network: 'ethernet', cores: 4, cpu: { busy, total: at }, memory: { used: 1, total: 2 }, disk: 'denied', temperature: 'none', uptimeSeconds: 5, at }),
    threads: async () => ({ running: 1, total: 3 }),
    ...opts,
  });
  return { m, config, pass: (/** @type {number} */ ms, /** @type {number} */ share) => { at += ms; busy += ms * share; } };
}

test('off by default: nothing is read and no timer runs', () => {
  let reads = 0;
  const { m } = monitor(undefined, { read: async () => { reads++; } });
  m.sync();
  assert.equal(m.timer, undefined);
  assert.equal(reads, 0);
  assert.deepEqual(m.snapshot(), { enabled: false });
});

test('CPU comes with the second reading, and an hour of it is kept by the minute', async () => {
  const { m, pass } = monitor({ enabled: true });
  assert.deepEqual(m.snapshot(), { enabled: true, ageSeconds: null });
  await m.sample();
  let s = m.snapshot();
  assert.ok('kind' in s);
  assert.equal(s.cpu, 'waiting');
  assert.equal(s.docker === 'off' || s.docker === 'waiting', true);
  pass(10_000, 0.5);
  await m.sample();
  s = m.snapshot();
  assert.ok('kind' in s);
  assert.equal(s.cpu, 50);
  assert.equal(s.history.length, HISTORY_MINUTES);
  assert.equal(s.history.at(-1), 50);
  assert.equal(s.disk, 'denied');
  pass(120_000, 0.1);
  await m.sample();
  s = m.snapshot();
  assert.ok('kind' in s);
  assert.deepEqual(s.history.slice(-3), [50, null, 10], 'a minute with no reading is a gap');
  pass(3 * 3600_000, 0);
  s = m.snapshot();
  assert.ok('kind' in s);
  assert.equal(s.ageSeconds, 3 * 3600, 'an old reading says how old it is');
  assert.ok(s.history.every(v => v == null));
});

test('Docker is asked only when the config says so, and turning off forgets everything', async () => {
  /** @type {string[]} */
  const opened = [];
  const docker = (/** @type {string} */ socket) => { opened.push(socket); return { read: async () => /** @type {const} */ ('none') }; };
  const { m, config } = monitor({ enabled: true }, { docker });
  await m.sampleSlow(4);
  assert.deepEqual([opened, m.kept.containers, m.kept.threads], [[], 'off', { running: 1, total: 3 }]);
  config.machines.docker = '/some/docker.sock';
  await m.sampleSlow(4);
  await m.sampleSlow(4);
  assert.deepEqual([opened, m.kept.containers], [['/some/docker.sock'], 'none'], 'one reader, kept for its CPU counters');
  m.sync();
  assert.ok(m.timer);
  config.machines.enabled = false;
  m.sync();
  assert.equal(m.timer, undefined);
  assert.equal(m.kept.last, null);
});

test('a reading still going when monitoring is turned off is not kept', async () => {
  /** @type {(v: any) => void} */
  let land = () => {};
  const { m } = monitor({ enabled: true }, { read: () => new Promise(resolve => { land = resolve; }) });
  const going = m.sample();
  await m.sample();
  m.reset();
  land({ cpu: 'failed', at: 0 });
  await going;
  assert.equal(m.kept.last, null);
});
