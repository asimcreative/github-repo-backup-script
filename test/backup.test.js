// End to end: the CLI against a fake GitHub API and local bare repositories.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { main } from '../src/cli.js';
import { tempDir, makeRepo, addCommits, repoJson, fakeGitHub, capture, walk, git } from './helpers.js';

const TOKEN = 'ghp_exampleTokenValue1234567890';

async function setup(t) {
  const dir = tempDir(t);
  const remotes = path.join(dir, 'remotes');
  fs.mkdirSync(remotes);
  const alpha = makeRepo(remotes, 'alpha', ['one', 'two']);
  makeRepo(remotes, 'alpha.wiki', ['Home page']);
  const data = {
    token: TOKEN,
    user: { login: 'someone' },
    owners: {
      acme: {
        type: 'Organization',
        repos: [
          repoJson('acme', 'alpha', alpha, { has_wiki: true }),
          repoJson('acme', 'beta', makeRepo(remotes, 'beta'), { fork: true, has_wiki: true }),
          repoJson('acme', 'gamma', makeRepo(remotes, 'gamma'), { private: true, archived: true }),
          repoJson('acme', 'empty-one', makeRepo(remotes, 'empty-one', []), { has_issues: false }),
        ],
      },
    },
    issues: {
      'acme/alpha': [
        { id: 11, number: 1, title: 'Bug', updated_at: '2026-12-01T00:00:00Z' },
        { id: 12, number: 2, title: 'Fix bug', pull_request: { url: 'x' }, updated_at: '2026-12-02T00:00:00Z' },
      ],
    },
    comments: { 'acme/alpha': [{ id: 101, body: 'Thanks', updated_at: '2026-12-02T00:00:00Z' }] },
    releases: { 'acme/alpha': [{ id: 7, tag_name: 'v1.0.0' }] },
  };
  const api = await fakeGitHub(t, data);
  const out = path.join(dir, 'backup');
  const run = async (args, { env = { GITHUB_TOKEN: TOKEN }, at = '2026-12-16T02:30:00Z' } = {}) => {
    const io = capture();
    const code = await main([...args, '--api-url', api.url, '--out', out], env, { ...io.streams, now: () => new Date(at) });
    return { code, stdout: io.stdout, stderr: io.stderr };
  };
  return { dir, remotes, data, api, out, run, alpha };
}

const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

test('first run: mirrors, wiki, bundles, issues, releases and a report', async (t) => {
  const s = await setup(t);
  const r = await s.run(['acme', '--all', '--format', 'bundle']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /acme: 4 repositories, 4 to back up/);
  assert.match(r.stdout, /acme\/alpha: cloned, wiki cloned, bundle [\d.]+ (B|KB), 1 issues, 1 pull requests, 1 comments, 1 releases/);
  assert.match(r.stdout, /acme\/gamma \(private, archived\): cloned/);
  assert.match(r.stdout, /acme\/empty-one: cloned, bundle empty/);
  assert.match(r.stdout, /Done: 4 repositories \(4 cloned, 0 updated, 0 unchanged\), 0 failed/);

  const base = path.join(s.out, 'acme');
  for (const name of ['alpha', 'beta', 'gamma', 'empty-one']) {
    assert.ok(fs.existsSync(path.join(base, 'repos', `${name}.git`, 'HEAD')), `${name} mirror`);
    assert.equal(read(path.join(base, 'metadata', name, 'repo.json')).name, name);
  }
  // The mirror has every commit.
  assert.equal(git(['rev-list', '--count', 'main'], path.join(base, 'repos', 'alpha.git')), '2');
  assert.ok(fs.existsSync(path.join(base, 'wikis', 'alpha.wiki.git', 'HEAD')));
  assert.ok(!fs.existsSync(path.join(base, 'wikis', 'beta.wiki.git')), 'no wiki pages: nothing kept');

  const bundle = path.join(base, 'bundles', 'alpha', 'alpha-20261216-023000.bundle');
  assert.ok(fs.existsSync(bundle));
  assert.ok(fs.existsSync(path.join(base, 'bundles', 'alpha', 'alpha.wiki-20261216-023000.bundle')));
  git(['bundle', 'verify', '--quiet', bundle], path.join(base, 'repos', 'alpha.git'));
  const restored = path.join(s.dir, 'restored');
  git(['clone', '--quiet', bundle, restored], s.dir);
  assert.equal(fs.readFileSync(path.join(restored, 'README.md'), 'utf8'), 'two\n');

  assert.deepEqual(read(path.join(base, 'metadata', 'alpha', 'issues.json')).map((i) => i.number), [1, 2]);
  assert.equal(read(path.join(base, 'metadata', 'alpha', 'comments.json'))[0].body, 'Thanks');
  assert.equal(read(path.join(base, 'metadata', 'alpha', 'releases.json'))[0].tag_name, 'v1.0.0');
  assert.ok(!fs.existsSync(path.join(base, 'metadata', 'empty-one', 'issues.json')), 'issues disabled on GitHub');

  const report = read(path.join(base, 'report.json'));
  assert.equal(report.owner, 'acme');
  assert.equal(report.repos.length, 4);
  assert.ok(report.repos.every((x) => x.status === 'ok'));
  const state = read(path.join(base, '.backup-state.json'));
  assert.equal(state.repos.alpha.pushedAt, '2026-12-01T10:00:00Z');
});

test('the token is never written to disk', async (t) => {
  const s = await setup(t);
  const r = await s.run(['acme', '--all', '--format', 'bundle']);
  assert.equal(r.code, 0, r.stderr);
  for (const file of walk(s.out)) {
    const content = fs.readFileSync(path.join(s.out, file));
    assert.equal(content.includes(TOKEN), false, `${file} contains the token`);
    assert.equal(content.includes(Buffer.from(`x-access-token:${TOKEN}`).toString('base64')), false, `${file} contains the auth header`);
  }
  assert.ok(!r.stdout.includes(TOKEN) && !r.stderr.includes(TOKEN));
});

test('second run is incremental: unchanged repositories are not fetched or bundled again', async (t) => {
  const s = await setup(t);
  await s.run(['acme', '--all', '--format', 'bundle']);
  const r = await s.run(['acme', '--all', '--format', 'bundle'], { at: '2026-12-17T02:30:00Z' });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /acme\/alpha: unchanged, wiki updated, bundle unchanged/);
  assert.match(r.stdout, /Done: 4 repositories \(0 cloned, 0 updated, 4 unchanged\)/);
  assert.deepEqual(fs.readdirSync(path.join(s.out, 'acme', 'bundles', 'alpha')).filter((f) => !f.includes('wiki')), ['alpha-20261216-023000.bundle']);
  const issueCalls = s.api.calls.filter((c) => c.path === '/repos/acme/alpha/issues');
  assert.equal(issueCalls.length, 2);
  assert.equal(issueCalls[0].query.since, undefined);
  assert.match(issueCalls[1].query.since, /^\d{4}-\d\d-\d\dT/);
});

test('a push is fetched, bundled, and old bundles are rotated', async (t) => {
  const s = await setup(t);
  await s.run(['acme', '--format', 'bundle', '--keep', '1']);
  addCommits(s.alpha, ['three'], { tag: 'v2' });
  s.data.owners.acme.repos[0].pushed_at = '2026-12-16T12:00:00Z';

  const r = await s.run(['acme', '--format', 'bundle', '--keep', '1'], { at: '2026-12-17T02:30:00Z' });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /acme\/alpha: updated, bundle [\d.]+ (B|KB), 1 old removed/);
  const mirrorDir = path.join(s.out, 'acme', 'repos', 'alpha.git');
  assert.equal(git(['rev-list', '--count', 'main'], mirrorDir), '3');
  assert.equal(git(['tag'], mirrorDir), 'v2');
  assert.deepEqual(fs.readdirSync(path.join(s.out, 'acme', 'bundles', 'alpha')), ['alpha-20261217-023000.bundle']);
});

test('a renamed default branch still gives a mirror and bundle that check out', async (t) => {
  const s = await setup(t);
  await s.run(['acme', '--include', 'alpha', '--format', 'bundle']);

  git(['branch', '-m', 'main', 'trunk'], s.alpha);
  git(['symbolic-ref', 'HEAD', 'refs/heads/trunk'], s.alpha);
  Object.assign(s.data.owners.acme.repos[0], { default_branch: 'trunk', pushed_at: '2026-12-17T00:00:00Z' });
  const r = await s.run(['acme', '--include', 'alpha', '--format', 'bundle'], { at: '2026-12-17T02:30:00Z' });
  assert.equal(r.code, 0, r.stderr);

  const base = path.join(s.out, 'acme');
  assert.equal(git(['symbolic-ref', 'HEAD'], path.join(base, 'repos', 'alpha.git')), 'refs/heads/trunk');
  const restored = path.join(s.dir, 'restored');
  git(['clone', '--quiet', path.join(base, 'bundles', 'alpha', 'alpha-20261217-023000.bundle'), restored], s.dir);
  assert.equal(fs.readFileSync(path.join(restored, 'README.md'), 'utf8').trim(), 'two');
});

test('--force fetches every repository again', async (t) => {
  const s = await setup(t);
  await s.run(['acme']);
  const r = await s.run(['acme', '--force']);
  assert.match(r.stdout, /0 cloned, 4 updated, 0 unchanged/);
});

test('without a token only public repositories are backed up', async (t) => {
  const s = await setup(t);
  const r = await s.run(['acme'], { env: {} });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /No GITHUB_TOKEN set/);
  assert.match(r.stdout, /acme: 3 repositories/);
  assert.ok(!fs.existsSync(path.join(s.out, 'acme', 'repos', 'gamma.git')));
  assert.ok(s.api.calls.every((c) => c.auth === ''));
});

test('the token is sent to the API as a bearer token, and --token-env picks the variable', async (t) => {
  const s = await setup(t);
  const r = await s.run(['acme', '--token-env', 'BACKUP_TOKEN'], { env: { BACKUP_TOKEN: TOKEN } });
  assert.equal(r.code, 0, r.stderr);
  assert.ok(s.api.calls.every((c) => c.auth === `Bearer ${TOKEN}`));
  assert.match(r.stdout, /acme: 4 repositories/);
});

test('filters and dry run write nothing', async (t) => {
  const s = await setup(t);
  const r = await s.run(['acme', '--dry-run', '--no-forks', '--exclude', 'e*']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /acme: 4 repositories, 2 to back up, 2 skipped \(dry run\)/);
  assert.match(r.stdout, / {2}acme\/alpha\n {2}acme\/gamma \(private\)\n {2}skip beta \(fork\)\n {2}skip empty-one \(excluded\)/);
  assert.equal(fs.existsSync(s.out), false);
});

test('an --include that matches nothing is reported, even with --quiet', async (t) => {
  const s = await setup(t);
  const typo = await s.run(['acme', '--include', 'alhpa', '--include', 'beta', '--quiet']);
  assert.equal(typo.code, 0);
  assert.equal(typo.stderr, 'warning: --include "alhpa" matches no repository\n');
  assert.deepEqual(read(path.join(s.out, 'acme', 'report.json')).unmatchedIncludes, ['alhpa']);

  // Excluded or skipped by another filter is not the same as unmatched.
  const filtered = await s.run(['acme', '--include', 'beta', '--no-forks', '--dry-run']);
  assert.equal(filtered.stderr, '');

  // With several owners, a match in one of them is enough.
  s.data.owners.other = { type: 'User', repos: [{ ...s.data.owners.acme.repos[0], name: 'site', full_name: 'other/site' }] };
  const two = await s.run(['acme', 'other', '--include', 'site', '--dry-run']);
  assert.equal(two.stderr, '');
});

test('one broken repository fails the run but not the others', async (t) => {
  const s = await setup(t);
  s.data.owners.acme.repos[1].clone_url = path.join(s.remotes, 'missing.git').replace(/\\/g, '/');
  const r = await s.run(['acme']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /acme\/beta \(fork\): FAILED mirror: .*missing\.git/);
  assert.match(r.stderr, /Done: 4 repositories \(3 cloned, 0 updated, 0 unchanged\), 1 failed/);
  assert.ok(fs.existsSync(path.join(s.out, 'acme', 'repos', 'alpha.git')));
  assert.ok(!fs.existsSync(path.join(s.out, 'acme', 'repos', 'beta.git')));
  assert.ok(!fs.existsSync(path.join(s.out, 'acme', 'repos', 'beta.git.partial')));
});

test('a mirror no longer listed on GitHub is kept and reported', async (t) => {
  const s = await setup(t);
  await s.run(['acme']);
  s.data.owners.acme.repos = s.data.owners.acme.repos.filter((r) => r.name !== 'beta');
  const r = await s.run(['acme']);
  assert.match(r.stdout, /kept 1 local mirror\(s\) no longer listed on GitHub: beta/);
  assert.ok(fs.existsSync(path.join(s.out, 'acme', 'repos', 'beta.git', 'HEAD')));
});

test('a bad token exits with 2, an unknown owner with 1', async (t) => {
  const s = await setup(t);
  let r = await s.run(['acme'], { env: { GITHUB_TOKEN: 'wrong' } });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /GitHub rejected the token \(401 Bad credentials\)/);
  r = await s.run(['nobody-here']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /nobody-here: Not found: \/users\/nobody-here/);
});

test('--json prints a machine readable report', async (t) => {
  const s = await setup(t);
  const r = await s.run(['acme', '--json', '--include', 'alpha']);
  assert.equal(r.code, 0, r.stderr);
  const report = JSON.parse(r.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.owners[0].repos.length, 1);
  assert.equal(report.owners[0].repos[0].mirror, 'cloned');
  assert.deepEqual(report.owners[0].skipped.map((x) => x.reason), ['not included', 'not included', 'not included']);
});

test('your own account uses /user/repos so private repositories are listed', async (t) => {
  const s = await setup(t);
  s.data.user = { login: 'acme' };
  s.data.owners.acme.type = 'User';
  const r = await s.run(['acme', '--dry-run']);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(s.api.calls.some((c) => c.path === '/user/repos' && c.query.affiliation === 'owner'));
  assert.match(r.stdout, /acme\/gamma \(private\)/);
});
