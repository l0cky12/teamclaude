// `teamclaude join`: put this machine on the Machines page of another one.
//
// Adding a computer by hand is five steps on two machines: listen beyond
// loopback, turn monitoring on, install the service, find the proxy key, and
// link it from the other dashboard. This does them in one command, given the
// link that dashboard shows under Machines, "Add a machine".
//
// The link is one way: the other machine lists this one, and this one keeps
// nothing of the other's. Its key is in the link, is used for the requests
// below and is never written here, so a machine that only has to be watched
// does not hold the key of the one watching it.

import { instanceName, peerRequest, selfAddresses, bindsLoopbackOnly } from './peers.js';
import { addPeer, peerAddress } from './config-ops.js';
import { parseInstanceLink } from './dashboard.js';
import { safeLine } from './safe-text.js';

/** How long the proxy here gets to answer after it is started. A slow disk makes the first start take over a minute. */
const START_TRIES = 90;
/** How often the other machine tries to reach this one before the join gives up on it. */
const REACH_TRIES = 5;
const TRY_EVERY_MS = 1_000;
const ASK_TIMEOUT_MS = 5_000;

/** A join that cannot go on, with what to do about it. */
export class JoinError extends Error {}

/**
 * @typedef {import('./peers.js').Peer} Peer
 * @typedef {Record<string, any>} Config
 * @typedef {{ name: string, url: string }} Listed
 *
 * What the join does to this machine, so a test can stand in for all of it.
 * @typedef {object} JoinHost
 * @property {(change: (config: Config) => void) => Promise<Config>} update  change the config file and return it as saved
 * @property {() => Promise<Config>} load
 * @property {(config: Config) => Promise<boolean>} isUp  whether a proxy already answers here
 * @property {() => Promise<boolean>} hasService
 * @property {(() => Promise<void>) | null} startService  install and (re)start it, or null where there is no service manager
 * @property {(config: Config) => Promise<void>} reload  have the running proxy read the file again
 * @property {typeof peerRequest} [request]
 * @property {(config: Config) => string[]} [addresses]  where other machines may reach this one, best first
 * @property {() => Promise<void>} [pause]
 * @property {(line: string) => void} [log]
 */

/**
 * The settings a watched machine needs. Whatever is already set stays, except
 * a loopback-only address, which nothing off this machine could reach.
 * @param {Config} config
 * @returns {{ listens: boolean }}  whether the address it listens on changed
 */
export function prepareConfig(config) {
  config.proxy = config.proxy || {};
  const listens = bindsLoopbackOnly(config.proxy.host);
  if (listens) config.proxy.host = '0.0.0.0';
  config.machines = { ...config.machines, enabled: true };
  // The npm release may be a build without the Machines page. Running the
  // install command again is the update.
  if (config.autoUpdate === undefined) config.autoUpdate = false;
  return { listens };
}

/**
 * What to do about this machine on the other one's list.
 *
 * @param {Listed[]} listed  what the other machine lists now
 * @param {Listed} me
 * @returns {{ name: string, add: boolean }}  the name it goes by there, and whether it still has to be added
 */
export function placeOnList(listed, me) {
  const same = listed.find(p => p.url === me.url);
  if (same) return { name: same.name, add: false };
  if (listed.some(p => p.name === me.name)) {
    throw new JoinError(`The other machine already lists "${safeLine(me.name, 80)}" at another address. Remove it there under Settings, Linked instances, or run this again with --name <another name>.`);
  }
  return { name: me.name, add: true };
}

/**
 * @param {typeof peerRequest} request
 * @param {Peer} peer
 * @param {string} route
 * @param {Record<string, any>} [body]  a POST when given
 * @returns {Promise<{ status: number, json: any }>}  status 0 when nothing answered
 */
async function ask(request, peer, route, body) {
  try {
    const out = await request(peer, route, { timeoutMs: ASK_TIMEOUT_MS, ...(body ? { method: 'POST', body: Buffer.from(JSON.stringify(body)) } : {}) });
    let json = null;
    try { json = JSON.parse(out.body.toString('utf8')); } catch { /* the status says enough */ }
    return { status: out.status, json };
  } catch {
    return { status: 0, json: null };
  }
}

/**
 * @param {{ link: string, name?: string, address?: string }} opts
 * @param {JoinHost} host
 * @returns {Promise<Listed>}  this machine as the other one now lists it
 */
export async function joinFleet({ link, name, address }, host) {
  const { request = peerRequest, log = console.log } = host;
  const pause = host.pause ?? (() => new Promise(resolve => setTimeout(resolve, TRY_EVERY_MS)));
  const addressesOf = host.addresses ?? ((/** @type {Config} */ c) => selfAddresses(c.proxy.host, c.proxy.port));
  const hub = parseInstanceLink(link);
  if (!hub) throw new JoinError('That is not a link. Copy it from the other machine\'s dashboard: Machines, Add a machine.');
  /** @type {Peer} */
  const there = { name: 'the other machine', url: hub.url.replace(/\/+$/, ''), apiKey: hub.apiKey };

  // Everything that can be refused is asked first, so a bad link changes nothing here.
  const first = await ask(request, there, 'peer-links');
  if (first.status === 0) throw new JoinError(`Nothing answers at ${there.url}. Check that this machine can reach it, over Tailscale for example.`);
  if (first.status === 401 || first.status === 403) throw new JoinError('The other machine refused the key in that link. Copy a fresh link from its dashboard.');
  if (first.status !== 200) throw new JoinError(`The other machine runs a version that cannot list this one (status ${first.status}). Update it first.`);
  const before = await host.load();
  if (before.proxy?.apiKey === there.apiKey) throw new JoinError('That link is this machine\'s own, or both machines share one proxy key. Copy the link from the machine whose dashboard should show this one.');
  const wanted = name || instanceName(before);
  // The same rules the other machine applies, before anything is written.
  addPeer({}, { name: wanted, url: address || 'http://127.0.0.1', apiKey: 'unused' });

  let listens = false;
  const config = await host.update((c) => { listens = prepareConfig(c).listens; });
  if (!config.proxy.apiKey) throw new JoinError('This machine has no proxy.apiKey in its config, so the other one could not read it. Set one and run this again.');
  if (listens) log('This proxy now listens on every network address of this machine. Callers from other machines need its key.');

  // A proxy someone started another way (a container, a terminal) keeps the
  // port, so a service beside it could not start.
  if ((await host.isUp(config)) && !(await host.hasService())) {
    if (listens) throw new JoinError('A proxy that is not the service is running here and has to be restarted to listen for other machines. Restart it, then run this again.');
    await host.reload(config);
  } else if (host.startService) {
    await host.startService();
  } else {
    throw new JoinError('The settings are saved, but there is no service manager to start the proxy with here. Start it with "teamclaude server", then run this again.');
  }

  const bound = String(config.proxy.host).replace(/^\[|\]$/g, '');
  const local = bound === '0.0.0.0' || bound === '::' ? '127.0.0.1' : bound.includes(':') ? `[${bound}]` : bound;
  /** @type {Peer} */
  const here = { name: 'this machine', url: `http://${local}:${config.proxy.port}`, apiKey: config.proxy.apiKey };
  if (!(await until(START_TRIES, pause, async () => (await ask(request, here, 'machine')).json?.enabled === true))) {
    throw new JoinError('The proxy here did not start, or does not watch this machine. See: teamclaude service status');
  }

  const url = address ? peerAddress(address) : addressesOf(config)[0];
  if (!url) throw new JoinError('Found no address another machine could use. Give one with --address http://<address>:<port>');
  const list = await ask(request, there, 'peer-links');
  const place = placeOnList(Array.isArray(list.json?.peers) ? list.json.peers : [], { name: wanted, url });
  if (place.add) {
    const added = await ask(request, there, 'peer-links/add', { name: place.name, url, apiKey: here.apiKey });
    if (!added.json?.ok) throw new JoinError(`The other machine did not add this one: ${safeLine(String(added.json?.error || `status ${added.status}`), 200)}`);
  }
  // Asked through the other machine, so it is its view of this one that
  // counts: a firewall here shows up now and not as "Down" on the page later.
  /** @type {{ status: number, json: any }} */
  let seen = { status: 0, json: null };
  const reached = await until(REACH_TRIES, pause, async () => {
    seen = await ask(request, there, `peers/${encodeURIComponent(place.name)}/machine`);
    return seen.status === 200;
  });
  if (!reached) {
    throw new JoinError(`The other machine lists this one as "${safeLine(place.name, 80)}" but cannot read it at ${url}: ${safeLine(String(seen.json?.error || 'no answer'), 200)}. Allow that port in this machine's firewall. If the address or key is out of date, remove "${safeLine(place.name, 80)}" there under Settings, Linked instances, and run this again.`);
  }
  return { name: place.name, url };
}

/**
 * @param {number} tries
 * @param {() => Promise<unknown>} pause
 * @param {() => Promise<boolean>} check
 */
async function until(tries, pause, check) {
  for (let i = 0; i < tries; i++) {
    if (i) await pause();
    if (await check()) return true;
  }
  return false;
}
