// The Docker containers on this computer, for the Machines page.
//
// This talks to the Docker socket, and whoever can write to that socket can
// become root on the machine. So it is off until `machines.docker` is set, and
// it only ever sends two GET requests: the list, and one container's stats.
// Inspecting a container would give its exact start time, but the reply also
// holds its environment, where people keep passwords, so it is not asked for.

import http from 'node:http';

/** @typedef {import('./machine-readings.js').Amount} Amount */
/** @typedef {import('./machine-readings.js').MachineReason} MachineReason */
/**
 * `state` is what the page says: `up`, `unhealthy` (its own health check
 * fails), `restarting` (it keeps failing), `paused` or `stopped`.
 * @typedef {'up'|'unhealthy'|'restarting'|'paused'|'stopped'} ContainerState
 * @typedef {{ name: string, state: ContainerState, network: string, cpu: number|MachineReason, memory: Amount|MachineReason, since: string }} Container
 *   `since` is Docker's own words for how long it has been up, or down.
 * @typedef {{ used: number, at: number }} CpuMark  nanoseconds of CPU used, and when
 */

export const CONTAINER_STATES = /** @type {const} */ (['up', 'unhealthy', 'restarting', 'paused', 'stopped']);
/** More than this and the rest are left out. */
export const MAX_CONTAINERS = 200;
const AT_ONCE = 4;
const TIMEOUT_MS = 10_000;
/** No stats are asked for after this long: a stuck Docker must not leave old figures standing as new ones. */
const ROUND_MS = 15_000;
const MAX_REPLY_BYTES = 4 * 1024 * 1024;

/** Where Docker listens unless told otherwise. */
export function defaultDockerSocket(platform = process.platform) {
  return platform === 'win32' ? '\\\\.\\pipe\\docker_engine' : '/var/run/docker.sock';
}

/**
 * One GET over a socket, as JSON.
 * @param {string} socketPath
 * @param {string} path
 * @param {string} [host]
 * @returns {Promise<any>}
 */
export function socketGet(socketPath, path, host = 'localhost') {
  return new Promise((resolve, reject) => {
    const req = http.get({ socketPath, path, headers: { host }, timeout: TIMEOUT_MS, agent: false }, res => {
      /** @type {Buffer[]} */
      const chunks = [];
      let size = 0;
      res.on('data', c => {
        size += c.length;
        if (size > MAX_REPLY_BYTES) req.destroy(new Error('reply too large'));
        else chunks.push(c);
      });
      res.on('error', reject);
      res.on('end', () => {
        if (res.statusCode !== 200) { reject(new Error(`answered ${res.statusCode}`)); return; }
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (err) { reject(err); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', reject);
  });
}

/**
 * @param {any} c  one entry of /containers/json
 * @returns {{ id: string, name: string, state: ContainerState, network: string, since: string }}
 */
export function parseContainer(c) {
  const status = String(c?.Status || '');
  const state = c?.State === 'running' ? (/\(unhealthy\)/.test(status) ? 'unhealthy' : 'up')
    : c?.State === 'restarting' || c?.State === 'paused' ? c.State : 'stopped';
  return {
    id: String(c?.Id || ''),
    name: String(c?.Names?.[0] || c?.Id || '').replace(/^\//, ''),
    state,
    network: String(c?.HostConfig?.NetworkMode || ''),
    since: status.replace(/^(Up|Exited \(-?\d+\)|Restarting \(-?\d+\)|Created|Dead)\s*/, '').replace(/\s*\((un)?healthy\)|\s*\(health: starting\)|\s*\(Paused\)/g, '').replace(/ ago$/, ''),
  };
}

/**
 * Memory by the rule `docker stats` uses, and the CPU counter.
 * @param {any} s  one reply of /containers/<id>/stats
 * @returns {{ memory: Amount|MachineReason, mark: CpuMark|null }}
 */
export function parseStats(s) {
  const usage = s?.memory_stats?.usage;
  const cache = s?.memory_stats?.stats?.inactive_file ?? s?.memory_stats?.stats?.total_inactive_file ?? 0;
  const limit = s?.memory_stats?.limit;
  const used = s?.cpu_stats?.cpu_usage?.total_usage;
  const at = Date.parse(s?.read);
  return {
    memory: Number.isFinite(usage) && limit > 0 ? { used: Math.max(0, usage - cache), total: limit } : 'failed',
    mark: Number.isFinite(used) && Number.isFinite(at) ? { used, at } : null,
  };
}

/** Reads the containers, keeping each one's CPU counter to compare the next with. */
export class DockerReader {
  /** @param {string} socket @param {(path: string) => Promise<any>} [get] @param {() => number} [now] */
  constructor(socket, get = path => socketGet(socket, path), now = Date.now) {
    this.get = get;
    this.now = now;
    /** @type {Map<string, CpuMark>} */
    this.marks = new Map();
  }

  /**
   * @param {number} cores  the machine's: a container's CPU is its share of the
   *   whole machine, not of one core as `docker stats` prints it
   * @returns {Promise<Container[]|MachineReason>}
   */
  async read(cores) {
    const until = this.now() + ROUND_MS;
    let list;
    try {
      list = await this.get('/containers/json?all=1');
    } catch (err) {
      const code = /** @type {NodeJS.ErrnoException} */ (err).code;
      return code === 'EACCES' || code === 'EPERM' ? 'denied' : code === 'ENOENT' ? 'none' : 'failed';
    }
    if (!Array.isArray(list)) return 'failed';
    // The running ones first, so a long tail of old ones is what gets cut.
    const found = list.map(parseContainer).filter(c => c.id)
      .sort((a, b) => Number(a.state === 'stopped') - Number(b.state === 'stopped') || (a.name < b.name ? -1 : 1)).slice(0, MAX_CONTAINERS);
    /** @type {Map<string, CpuMark>} */
    const marks = new Map();
    /** @type {Container[]} */
    const out = new Array(found.length);
    let next = 0;
    const work = async () => {
      while (next < found.length) {
        const i = next++;
        const { id, ...c } = found[i];
        out[i] = { ...c, cpu: 'none', memory: 'none' };
        if (c.state === 'stopped') continue;
        if (this.now() >= until) { out[i].cpu = out[i].memory = 'failed'; continue; }
        try {
          const { memory, mark } = parseStats(await this.get(`/containers/${encodeURIComponent(id)}/stats?stream=false&one-shot=1`));
          const before = this.marks.get(id);
          out[i].memory = memory;
          if (mark) marks.set(id, mark);
          // A counter that went back is a container that was restarted.
          const spent = mark && before && mark.at > before.at && mark.used >= before.used && cores > 0
            ? (mark.used - before.used) / ((mark.at - before.at) * 1e6 * cores) * 100 : null;
          out[i].cpu = !mark ? 'failed' : spent == null ? 'waiting' : Math.min(100, spent);
        } catch {
          out[i].cpu = out[i].memory = 'failed';
        }
      }
    };
    await Promise.all(Array.from({ length: AT_ONCE }, work));
    this.marks = marks;
    return out;
  }
}
