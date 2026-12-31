// How many T3 Code threads this computer has, and how many are working now,
// for the Machines page. T3 Code has no way to ask it that without signing in
// to it, so the count comes from its database, read-only.
//
// That database's layout is T3 Code's own business and may change with any
// release. When it is not the one known here the answer is `schema`, which
// the page shows as not available: a wrong count would be worse than none.

import { access, constants, stat } from 'node:fs/promises';
import path from 'node:path';
import { Worker } from 'node:worker_threads';

/** @typedef {{ running: number, total: number }} ThreadCount */
/** @typedef {import('./machine-readings.js').MachineReason} MachineReason */

const TIMEOUT_MS = 20_000;

/** @param {string} t3Home  T3 Code's own folder, ~/.t3 unless it was moved */
export function threadsDatabase(t3Home) {
  return path.join(t3Home, 'userdata', 'statev2.sqlite');
}

/**
 * @param {string} t3Home
 * @returns {Promise<ThreadCount|MachineReason>}
 */
export async function countThreads(t3Home) {
  const file = threadsDatabase(t3Home);
  try {
    await access(file, constants.R_OK);
  } catch (err) {
    return /** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT' ? 'none' : 'denied';
  }
  // SQLite keeps this file while anything has the database open. Without it T3
  // Code is not running, and opening the database would create it: owned by
  // root when the proxy is, and T3 Code could then not open its own database.
  try { await stat(file + '-shm'); } catch { return 'stopped'; }
  return new Promise(resolve => {
    const worker = new Worker(new URL('./machine-threads-worker.js', import.meta.url), {
      workerData: file,
      // node:sqlite still announces itself as experimental, on every read.
      execArgv: ['--disable-warning=ExperimentalWarning'],
    });
    const timer = setTimeout(() => done('failed'), TIMEOUT_MS);
    /** @param {ThreadCount|MachineReason} answer */
    const done = answer => { clearTimeout(timer); resolve(answer); void worker.terminate(); };
    timer.unref();
    worker.unref();
    worker.once('message', done);
    worker.once('error', () => done('failed'));
    worker.once('exit', () => done('failed'));
  });
}
