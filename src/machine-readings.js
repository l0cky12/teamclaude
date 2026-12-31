// What this computer is and how hard it is working: the readings behind the
// dashboard's Machines page, for the machine this proxy runs on.
//
// Two things make this more than a few calls to node:os.
//
// A reading may describe something else. The proxy usually runs in Docker,
// where /proc is the host's, which is what is wanted. Docker inside an LXC
// container is different: LXC hides its host behind lxcfs mounts over /proc,
// and a Docker container in it does not get those, so it reads the memory, CPU
// and uptime of the machine LXC runs on. Mounting the LXC's own /proc into the
// container does not help either, because lxcfs answers for whoever reads it.
// The cgroup files do hold the right figures, so with them mounted under /host
// (docs/machines.md) they are used, and without them the readings are left out.
//
// And a reading may not exist. Each one is a value, or a word for why there is
// none (MachineReason), never a zero that looks like a measurement.
//
// The parsers take text and the readers take their file reads as an argument,
// so tests feed them output captured from real machines.

import { execFile } from 'node:child_process';
import { readFile, readdir, stat, statfs } from 'node:fs/promises';
import os from 'node:os';

/**
 * Why a reading is missing: `none` (this machine has no such thing),
 * `denied` (it does, and this process may not read it), `host-mounts` (only
 * the machine around this container's LXC could be read), `unsupported`
 * (nothing here knows how), `waiting` (the first one is not in yet) or
 * `failed`. For T3 threads also `stopped` (T3 Code is not running) and
 * `schema` (its database is not one this version knows).
 * @typedef {'none'|'denied'|'host-mounts'|'unsupported'|'waiting'|'failed'|'stopped'|'schema'} MachineReason
 * @typedef {'linux'|'windows'|'macos'|'vm'|'lxc'} MachineKind
 * @typedef {{ used: number, total: number }} Amount  bytes
 * @typedef {{ busy: number, total: number }} CpuTimes  any one unit, only ever compared with itself
 * @typedef {'ethernet'|'wifi'|'virtual'} NetworkType
 */

export const MACHINE_REASONS = /** @type {const} */ (['none', 'denied', 'host-mounts', 'unsupported', 'waiting', 'failed', 'stopped', 'schema']);
export const MACHINE_KINDS = /** @type {const} */ (['linux', 'windows', 'macos', 'vm', 'lxc']);

/** @param {string} path @returns {Promise<string|null>} */
export async function readText(path) {
  try { return await readFile(path, 'utf8'); } catch { return null; }
}

/**
 * The file reads a Linux reading makes, so a test can hand in its own.
 * @typedef {{
 *   text: (path: string) => Promise<string|null>,
 *   list: (path: string) => Promise<string[]>,
 *   exists: (path: string) => Promise<boolean>,
 * }} Files
 */

/** @type {Files} */
export const realFiles = {
  text: readText,
  list: async path => { try { return (await readdir(path)).sort(); } catch { return []; } },
  exists: async path => { try { await stat(path); return true; } catch { return false; } },
};

/**
 * The first line of /proc/stat: ticks since boot. `guest` time is already in
 * `user`, so it is left out of the total. Waiting for a disk is idle time.
 * @param {string|null} text
 * @returns {CpuTimes|null}
 */
export function parseProcStat(text) {
  const m = /^cpu\s+(.+)$/m.exec(text || '');
  if (!m) return null;
  const t = m[1].trim().split(/\s+/).slice(0, 8).map(Number);
  if (t.length < 4 || t.some(n => !Number.isFinite(n))) return null;
  const total = t.reduce((a, b) => a + b, 0);
  return { busy: total - t[3] - (t[4] || 0), total };
}

/**
 * Memory in use: everything the kernel could not hand to a new program, so
 * file cache does not count as used.
 * @param {string|null} text  /proc/meminfo
 * @returns {Amount|null}
 */
export function parseMeminfo(text) {
  const kb = (/** @type {string} */ k) => {
    const m = new RegExp(`^${k}:\\s+(\\d+) kB`, 'm').exec(text || '');
    return m ? Number(m[1]) * 1024 : null;
  };
  const total = kb('MemTotal');
  const free = kb('MemAvailable');
  return total && free != null ? { used: Math.max(0, total - free), total } : null;
}

/** @param {string|null} text  /proc/uptime */
export function parseUptime(text) {
  const n = parseFloat(text || '');
  return Number.isFinite(n) ? n : null;
}

/**
 * How many CPUs a cpuset list such as "0,2-9,11" names.
 * @param {string|null} text
 */
export function countCpus(text) {
  let n = 0;
  for (const part of (text || '').trim().split(',')) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (m) n += m[2] ? Number(m[2]) - Number(m[1]) + 1 : 1;
  }
  return n;
}

/** @param {string|null} text @param {string} key  one `key value` line of a cgroup file */
function field(text, key) {
  const m = new RegExp(`^${key} (\\d+)$`, 'm').exec(text || '');
  return m ? Number(m[1]) : null;
}

/**
 * Memory in use from a cgroup, by the same rule as parseMeminfo: file cache
 * and the slabs the kernel can drop are not counted.
 * @param {string|null} current  memory.current
 * @param {string|null} stats  memory.stat
 * @param {string|null} max  memory.max
 * @param {string|null} meminfo  the container's own /proc/meminfo, for the total when no limit shows
 * @returns {Amount|null}
 */
export function cgroupMemory(current, stats, max, meminfo) {
  const now = parseFloat(current || '');
  const totalKb = /^MemTotal:\s+(\d+) kB/m.exec(meminfo || '');
  const limits = [parseFloat(max || ''), totalKb ? Number(totalKb[1]) * 1024 : NaN].filter(n => Number.isFinite(n) && n > 0);
  if (!Number.isFinite(now) || !limits.length || field(stats, 'inactive_file') == null) return null;
  const cache = ['inactive_file', 'active_file', 'slab_reclaimable'].reduce((n, k) => n + (field(stats, k) || 0), 0);
  return { used: Math.max(0, now - cache), total: Math.min(...limits) };
}

/**
 * The interface the default route uses: the one with the lowest metric.
 * @param {string|null} text  /proc/net/route
 */
export function defaultInterface(text) {
  let best = null;
  for (const line of (text || '').split('\n').slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f.length < 8 || f[1] !== '00000000' || f[7] !== '00000000') continue;
    const metric = Number(f[6]);
    if (!best || metric < best.metric) best = { name: f[0], metric };
  }
  return best?.name ?? null;
}

/**
 * Whether this process is in a user namespace that shifts its ids the way an
 * unprivileged LXC container does. Rootless Docker maps its first range one
 * id wide, and its /proc is the machine's own.
 * @param {string|null} text  /proc/self/uid_map
 */
export function shiftedIds(text) {
  const [inside, outside, size] = (text || '').trim().split('\n')[0].trim().split(/\s+/).map(Number);
  return inside === 0 && outside > 0 && size > 1;
}

const VM_VENDOR = /QEMU|KVM|VMware|VirtualBox|innotek|Xen|Bochs|Parallels|Amazon EC2|Google Compute|DigitalOcean|Hetzner|OpenStack|Virtual Machine/i;

/**
 * @param {string|null} cpuinfo
 * @param {string} dmi  vendor and product together
 */
export function looksVirtual(cpuinfo, dmi) {
  return VM_VENDOR.test(dmi) || /^flags\s*:.*\bhypervisor\b/m.test(cpuinfo || '');
}

/**
 * What kind of place this process runs in, read once: none of it changes
 * while it runs.
 * @param {Files} [files]
 * @returns {Promise<{ kind: 'linux'|'vm'|'lxc', container: boolean, scope: 'proc'|'cgroup'|'blocked' }>}
 *   `scope` says where the figures come from: this process's /proc, the LXC's
 *   cgroup mounted under /host, or nowhere that is right.
 */
export async function linuxPlace(files = realFiles) {
  const container = await files.exists('/.dockerenv') || await files.exists('/run/.containerenv');
  if (container && shiftedIds(await files.text('/proc/self/uid_map'))) {
    const mounted = await files.text('/host/cgroup/memory.current') != null && await files.text('/host/proc/meminfo') != null;
    return { kind: 'lxc', container, scope: mounted ? 'cgroup' : 'blocked' };
  }
  if (!container) {
    const tag = await files.text('/run/systemd/container') || /(?:^|\0)container=([^\0]+)/.exec(await files.text('/proc/1/environ') || '')?.[1] || '';
    if (/^lxc/.test(tag.trim())) return { kind: 'lxc', container, scope: 'proc' };
  }
  const dmi = (await files.text('/sys/class/dmi/id/sys_vendor') || '') + ' ' + (await files.text('/sys/class/dmi/id/product_name') || '');
  return { kind: looksVirtual(await files.text('/proc/cpuinfo'), dmi) ? 'vm' : 'linux', container, scope: 'proc' };
}

// The sensors that are the CPU's own, best first, and the label of the one
// that stands for the whole chip.
const CPU_CHIPS = [
  { name: 'coretemp', label: /^Package id/ },
  { name: 'k10temp', label: /^T(die|ctl)$/ },
  { name: 'zenpower', label: /^Tdie$/ },
  { name: 'cpu_thermal', label: null },
];

/**
 * The CPU's temperature in °C, the hottest chip when there are several.
 * @param {Files} [files]
 * @returns {Promise<number|MachineReason>}
 */
export async function linuxTemperature(files = realFiles) {
  const base = '/sys/class/hwmon';
  /** @type {Map<string, string[]>} */
  const chips = new Map();
  for (const dir of await files.list(base)) {
    const name = (await files.text(`${base}/${dir}/name`))?.trim();
    if (name) chips.set(name, [...chips.get(name) || [], dir]);
  }
  for (const chip of CPU_CHIPS) {
    const seen = [];
    for (const dir of chips.get(chip.name) || []) {
      for (const f of await files.list(`${base}/${dir}`)) {
        const input = /^temp(\d+)_input$/.exec(f);
        if (!input) continue;
        const label = (await files.text(`${base}/${dir}/temp${input[1]}_label`))?.trim() ?? '';
        if (chip.label && !chip.label.test(label)) continue;
        const c = Number(await files.text(`${base}/${dir}/${f}`)) / 1000;
        if (c > 0 && c < 150) seen.push(c);
      }
    }
    if (seen.length) return Math.max(...seen);
  }
  return 'none';
}

/**
 * How this machine reaches its network: by the default route's interface.
 * One with no device behind it is a bridge or a container's own.
 * @param {Files} [files]
 * @returns {Promise<NetworkType|MachineReason>}
 */
export async function linuxNetwork(files = realFiles) {
  const name = defaultInterface(await files.text('/proc/net/route'));
  if (!name) return 'none';
  const base = `/sys/class/net/${name}`;
  if (await files.exists(`${base}/wireless`) || await files.exists(`${base}/phy80211`)) return 'wifi';
  return await files.exists(`${base}/device`) ? 'ethernet' : 'virtual';
}

/**
 * CPU, memory and uptime on Linux, from whichever place is right.
 * `cpu` times are only comparable with an earlier reading of the same scope.
 * @param {'proc'|'cgroup'|'blocked'} scope
 * @param {number} now  ms
 * @param {Files} [files]
 * @returns {Promise<{ cpu: CpuTimes|MachineReason, cores: number, memory: Amount|MachineReason, uptimeSeconds: number|MachineReason }>}
 */
export async function linuxLoad(scope, now, files = realFiles) {
  if (scope === 'blocked') return { cpu: 'host-mounts', cores: 0, memory: 'host-mounts', uptimeSeconds: 'host-mounts' };
  if (scope === 'proc') {
    const text = await files.text('/proc/stat');
    return {
      cpu: parseProcStat(text) ?? 'failed',
      cores: (text?.match(/^cpu\d+ /gm) || []).length,
      memory: parseMeminfo(await files.text('/proc/meminfo')) ?? 'failed',
      uptimeSeconds: parseUptime(await files.text('/proc/uptime')) ?? 'failed',
    };
  }
  const at = '/host/cgroup';
  const cores = countCpus(await files.text(`${at}/cpuset.cpus.effective`));
  const used = field(await files.text(`${at}/cpu.stat`), 'usage_usec');
  // The machine around the LXC counts from its own boot, and the LXC began when
  // its first process did. The clock ticks are 100 a second on every Linux.
  const boot = parseUptime(await files.text('/proc/uptime'));
  const started = Number((await files.text('/host/proc/1/stat'))?.replace(/^.*\)\s+/s, '').split(' ')[19]) / 100;
  return {
    cpu: used != null && cores ? { busy: used, total: now * 1000 * cores } : 'failed',
    cores,
    memory: cgroupMemory(await files.text(`${at}/memory.current`), await files.text(`${at}/memory.stat`), await files.text(`${at}/memory.max`), await files.text('/host/proc/meminfo')) ?? 'failed',
    uptimeSeconds: boot != null && Number.isFinite(started) ? Math.max(0, boot - started) : 'host-mounts',
  };
}

/** CPU times from node:os, for the systems with no /proc. @returns {CpuTimes} */
export function osCpuTimes(cpus = os.cpus()) {
  let busy = 0, total = 0;
  for (const { times: t } of cpus) {
    busy += t.user + t.nice + t.sys + t.irq;
    total += t.user + t.nice + t.sys + t.irq + t.idle;
  }
  return { busy, total };
}

/**
 * CPU use between two readings, 0 to 100 for the whole machine. Null when
 * they say nothing: no time has passed, or a counter went backwards.
 * @param {CpuTimes} a  the earlier one
 * @param {CpuTimes} b
 */
export function cpuPercent(a, b) {
  const total = b.total - a.total;
  const busy = b.busy - a.busy;
  return total > 0 && busy >= 0 ? Math.min(100, busy / total * 100) : null;
}

/**
 * The file system `path` is on. `total` is what can be used without root,
 * so the share matches what `df` prints.
 * @param {string} path
 * @returns {Promise<Amount|MachineReason>}
 */
export async function diskUse(path) {
  try {
    const s = await statfs(path);
    const used = (s.blocks - s.bfree) * s.bsize;
    return s.blocks ? { used, total: used + s.bavail * s.bsize } : 'none';
  } catch (err) {
    return /** @type {NodeJS.ErrnoException} */ (err).code === 'EACCES' ? 'denied' : 'failed';
  }
}

/**
 * Memory on macOS. What Activity Monitor calls used: app, wired and
 * compressed memory. Written from Apple's documentation of vm_stat and not
 * tried on a Mac.
 * @param {string|null} text  vm_stat output
 * @param {number} total
 * @returns {Amount|null}
 */
export function parseVmStat(text, total) {
  const size = Number(/page size of (\d+) bytes/.exec(text || '')?.[1]);
  const pages = (/** @type {string} */ k) => Number(new RegExp(`^"?${k}"?:\\s+(\\d+)\\.`, 'm').exec(text || '')?.[1]);
  const used = (pages('Anonymous pages') - pages('Pages purgeable') + pages('Pages wired down') + pages('Pages occupied by compressor')) * size;
  return Number.isFinite(used) && used > 0 ? { used, total } : null;
}

/**
 * The network type of the default route's device on macOS.
 * @param {string|null} route  `route -n get default`
 * @param {string|null} ports  `networksetup -listallhardwareports`
 * @returns {NetworkType|MachineReason}
 */
export function macNetwork(route, ports) {
  const device = /^\s*interface: (\S+)/m.exec(route || '')?.[1];
  if (!device) return 'none';
  const port = (ports || '').split(/\n\s*\n/).find(p => new RegExp(`^Device: ${device.replace(/\W/g, '')}$`, 'm').test(p));
  if (!port) return 'virtual';
  return /^Hardware Port: .*(Wi-?Fi|AirPort)/m.test(port) ? 'wifi' : 'ethernet';
}

// One PowerShell start costs about a second, so everything Windows only tells
// PowerShell is asked for together, and rarely. MediaType 802.11 is Wi-Fi.
export const WINDOWS_SCRIPT = `$ErrorActionPreference='SilentlyContinue'
$r=Get-NetRoute -DestinationPrefix 0.0.0.0/0 | Sort-Object {$_.RouteMetric+$_.InterfaceMetric} | Select-Object -First 1
$a=if($r){Get-NetAdapter -InterfaceIndex $r.InterfaceIndex}
$c=Get-CimInstance Win32_ComputerSystem
@{route=[bool]$r;media=[string]$a.PhysicalMediaType;hardware=[bool]$a.HardwareInterface;maker=[string]$c.Manufacturer;model=[string]$c.Model} | ConvertTo-Json -Compress`;

/**
 * @param {string|null} text  what WINDOWS_SCRIPT printed
 * @returns {{ network: NetworkType|MachineReason, virtual: boolean }}
 */
export function parseWindowsFacts(text) {
  let d;
  try { d = JSON.parse(text || ''); } catch { return { network: 'failed', virtual: false }; }
  const network = !d?.route ? 'none' : /802\.11|Wireless/i.test(d.media) ? 'wifi' : d.hardware ? 'ethernet' : 'virtual';
  return { network, virtual: VM_VENDOR.test(`${d?.maker} ${d?.model}`) };
}

/**
 * Run a command and give its output, or null: a missing or slow one is a
 * reading that is not there, not an error.
 * @param {string} file
 * @param {string[]} args
 * @param {number} [timeout]
 * @returns {Promise<string|null>}
 */
export function output(file, args, timeout = 15_000) {
  return new Promise(resolve => {
    execFile(file, args, { timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => resolve(err ? null : stdout));
  });
}
