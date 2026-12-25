// scripts/lint-suppressions-ratchet.mjs against a throwaway git repository:
// the stored counts in eslint-suppressions.json may go down, never up, a
// renamed file keeps its count, and an entry for a deleted file fails.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const SCRIPT = resolve('scripts/lint-suppressions-ratchet.mjs');
const RULE = 'local/no-test-sleep';
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

/** @param {string} dir @param {...string} args */
function git(dir, ...args) {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, encoding: 'utf8', env });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

/** @param {string} dir @param {Record<string, number>} counts file -> count */
function writeCounts(dir, counts) {
  /** @type {Record<string, Record<string, { count: number }>>} */
  const data = {};
  for (const [file, count] of Object.entries(counts)) data[file] = { [RULE]: { count } };
  writeFileSync(join(dir, 'eslint-suppressions.json'), JSON.stringify(data, null, 2));
}

/** @param {string} dir @param {string} base */
function ratchet(dir, base) {
  return spawnSync(process.execPath, [SCRIPT, '--base', base], { cwd: dir, encoding: 'utf8', env });
}

/**
 * A repository whose first commit stores `a.test.js: 2, b.test.js: 1`.
 * @param {(dir: string, base: string) => void} fn
 */
function withRepo(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'tc-ratchet-'));
  try {
    git(dir, 'init', '-q');
    writeFileSync(join(dir, 'a.test.js'), '// a\n');
    writeFileSync(join(dir, 'b.test.js'), '// b\n');
    writeCounts(dir, { 'a.test.js': 2, 'b.test.js': 1 });
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'base');
    fn(dir, git(dir, 'rev-parse', 'HEAD'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('unchanged counts pass', () => withRepo((dir, base) => {
  const r = ratchet(dir, base);
  assert.equal(r.status, 0, r.stderr);
}));

test('a lower count passes', () => withRepo((dir, base) => {
  writeCounts(dir, { 'a.test.js': 1, 'b.test.js': 1 });
  const r = ratchet(dir, base);
  assert.equal(r.status, 0, r.stderr);
}));

test('a higher count fails and names the file', () => withRepo((dir, base) => {
  writeCounts(dir, { 'a.test.js': 3, 'b.test.js': 1 });
  const r = ratchet(dir, base);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /a\.test\.js local\/no-test-sleep: 2 -> 3/);
}));

test('a file the base did not list fails', () => withRepo((dir, base) => {
  writeFileSync(join(dir, 'c.test.js'), '// c\n');
  writeCounts(dir, { 'a.test.js': 2, 'b.test.js': 1, 'c.test.js': 1 });
  const r = ratchet(dir, base);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /c\.test\.js local\/no-test-sleep: 0 -> 1/);
}));

test('moving an allowance from one file to another fails', () => withRepo((dir, base) => {
  writeCounts(dir, { 'a.test.js': 1, 'b.test.js': 2 });
  const r = ratchet(dir, base);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /b\.test\.js local\/no-test-sleep: 1 -> 2/);
}));

test('an entry for a deleted file fails and says to prune', () => withRepo((dir, base) => {
  unlinkSync(join(dir, 'b.test.js'));
  const r = ratchet(dir, base);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no longer exist:\n {2}b\.test\.js/);
  assert.match(r.stderr, /--prune-suppressions/);
}));

test('a renamed file keeps its count', () => withRepo((dir, base) => {
  git(dir, 'mv', 'a.test.js', 'renamed.test.js');
  writeCounts(dir, { 'renamed.test.js': 2, 'b.test.js': 1 });
  git(dir, 'commit', '-qam', 'rename');
  const r = ratchet(dir, base);
  assert.equal(r.status, 0, r.stderr);
}));

test('a base without the file passes', () => withRepo((dir) => {
  const empty = git(dir, 'commit-tree', '-m', 'empty', git(dir, 'mktree'));
  const r = ratchet(dir, empty);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /has no eslint-suppressions\.json/);
}));
