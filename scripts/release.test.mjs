// The dist-tag rule and the version guard's acceptance of a release candidate
// (`node --test scripts/release.test.mjs`, run by ci.yml and release.yml).
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { distTagOf } from './release.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'release.mjs');
const FILES = [
  '',
  'packages/chassis-contract/',
  'packages/chassis-db/',
  'packages/chassis-sdk/',
  'packages/chassis-server/',
  'packages/chassis-cli/'
];

/** A throwaway repository whose six package files carry `version`, one commit, no origin. */
function repoAt(version) {
  const dir = mkdtempSync(join(tmpdir(), 'chassis-release-test-'));
  for (const f of FILES) {
    mkdirSync(join(dir, f), { recursive: true });
    writeFileSync(
      join(dir, f, 'package.json'),
      JSON.stringify({ name: `x${f.length}`, version }, null, 2) + '\n'
    );
  }
  const git = (...args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'base');
  git('add', '-A');
  git('-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '-m', 'files');
  return dir;
}
const run = (dir, ...args) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd: dir, encoding: 'utf8' });

test('a release candidate publishes under next, never latest', () => {
  assert.equal(distTagOf('2.2.0-rc.0'), 'next');
  assert.equal(distTagOf('2.2.0-rc.12'), 'next');
  // any pre-release, even one the guard would refuse, is kept off latest
  assert.equal(distTagOf('3.0.0-beta.1'), 'next');
});

test('a plain release publishes under npm’s default (latest)', () => {
  assert.equal(distTagOf('2.2.0'), null);
  assert.equal(distTagOf('10.0.12'), null);
});

test('the dist-tag command prints what distTagOf decides for the package files', () => {
  const rc = run(repoAt('2.2.0-rc.0'), 'dist-tag');
  assert.equal(rc.status, 0, rc.stderr);
  assert.equal(rc.stdout, 'next\n');
  const plain = run(repoAt('2.2.0'), 'dist-tag');
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(plain.stdout, '\n');
});

test('the guard accepts an untagged release candidate', () => {
  const r = run(repoAt('2.2.0-rc.0'), 'guard');
  assert.equal(r.status, 0, r.stderr);
});

test('the bump refuses to start from a release candidate', () => {
  const r = run(repoAt('2.2.0-rc.0'), 'minor', '--dry-run');
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /is a release candidate/);
});

test('any other pre-release shape is refused by the guard', () => {
  const r = run(repoAt('2.2.0-beta.1'), 'guard');
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /not a plain X\.Y\.Z semver/);
});
