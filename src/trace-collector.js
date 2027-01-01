// Reads this computer's session files and sends what is new to the hub.
//
// It keeps nothing on disk. The hub answers where each file was left, and a
// file is read on from there, so stopping it anywhere is safe. Session files
// are opened for reading only.
//
// Conversations are decided on as families: a chat with its helpers. A family
// is checked for excluded folders in full before any of it is sent, and each
// later line is checked before it goes. If one turns up later, the hub is told
// to drop the family. The order matters: nothing excluded may reach the hub
// first and be removed after.

import { createReadStream, readdirSync, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { ADAPTERS, readLine } from './trace-apps.js';
import { MAX_LINE_BYTES, OVERSIZE, encodeAppend, markOf } from './trace-format.js';
import { HubError, askHub } from './trace-net.js';
import { readThreadFacts } from './trace-t3.js';

/** @typedef {import('./trace-format.js').Adapter} Adapter */
/** @typedef {import('./trace-format.js').Line} Line */
/** @typedef {import('./trace-store.js').Position} Position */
/** @typedef {{ key: string, adapter: Adapter, conversation: string, parent?: string, file: string, size: number, mtime: number }} SessionFile */
/** @typedef {{ files: number, bytes: number, excluded: number, waiting: number, sent: number }} AppReport */

const READ_BYTES = 2 * 1024 * 1024;
const FIRST_READ_BYTES = 64 * 1024;
const IDLE_MS = 10 * 60_000;
const THREADS_EVERY_MS = 10 * 60_000;
const NEWLINE = 10;

/** @param {string} dir @returns {string[]} */
function walk(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true }).flatMap(e => {
      const full = path.join(dir, e.name);
      return e.isDirectory() ? walk(full) : e.isFile() ? [full] : [];
    });
  } catch { return []; }
}

/** The end of the line that starts at `from`, after its newline, or null when it is not finished.
 * @param {string} file @param {number} from @returns {Promise<number|null>} */
async function endOfLine(file, from) {
  let at = from;
  for await (const part of createReadStream(file, { start: from, highWaterMark: READ_BYTES })) {
    const i = /** @type {Buffer} */ (part).indexOf(NEWLINE);
    if (i >= 0) return at + i + 1;
    at += part.length;
  }
  return null;
}

/**
 * The finished lines from a position on, about READ_BYTES of them. A line still
 * being written is left for later.
 * @param {Pick<SessionFile, 'file'|'size'|'mtime'>} f @param {number} start @param {number} now @param {number} [atOnce]
 * @returns {Promise<{ lines: Line[], end: number, after: string, oversize?: boolean }>} `oversize`: one line, replaced by a note of its size
 */
export async function readLines(f, start, now, atOnce = READ_BYTES) {
  const handle = await open(f.file, 'r');
  try {
    let want = Math.min(atOnce, f.size - start);
    for (;;) {
      const lead = Math.min(start, markOf.bytes);
      const buffer = Buffer.alloc(lead + want);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, start - lead);
      const bytes = buffer.subarray(0, bytesRead);
      let stop = bytes.lastIndexOf(NEWLINE) + 1;
      const whole = start + want >= f.size;
      if (whole && stop < bytes.length && now - f.mtime > IDLE_MS && isJson(bytes.subarray(Math.max(stop, lead)))) stop = bytes.length;
      if (stop > lead) {
        /** @type {Line[]} */
        const lines = [];
        for (let at = lead; at < stop;) {
          const next = bytes.indexOf(NEWLINE, at);
          const end = next < 0 || next >= stop ? stop : next;
          const text = bytes.toString('utf8', at, end).trimEnd();
          if (text) lines.push({ at: start - lead + at, text });
          at = end + 1;
        }
        return { lines, end: start - lead + stop, after: markOf(bytes.subarray(0, stop)) };
      }
      if (whole) return { lines: [], end: start, after: '' };
      if (want >= MAX_LINE_BYTES) {
        const end = await endOfLine(f.file, start);
        if (end === null) return { lines: [], end: start, after: '' };
        const tail = Buffer.alloc(markOf.bytes);
        await handle.read(tail, 0, tail.length, end - tail.length);
        return { lines: [{ at: start, text: JSON.stringify({ type: OVERSIZE, bytes: end - start }) }], end, after: markOf(tail), oversize: true };
      }
      want = Math.min(want * 4, MAX_LINE_BYTES, f.size - start);
    }
  } finally { await handle.close(); }
}

/** @param {Buffer} bytes */
function isJson(bytes) {
  try { JSON.parse(bytes.toString('utf8')); return true; } catch { return false; }
}

/** Whether some of the text in a part of a file passes a test. Read in pieces that overlap by more than a path's length.
 * @param {string} file @param {number} start @param {number} end @param {(text: string) => boolean} test */
async function spanHas(file, start, end, test) {
  let tail = '';
  for await (const part of createReadStream(file, { start, end: end - 1, highWaterMark: READ_BYTES, encoding: 'utf8' })) {
    const text = tail + part;
    if (test(text)) return true;
    tail = text.slice(-4096);
  }
  return false;
}

/** Whether the file still holds what the hub was sent of it. @param {SessionFile} f @param {Position} known */
async function continues(f, known) {
  if (known.position === 0) return true;
  if (f.size < known.position) return false;
  const handle = await open(f.file, 'r');
  try {
    const tail = Buffer.alloc(Math.min(known.position, markOf.bytes));
    await handle.read(tail, 0, tail.length, known.position - tail.length);
    return markOf(tail) === known.mark;
  } finally { await handle.close(); }
}

/**
 * @param {{
 *   home: string,
 *   hub: { url: string, key: string },
 *   redactor: ReturnType<typeof import('./trace-redact.js').createRedactor>,
 *   t3Home?: string,
 *   stopped?: () => boolean|Promise<boolean>,
 *   now?: () => number,
 *   ask?: typeof askHub,
 *   threads?: typeof readThreadFacts,
 * }} options
 */
export function createCollector({ home, hub, redactor, t3Home = path.join(home, '.t3'), stopped = () => false, now = Date.now, ask = askHub, threads = readThreadFacts }) {
  /** @type {Map<string, Position>|null} */
  let positions = null;
  /** Files whose stored part was compared with the file, by the time of its last change. @type {Map<string, number>} */
  const compared = new Map();
  /** Files read to this size and found free of excluded folders. @type {Map<string, number>} */
  const checked = new Map();
  /** The conversation each one belongs to, or null for a chat of its own. @type {Map<string, string|null>} */
  const parents = new Map();
  /** Conversations T3 Code has under a title or repository that is excluded. @type {Set<string>} */
  let excludedThreads = new Set();
  let threadsAt = -Infinity;
  let threadsState = 'none';
  const totals = { secrets: 0, withheld: 0 };

  /** @param {string} route @param {unknown} body */
  const post = (route, body) => ask(hub, route, { method: 'POST', body: JSON.stringify(body) });

  /** Every session file. In `unready` are those that do not say yet whose helper they are, by their key, with their size.
   * They wait, and their own helpers with them, as the chat they belong to may be excluded.
   * @returns {Promise<{ files: SessionFile[], unready: Map<string, { app: string, size: number }> }>} */
  async function discover() {
    /** @type {Map<string, { app: string, size: number }>} */
    const unready = new Map();
    /** @type {Map<string, SessionFile>} */
    const found = new Map();
    for (const [key, p] of positions ?? []) parents.set(key, p.parent);
    for (const adapter of ADAPTERS) {
      for (const root of adapter.roots(home)) {
        for (const file of walk(root)) {
          const id = adapter.identify(path.relative(root, file));
          if (!id) continue;
          let s;
          try { s = statSync(file); } catch { continue; }
          const key = `${adapter.app}:${id.conversation}`;
          // Codex moves a file between its folders; for a moment both may hold it.
          if ((found.get(key)?.size ?? -1) >= s.size) continue;
          if (!parents.has(key)) {
            const parent = id.parent ?? await parentOf(adapter, { file, size: s.size, mtime: s.mtimeMs });
            if (parent === undefined) { unready.set(key, { app: adapter.app, size: s.size }); continue; }
            parents.set(key, parent);
          }
          found.set(key, { key, adapter, conversation: id.conversation, parent: parents.get(key) ?? undefined, file, size: s.size, mtime: s.mtimeMs });
        }
      }
    }
    return { files: [...found.values()], unready };
  }

  /** Whose helper a file is: null for nobody's, undefined when it does not say yet.
   * @param {Adapter} adapter @param {Pick<SessionFile, 'file'|'size'|'mtime'>} f @returns {Promise<string|null|undefined>} */
  async function parentOf(adapter, f) {
    const beside = adapter.beside(f.file);
    if (!beside || adapter.app !== 'codex') return beside ? beside.parent ?? null : undefined;
    try {
      const { lines: [first] } = await readLines(f, 0, now(), FIRST_READ_BYTES);
      return first && (readLine(adapter, first, {}).facts?.parent ?? null);
    } catch { return undefined; }
  }

  /** What is known of a file from beside it, cleaned, and a mark that changes when that does. @param {SessionFile} f */
  function besideOf(f) {
    const facts = f.adapter.beside(f.file);
    if (!facts) throw Object.assign(new Error('A file beside it is missing'), { code: 'ENOENT' });
    const { value } = redactor.clean({ ...facts, parent: f.parent });
    return { facts: value, mark: markOf(Buffer.from(JSON.stringify(value))), touches: redactor.touches([f.file, Object.values(facts)]) };
  }

  /** @param {SessionFile[]} files @returns {SessionFile[][]} */
  function families(files) {
    const byKey = new Map(files.map(f => [f.key, f]));
    /** @type {Map<string, SessionFile[]>} */
    const groups = new Map();
    for (const f of files) {
      let top = f;
      const seen = new Set([f.key]);
      for (;;) {
        const up = top.parent && byKey.get(`${top.adapter.app}:${top.parent}`);
        if (!up || seen.has(up.key)) break;
        seen.add(up.key);
        top = up;
      }
      const key = byKey.has(`${top.adapter.app}:${top.parent}`) || !top.parent ? top.key : `${top.adapter.app}:${top.parent}`;
      const group = groups.get(key);
      if (group) group.push(f); else groups.set(key, [f]);
    }
    return [...groups.values()].sort((a, b) => Math.max(...b.map(f => f.mtime)) - Math.max(...a.map(f => f.mtime)));
  }

  /** Whether a line that names an excluded folder used it. @param {SessionFile} f @param {Line} line */
  function lineTouches(f, line) {
    let record;
    try { record = JSON.parse(line.text); } catch { return true; }
    return redactor.touches(f.adapter.touched(record ?? {}));
  }

  /**
   * Whether lines used an excluded folder (`touches`), or only have its name in them (`names`).
   * A line too long to parse counts as using it when it has the name.
   * @param {SessionFile} f @param {number} start @param {Awaited<ReturnType<typeof readLines>>} read
   */
  async function lookAt(f, start, read) {
    if (read.oversize) {
      const touches = await spanHas(f.file, start, read.end, text => redactor.touches(text));
      return { touches, names: touches };
    }
    // Almost no line names an excluded folder, so only those that do are parsed.
    const named = read.lines.filter(l => redactor.touches(l.text));
    return { touches: named.some(l => lineTouches(f, l)), names: named.length > 0 };
  }

  /** The same for what was not read yet of a whole file. @param {SessionFile} f */
  async function lookThrough(f) {
    if (excludedThreads.has(f.conversation) || besideOf(f).touches) return { touches: true, names: true };
    let names = false;
    for (let at = checked.get(f.key) ?? 0; at < f.size;) {
      const read = await readLines(f, at, now());
      if (read.end === at) break;
      const found = await lookAt(f, at, read);
      if (found.touches) return found;
      names ||= found.names;
      checked.set(f.key, at = read.end);
    }
    return { touches: false, names };
  }

  /** @param {SessionFile} f @param {boolean} again  whether to replace what the hub has @returns {Promise<'sent'|'excluded'>} */
  async function send(f, again) {
    const known = /** @type {Map<string, Position>} */ (positions);
    let at = known.get(f.key);
    let reset = again || (!!at && !await continues(f, at));
    for (let tries = 0; ;) {
      const start = reset ? 0 : at?.position ?? 0;
      const beside = besideOf(f);
      if (beside.touches) return 'excluded';
      let read = await readLines(f, start, now());
      if (read.end === start) {
        if (!at || !start || at.beside === beside.mark) return 'sent';
        read = { lines: [], end: start, after: at.mark };
      }
      if ((await lookAt(f, start, read)).touches) return 'excluded';
      let withheld = 0;
      const lines = read.lines.map(l => {
        const c = redactor.cleanLine(l.text);
        totals.secrets += c.secrets;
        withheld += c.withheld;
        return { at: l.at, text: c.text };
      });
      const head = { app: f.adapter.app, conversation: f.conversation, start, end: read.end, before: reset ? '' : at?.mark ?? '', after: read.after, rules: redactor.rules, withheld, beside: beside.mark, reset, facts: beside.facts };
      try {
        const next = /** @type {Position} */ (await ask(hub, '/v1/append', { method: 'POST', body: encodeAppend(head, lines) }));
        known.set(f.key, next);
        totals.withheld += withheld;
        if (next.state !== 'active') return 'sent';
        at = next;
        reset = false;
        checked.set(f.key, Math.max(checked.get(f.key) ?? 0, read.end));
      } catch (err) {
        // Another run of this collector got there first, or the hub's data changed.
        if (!(err instanceof HubError) || err.status !== 409 || ++tries > 3) throw err;
        at = /** @type {Position} */ (err.body.position);
        known.set(f.key, at);
        reset = !await continues(f, at);
      }
    }
  }

  /** @param {SessionFile[]} family @param {'excluded'|'active'} state */
  async function mark(family, state) {
    await post('/v1/mark', { state, rules: redactor.rules, list: family.map(f => ({ app: f.adapter.app, conversation: f.conversation, parent: f.parent })) });
    for (const f of family) {
      const old = positions?.get(f.key);
      const kept = state === 'active' && old?.state === 'active' ? old : { app: f.adapter.app, conversation: f.conversation, parent: f.parent ?? null, position: 0, mark: '', withheld: 0, beside: '' };
      positions?.set(f.key, { ...kept, state, rules: redactor.rules });
    }
  }

  /** @param {SessionFile[]} family @returns {Promise<'sent'|'excluded'|'gone'>} */
  async function collect(family) {
    const known = /** @type {Map<string, Position>} */ (positions);
    // The chat a helper belongs to may be gone from this computer; what was decided about it still counts.
    const above = family.flatMap(f => known.get(`${f.adapter.app}:${f.parent}`) ?? []);
    const held = family.map(f => known.get(f.key));
    if ([...held, ...above].some(p => p?.state === 'deleted')) return 'gone';
    const old = held.some(p => p && p.state !== 'expired' && p.rules !== redactor.rules);
    if ([...held, ...above].some(p => p?.state === 'excluded' && p.rules === redactor.rules)) {
      if (held.some(p => p?.state !== 'excluded' || p.rules !== redactor.rules)) await mark(family, 'excluded');
      return 'excluded';
    }
    /** @type {SessionFile[]} */
    const due = [];
    for (const [i, f] of family.entries()) {
      const p = held[i];
      if (p?.state === 'expired') continue;
      if (p?.state === 'active' && !old && !excludedThreads.has(f.conversation) && p.position === f.size && p.beside === besideOf(f).mark) {
        if (compared.get(f.key) === f.mtime) continue;
        if (await continues(f, p)) { compared.set(f.key, f.mtime); continue; }
      }
      due.push(f);
    }
    if (!due.length) return 'sent';
    /** What the hub has of these was cleaned by the earlier rules. @type {Set<SessionFile>} */
    const again = new Set();
    for (const f of due) {
      const p = known.get(f.key);
      if (p?.state === 'active' && !old && await continues(f, p)) checked.set(f.key, Math.max(checked.get(f.key) ?? 0, p.position));
      else checked.delete(f.key);
      const found = await lookThrough(f);
      if (found.touches) { await mark(family, 'excluded'); return 'excluded'; }
      if (p?.state === 'active' && p.position > 0 && p.rules !== redactor.rules && (found.names || p.withheld > 0)) again.add(f);
    }
    const same = family.filter(f => { const p = known.get(f.key); return p && p.state !== 'expired' && p.rules !== redactor.rules && !again.has(f); });
    if (same.length) await mark(same, 'active');
    for (const f of due) {
      if (await send(f, again.has(f)) === 'excluded') { await mark(family, 'excluded'); return 'excluded'; }
      compared.set(f.key, f.mtime);
    }
    return 'sent';
  }

  async function sendThreads() {
    if (now() - threadsAt < THREADS_EVERY_MS) return;
    const read = await threads(t3Home);
    threadsState = read.state;
    excludedThreads = new Set(read.threads.filter(t => redactor.touches([t.title, t.prs])).map(t => t.conversation));
    return read.threads.filter(t => !excludedThreads.has(t.conversation)).map(t => redactor.clean(t).value);
  }

  return {
    totals,

    /** One pass over every file. A file that fails is reported and does not stop the others; the hub being out of reach does. */
    async pass() {
      const known = positions ??= new Map((await ask(hub, '/v1/positions')).map((/** @type {Position} */ p) => [`${p.app}:${p.conversation}`, p]));
      const facts = await sendThreads();
      /** @type {Record<string, AppReport>} */
      const apps = {};
      /** @type {Record<string, number>} */
      const errors = {};
      const { files, unready } = await discover();
      const reportOf = (/** @type {string} */ app) => apps[app] ??= { files: 0, bytes: 0, excluded: 0, waiting: 0, sent: 0 };
      for (const { app, size } of unready.values()) {
        const a = reportOf(app);
        a.files++;
        a.bytes += size;
        a.waiting += size;
      }
      let complete = true;
      for (const family of families(files)) {
        if (await stopped()) { complete = false; break; }
        let result = 'failed';
        const before = family.reduce((n, f) => n + (known.get(f.key)?.position ?? 0), 0);
        try { result = family.some(f => unready.has(`${f.adapter.app}:${f.parent}`)) ? 'waiting' : await collect(family); } catch (err) {
          const code = /** @type {NodeJS.ErrnoException} */ (err).code;
          const local = !(err instanceof HubError) && ['ENOENT', 'EACCES', 'EPERM', 'EISDIR', 'EIO'].includes(code ?? '');
          if (!local) { positions = null; throw err; }
          errors[String(code)] = (errors[String(code)] ?? 0) + 1;
        }
        for (const f of family) {
          const a = reportOf(f.adapter.app);
          a.files++;
          a.bytes += f.size;
          if (result === 'excluded') a.excluded++;
          else if (result === 'sent' || result === 'waiting') a.waiting += Math.max(0, (known.get(f.key)?.state ?? 'active') === 'active' ? f.size - (known.get(f.key)?.position ?? 0) : 0);
        }
        const a = apps[family[0].adapter.app];
        a.sent += Math.max(0, family.reduce((n, f) => n + (known.get(f.key)?.position ?? 0), 0) - before);
      }
      if (facts) { await post('/v1/threads', facts); threadsAt = now(); }
      const report = { complete, apps, errors, ...totals, t3: threadsState, node: process.version, platform: process.platform };
      await post('/v1/report', report);
      return report;
    },
  };
}
