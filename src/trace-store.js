// The hub's database: every collected line, and the steps read from it.
//
// The stored lines are the record; the steps are an index that can be rebuilt
// from them. So text is not kept twice: a step points at the line its text
// came from, and the full-text index holds words only.
//
// The hub owns each file's position. A chunk of lines, the steps in it and the
// new position are written in one transaction, and a chunk is taken only when
// it starts exactly where the last one ended. A collector can therefore stop,
// repeat or restart at any point without losing or doubling a line.
//
// Needs node:sqlite and zstd, in Node 22.15 and later. Loaded when a hub
// starts, so every other command still runs on Node 20.

import { chmodSync, mkdirSync, statfsSync } from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { adapterFor, readLine } from './trace-apps.js';
import { READER_VERSION, packLines, unpackLines } from './trace-format.js';

/** @typedef {import('./trace-format.js').AppendHead} AppendHead */
/** @typedef {import('./trace-format.js').Line} Line */
/** @typedef {import('./trace-format.js').Facts} Facts */
/** @typedef {{ run: (...a: any[]) => { changes: number|bigint, lastInsertRowid: number|bigint }, get: (...a: any[]) => any, all: (...a: any[]) => any[], iterate: (...a: any[]) => Iterable<any> }} Statement */
/** @typedef {{ exec: (sql: string) => void, prepare: (sql: string) => Statement, close: () => void }} Database */
/** `excluded` and `deleted` hold no content, only the id, so the file is not collected again.
 * @typedef {'active'|'excluded'|'deleted'|'expired'} SourceState */
/** @typedef {{ app: string, conversation: string, parent: string|null, position: number, mark: string, state: SourceState, rules: string, withheld: number, beside: string }} Position */

/** Zstandard, which the types for Node 20 do not know. */
const zstd = /** @type {{ zstdCompressSync?: (b: Buffer) => Buffer, zstdDecompressSync?: (b: Buffer) => Buffer }} */ (/** @type {unknown} */ (zlib));

const CHUNK_BYTES = 1024 * 1024;
const INDEXED_CHARS = 20_000;
const MIN_FREE_BYTES = 5 * 1024 ** 3;
const DAY_MS = 86_400_000;

const SCHEMA = `
create table if not exists meta(key text primary key, value text) without rowid;
create table if not exists source(
  id integer primary key, machine text not null, app text not null, conversation text not null,
  parent text, parent_step text, state text not null, position integer not null default 0, mark text not null default '',
  rules text not null, withheld integer not null default 0, beside text not null default '', title text, cwd text, prs text not null default '[]', reader text not null default '{}',
  started integer, ended integer, received integer not null, lines integer not null default 0,
  unique(machine, app, conversation));
create index if not exists source_parent on source(machine, app, parent);
create index if not exists source_ended on source(ended);
create table if not exists chunk(source integer not null, start integer not null, end integer not null, size integer not null, data blob not null,
  primary key(source, start)) without rowid;
create table if not exists step(
  n integer primary key, source integer not null, id text not null, kind text not null, parent text, name text,
  start integer, end integer, model text, effort text, status text, error text,
  input integer, output integer, cache_read integer, cache_write integer, reasoning integer, at integer not null,
  unique(source, id));
create table if not exists text(n integer primary key, step integer not null, part text not null, at integer not null, k integer not null);
create index if not exists text_step on text(step);
create virtual table if not exists words using fts5(text, content='', contentless_delete=1);
create table if not exists unknown(source integer not null, type text not null, count integer not null, primary key(source, type)) without rowid;
create table if not exists thread(machine text not null, conversation text not null, data text not null, primary key(machine, conversation)) without rowid;
create table if not exists machine(name text primary key, seen integer not null, report text not null) without rowid;
`;

/** A chunk that does not start where the last one ended. Carries where that is. */
export class PositionError extends Error {
  /** @param {Position} position */
  constructor(position) { super('The hub is at another position'); this.position = position; }
}
export class FullError extends Error {}

/** @param {string} dir @param {{ now?: () => number, free?: () => number }} [options] */
export async function openTraceStore(dir, { now = Date.now, free } = {}) {
  const { zstdCompressSync: squeeze, zstdDecompressSync: expand } = zstd;
  if (!squeeze || !expand) throw new Error(`The trace hub needs Node 22.15 or later; this is ${process.version}`);
  const module = 'node:sqlite';
  const { DatabaseSync } = await import(module);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const file = path.join(dir, 'traces.sqlite');
  /** @type {Database} */
  const db = new DatabaseSync(file);
  chmodSync(file, 0o600);
  // `normal` may lose the last writes in a power cut, never part of one. The
  // positions go with them, so the collectors send those lines again.
  db.exec('pragma auto_vacuum=incremental; pragma journal_mode=wal; pragma synchronous=normal; pragma secure_delete=on');
  db.exec(SCHEMA);
  const store = new TraceStore(db, dir, { squeeze, expand, now, free: free ?? (() => { const s = statfsSync(dir); return s.bavail * s.bsize; }) });
  for (const name of ['traces.sqlite-wal', 'traces.sqlite-shm']) { try { chmodSync(path.join(dir, name), 0o600); } catch { /* not made yet */ } }
  store.rebuildIfOutdated();
  store.scrub();
  return store;
}

export class TraceStore {
  /** @param {Database} db @param {string} dir
   * @param {{ squeeze: (b: Buffer) => Buffer, expand: (b: Buffer) => Buffer, now: () => number, free: () => number }} tools */
  constructor(db, dir, tools) {
    this.db = db;
    this.dir = dir;
    this.tools = tools;
    /** @type {Map<string, Statement>} */
    this.statements = new Map();
  }

  /** @param {string} sql */
  sql(sql) {
    let s = this.statements.get(sql);
    if (!s) this.statements.set(sql, s = this.db.prepare(sql));
    return s;
  }

  /** @template T @param {() => T} work @returns {T} */
  transaction(work) {
    this.db.exec('begin immediate');
    try {
      const out = work();
      this.db.exec('commit');
      return out;
    } catch (err) {
      this.db.exec('rollback');
      throw err;
    }
  }

  close() { this.statements.clear(); this.db.close(); }

  /** @param {string} machine @returns {Position[]} */
  positions(machine) {
    return this.sql('select app, conversation, parent, position, mark, state, rules, withheld, beside from source where machine = ?').all(machine);
  }

  /** @param {string} machine @param {string} app @param {string} conversation */
  find(machine, app, conversation) {
    return this.sql('select * from source where machine = ? and app = ? and conversation = ?').get(machine, app, conversation);
  }

  /**
   * Add lines to a conversation. Throws PositionError when they do not follow
   * on from what is stored, FullError when the disk is nearly full.
   * @param {string} machine @param {AppendHead} head @param {Line[]} lines @returns {Position}
   */
  append(machine, head, lines) {
    if (this.tools.free() < MIN_FREE_BYTES) throw new FullError('Less than 5 GB is free on the hub, so it takes no more traces');
    const adapter = adapterFor(head.app);
    if (!adapter) throw new TypeError(`No adapter for ${head.app}`);
    return this.transaction(() => {
      let source = this.find(machine, head.app, head.conversation);
      if (!source) {
        this.sql('insert into source(machine, app, conversation, state, rules, received) values(?, ?, ?, ?, ?, ?)')
          .run(machine, head.app, head.conversation, 'active', head.rules, this.tools.now());
        source = this.find(machine, head.app, head.conversation);
      }
      if (source.state === 'active') {
        // A helper can appear after the chat it belongs to was deleted or excluded.
        const { above } = this.lineage(machine, head.app, head.conversation, head.facts?.parent ?? source.parent);
        const ended = above.find(s => s.state === 'deleted' || (s.state === 'excluded' && s.rules === head.rules));
        if (ended) {
          this.clear(source.id);
          this.sql('update source set state = ?, rules = ?, parent = coalesce(?, parent) where id = ?').run(ended.state, head.rules, head.facts?.parent ?? null, source.id);
          source = this.find(machine, head.app, head.conversation);
        }
      }
      if (source.state !== 'active') return positionOf(source);
      if (head.reset) { this.clear(source.id); source = { ...source, position: 0, mark: '', reader: '{}' }; }
      if (head.start !== source.position || (head.start > 0 && head.before !== source.mark)) throw new PositionError(positionOf(source));
      if (head.end > head.start) this.addChunk(source.id, head.start, head.end, lines);
      const reader = JSON.parse(source.reader);
      this.readInto(source.id, adapter, lines, reader);
      this.addFacts(source.id, head.facts ?? {});
      this.sql('update source set position = ?, mark = ?, rules = ?, reader = ?, received = ?, lines = lines + ?, withheld = withheld + ?, beside = ? where id = ?')
        .run(head.end, head.after, head.rules, JSON.stringify(reader), this.tools.now(), lines.length, head.withheld, head.beside, source.id);
      return positionOf(this.find(machine, head.app, head.conversation));
    });
  }

  /** Small chunks, as a live conversation sends them, are joined: they pack badly alone.
   * @param {number} source @param {number} start @param {number} end @param {Line[]} lines */
  addChunk(source, start, end, lines) {
    const packed = Buffer.from(packLines(lines));
    const last = this.sql('select start, size, data from chunk where source = ? order by start desc limit 1').get(source);
    if (last && last.size + packed.length <= CHUNK_BYTES) {
      const joined = Buffer.concat([this.tools.expand(last.data), packed]);
      this.sql('update chunk set end = ?, size = ?, data = ? where source = ? and start = ?').run(end, joined.length, this.tools.squeeze(joined), source, last.start);
    } else {
      this.sql('insert into chunk(source, start, end, size, data) values(?, ?, ?, ?, ?)').run(source, start, end, packed.length, this.tools.squeeze(packed));
    }
  }

  /** @param {number} source @param {import('./trace-format.js').Adapter} adapter @param {Line[]} lines @param {import('./trace-format.js').ReadState} reader */
  readInto(source, adapter, lines, reader) {
    for (const line of lines) {
      const read = readLine(adapter, line, reader);
      if (read.unknown) {
        this.sql('insert into unknown(source, type, count) values(?, ?, 1) on conflict do update set count = count + 1').run(source, read.unknown.slice(0, 80));
      }
      if (read.facts) this.addFacts(source, read.facts);
      let k = 0;
      for (const s of read.steps ?? []) {
        const u = s.usage;
        // The usage of one answer is repeated, growing, over its lines: the largest is the final one.
        const { n } = this.sql(`insert into step(source, id, kind, parent, name, start, end, model, effort, status, error, input, output, cache_read, cache_write, reasoning, at)
          values(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          on conflict(source, id) do update set parent = coalesce(parent, excluded.parent), name = coalesce(name, excluded.name),
            start = min(coalesce(start, excluded.start), coalesce(excluded.start, start)), end = max(coalesce(end, excluded.end), coalesce(excluded.end, end)),
            model = coalesce(model, excluded.model), effort = coalesce(effort, excluded.effort), status = coalesce(excluded.status, status), error = coalesce(excluded.error, error),
            input = max(coalesce(input, 0), coalesce(excluded.input, 0)), output = max(coalesce(output, 0), coalesce(excluded.output, 0)),
            cache_read = max(coalesce(cache_read, 0), coalesce(excluded.cache_read, 0)), cache_write = max(coalesce(cache_write, 0), coalesce(excluded.cache_write, 0)),
            reasoning = max(coalesce(reasoning, 0), coalesce(excluded.reasoning, 0))
          returning n`)
          .get(source, s.id, s.kind, s.parent ?? null, s.name ?? null, s.start ?? null, s.end ?? null, s.model ?? null, s.effort ?? null, s.status ?? null, s.error ?? null,
            u?.input ?? null, u?.output ?? null, u?.cacheRead ?? null, u?.cacheWrite ?? null, u?.reasoning ?? null, line.at);
        for (const t of s.texts ?? []) {
          const row = this.sql('insert into text(step, part, at, k) values(?, ?, ?, ?)').run(n, t.part, line.at, k++);
          this.sql('insert into words(rowid, text) values(?, ?)').run(row.lastInsertRowid, t.text.slice(0, INDEXED_CHARS));
        }
        const time = s.end ?? s.start;
        if (time) this.sql('update source set started = min(coalesce(started, ?1), ?1), ended = max(coalesce(ended, ?2), ?2) where id = ?3').run(s.start ?? time, time, source);
      }
    }
  }

  /** @param {number} source @param {Facts} facts */
  addFacts(source, facts) {
    if (facts.title || facts.cwd || facts.parent || facts.parentStep) {
      this.sql('update source set title = coalesce(?, title), cwd = coalesce(cwd, ?), parent = coalesce(?, parent), parent_step = coalesce(?, parent_step) where id = ?')
        .run(facts.title ?? null, facts.cwd ?? null, facts.parent ?? null, facts.parentStep ?? null, source);
    }
    if (facts.prs?.length) {
      const row = this.sql('select prs from source where id = ?').get(source);
      this.sql('update source set prs = ? where id = ?').run(JSON.stringify([...new Set([...JSON.parse(row.prs), ...facts.prs])]), source);
    }
  }

  /** Remove everything held for a conversation except its row. @param {number} source */
  clear(source) {
    this.sql(`insert or ignore into meta(key, value) values('cleared', '')`).run();
    this.sql('delete from words where rowid in (select text.n from text join step on step.n = text.step where step.source = ?)').run(source);
    this.sql('delete from text where step in (select n from step where source = ?)').run(source);
    for (const table of ['step', 'chunk', 'unknown']) this.sql(`delete from ${table} where source = ?`).run(source);
    this.sql(`update source set position = 0, mark = '', reader = '{}', title = null, cwd = null, prs = '[]', started = null, ended = null, lines = 0, withheld = 0, beside = '' where id = ?`).run(source);
  }

  /** The conversations above one, and the id of the first of them, which need not be here itself.
   * @param {string} machine @param {string} app @param {string} conversation @param {string|null} parent */
  lineage(machine, app, conversation, parent) {
    /** @type {any[]} */
    const above = [];
    const seen = new Set([conversation]);
    let top = conversation;
    for (let up = parent; up && !seen.has(up);) {
      seen.add(top = up);
      const row = this.find(machine, app, up);
      if (row) above.push(row);
      up = row?.parent ?? null;
    }
    return { above, top };
  }

  /**
   * Drop what is held of a conversation with everything above and below it.
   * The top one gets a row even if it was never here, so that a helper that
   * turns up later is recognized.
   * @param {any} source @param {'excluded'|'deleted'} state @param {string} rules @returns {number} how many had something stored
   */
  retire(source, state, rules) {
    const { machine, app } = source;
    const { top } = this.lineage(machine, app, source.conversation, source.parent);
    this.sql('insert into source(machine, app, conversation, state, rules, received) values(?, ?, ?, ?, ?, ?) on conflict do nothing').run(machine, app, top, state, rules, this.tools.now());
    const family = [this.find(machine, app, top)];
    for (const s of family) {
      for (const child of this.sql('select * from source where machine = ? and app = ? and parent = ?').all(machine, app, s.conversation)) {
        if (!family.some(f => f.id === child.id)) family.push(child);
      }
    }
    for (const s of family) {
      if (state === 'excluded' && (s.state === 'deleted' || s.state === 'expired')) continue;
      if (s.position > 0) this.clear(s.id);
      this.forgetThread(machine, s.conversation);
      this.sql('update source set state = ?, rules = ? where id = ?').run(state, rules, s.id);
    }
    return family.filter(s => s.position > 0).length;
  }

  /**
   * Stop holding a set of conversations and their families, or start again. Only ids are kept.
   * @param {string} machine @param {{ app: string, conversation: string, parent?: string }[]} list @param {'excluded'|'active'} state @param {string} rules
   */
  mark(machine, list, state, rules) {
    this.transaction(() => {
      for (const item of list) {
        if (!adapterFor(item.app)) continue;
        this.sql(`insert into source(machine, app, conversation, parent, state, rules, received) values(?, ?, ?, ?, ?, ?, ?)
          on conflict do update set parent = coalesce(parent, excluded.parent)`).run(machine, item.app, item.conversation, item.parent ?? null, state, rules, this.tools.now());
        const source = this.find(machine, item.app, item.conversation);
        if (state === 'excluded') this.retire(source, state, rules);
        else if (source.state === 'active' || source.state === 'excluded') this.sql('update source set state = ?, rules = ? where id = ?').run(state, rules, source.id);
      }
    });
  }

  /** @param {string} machine @param {string} conversation */
  forgetThread(machine, conversation) {
    this.sql('delete from thread where machine = ? and conversation = ?').run(machine, conversation);
  }

  /** Delete a conversation with its family. It is not collected again. @param {number} id @returns {number} */
  remove(id) {
    const source = this.sql('select * from source where id = ?').get(id);
    if (!source) return 0;
    let removed = 0;
    this.transaction(() => { removed = this.retire(source, 'deleted', source.rules); });
    this.scrub();
    return removed;
  }

  /**
   * Take what was cleared off the disk. Clearing hides it at once, but its
   * words stay in the index until that is rewritten, and its pages in the
   * write-ahead log. That takes seconds on a large store, so it is done once
   * for many conversations, and still done if the hub was stopped in between.
   */
  scrub() {
    if (!this.sql(`select 1 from meta where key = 'cleared'`).get()) return;
    this.db.exec("insert into words(words) values('optimize')");
    this.db.exec('pragma incremental_vacuum');
    this.sql(`delete from meta where key = 'cleared'`).run();
    this.db.exec('pragma wal_checkpoint(truncate)');
  }

  /** Remove conversations nothing was added to for this many days. @param {number} days */
  expire(days) {
    const old = this.sql(`select id from source where state = 'active' and coalesce(ended, received) < ?`).all(this.tools.now() - days * DAY_MS);
    this.transaction(() => {
      for (const { id } of old) {
        const s = this.sql('select machine, conversation from source where id = ?').get(id);
        this.clear(id);
        this.forgetThread(s.machine, s.conversation);
        this.sql(`update source set state = 'expired' where id = ?`).run(id);
      }
    });
    this.scrub();
    return old.length;
  }

  /** What T3 Code knows about conversations that are held here. @param {string} machine @param {any[]} threads */
  putThreads(machine, threads) {
    this.transaction(() => {
      for (const { conversation, ...data } of threads) {
        const held = this.sql(`select 1 from source where machine = ? and conversation = ? and state = 'active'`).get(machine, conversation);
        if (held) this.sql('insert into thread(machine, conversation, data) values(?, ?, ?) on conflict do update set data = excluded.data').run(machine, conversation, JSON.stringify(data));
      }
    });
  }

  /** @param {string} machine @param {unknown} report */
  putReport(machine, report) {
    this.sql('insert into machine(name, seen, report) values(?, ?, ?) on conflict do update set seen = excluded.seen, report = excluded.report').run(machine, this.tools.now(), JSON.stringify(report));
  }

  status() {
    const size = this.sql('select page_count * page_size as bytes from pragma_page_count(), pragma_page_size()').get().bytes;
    return {
      bytes: size, freeBytes: this.tools.free(), readerVersion: READER_VERSION,
      machines: this.sql('select name, seen, report from machine order by name').all().map(m => ({ name: m.name, seen: m.seen, report: JSON.parse(m.report) })),
      apps: this.sql(`select machine, app, state, count(*) as conversations, sum(lines) as lines, sum(position) as bytes, min(started) as first, max(ended) as last from source group by machine, app, state order by machine, app, state`).all(),
      steps: this.sql('select kind, count(*) as count from step group by kind order by kind').all(),
      unknown: this.sql('select s.app, u.type, sum(u.count) as count from unknown u join source s on s.id = u.source group by s.app, u.type order by count desc limit 50').all(),
    };
  }

  /** @param {string} query @param {{ limit?: number }} [options] */
  search(query, { limit = 20 } = {}) {
    // Each word is quoted, so nothing in it is read as FTS5 syntax.
    const words = query.split(/\s+/).filter(Boolean).map(w => `"${w.replaceAll('"', '""')}"`).join(' ');
    if (!words) return [];
    const rows = this.sql(`select t.at, t.k, t.part, s.id as step, s.kind, s.name, s.start, c.id, c.machine, c.app from words
      join text t on t.n = words.rowid join step s on s.n = t.step
      join source c on c.id = s.source
      where words match ? order by s.start desc limit ?`).all(words, Math.min(limit, 200));
    const first = query.split(/\s+/).filter(Boolean)[0].toLowerCase();
    return rows.map(r => {
      const text = this.textAt(r.id, r.at)[r.k]?.text ?? '';
      const at = Math.max(0, text.toLowerCase().indexOf(first) - 60);
      return { id: r.id, machine: r.machine, app: r.app, title: this.titleOf(r.id), kind: r.kind, name: r.name, part: r.part, start: r.start, snippet: text.slice(at, at + 200).replace(/\s+/g, ' ') };
    });
  }

  /** @param {number} id */
  titleOf(id) {
    const s = this.sql('select machine, conversation, title from source where id = ?').get(id);
    const thread = this.sql('select data from thread where machine = ? and conversation = ?').get(s.machine, s.conversation);
    return (thread && JSON.parse(thread.data).title) || s.title || null;
  }

  /** The texts a stored line holds, in the order they were indexed. @param {number} source @param {number} at @returns {import('./trace-format.js').StepText[]} */
  textAt(source, at) {
    return this.textsOfLines(source, new Set([at])).get(at) ?? [];
  }

  /** @param {number} source @param {Set<number>} wanted */
  textsOfLines(source, wanted) {
    const row = this.sql('select app, reader from source where id = ?').get(source);
    const adapter = adapterFor(row.app);
    /** @type {Map<number, import('./trace-format.js').StepText[]>} */
    const out = new Map();
    if (!adapter || !wanted.size) return out;
    const low = Math.min(...wanted);
    const high = Math.max(...wanted);
    for (const c of this.sql('select data from chunk where source = ? and end > ? and start <= ? order by start').iterate(source, low, high)) {
      for (const line of unpackLines(this.tools.expand(c.data).toString('utf8'))) {
        if (wanted.has(line.at)) out.set(line.at, (readLine(adapter, line, JSON.parse(row.reader)).steps ?? []).flatMap(s => s.texts ?? []));
      }
    }
    return out;
  }

  /** @param {{ limit?: number, before?: number }} [options] */
  conversations({ limit = 50, before = Number.MAX_SAFE_INTEGER } = {}) {
    return this.sql(`select s.id, s.machine, s.app, s.conversation, s.cwd, s.started, s.ended, s.lines, s.prs, t.data as thread,
        (select sum(input + output + cache_read + cache_write) from step where source = s.id) as tokens
      from source s left join thread t on t.machine = s.machine and t.conversation = s.conversation
      where s.state = 'active' and coalesce(s.ended, 0) < ?
        and not exists (select 1 from source p where p.machine = s.machine and p.app = s.app and p.conversation = s.parent and p.state = 'active') order by s.ended desc limit ?`).all(before, Math.min(limit, 1000))
      .map(s => ({ ...s, title: this.titleOf(s.id), prs: JSON.parse(s.prs), thread: s.thread ? JSON.parse(s.thread) : null }));
  }

  /** One conversation with its steps nested, and its helpers under the step that started them. @param {number} id @param {{ text?: boolean }} [options] @returns {any} */
  conversation(id, { text = true } = {}) {
    const s = this.sql(`select * from source where id = ? and state = 'active'`).get(id);
    if (!s) return null;
    const steps = this.sql('select * from step where source = ? order by coalesce(start, end), at').all(id);
    const texts = this.sql('select t.* from text t join step s on s.n = t.step where s.source = ? order by t.n').all(id);
    const found = text ? this.textsOfLines(id, new Set(texts.map(t => t.at))) : new Map();
    /** @type {Map<string, any>} */
    const byId = new Map(steps.map(step => [step.id, { ...step, texts: [], steps: [] }]));
    const byRow = new Map([...byId.values()].map(step => [step.n, step]));
    for (const t of texts) byRow.get(t.step)?.texts.push({ part: t.part, text: found.get(t.at)?.[t.k]?.text ?? '' });
    const helpers = this.sql(`select id, parent_step from source where machine = ? and app = ? and parent = ? and state = 'active' order by started`)
      .all(s.machine, s.app, s.conversation).map(h => ({ parentStep: h.parent_step, ...this.conversation(h.id, { text }) }));
    /** @type {any[]} */
    const top = [];
    for (const step of byId.values()) {
      const parent = step.parent && step.parent !== step.id ? byId.get(step.parent) : null;
      (parent ? parent.steps : top).push(step);
    }
    /** @type {any[]} */
    const loose = [];
    for (const h of helpers) {
      const at = byId.get(h.parentStep) ?? byId.get(`h:${h.conversation}`);
      if (at) (at.helpers ??= []).push(h); else loose.push(h);
    }
    const thread = this.sql('select data from thread where machine = ? and conversation = ?').get(s.machine, s.conversation);
    return { id: s.id, machine: s.machine, app: s.app, provider: adapterFor(s.app)?.provider, conversation: s.conversation, title: this.titleOf(id), cwd: s.cwd,
      started: s.started, ended: s.ended, prs: JSON.parse(s.prs), thread: thread ? JSON.parse(thread.data) : null, steps: top, helpers: loose };
  }

  /** Read every stored line again, after an update that reads them better. */
  rebuildIfOutdated() {
    const row = this.sql(`select value from meta where key = 'reader'`).get();
    if (row?.value === String(READER_VERSION)) return 0;
    const all = this.sql(`select id, app from source where state = 'active'`).all();
    for (const s of all) {
      const adapter = adapterFor(s.app);
      if (!adapter) continue;
      this.transaction(() => {
        this.sql('delete from words where rowid in (select text.n from text join step on step.n = text.step where step.source = ?)').run(s.id);
        this.sql('delete from text where step in (select n from step where source = ?)').run(s.id);
        this.sql('delete from step where source = ?').run(s.id);
        this.sql('delete from unknown where source = ?').run(s.id);
        /** @type {import('./trace-format.js').ReadState} */
        const reader = {};
        for (const c of this.sql('select data from chunk where source = ? order by start').all(s.id)) this.readInto(s.id, adapter, unpackLines(this.tools.expand(c.data).toString('utf8')), reader);
        this.sql('update source set reader = ? where id = ?').run(JSON.stringify(reader), s.id);
      });
    }
    this.sql(`insert into meta(key, value) values('reader', ?) on conflict do update set value = excluded.value`).run(String(READER_VERSION));
    return all.length;
  }
}

/** @param {any} s @returns {Position} */
function positionOf(s) {
  return { app: s.app, conversation: s.conversation, parent: s.parent, position: s.position, mark: s.mark, state: s.state, rules: s.rules, withheld: s.withheld, beside: s.beside };
}
