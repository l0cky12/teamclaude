#!/usr/bin/env node
// The lint-suppressions ratchet.
//
// eslint-suppressions.json holds, per file and rule, how many existing
// violations ESLint lets through: today that is the sleeps in test/ that
// predate the local/no-test-sleep rule. ESLint enforces the file on every run.
// A new violation fails, and so does a stale count, which ESLint asks to have
// lowered with `--prune-suppressions`. What ESLint cannot see is the stored
// number going UP: `eslint --suppress-rule` or a hand edit makes a new sleep
// pass. This script closes that gap. It compares the file with its copy on a
// base commit and fails when any count is higher there, when a file or rule
// the base did not list appears, or when an entry names a deleted file.
//
//   npm run lint                  base = merge-base with origin/master
//   npm run lint -- --base <ref>  base = that commit
//
// CI passes the pre-merge commit, as it does for scripts/typecheck-strict.mjs.
// Per file rather than one total, so a sleep cannot move from one file to
// another. A rename is followed (`git diff -M`), so a file keeps its count
// under its new name.

import { spawnSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';

const FILE = 'eslint-suppressions.json';
const args = process.argv.slice(2);
const baseArg = args.includes('--base') ? args[args.indexOf('--base') + 1] : null;

/**
 * @param {...string} argv
 * @returns {{ ok: boolean, out: string, err: string }}
 */
function git(...argv) {
  const r = spawnSync('git', argv, { encoding: 'utf8' });
  return { ok: r.status === 0, out: r.stdout.trim(), err: r.stderr.trim() };
}

/**
 * Flatten the suppressions file to `file<TAB>rule` -> count.
 * @param {string} text
 * @returns {Map<string, number>}
 */
function counts(text) {
  /** @type {Record<string, Record<string, { count: number }>>} */
  const data = JSON.parse(text);
  const out = new Map();
  for (const [file, rules] of Object.entries(data)) {
    for (const [rule, { count }] of Object.entries(rules)) out.set(`${file}\t${rule}`, count);
  }
  return out;
}

let base = baseArg;
if (!base) {
  const mb = git('merge-base', 'HEAD', 'origin/master');
  if (!mb.ok) {
    console.error(`lint-suppressions: no origin/master to compare with (${mb.err}). Pass --base <ref>.`);
    process.exit(1);
  }
  base = mb.out;
}
const sha = git('rev-parse', '--verify', `${base}^{commit}`);
if (!sha.ok) {
  console.error(`lint-suppressions: base ${base} is not a commit: ${sha.err}`);
  process.exit(1);
}

const before = git('show', `${sha.out}:${FILE}`);
if (!before.ok) {
  console.log(`lint-suppressions: base ${sha.out.slice(0, 8)} has no ${FILE}; nothing to compare.`);
  process.exit(0);
}
const now = existsSync(FILE) ? counts(readFileSync(FILE, 'utf8')) : new Map();

/** @type {Record<string, string>} */
const renamed = {};
for (const line of git('diff', '--name-status', '-M', sha.out, 'HEAD').out.split('\n')) {
  const m = /^R\d*\t(\S+)\t(\S+)$/.exec(line);
  if (m) renamed[m[1]] = m[2];
}
/** @type {Map<string, number>} */
const was = new Map();
for (const [key, n] of counts(before.out)) {
  const [file, rule] = key.split('\t');
  const k = `${renamed[file] || file}\t${rule}`;
  was.set(k, (was.get(k) || 0) + n);
}

const sum = (/** @type {Map<string, number>} */ m) => [...m.values()].reduce((a, b) => a + b, 0);
const worse = [];
const gone = new Set();
for (const [key, n] of now) {
  const b = was.get(key) || 0;
  if (n > b) worse.push({ key, b, n });
  const file = key.split('\t')[0];
  if (!existsSync(file)) gone.add(file);
}

console.log(`lint-suppressions: ${sum(now)} suppressed (base ${sha.out.slice(0, 8)}: ${sum(was)})`);
// ESLint only checks the suppressions of files it lints, so an entry for a
// deleted file is never reported as unused. Left in place, it would let a new
// file at that path start with the old allowance.
if (gone.size) {
  console.error(`lint-suppressions: ${FILE} lists files that no longer exist:`);
  for (const file of gone) console.error(`  ${file}`);
  console.error('');
  console.error('Run `npx eslint . --prune-suppressions` to drop them, and commit the result.');
}
if (worse.length === 0) process.exit(gone.size ? 1 : 0);
console.error(`lint-suppressions: the stored counts in ${FILE} went UP:`);
for (const { key, b, n } of worse) {
  const [file, rule] = key.split('\t');
  console.error(`  ${file} ${rule}: ${b} -> ${n}`);
}
console.error('');
console.error(`Put ${FILE} back as it was and fix the new violations instead.`);
console.error('The counts may only go down. For a sleep in a test, wait for the real');
console.error('event: see test/README.md, "Wait for an event, not the clock".');
process.exit(1);
