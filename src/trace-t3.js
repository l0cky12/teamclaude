// What T3 Code knows about conversations that no session file says: the
// thread's title, its pull requests and whether they were merged, runs that
// failed, lines changed, and which threads another agent started. Read from
// its database, read-only.
//
// That layout is T3 Code's own and may change with any release. A query that
// no longer fits is reported as `schema`, and collection goes on without it.

import { existsSync } from 'node:fs';
import { threadsDatabase } from './machine-threads.js';

/** @typedef {{ conversation: string, title: string|null, deleted: boolean, prs: [string, string][], runs: number, failedRuns: number, added: number, removed: number, byAgent: boolean }} ThreadFacts */

const DELETED_TITLE = 'Deleted thread';

/** @param {string} t3Home @returns {Promise<{ state: 'ok'|'none'|'stopped'|'old-node'|'schema', threads: ThreadFacts[] }>} */
export async function readThreadFacts(t3Home) {
  const file = threadsDatabase(t3Home);
  if (!existsSync(file)) return { state: 'none', threads: [] };
  // Without this file nothing has the database open, and opening it would
  // create it, which is T3 Code's to do (see machine-threads.js).
  if (!existsSync(`${file}-shm`)) return { state: 'stopped', threads: [] };
  let sqlite;
  const module = 'node:sqlite';
  try { sqlite = await import(module); } catch { return { state: 'old-node', threads: [] }; }
  let db;
  try {
    db = new sqlite.DatabaseSync(file, { readOnly: true });
    db.exec('pragma busy_timeout = 2000');
    return { state: 'ok', threads: query(db) };
  } catch { return { state: 'schema', threads: [] }; } finally { db?.close(); }
}

/** @param {any} db @returns {ThreadFacts[]} */
function query(db) {
  /** @type {Map<string, ThreadFacts>} */
  const threads = new Map();
  for (const t of db.prepare(`select thread_id, title, case when payload_json like '%"pullRequests":[{%' then payload_json end as payload from orchestration_v2_projection_threads`).iterate()) {
    const list = t.payload ? JSON.parse(t.payload).pullRequests ?? [] : [];
    threads.set(t.thread_id, { conversation: '', title: t.title === DELETED_TITLE ? null : t.title, deleted: t.title === DELETED_TITLE,
      prs: list.map((/** @type {any} */ p) => [`${p.repository}#${p.number}`, p.snapshot?.state ?? 'unknown']), runs: 0, failedRuns: 0, added: 0, removed: 0, byAgent: false });
  }
  for (const r of db.prepare(`select thread_id, count(*) as runs, sum(status = 'failed') as failed from orchestration_v2_projection_runs group by thread_id`).iterate()) {
    const t = threads.get(r.thread_id);
    if (t) { t.runs = r.runs; t.failedRuns = r.failed; }
  }
  for (const c of db.prepare(`select c.thread_id, sum(json_extract(f.value, '$.additions')) as added, sum(json_extract(f.value, '$.deletions')) as removed
      from orchestration_v2_projection_checkpoints c, json_each(c.payload_json, '$.files') f group by c.thread_id`).iterate()) {
    const t = threads.get(c.thread_id);
    if (t) { t.added = c.added ?? 0; t.removed = c.removed ?? 0; }
  }
  for (const s of db.prepare('select distinct child_thread_id as id from orchestration_v2_projection_subagents where child_thread_id is not null').iterate()) {
    const t = threads.get(s.id);
    if (t) t.byAgent = true;
  }
  /** @type {ThreadFacts[]} */
  const out = [];
  for (const p of db.prepare(`select thread_id, json_extract(payload_json, '$.nativeThreadRef.nativeId') as native from orchestration_v2_projection_provider_threads`).iterate()) {
    const t = threads.get(p.thread_id);
    if (t && p.native) out.push({ ...t, conversation: p.native });
  }
  return out;
}
