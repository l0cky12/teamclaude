// Counts T3 Code's threads for machine-threads.js, in a worker thread because
// node:sqlite is synchronous: the first read of a database of a few gigabytes
// takes about a second, and the proxy must not stop serving for it.
//
// It opens the database read-only and sends back two numbers. No title,
// message or path is selected, so none can leave.

import { parentPort, workerData } from 'node:worker_threads';

// A thread that was deleted or archived is not counted. One with a run in
// progress is running, subagents' threads included.
const COUNT = `select count(*) as total, coalesce(sum(exists(
  select 1 from orchestration_v2_projection_runs r where r.thread_id = t.thread_id and r.status = 'running'
)), 0) as running
from orchestration_v2_projection_threads t where t.deleted_at is null and t.archived_at is null`;

/** @returns {Promise<import('./machine-threads.js').ThreadCount|import('./machine-readings.js').MachineReason>} */
async function count() {
  /** @type {any} */
  let sqlite;
  // A name in a variable: the types this is checked against are Node 20's, which has no such module.
  const name = 'node:sqlite';
  try { sqlite = await import(name); } catch { return 'unsupported'; }
  let db;
  try {
    db = new sqlite.DatabaseSync(workerData, { readOnly: true });
    const row = db.prepare(COUNT).get();
    return { running: Number(row.running), total: Number(row.total) };
  } catch (err) {
    return /no such (table|column)/.test(/** @type {Error} */ (err).message) ? 'schema' : 'failed';
  } finally {
    db?.close();
  }
}

parentPort?.postMessage(await count());
