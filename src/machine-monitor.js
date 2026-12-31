// Keeps this computer's readings for the Machines page: takes them on a timer
// so a page load never waits for one, and remembers an hour of CPU use.
//
// Off unless `machines.enabled` is set. While off nothing is read and no timer
// runs. While on, no reading holds up the proxy: each is asynchronous, the one
// that cannot be (T3 Code's database) is in a worker, and a round that is
// still going when the next is due makes that one be skipped.

import os from 'node:os';
import path from 'node:path';

import { getConfigPath } from './config.js';
import { DockerReader, defaultDockerSocket } from './machine-docker.js';
import { MACHINE_KINDS, WINDOWS_SCRIPT, cpuPercent, diskUse, linuxLoad, linuxNetwork, linuxPlace, linuxTemperature, macNetwork, osCpuTimes, output, parseVmStat, parseWindowsFacts, readText } from './machine-readings.js';
import { countThreads } from './machine-threads.js';

/** @typedef {import('./machine-readings.js').MachineReason} MachineReason */
/** @typedef {import('./machine-readings.js').MachineKind} MachineKind */
/** @typedef {import('./machine-readings.js').Amount} Amount */
/** @typedef {import('./machine-readings.js').NetworkType} NetworkType */
/**
 * One machine's readings. `ageSeconds` rather than a time of day: another
 * machine's clock may be wrong, but it knows how long ago it looked.
 * @typedef {{
 *   enabled: true, ageSeconds: number, kind: MachineKind, os: string, runsOn: string,
 *   network: NetworkType|MachineReason, cores: number, cpu: number|MachineReason, history: (number|null)[],
 *   memory: Amount|MachineReason, disk: Amount|MachineReason, temperature: number|MachineReason,
 *   uptimeSeconds: number|MachineReason, threads: import('./machine-threads.js').ThreadCount|MachineReason,
 *   docker: 'off'|MachineReason|import('./machine-docker.js').Container[],
 * }} Snapshot
 *   `history` is the last hour, a minute each, oldest first; null is a minute with no reading.
 * @typedef {Omit<Snapshot, 'enabled'|'ageSeconds'|'history'|'threads'|'docker'|'cpu'> & { cpu: import('./machine-readings.js').CpuTimes|MachineReason, at: number }} Reading
 */

export const SAMPLE_MS = 10_000;
/** T3 Code's database and Docker cost more to ask, so they are asked less. */
export const SLOW_EVERY = 3;
/** Windows and macOS start a program for the network type; it hardly changes. */
const FACTS_MS = 5 * 60_000;
export const HISTORY_MINUTES = 60;

/** @param {Record<string, any>} config */
function settings(config) {
  const m = config?.machines;
  return m && typeof m === 'object' && !Array.isArray(m) ? m : {};
}

/** @param {Record<string, any>} config */
export function machinesEnabled(config) {
  return settings(config).enabled === true;
}

/** @param {unknown} v */
const text = v => (typeof v === 'string' ? v.trim() : '');

/**
 * Takes one reading of this computer. It remembers what does not change
 * between two of them.
 * @returns {(config: Record<string, any>) => Promise<Reading>}
 */
export function machineReader(platform = process.platform) {
  /** @type {Promise<{ kind: MachineKind, os: string, container: boolean, scope: 'proc'|'cgroup'|'blocked' }>|undefined} */
  let fixed;
  /** @type {{ network: NetworkType|MachineReason, virtual: boolean }} */
  let facts = { network: 'waiting', virtual: false };
  let factsAt = -Infinity;

  const place = async () => {
    if (platform === 'win32') return { kind: /** @type {const} */ ('windows'), os: os.version(), container: false, scope: /** @type {const} */ ('proc') };
    if (platform === 'darwin') return { kind: /** @type {const} */ ('macos'), os: `macOS ${(await output('sw_vers', ['-productVersion']))?.trim() ?? ''}`.trim(), container: false, scope: /** @type {const} */ ('proc') };
    const at = await linuxPlace();
    // A container's own release file names its image, not the machine.
    const release = at.container ? null : /^PRETTY_NAME="?([^"\n]+)/m.exec(await readText('/etc/os-release') || '')?.[1];
    return { ...at, os: release || `Linux ${os.release()}` };
  };

  /** For the systems with no /sys to look in: ask, and use the last answer meanwhile. */
  const askFacts = async () => {
    if (platform === 'win32') facts = parseWindowsFacts(await output('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_SCRIPT], 60_000));
    else facts = { network: macNetwork(await output('route', ['-n', 'get', 'default']), await output('networksetup', ['-listallhardwareports'])), virtual: false };
  };

  return async config => {
    const at = await (fixed ??= place());
    const set = settings(config);
    const kind = MACHINE_KINDS.find(k => k === set.kind) ?? (facts.virtual ? 'vm' : at.kind);
    const disk = text(set.diskPath) || (at.container ? path.dirname(getConfigPath()) : platform === 'win32' ? `${process.env.SystemDrive || 'C:'}\\` : '/');
    const base = { kind, os: at.os, runsOn: text(set.runsOn), disk: await diskUse(disk) };
    if (platform === 'linux') {
      const [network, temperature] = await Promise.all([linuxNetwork(), linuxTemperature()]);
      const now = Date.now();
      return { ...base, network, temperature, ...await linuxLoad(at.scope, now), at: now };
    }
    if (Date.now() - factsAt >= FACTS_MS) { factsAt = Date.now(); void askFacts(); }
    const total = os.totalmem();
    return {
      ...base, network: facts.network, temperature: 'unsupported', cores: os.cpus().length, cpu: osCpuTimes(), uptimeSeconds: os.uptime(),
      // macOS keeps free memory near nothing on purpose, so node's figure would read as full.
      memory: platform === 'darwin' ? parseVmStat(await output('vm_stat', []), total) ?? 'failed' : { used: total - os.freemem(), total },
      at: Date.now(),
    };
  };
}

/** What is known before the first reading. */
function nothing() {
  return {
    rounds: 0, busy: false, slowBusy: false,
    last: /** @type {Reading|null} */ (null),
    cpu: /** @type {number|MachineReason} */ ('waiting'),
    threads: /** @type {Snapshot['threads']} */ ('waiting'),
    containers: /** @type {Snapshot['docker']} */ ('waiting'),
    docker: /** @type {{ socket: string, reader: { read: (cores: number) => Promise<Snapshot['docker']> } }|null} */ (null),
    /** CPU use by minute since the epoch. */
    minutes: /** @type {Map<number, { sum: number, n: number }>} */ (new Map()),
  };
}

export class MachineMonitor {
  /**
   * @param {Record<string, any>} config  the live one: settings are read at each reading
   * @param {{ read?: (config: Record<string, any>) => Promise<Reading>, threads?: typeof countThreads,
   *   docker?: (socket: string) => { read: (cores: number) => Promise<Snapshot['docker']> }, now?: () => number }} [opts]
   */
  constructor(config, { read = machineReader(), threads = countThreads, docker = socket => new DockerReader(socket), now = Date.now } = {}) {
    this.config = config;
    this.readOnce = read;
    this.countThreads = threads;
    this.openDocker = docker;
    this.now = now;
    /** @type {ReturnType<typeof setTimeout>|undefined} */
    this.timer = undefined;
    /** Goes up when it is turned off, so a round still going then keeps nothing. */
    this.life = 0;
    this.kept = nothing();
  }

  /** Forget everything read, as when monitoring is turned off. */
  reset() {
    this.life++;
    this.kept = nothing();
  }

  /** Start or stop, as the config now says. */
  sync() {
    if (!machinesEnabled(this.config)) {
      if (this.timer) { this.stop(); this.reset(); }
      return;
    }
    if (this.timer) return;
    const tick = (/** @type {number} */ wait) => {
      this.timer = setTimeout(() => { tick(SAMPLE_MS); void this.sample(); }, wait);
      this.timer.unref();
    };
    // CPU use is the difference between two readings: the second soon after
    // the first, so the page has a figure when monitoring was just turned on.
    tick(1_000);
    void this.sample();
  }

  stop() {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** One round of readings. */
  async sample() {
    const { kept, life } = this;
    if (kept.busy) return;
    kept.busy = true;
    try {
      const reading = await this.readOnce(this.config);
      if (life !== this.life) return;
      const before = kept.last?.cpu;
      const cpu = typeof reading.cpu === 'string' ? reading.cpu
        : before && typeof before === 'object' ? cpuPercent(before, reading.cpu) : null;
      kept.cpu = cpu ?? 'waiting';
      if (typeof cpu === 'number') this.remember(reading.at, cpu);
      kept.last = reading;
      if (kept.rounds++ % SLOW_EVERY === 0) void this.sampleSlow(reading.cores);
    } catch (err) {
      // The last reading stays, and its age says how old it is.
      if (!kept.last) console.error(`[TeamClaude] Machine readings failed: ${/** @type {Error} */ (err).message}`);
    } finally {
      kept.busy = false;
    }
  }

  /** The readings that cost more. @param {number} cores */
  async sampleSlow(cores) {
    const { kept } = this;
    if (kept.slowBusy) return;
    kept.slowBusy = true;
    const set = settings(this.config);
    const socket = set.docker === true ? defaultDockerSocket() : text(set.docker);
    if (!socket) kept.docker = null;
    else if (kept.docker?.socket !== socket) kept.docker = { socket, reader: this.openDocker(socket) };
    [kept.threads, kept.containers] = await Promise.all([
      this.countThreads(text(set.t3Home) || path.join(os.homedir(), '.t3')).catch(() => /** @type {const} */ ('failed')),
      kept.docker ? kept.docker.reader.read(cores).catch(() => /** @type {const} */ ('failed')) : /** @type {const} */ ('off'),
    ]);
    kept.slowBusy = false;
  }

  /** @param {number} at @param {number} cpu */
  remember(at, cpu) {
    const { minutes } = this.kept;
    const minute = Math.floor(at / 60_000);
    const m = minutes.get(minute) ?? { sum: 0, n: 0 };
    minutes.set(minute, { sum: m.sum + cpu, n: m.n + 1 });
    for (const k of minutes.keys()) if (k <= minute - HISTORY_MINUTES || k > minute) minutes.delete(k);
  }

  /** @returns {Snapshot|{ enabled: false }|{ enabled: true, ageSeconds: null }}  no age: on, and nothing read yet */
  snapshot() {
    const { last, cpu, minutes, threads, containers } = this.kept;
    if (!machinesEnabled(this.config)) return { enabled: false };
    if (!last) return { enabled: true, ageSeconds: null };
    const minute = Math.floor(this.now() / 60_000);
    return {
      enabled: true,
      ageSeconds: Math.max(0, Math.round((this.now() - last.at) / 1000)),
      kind: last.kind, os: last.os, runsOn: last.runsOn, network: last.network, cores: last.cores,
      cpu,
      history: Array.from({ length: HISTORY_MINUTES }, (_, i) => {
        const m = minutes.get(minute - HISTORY_MINUTES + 1 + i);
        return m ? Math.round(m.sum / m.n * 10) / 10 : null;
      }),
      memory: last.memory, disk: last.disk, temperature: last.temperature, uptimeSeconds: last.uptimeSeconds,
      threads, docker: containers,
    };
  }
}
