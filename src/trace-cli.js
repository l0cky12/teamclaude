// `teamclaude traces`: set up, run, search and stop trace collection.
//
// The keys are typed or piped in, never arguments: shell history and `ps`
// would keep them.

import { randomBytes } from 'node:crypto';
import { homedir, networkInterfaces } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { atomicConfigUpdate, loadConfig } from './config.js';
import { envVar } from './brand.js';
import { safeLine, sanitizeText } from './safe-text.js';
import { createCollector } from './trace-collector.js';
import { toSpans } from './trace-export.js';
import { createTraceHub, parseListen } from './trace-hub.js';
import { askHub, hubUrl, isPrivateAddress } from './trace-net.js';
import { createRedactor, secretsIn } from './trace-redact.js';
import { hasSystemd, installTraceUnit, uninstallTraceUnit } from './trace-service.js';

/** @typedef {{ listen: string, dir?: string, keepDays?: number, readKey: string, machines: { name: string, key: string }[] }} HubSettings */
/** @typedef {{ enabled?: boolean, paused?: boolean, url?: string, key?: string, readKey?: string, exclude?: string[], hub?: HubSettings }} TraceSettings */

const PASS_EVERY_MS = 30_000;
const LONGEST_WAIT_MS = 10 * 60_000;
const DAY_MS = 86_400_000;
const PORT = 3470;

export const TRACES_USAGE = `Usage: teamclaude traces <command>

  status                 What each computer has collected, and what is waiting
  search <words>         Find conversations by what was said or done in them
  show <id> [--json]     One conversation, step by step (--json: OpenTelemetry names)
  delete <id>            Delete a conversation from the hub and do not collect it again
  pause | resume         Stop or go on collecting on this computer
  exclude [<part>...]    List, or add, parts of folder paths that are never collected

  connect                Use a hub: asks for the link it printed
  collect [--once]       Collect in this terminal
  install | uninstall    Keep the collector running in the background (systemd)

  hub-install [--listen <address:port>] [--dir <folder>]
                         Make this computer the hub and keep it running
  hub                    Run the hub in this terminal
  add-machine <name>     On the hub: print the link for a computer that collects
  read-link              On the hub: print the link for searching`;

class UsageError extends Error {}

/** @returns {Promise<TraceSettings>} */
async function settings() {
  return (await loadConfig({ applyProxy: false }))?.traces ?? {};
}

/** @param {(traces: TraceSettings) => void} change */
const update = change => atomicConfigUpdate((/** @type {any} */ config) => { change(config.traces ??= {}); });

/** @param {TraceSettings} t */
function reader(t) {
  if (!t.url || !t.readKey) throw new UsageError('This computer cannot search yet. On the hub run "teamclaude traces read-link", then here "teamclaude traces connect".');
  return { url: t.url, key: t.readKey };
}

/** @param {string} prefix */
const newKey = prefix => `${prefix}-${randomBytes(32).toString('base64url')}`;

/** @param {number|null|undefined} ms */
const when = ms => ms ? new Date(ms).toISOString().slice(0, 16).replace('T', ' ') : 'unknown';
/** @param {number} n */
const size = n => n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${(n / 1e6).toFixed(1)} MB`;

/** @param {string|undefined} text */
function idOf(text) {
  const id = Number(text);
  if (!Number.isSafeInteger(id) || id < 1) throw new UsageError('Give the number that "teamclaude traces search" shows.');
  return id;
}

async function runHub() {
  const t = await settings();
  if (!t.hub) throw new UsageError('This computer is not a hub. Run "teamclaude traces hub-install" first.');
  let hub = t.hub;
  const { host, port } = parseListen(hub.listen);
  const { openTraceStore } = await import('./trace-store.js');
  const store = await openTraceStore(hub.dir ?? path.join(homedir(), '.local/share/teamclaude/traces'));
  const server = createTraceHub({ store, keys: () => hub });
  server.on('error', err => { console.error(`teamclaude traces: ${err.message}`); process.exit(1); });
  server.listen(port, host, () => console.log(`[TeamClaude] Trace hub on http://${hub.listen}`));
  const expire = () => { const n = store.expire(hub.keepDays ?? 365); if (n) console.log(`[TeamClaude] Removed ${n} conversations past their time`); };
  expire();
  setInterval(expire, DAY_MS);
  setInterval(async () => { try { hub = (await settings()).hub ?? hub; } catch { /* half-written: the keys it has still hold */ } }, 5000);
  await new Promise(resolve => { process.once('SIGTERM', resolve); process.once('SIGINT', resolve); });
  server.closeAllConnections();
  store.close();
}

/** @param {boolean} once */
async function runCollector(once) {
  let wait = PASS_EVERY_MS;
  let made = '';
  /** @type {ReturnType<typeof createCollector>|undefined} */
  let collector;
  let stop = false;
  const waiting = new AbortController();
  for (const s of ['SIGTERM', 'SIGINT']) process.once(s, () => { stop = true; waiting.abort(); });
  while (!stop) {
    try {
      const config = await loadConfig({ applyProxy: false });
      /** @type {TraceSettings} */
      const t = config?.traces ?? {};
      if (!t.url || !t.key) throw new UsageError('No hub is set. Run "teamclaude traces connect" first.');
      if (!t.enabled && !once) throw new UsageError('Collecting is off. "teamclaude traces install" turns it on.');
      if (t.paused) {
        if (once) throw new UsageError('Collecting is paused. "teamclaude traces resume" goes on.');
      } else {
        const secrets = secretsIn(config);
        const same = JSON.stringify([t.url, t.key, t.exclude, secrets]);
        if (!collector || same !== made) {
          collector = createCollector({ home: homedir(), hub: { url: t.url, key: t.key }, redactor: createRedactor({ exclude: t.exclude, secrets }),
            stopped: async () => stop || !!(await settings()).paused });
          made = same;
        }
        const report = await collector.pass();
        const sent = Object.values(report.apps).reduce((n, a) => n + a.sent, 0);
        if (once || sent) console.log(`[TeamClaude] Collected ${size(sent)}: ${Object.entries(report.apps).map(([app, a]) => `${app} ${a.files} files, ${a.excluded} excluded`).join('; ')}`);
      }
      wait = PASS_EVERY_MS;
    } catch (err) {
      if (once || err instanceof UsageError) throw err;
      // The hub is off, or this computer is offline. Nothing is lost: the files are still here.
      wait = Math.min(wait * 2, LONGEST_WAIT_MS);
      console.error(`[TeamClaude] Traces: ${/** @type {Error} */ (err).message}. Next try in ${Math.round(wait / 1000)} s`);
    }
    if (once) return;
    await sleep(wait, undefined, { signal: waiting.signal }).catch(() => {});
  }
}

/** @param {any} status @param {TraceSettings} t */
function printStatus(status, t) {
  console.log(`Hub ${t.url}: ${size(status.bytes)} used, ${size(status.freeBytes)} free on its disk`);
  if (t.key) console.log(`This computer: ${t.paused ? 'paused' : t.enabled ? 'collecting' : 'not collecting'}`);
  for (const m of status.machines) {
    const r = m.report;
    console.log(`\n${safeLine(m.name)}  last heard ${when(m.seen)} UTC  ${r.secrets ?? 0} secrets removed since its collector started`);
    for (const a of status.apps.filter((/** @type {any} */ a) => a.machine === m.name)) {
      console.log(`  ${safeLine(a.app).padEnd(7)} ${String(a.conversations).padStart(6)} ${safeLine(a.state).padEnd(9)}${a.state === 'active' ? ` ${size(a.bytes)}, ${when(a.first)} to ${when(a.last)}` : ''}`);
    }
    // From the collector's own report: an app whose files all wait has nothing on the hub yet.
    for (const [app, a] of Object.entries(r.apps ?? {})) console.log(`  ${safeLine(app).padEnd(7)} ${String(a.files).padStart(6)} files    ${size(a.waiting)} waiting`);
    if (Object.keys(r.errors ?? {}).length) console.log(`  could not read: ${safeLine(JSON.stringify(r.errors))}`);
  }
  if (status.unknown.length) console.log(`\nRecord types with no rule: ${status.unknown.map((/** @type {any} */ u) => `${safeLine(u.app)} ${safeLine(u.type)} ${u.count}`).join(', ')}`);
}

/** @param {any} c @param {number} [depth] */
function printConversation(c, depth = 0) {
  const pad = '  '.repeat(depth);
  console.log(`${pad}#${c.id} ${safeLine(c.title ?? 'Untitled')}  (${safeLine(c.machine)}, ${safeLine(c.app)}, ${when(c.started)} UTC)`);
  /** @param {any} s @param {number} level */
  const step = (s, level) => {
    const p = '  '.repeat(level);
    const tokens = s.kind === 'model' ? ` ${s.input + s.cache_read + s.cache_write} in ${s.output} out` : '';
    console.log(`${p}${when(s.start).slice(11)} ${s.kind}${s.name ? ` ${safeLine(s.name)}` : ''}${s.model ? ` ${safeLine(s.model)}` : ''}${tokens}${s.status && s.status !== 'ok' ? ` [${s.error ?? s.status}]` : ''}`);
    for (const t of s.texts) {
      const text = sanitizeText(t.text);
      console.log(`${p}  ${t.part}: ${text.length > 500 ? `${text.slice(0, 500)}… (${text.length} characters)` : text}`.replaceAll('\n', `\n${p}  `));
    }
    for (const child of s.steps) step(child, level + 1);
    for (const h of s.helpers ?? []) printConversation(h, level + 1);
  };
  for (const s of c.steps) step(s, depth + 1);
  for (const h of c.helpers) printConversation(h, depth + 1);
}

/** @param {string[]} args @param {{ readLink: (ask: string) => Promise<string> }} io */
async function run(args, { readLink }) {
  const [command, ...rest] = args;
  let parsed;
  try {
    parsed = parseArgs({ args: rest, allowPositionals: true, options: { json: { type: 'boolean' }, once: { type: 'boolean' }, listen: { type: 'string' }, dir: { type: 'string' } } });
  } catch (err) { throw new UsageError(/** @type {Error} */ (err).message); }
  const { values, positionals } = parsed;
  const configPath = envVar('CONFIG') || null;
  switch (command) {
    case 'hub': return runHub();
    case 'collect': return runCollector(!!values.once);

    case 'status': {
      const t = await settings();
      if (!t.readKey) return console.log(`This computer: ${!t.key ? 'not set up' : t.paused ? 'paused' : t.enabled ? 'collecting' : 'not collecting'}`);
      return printStatus(await askHub(reader(t), '/v1/status'), t);
    }
    case 'search': {
      const found = await askHub(reader(await settings()), `/v1/search?q=${encodeURIComponent(positionals.join(' '))}`);
      if (!found.length) console.log('Nothing found.');
      for (const r of found) console.log(`#${r.id}  ${when(r.start)}  ${safeLine(r.machine)} ${safeLine(r.app)}  ${safeLine(r.title ?? 'Untitled')}\n    ${safeLine(r.name ?? r.kind)}: ${safeLine(r.snippet, 200)}`);
      return;
    }
    case 'show': {
      const c = await askHub(reader(await settings()), `/v1/conversation?id=${idOf(positionals[0])}`);
      return values.json ? console.log(JSON.stringify(toSpans(c), null, 2)) : printConversation(c);
    }
    case 'delete': {
      const { deleted } = await askHub(reader(await settings()), `/v1/conversation?id=${idOf(positionals[0])}`, { method: 'DELETE' });
      return console.log(deleted ? `Deleted ${deleted} (the conversation and its helpers). The app's own file on the computer is untouched.` : 'No such conversation.');
    }
    case 'pause':
    case 'resume':
      await update(t => { t.paused = command === 'pause'; });
      return console.log(command === 'pause' ? 'Paused. What you do meanwhile is collected after "teamclaude traces resume".' : 'Collecting goes on within half a minute, if the collector is running.');

    case 'exclude': {
      const t = await settings();
      const exclude = [...new Set([...t.exclude ?? [], ...positionals])];
      createRedactor({ exclude });
      if (positionals.length) await update(s => { s.exclude = exclude; });
      return console.log(exclude.length ? exclude.join('\n') : 'Nothing is excluded.');
    }
    case 'connect': {
      const link = new URL(await readLink('Paste the link the hub printed (traces add-machine or read-link).'));
      const key = link.hash.slice(1);
      link.hash = '';
      const url = hubUrl(link.href).origin;
      const reads = key.startsWith('tcr-');
      if (!reads && !key.startsWith('tcw-')) throw new UsageError('That is not a link from "teamclaude traces add-machine" or "read-link".');
      await askHub({ url, key }, reads ? '/v1/status' : '/v1/positions');
      await update(t => { t.url = url; if (reads) t.readKey = key; else t.key = key; });
      return console.log(reads ? 'Connected. Try "teamclaude traces status".' : 'Connected. Set what to leave out with "teamclaude traces exclude", then start with "teamclaude traces install".');
    }
    case 'install': {
      const t = await settings();
      if (!t.key) throw new UsageError('No hub is set. Run "teamclaude traces connect" first.');
      await update(s => { s.enabled = true; });
      if (!hasSystemd()) return console.log('Collecting is on. There is no systemd here, so keep "teamclaude traces collect" running yourself, in a terminal or from your own scheduler.');
      return console.log(`Collecting. Service: ${await installTraceUnit('collect', { configPath })}`);
    }
    case 'uninstall': {
      await update(t => { t.enabled = false; });
      const removed = [await uninstallTraceUnit('collect'), await uninstallTraceUnit('hub')];
      return console.log(removed.some(Boolean) ? 'Stopped and removed. Collected traces stay on the hub.' : 'Collecting is off. No service was installed here.');
    }
    case 'hub-install': {
      const own = Object.values(networkInterfaces()).flatMap(l => l ?? []).find(a => a.family === 'IPv4' && !a.internal && isPrivateAddress(a.address))?.address;
      const listen = values.listen ?? (await settings()).hub?.listen ?? (own && `${own}:${PORT}`);
      if (!listen) throw new UsageError('This computer has no Tailscale address. Give one with --listen <address:port>.');
      parseListen(listen);
      await update(t => { t.hub = { keepDays: 365, readKey: newKey('tcr'), machines: [], ...t.hub, listen, ...(values.dir ? { dir: path.resolve(values.dir) } : {}) }; });
      return console.log(`Hub at http://${listen}. Service: ${await installTraceUnit('hub', { configPath })}`);
    }
    case 'add-machine': {
      const name = positionals[0]?.trim();
      if (!name || name.length > 60) throw new UsageError('Give the computer a name: teamclaude traces add-machine <name>');
      const { hub } = await settings();
      if (!hub) throw new UsageError('This computer is not a hub. Run "teamclaude traces hub-install" first.');
      const key = newKey('tcw');
      // The same name keeps its conversations and gets a new key, so the old one stops working.
      await update(t => { if (t.hub) t.hub.machines = [...t.hub.machines.filter(m => m.name !== name), { name, key }]; });
      return console.log(`http://${hub.listen}/#${key}`);
    }
    case 'read-link': {
      const { hub } = await settings();
      if (!hub) throw new UsageError('This computer is not a hub. Run "teamclaude traces hub-install" first.');
      return console.log(`http://${hub.listen}/#${hub.readKey}`);
    }
    default: throw new UsageError(TRACES_USAGE);
  }
}

/** @param {string[]} args @param {{ readLink: (ask: string) => Promise<string> }} io @returns {Promise<number>} the exit code */
export async function tracesCommand(args, io) {
  try {
    await run(args, io);
    return 0;
  } catch (err) {
    console.error(err instanceof UsageError ? err.message : `teamclaude traces: ${err instanceof Error ? err.message : err}`);
    return 1;
  }
}
