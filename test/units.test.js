import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseOptions, UsageError } from '../src/options.js';
import { selectRepos, globToRegExp } from '../src/filters.js';
import { stamp, rotateBundles, listBundles, mergeById, writeJson, readJson } from '../src/storage.js';
import { gitEnv, redact, isMissingRepository } from '../src/git.js';
import { wikiUrl } from '../src/backup.js';
import { describeResult } from '../src/cli.js';
import { tempDir } from './helpers.js';

// Options -------------------------------------------------------------------

test('options: defaults', () => {
  const o = parseOptions(['acme'], {});
  assert.deepEqual(o.owners, ['acme']);
  assert.equal(o.out, 'github-backup');
  assert.equal(o.format, 'mirror');
  assert.equal(o.keep, 7);
  assert.equal(o.concurrency, 4);
  assert.equal(o.apiUrl, 'https://api.github.com');
  assert.equal(o.token, '');
  assert.equal(o.wikis || o.issues || o.releases, false);
  assert.equal(o.forks && o.archived, true);
});

test('options: environment variables', () => {
  const o = parseOptions(['acme', 'jane'], { GH_TOKEN: ' tok \n', GITHUB_BACKUP_DIR: '/backups/github', GITHUB_API_URL: 'https://ghe.example.com/api/v3/' });
  assert.equal(o.token, 'tok');
  assert.equal(o.out, '/backups/github');
  assert.equal(o.apiUrl, 'https://ghe.example.com/api/v3');
  assert.equal(parseOptions(['a'], { GITHUB_TOKEN: 'one', GH_TOKEN: 'two' }).token, 'one');
  assert.equal(parseOptions(['a', '--token-env', 'MY_TOKEN'], { GITHUB_TOKEN: 'one', MY_TOKEN: 'mine' }).token, 'mine');
});

test('options: flags', () => {
  const o = parseOptions(['acme', '--all', '--format', 'bundle', '--no-forks', '--no-archived', '--include', 'api-*', '--include', 'web', '--exclude', '*-old', '--visibility', 'private', '--keep', '3', '--keep-days', '30', '--concurrency', '99', '-o', 'out', '--force', '--dry-run', '--json', '-q'], {});
  assert.equal(o.wikis && o.issues && o.releases, true);
  assert.equal(o.format, 'bundle');
  assert.equal(o.forks, false);
  assert.equal(o.archived, false);
  assert.deepEqual(o.include, ['api-*', 'web']);
  assert.deepEqual(o.exclude, ['*-old']);
  assert.equal(o.visibility, 'private');
  assert.equal(o.keep, 3);
  assert.equal(o.keepDays, 30);
  assert.equal(o.concurrency, 32, 'capped');
  assert.equal(o.out, 'out');
  assert.equal(o.force && o.dryRun && o.json && o.quiet, true);
});

test('options: help and version', () => {
  assert.deepEqual(parseOptions(['--help'], {}), { help: true, version: false });
  assert.deepEqual(parseOptions(['-v'], {}), { help: false, version: true });
});

test('options: usage errors', () => {
  const bad = [
    [[], /at least one/],
    [['bad_name'], /not a valid GitHub user/],
    [['-leading'], /Unknown option/],
    [['a', '--format', 'zip'], /--format must be mirror or bundle/],
    [['a', '--visibility', 'secret'], /--visibility/],
    [['a', '--keep', '0'], /--keep must be/],
    [['a', '--keep-days', '-1'], /--keep-days/],
    [['a', '--concurrency', 'x'], /--concurrency/],
    [['a', '--api-url', 'ftp://x'], /--api-url/],
    [['a', '--token-env', 'NOPE'], /NOPE is empty or not set/],
    [['a', '--token-env', 'bad-name'], /environment variable name/],
    [['a', '--token', 'abc'], /Unknown option '--token'/],
  ];
  for (const [args, pattern] of bad) {
    assert.throws(() => parseOptions(args, {}), (e) => e instanceof UsageError && pattern.test(e.message), args.join(' '));
  }
});

// Filters -------------------------------------------------------------------

const repos = [
  { name: 'api-server' },
  { name: 'web', private: true },
  { name: 'old-site', archived: true },
  { name: 'linux', fork: true },
  { name: 'API-client' },
];

test('glob matching is case-insensitive and anchored', () => {
  assert.ok(globToRegExp('api-*').test('API-client'));
  assert.ok(!globToRegExp('api').test('api-server'));
  assert.ok(globToRegExp('w?b').test('web'));
  assert.ok(globToRegExp('a.b').test('a.b') && !globToRegExp('a.b').test('axb'));
});

test('selectRepos applies every filter and reports why', () => {
  assert.equal(selectRepos(repos).selected.length, 5);
  const { selected, skipped } = selectRepos(repos, { include: ['api-*', 'web', 'linux', 'old-*'], exclude: ['*-client'], forks: false, archived: false, visibility: 'public' });
  assert.deepEqual(selected.map((r) => r.name), ['api-server']);
  assert.deepEqual(skipped, [
    { name: 'web', reason: 'private' },
    { name: 'old-site', reason: 'archived' },
    { name: 'linux', reason: 'fork' },
    { name: 'API-client', reason: 'excluded' },
  ]);
  assert.deepEqual(selectRepos(repos, { visibility: 'private' }).selected.map((r) => r.name), ['web']);
});

// Storage -------------------------------------------------------------------

test('stamp is UTC and sortable', () => {
  assert.equal(stamp(new Date('2026-12-16T02:30:05.900Z')), '20261216-023005');
});

test('rotateBundles keeps the newest, by count and by age', async (t) => {
  const dir = tempDir(t);
  const names = ['app-20261210-000000', 'app-20261212-000000', 'app-20261214-000000', 'app-20261216-000000', 'app.wiki-20261201-000000', 'application-20261201-000000'];
  for (const n of names) fs.writeFileSync(path.join(dir, `${n}.bundle`), 'x');
  fs.writeFileSync(path.join(dir, 'app-notes.txt'), 'x');

  assert.deepEqual((await listBundles(dir, 'app')).map((b) => b.stamp), ['20261216-000000', '20261214-000000', '20261212-000000', '20261210-000000']);
  const removed = await rotateBundles(dir, 'app', { keep: 3 });
  assert.deepEqual(removed.map((f) => path.basename(f)), ['app-20261210-000000.bundle']);

  const now = new Date('2026-12-16T12:00:00Z');
  const byAge = await rotateBundles(dir, 'app', { keep: 10, keepDays: 3, now });
  assert.deepEqual(byAge.map((f) => path.basename(f)), ['app-20261212-000000.bundle']);
  // The newest bundle survives even when it is older than keepDays.
  assert.deepEqual(await rotateBundles(dir, 'app.wiki', { keep: 1, keepDays: 1, now }), []);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['app-20261214-000000.bundle', 'app-20261216-000000.bundle', 'app-notes.txt', 'app.wiki-20261201-000000.bundle', 'application-20261201-000000.bundle']);
  assert.deepEqual(await listBundles(path.join(dir, 'missing'), 'app'), []);
});

test('mergeById replaces updated items and keeps issue order', () => {
  const merged = mergeById(
    [{ id: 1, number: 1, title: 'old' }, { id: 2, number: 2, title: 'two' }],
    [{ id: 1, number: 1, title: 'new' }, { id: 3, number: 3, title: 'three' }],
  );
  assert.deepEqual(merged.map((i) => i.title), ['new', 'two', 'three']);
});

test('writeJson and readJson', async (t) => {
  const file = path.join(tempDir(t), 'deep', 'a.json');
  await writeJson(file, { a: 1 });
  assert.deepEqual(await readJson(file), { a: 1 });
  assert.equal(await readJson(`${file}.missing`, 'fallback'), 'fallback');
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['a.json']);
});

// Git helpers ---------------------------------------------------------------

test('gitEnv passes the token as a header through GIT_CONFIG_* variables', () => {
  const env = gitEnv('tok', { PATH: '/bin' });
  assert.equal(env.PATH, '/bin');
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');
  assert.equal(env.GIT_CONFIG_COUNT, '1');
  assert.equal(env.GIT_CONFIG_KEY_0, 'http.extraHeader');
  assert.equal(env.GIT_CONFIG_VALUE_0, `Authorization: Basic ${Buffer.from('x-access-token:tok').toString('base64')}`);
  assert.equal(gitEnv('', {}).GIT_CONFIG_COUNT, undefined);
});

test('redact hides tokens, URL credentials and auth headers', () => {
  assert.equal(redact('fatal: https://me:tok@github.com/a.git failed with tok', 'tok'), 'fatal: https://***@github.com/a.git failed with ***');
  assert.equal(redact('Authorization: Basic abc123'), 'Authorization: ***');
});

test('missing repository detection for wikis without pages', () => {
  assert.ok(isMissingRepository({ stderr: 'remote: Repository not found.\nfatal: repository not found' }));
  assert.ok(isMissingRepository({ stderr: "fatal: could not read Username for 'https://github.com': terminal prompts disabled" }));
  assert.ok(!isMissingRepository({ stderr: 'fatal: unable to access: SSL certificate problem' }));
});

test('wikiUrl', () => {
  assert.equal(wikiUrl('https://github.com/acme/app.git'), 'https://github.com/acme/app.wiki.git');
  assert.equal(wikiUrl('https://github.com/acme/app'), 'https://github.com/acme/app.wiki.git');
  assert.equal(wikiUrl('/srv/git/app.git'), '/srv/git/app.wiki.git');
});

test('describeResult', () => {
  assert.equal(describeResult({
    fullName: 'acme/app', private: true, fork: false, archived: true, status: 'ok', mirror: 'updated', wiki: 'none',
    bundle: { status: 'created', size: 2048, removed: 1 }, issues: { issues: 3, pulls: 2, comments: 9 }, releases: 4, errors: [],
  }), 'acme/app (private, archived): updated, bundle 2.0 KB, 1 old removed, 3 issues, 2 pull requests, 9 comments, 4 releases');
  assert.equal(describeResult({ fullName: 'acme/y', status: 'ok', mirror: 'updated', bundle: { status: 'created', size: 1024 * 1024 - 1 }, errors: [] }), 'acme/y: updated, bundle 1.0 MB');
  assert.equal(describeResult({ fullName: 'acme/z', status: 'ok', mirror: 'updated', bundle: { status: 'created', size: 3 * 1024 ** 3 }, errors: [] }), 'acme/z: updated, bundle 3.0 GB');
  assert.equal(describeResult({ fullName: 'acme/x', status: 'failed', errors: ['mirror: boom'], mirror: 'failed' }), 'acme/x: FAILED mirror: boom');
});
