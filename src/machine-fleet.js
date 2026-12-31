// Every machine on the Machines page: this one, and what each linked
// instance (peers.js) last said about its own.
//
// A machine that is off is the one this page is most wanted for, and the one
// that answers slowest: not until the timeout. So nobody waits for it. Each
// peer's last answer is kept, a read gets what is known now, and a peer that
// has not answered within a short grace is read on in the background. When it
// stops answering, its last readings stay, with their age.
//
// Another machine's reply is input like any other: it may run another
// version, or not be what it says. cleanSnapshot takes only what it knows,
// within bounds, and the page puts it on screen as text.

import { access } from 'node:fs/promises';

import { CONTAINER_STATES, MAX_CONTAINERS, socketGet } from './machine-docker.js';
import { HISTORY_MINUTES, machinesEnabled } from './machine-monitor.js';
import { MACHINE_KINDS, MACHINE_REASONS, output } from './machine-readings.js';
import { configuredPeers, instanceName, peerRequest } from './peers.js';

/** @typedef {import('./peers.js').Peer} Peer */
/** @typedef {import('./machine-monitor.js').Snapshot} Snapshot */
/**
 * `ok`: it answered with readings. `waiting`: it is on, with none yet.
 * `off`: monitoring is off there. `outdated`: its version has no monitoring.
 * `refused`: it does not accept the key held for it. `checking`: no answer
 * yet, and not late either. `down`: it does not answer.
 * @typedef {'ok'|'waiting'|'off'|'outdated'|'refused'|'error'|'checking'|'down'} MachineState
 * @typedef {{ type: 'local'|'tailscale-direct'|'tailscale-relayed'|'tailscale'|'lan'|'remote', online?: boolean }} MachinePath
 *   How this machine reaches it. `online` is Tailscale's word on whether the
 *   computer is up, which its proxy not answering does not tell.
 * @typedef {{ name: string, self: boolean, state: MachineState, seenSeconds: number|null, path: MachinePath, snapshot: Snapshot|null }} Machine
 *   `seenSeconds`: how long since it last answered; null when it has not since this proxy started.
 */

/** How long one machine gets to answer before it counts as down. */
export const MACHINE_TIMEOUT_MS = 5_000;
/** How long a page read waits for the machines it has nothing fresh from. */
export const MACHINE_GRACE_MS = 150;
/** An answer is reused this long: machines take a reading every ten seconds. */
export const MACHINE_FRESH_MS = 9_000;
/** With the page closed, how often each is asked, so "last seen" is true. */
export const MACHINE_WATCH_MS = 60_000;
const TAILSCALE_MS = 30_000;

/** @param {unknown} v @param {number} [max] @returns {v is number} */
const isNum = (v, max = Infinity) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max;
/** @param {unknown} v @param {number} [max] */
const str = (v, max = 100) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ').slice(0, max) : '');

/**
 * A reading, or a known word for why there is none. Anything else is `failed`.
 * @template T
 * @param {unknown} v
 * @param {(v: any) => T|null} take
 * @returns {T|import('./machine-readings.js').MachineReason}
 */
function reading(v, take) {
  return MACHINE_REASONS.find(r => r === v) ?? take(v) ?? 'failed';
}
/** @param {any} v @returns {import('./machine-readings.js').Amount|null} */
const amount = v => (isNum(v?.used) && isNum(v?.total) && v.total > 0 ? { used: v.used, total: v.total } : null);

/**
 * @param {any} d  what another machine answered
 * @returns {Snapshot|null}  null when it is not a snapshot
 */
export function cleanSnapshot(d) {
  const kind = MACHINE_KINDS.find(k => k === d?.kind);
  if (d?.enabled !== true || !isNum(d.ageSeconds) || !kind) return null;
  const percent = (/** @type {unknown} */ v) => (isNum(v, 100) ? v : null);
  const past = Array.isArray(d.history) ? d.history.slice(-HISTORY_MINUTES).map(percent) : [];
  return {
    enabled: true, ageSeconds: d.ageSeconds, kind, os: str(d.os), runsOn: str(d.runsOn),
    network: reading(d.network, v => (/** @type {const} */ (['ethernet', 'wifi', 'virtual'])).find(n => n === v) ?? null),
    cores: isNum(d.cores, 100_000) ? d.cores : 0,
    cpu: reading(d.cpu, percent),
    history: [...new Array(HISTORY_MINUTES - past.length).fill(null), ...past],
    memory: reading(d.memory, amount),
    disk: reading(d.disk, amount),
    temperature: reading(d.temperature, v => (isNum(v, 150) ? v : null)),
    uptimeSeconds: reading(d.uptimeSeconds, v => (isNum(v) ? v : null)),
    threads: reading(d.threads, v => (isNum(v?.running) && isNum(v?.total) ? { running: v.running, total: v.total } : null)),
    docker: d.docker === 'off' ? 'off' : reading(d.docker, v => (Array.isArray(v) ? v.slice(0, MAX_CONTAINERS).map(c => ({
      name: str(c?.name) || '?',
      state: CONTAINER_STATES.find(s => s === c?.state) ?? 'stopped',
      network: str(c?.network),
      cpu: reading(c?.cpu, percent),
      memory: reading(c?.memory, amount),
      since: str(c?.since, 40),
    })) : null)),
  };
}

/**
 * Ask one machine for its own readings.
 * @param {Peer} peer
 * @param {typeof peerRequest} request
 * @returns {Promise<{ state: MachineState, snapshot: Snapshot|null }>}
 */
export async function askMachine(peer, request = peerRequest) {
  const none = (/** @type {MachineState} */ state) => ({ state, snapshot: null });
  let out;
  try { out = await request(peer, 'machine', { timeoutMs: MACHINE_TIMEOUT_MS }); } catch { return none('down'); }
  if (out.status === 401 || out.status === 403) return none('refused');
  if (out.status === 404) return none('outdated');
  // What a gateway in front of a proxy that is gone answers.
  if (out.status >= 502 && out.status <= 504) return none('down');
  if (out.status !== 200) return none('error');
  let d;
  try { d = JSON.parse(out.body.toString('utf8')); } catch { return none('error'); }
  if (d?.enabled === false) return none('off');
  if (d?.enabled === true && d.ageSeconds === null) return none('waiting');
  const snapshot = cleanSnapshot(d);
  return snapshot ? { state: 'ok', snapshot } : none('error');
}

/**
 * How this machine reaches an address, with what Tailscale says of it.
 * @param {string} url
 * @param {any} tailscale  `tailscale status --json`, or null
 * @returns {MachinePath}
 */
export function pathTo(url, tailscale) {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const [a, b] = /^\d+\.\d+\.\d+\.\d+$/.test(host) ? host.split('.').map(Number) : [];
  for (const p of Object.values(tailscale?.Peer || {})) {
    const name = String(p?.DNSName || '').replace(/\.$/, '').toLowerCase();
    if (!p?.TailscaleIPs?.includes?.(host) && (!name || (host !== name && host !== name.split('.')[0]))) continue;
    // Only a connection in use says which way it goes.
    return { type: !p.Online || !p.Active ? 'tailscale' : p.CurAddr ? 'tailscale-direct' : 'tailscale-relayed', online: p.Online === true };
  }
  if ((a === 100 && b >= 64 && b < 128) || host.endsWith('.ts.net') || host.startsWith('fd7a:115c:a1e0:')) return { type: 'tailscale' };
  if (host === 'localhost' || host === '::1' || a === 127) return { type: 'local' };
  if (a === 10 || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) || host.endsWith('.local') || !/[.:]/.test(host)) return { type: 'lan' };
  return { type: 'remote' };
}

/**
 * Tailscale's own view of the network, or null when it is not there to ask.
 * @returns {Promise<any>}
 */
async function tailscaleStatus(platform = process.platform) {
  try {
    if (platform !== 'linux') return JSON.parse(await output('tailscale', ['status', '--json'], 5_000) || 'null');
    const socket = '/var/run/tailscale/tailscaled.sock';
    await access(socket);
    return await socketGet(socket, '/localapi/v0/status', 'local-tailscaled.sock');
  } catch { return null; }
}

/** @typedef {{ url: string, apiKey: string, state: MachineState, snapshot: Snapshot|null, askedAt: number, seenAt: number|null, readAt: number, inflight?: Promise<void> }} Entry */

export class MachineFleet {
  /**
   * @param {Record<string, any>} config  the live one
   * @param {{ snapshot: () => ReturnType<import('./machine-monitor.js').MachineMonitor['snapshot']> }} self
   * @param {{ request?: typeof peerRequest, now?: () => number, graceMs?: number, tailscale?: () => Promise<any> }} [opts]
   */
  constructor(config, self, { request = peerRequest, now = Date.now, graceMs = MACHINE_GRACE_MS, tailscale = tailscaleStatus } = {}) {
    this.config = config;
    this.self = self;
    this.request = request;
    this.now = now;
    this.graceMs = graceMs;
    this.askTailscale = tailscale;
    /** @type {any} */
    this.tailscale = null;
    this.tailscaleAt = -Infinity;
    /** @type {Map<string, Entry>} */
    this.entries = new Map();
    /** @type {ReturnType<typeof setInterval>|undefined} */
    this.timer = undefined;
  }

  /** Watch the other machines while monitoring is on here. */
  sync() {
    const on = machinesEnabled(this.config);
    if (on && !this.timer) {
      this.timer = setInterval(() => { this.ask(); }, MACHINE_WATCH_MS);
      this.timer.unref();
      this.ask();
    } else if (!on) this.stop();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /**
   * Ask every machine there is no fresh answer from.
   * @returns {{ peers: Peer[], asked: Promise<unknown>[] }}
   */
  ask() {
    const peers = configuredPeers(this.config);
    for (const name of this.entries.keys()) if (!peers.some(p => p.name === name)) this.entries.delete(name);
    const asked = [];
    for (const peer of peers) {
      let e = this.entries.get(peer.name);
      // Another address or key is another machine.
      if (!e || e.url !== peer.url || e.apiKey !== peer.apiKey) {
        e = { url: peer.url, apiKey: peer.apiKey, state: 'checking', snapshot: null, askedAt: -Infinity, seenAt: null, readAt: 0 };
        this.entries.set(peer.name, e);
      }
      if (!e.inflight && this.now() - e.askedAt >= MACHINE_FRESH_MS) e.inflight = this.refresh(peer, e);
      if (e.inflight) asked.push(e.inflight);
    }
    if (peers.length && this.now() - this.tailscaleAt >= TAILSCALE_MS) {
      this.tailscaleAt = this.now();
      asked.push(this.askTailscale().then(t => { this.tailscale = t; }, () => { this.tailscale = null; }));
    }
    return { peers, asked };
  }

  /** @param {Peer} peer @param {Entry} e */
  async refresh(peer, e) {
    e.askedAt = this.now();
    try {
      const { state, snapshot } = await askMachine(peer, this.request);
      e.state = state;
      if (state !== 'down') e.seenAt = this.now();
      if (snapshot) { e.snapshot = snapshot; e.readAt = this.now(); }
      // Monitoring was turned off there, or its version changed: what it said
      // before is not a last reading of something that is down.
      else if (state !== 'down') e.snapshot = null;
    } catch {
      e.state = 'error';
    } finally {
      e.inflight = undefined;
    }
  }

  /**
   * Every machine, this one first.
   * @returns {Promise<Machine[]>}
   */
  async list() {
    const { peers, asked } = this.ask();
    if (asked.length) {
      /** @type {ReturnType<typeof setTimeout>|undefined} */
      let timer;
      await Promise.race([Promise.all(asked), new Promise(resolve => { timer = setTimeout(resolve, this.graceMs); })]);
      clearTimeout(timer);
    }
    const own = this.self.snapshot();
    const read = 'kind' in own ? own : null;
    /** @type {Machine[]} */
    const out = [{
      name: instanceName(this.config), self: true, state: read ? 'ok' : own.enabled ? 'waiting' : 'off',
      seenSeconds: 0, path: { type: 'local' }, snapshot: read,
    }];
    const since = (/** @type {number} */ at) => Math.max(0, Math.round((this.now() - at) / 1000));
    for (const { name, url } of peers) {
      const e = this.entries.get(name);
      if (!e) continue;
      out.push({
        name, self: false, state: e.state, seenSeconds: e.seenAt == null ? null : since(e.seenAt), path: pathTo(url, this.tailscale),
        snapshot: e.snapshot && { ...e.snapshot, ageSeconds: e.snapshot.ageSeconds + since(e.readAt) },
      });
    }
    return out;
  }
}
