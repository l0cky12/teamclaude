// The hub's HTTP interface. Its own process with its own keys, apart from the
// proxy, so storing traces cannot slow a request down.
//
// There are two kinds of key. A computer's key can add that computer's
// conversations and read back only their positions. The read key can search,
// show and delete. A key taken from one of the computers therefore opens
// nobody's conversations, its own included.

import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { gunzip } from 'node:zlib';
import { promisify } from 'node:util';
import { MAX_APPEND_BYTES, SEMCONV, decodeAppend } from './trace-format.js';
import { isPrivateAddress } from './trace-net.js';
import { FullError, PositionError } from './trace-store.js';

/** @typedef {import('./trace-store.js').TraceStore} TraceStore */
/** @typedef {{ machines: { name: string, key: string }[], readKey: string }} HubKeys */

const unpack = promisify(gunzip);
const digest = (/** @type {string} */ s) => createHash('sha256').update(s).digest();

class BadRequest extends Error {}

/** @param {string} listen @returns {{ host: string, port: number }} */
export function parseListen(listen) {
  const m = /^(?:\[([0-9a-f:]+)\]|([0-9.]+)):(\d{1,5})$/i.exec(listen);
  const host = m?.[1] ?? m?.[2] ?? '';
  if (!m || Number(m[3]) > 65535) throw new Error('traces.hub.listen must be <address>:<port>');
  if (!isPrivateAddress(host)) throw new Error(`${host} is not a Tailscale or loopback address, so the trace hub does not listen there`);
  return { host, port: Number(m[3]) };
}

/** @param {import('node:http').IncomingMessage} req @returns {Promise<string>} */
async function bodyOf(req) {
  /** @type {Buffer[]} */
  const parts = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > MAX_APPEND_BYTES) throw new BadRequest('Too large');
    parts.push(part);
  }
  const raw = Buffer.concat(parts);
  if (req.headers['content-encoding'] !== 'gzip') return raw.toString('utf8');
  try { return (await unpack(raw, { maxOutputLength: MAX_APPEND_BYTES })).toString('utf8'); } catch { throw new BadRequest('Not readable as gzip'); }
}

/** @param {any} h */
function checkHead(h) {
  const whole = (/** @type {unknown} */ n) => Number.isSafeInteger(n) && /** @type {number} */ (n) >= 0;
  const word = (/** @type {unknown} */ s) => typeof s === 'string' && s.length <= 200;
  if (!h || !word(h.app) || !word(h.conversation) || !h.conversation || !whole(h.start) || !whole(h.end) || h.end < h.start || (h.end === h.start && !h.start) || !word(h.before) || !word(h.after) || !word(h.rules) || !whole(h.withheld) || !word(h.beside)) throw new BadRequest('The head is not valid');
  if (h.reset && h.start !== 0) throw new BadRequest('A reset starts at 0');
  const f = h.facts ?? {};
  for (const k of ['title', 'cwd', 'parent', 'parentStep']) if (f[k] !== undefined && typeof f[k] !== 'string') throw new BadRequest(`facts.${k} is not text`);
  return { app: h.app, conversation: h.conversation, start: h.start, end: h.end, before: h.before, after: h.after, rules: h.rules, withheld: h.withheld, beside: h.beside, reset: !!h.reset,
    facts: { title: f.title, cwd: f.cwd, parent: f.parent, parentStep: f.parentStep } };
}

/** @param {{ store: TraceStore, keys: () => HubKeys }} options  `keys` is asked per request, so adding a computer needs no restart. */
export function createTraceHub({ store, keys }) {
  /** @param {string|undefined} header @returns {{ machine?: string, reader?: boolean }} */
  const who = header => {
    const given = digest(/^Bearer (.+)$/.exec(header ?? '')?.[1] ?? '');
    const same = (/** @type {string} */ key) => !!key && timingSafeEqual(given, digest(key));
    const { machines, readKey } = keys();
    if (same(readKey)) return { reader: true };
    return { machine: machines.find(m => same(m.key))?.name };
  };

  /** @param {import('node:http').IncomingMessage} req @param {string} machine @param {string} route */
  async function fromMachine(req, machine, route) {
    if (route === 'GET /v1/positions') return store.positions(machine);
    if (!['POST /v1/append', 'POST /v1/mark', 'POST /v1/threads', 'POST /v1/report'].includes(route)) return undefined;
    const body = await bodyOf(req);
    /** @type {any} */
    let data;
    try { data = route === 'POST /v1/append' ? decodeAppend(body) : JSON.parse(body); } catch { throw new BadRequest('Not readable'); }
    if (route === 'POST /v1/append') {
      const head = checkHead(data.head);
      if (data.lines.length && head.end === head.start) throw new BadRequest('Lines without bytes');
      return store.append(machine, head, data.lines);
    }
    if (route === 'POST /v1/report') { store.putReport(machine, data); store.scrub(); return {}; }
    if (route === 'POST /v1/threads') {
      if (!Array.isArray(data) || data.some(t => typeof t?.conversation !== 'string')) throw new BadRequest('Not a list of threads');
      store.putThreads(machine, data);
      return {};
    }
    if (!Array.isArray(data.list) || !['excluded', 'active'].includes(data.state) || typeof data.rules !== 'string' || data.list.some((/** @type {any} */ i) => typeof i?.conversation !== 'string')) throw new BadRequest('Not a list to mark');
    store.mark(machine, data.list, data.state, data.rules);
    return {};
  }

  /** @param {URL} url @param {string} route */
  function fromReader(url, route) {
    const id = Number(url.searchParams.get('id'));
    const limit = Number(url.searchParams.get('limit')) || undefined;
    switch (route) {
      case 'GET /v1/status': return { semconv: SEMCONV, ...store.status() };
      case 'GET /v1/search': return store.search(url.searchParams.get('q') ?? '', { limit });
      case 'GET /v1/conversations': return store.conversations({ limit, before: Number(url.searchParams.get('before')) || undefined });
      case 'GET /v1/conversation': return store.conversation(id);
      case 'DELETE /v1/conversation': return { deleted: store.remove(id) };
      default: return undefined;
    }
  }

  return createServer(async (req, res) => {
    /** @param {number} status @param {unknown} body */
    const answer = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...(status === 200 ? {} : { connection: 'close' }) });
      res.end(JSON.stringify(body));
    };
    try {
      const { machine, reader } = who(req.headers.authorization);
      if (!machine && !reader) return answer(401, { error: 'The key is not known to this hub' });
      const url = new URL(req.url ?? '/', 'http://hub');
      const route = `${req.method} ${url.pathname}`;
      const out = machine ? await fromMachine(req, machine, route) : fromReader(url, route);
      if (out === undefined) return answer(404, { error: 'Nothing here for this key' });
      if (out === null) return answer(404, { error: 'No such conversation' });
      answer(200, out);
    } catch (err) {
      if (err instanceof PositionError) return answer(409, { error: err.message, position: err.position });
      if (err instanceof FullError) return answer(507, { error: err.message });
      if (err instanceof BadRequest || err instanceof TypeError) return answer(400, { error: err.message });
      console.error(`[TeamClaude] Trace hub: ${err instanceof Error ? err.message : err}`);
      answer(500, { error: 'The hub failed; its log says why' });
    }
  });
}
