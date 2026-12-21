// The backup run: list repositories, then mirror, bundle and export each one.
//
// Layout of the backup folder, per owner:
//
//   <out>/<owner>/repos/<name>.git                  bare mirror, updated in place
//   <out>/<owner>/wikis/<name>.wiki.git             wiki mirror (--wikis)
//   <out>/<owner>/bundles/<name>/<name>-<stamp>.bundle   dated snapshots (--format bundle)
//   <out>/<owner>/metadata/<name>/repo.json         API data for the repository
//   <out>/<owner>/metadata/<name>/issues.json       issues and pull requests (--issues)
//   <out>/<owner>/metadata/<name>/comments.json     their comments (--issues)
//   <out>/<owner>/metadata/<name>/releases.json     releases (--releases)
//   <out>/<owner>/report.json                       what the last run did
//   <out>/<owner>/.backup-state.json                what is needed for incremental runs

import fs from 'node:fs/promises';
import path from 'node:path';
import { selectRepos } from './filters.js';
import { mirror, isMirror, setDefaultBranch, refs, bundle, isMissingRepository, gitEnv } from './git.js';
import { readJson, writeJson, stamp, listBundles, rotateBundles, mergeById } from './storage.js';

const STATE_VERSION = 1;

export function wikiUrl(cloneUrl) {
  return cloneUrl.replace(/(\.git)?\/?$/, '.wiki.git');
}

async function pool(items, size, worker) {
  let next = 0;
  const run = async () => {
    while (next < items.length) {
      const index = next++;
      await worker(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, run));
}

async function makeBundle({ name, mirrorDir, dir, hashKey, st, opts, now, env }) {
  const { count, hash } = await refs(mirrorDir);
  if (count === 0) return { status: 'empty' };
  const latest = (await listBundles(dir, name))[0];
  if (!opts.force && latest && st[hashKey] === hash) return { status: 'unchanged', file: latest.file };
  const file = path.join(dir, `${name}-${stamp(now)}.bundle`);
  const size = await bundle(mirrorDir, file, { env });
  st[hashKey] = hash;
  const removed = await rotateBundles(dir, name, { keep: opts.keep, keepDays: opts.keepDays, now });
  return { status: 'created', file, size, removed: removed.length };
}

async function exportIssues(repo, ctx, st, metaDir) {
  const started = new Date().toISOString();
  const issuesFile = path.join(metaDir, 'issues.json');
  const commentsFile = path.join(metaDir, 'comments.json');
  // Only ask for what changed since the last run, then merge.
  const since = (await fileExists(issuesFile)) ? st.issuesSince : undefined;
  const [issues, comments] = await Promise.all([
    ctx.client.listIssues(repo.full_name, since),
    ctx.client.listIssueComments(repo.full_name, since),
  ]);
  const allIssues = mergeById(since ? await readJson(issuesFile, []) : [], issues);
  const allComments = mergeById(since ? await readJson(commentsFile, []) : [], comments);
  await writeJson(issuesFile, allIssues);
  await writeJson(commentsFile, allComments);
  st.issuesSince = started;
  const pulls = allIssues.filter((i) => i.pull_request).length;
  return { issues: allIssues.length - pulls, pulls, comments: allComments.length, changed: issues.length + comments.length };
}

async function fileExists(file) {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

async function backupRepo(repo, ctx) {
  const { opts, base, now, env, token } = ctx;
  const name = repo.name;
  const st = { ...(ctx.state.repos[name] || {}) };
  const result = {
    name,
    fullName: repo.full_name,
    private: Boolean(repo.private),
    fork: Boolean(repo.fork),
    archived: Boolean(repo.archived),
    status: 'ok',
    mirror: null,
    wiki: null,
    bundle: null,
    wikiBundle: null,
    issues: null,
    releases: null,
    errors: [],
  };
  const fail = (step, error) => result.errors.push(`${step}: ${error.message}`);
  const metaDir = path.join(base, 'metadata', name);
  const mirrorDir = path.join(base, 'repos', `${name}.git`);

  try {
    await writeJson(path.join(metaDir, 'repo.json'), repo);
  } catch (error) {
    fail('metadata', error);
  }

  // Mirror. GitHub's pushed_at changes on every push, so an unchanged value
  // means there is nothing new to fetch.
  try {
    if (!opts.force && st.pushedAt && st.pushedAt === repo.pushed_at && await isMirror(mirrorDir)) {
      result.mirror = 'unchanged';
    } else {
      result.mirror = await mirror(repo.clone_url, mirrorDir, { env, token });
      st.pushedAt = repo.pushed_at;
    }
    await setDefaultBranch(mirrorDir, repo.default_branch);
  } catch (error) {
    result.mirror = 'failed';
    fail('mirror', error);
  }

  const wikiDir = path.join(base, 'wikis', `${name}.wiki.git`);
  if (opts.wikis && repo.has_wiki) {
    try {
      result.wiki = await mirror(wikiUrl(repo.clone_url), wikiDir, { env, token });
    } catch (error) {
      if (isMissingRepository(error)) result.wiki = 'none';
      else {
        result.wiki = 'failed';
        fail('wiki', error);
      }
    }
  }

  if (opts.format === 'bundle' && result.mirror !== 'failed') {
    const dir = path.join(base, 'bundles', name);
    try {
      result.bundle = await makeBundle({ name, mirrorDir, dir, hashKey: 'bundleHash', st, opts, now, env });
    } catch (error) {
      result.bundle = { status: 'failed' };
      fail('bundle', error);
    }
    if (result.wiki === 'cloned' || result.wiki === 'updated') {
      try {
        result.wikiBundle = await makeBundle({ name: `${name}.wiki`, mirrorDir: wikiDir, dir, hashKey: 'wikiBundleHash', st, opts, now, env });
      } catch (error) {
        result.wikiBundle = { status: 'failed' };
        fail('wiki bundle', error);
      }
    }
  }

  if (opts.issues && repo.has_issues) {
    try {
      result.issues = await exportIssues(repo, ctx, st, metaDir);
    } catch (error) {
      fail('issues', error);
    }
  }

  if (opts.releases) {
    try {
      const releases = await ctx.client.listReleases(repo.full_name);
      await writeJson(path.join(metaDir, 'releases.json'), releases);
      result.releases = releases.length;
    } catch (error) {
      fail('releases', error);
    }
  }

  if (result.errors.length) result.status = 'failed';
  else st.lastBackup = now.toISOString();
  ctx.state.repos[name] = st;
  return result;
}

/** Local mirrors whose repository is no longer listed (renamed, deleted, or filtered out). */
async function orphans(base, names) {
  let entries = [];
  try {
    entries = await fs.readdir(path.join(base, 'repos'));
  } catch {
    return [];
  }
  const listed = new Set(names);
  return entries
    .filter((e) => e.endsWith('.git') && !e.endsWith('.partial'))
    .map((e) => e.slice(0, -4))
    .filter((n) => !listed.has(n))
    .sort();
}

/**
 * Back up one owner. `ctx` holds { opts, client, now, onRepo }.
 * Returns the owner report (also written to report.json).
 */
export async function backupOwner(ownerName, { opts, client, now = new Date(), onRepo = () => {}, onList = () => {} }) {
  const { owner, repos } = await client.listRepos(ownerName);
  const { selected, skipped, unmatched } = selectRepos(repos, opts);
  const base = path.join(opts.out, owner.login);
  onList({ owner: owner.login, total: repos.length, selected: selected.length, skipped });

  const report = {
    owner: owner.login,
    type: owner.type,
    startedAt: now.toISOString(),
    finishedAt: null,
    dryRun: Boolean(opts.dryRun),
    folder: base,
    format: opts.format,
    listed: repos.length,
    skipped,
    unmatchedIncludes: unmatched,
    repos: [],
    notListed: [],
  };

  if (opts.dryRun) {
    report.repos = selected.map((r) => ({ name: r.name, fullName: r.full_name, private: Boolean(r.private), status: 'planned' }));
    report.finishedAt = new Date().toISOString();
    return report;
  }

  const statePath = path.join(base, '.backup-state.json');
  const state = await readJson(statePath, { version: STATE_VERSION, repos: {} });
  state.repos ||= {};
  const token = opts.token || '';
  const ctx = { opts, client, base, now, state, token, env: gitEnv(token) };

  // State is saved after every repository, one write at a time.
  let saving = Promise.resolve();
  const save = () => {
    saving = saving.then(() => writeJson(statePath, { ...state, version: STATE_VERSION, updatedAt: new Date().toISOString() }));
    return saving;
  };

  let done = 0;
  const results = new Array(selected.length);
  await pool(selected, opts.concurrency || 4, async (repo, index) => {
    const result = await backupRepo(repo, ctx);
    results[index] = result;
    done += 1;
    onRepo(result, { done, total: selected.length, owner: owner.login });
    await save();
  });
  await saving;

  report.repos = results;
  report.notListed = await orphans(base, repos.map((r) => r.name));
  report.finishedAt = new Date().toISOString();
  await writeJson(path.join(base, 'report.json'), report);
  return report;
}
