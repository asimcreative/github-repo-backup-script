// Test helpers: local bare git repositories and a fake GitHub API server.
// Nothing here talks to github.com.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

export function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-backup-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const GIT_ID = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', '-c', 'core.autocrlf=false'];

export function git(args, cwd) {
  return execFileSync('git', [...GIT_ID, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** A bare repository at <dir>/<name>.git with the given commits (file contents). */
export function makeRepo(dir, name, commits = ['first']) {
  const bare = path.join(dir, `${name}.git`);
  git(['init', '--quiet', '--bare', bare], dir);
  if (commits.length) addCommits(bare, commits);
  return bare.replace(/\\/g, '/');
}

/** Push more commits to a bare repository through a throwaway clone. */
export function addCommits(bare, commits, { tag } = {}) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-backup-work-'));
  try {
    git(['clone', '--quiet', bare, work], os.tmpdir());
    git(['checkout', '--quiet', '-B', 'main'], work);
    for (const text of commits) {
      fs.writeFileSync(path.join(work, 'README.md'), `${text}\n`);
      git(['add', 'README.md'], work);
      git(['commit', '--quiet', '-m', text], work);
    }
    if (tag) git(['tag', tag], work);
    git(['push', '--quiet', 'origin', 'main', ...(tag ? [tag] : [])], work);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

export function repoJson(owner, name, cloneUrl, extra = {}) {
  return {
    id: Math.floor(Math.random() * 1e9),
    name,
    full_name: `${owner}/${name}`,
    private: false,
    fork: false,
    archived: false,
    has_wiki: false,
    has_issues: true,
    clone_url: cloneUrl,
    pushed_at: '2026-12-01T10:00:00Z',
    ...extra,
  };
}

/**
 * A fake api.github.com. `data` is mutable so tests can change it between
 * runs: { owners: { name: { type, repos } }, user, token, issues, comments, releases }.
 */
export async function fakeGitHub(t, data) {
  const calls = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const auth = req.headers.authorization || '';
    const authed = Boolean(data.token) && auth === `Bearer ${data.token}`;
    calls.push({ path: url.pathname, query: Object.fromEntries(url.searchParams), auth });
    const send = (status, body, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
    };

    if (auth && !authed) return send(401, { message: 'Bad credentials' });
    let m;
    if (url.pathname === '/user') {
      return authed ? send(200, data.user) : send(401, { message: 'Requires authentication' });
    }
    if ((m = url.pathname.match(/^\/users\/([^/]+)$/))) {
      const owner = data.owners[m[1].toLowerCase()];
      return owner ? send(200, { login: m[1].toLowerCase(), type: owner.type }) : send(404, { message: 'Not Found' });
    }
    if ((m = url.pathname.match(/^\/(?:orgs|users)\/([^/]+)\/repos$/)) || url.pathname === '/user/repos') {
      const name = m ? m[1] : data.user.login;
      const owner = data.owners[name];
      if (!owner) return send(404, { message: 'Not Found' });
      const visible = owner.repos.filter((r) => authed || !r.private);
      // Two per page, to exercise pagination.
      const page = Number(url.searchParams.get('page') || 1);
      const slice = visible.slice((page - 1) * 2, page * 2);
      const headers = {};
      if (page * 2 < visible.length) {
        const next = new URL(req.url, `http://${req.headers.host}`);
        next.searchParams.set('page', String(page + 1));
        headers.link = `<${next}>; rel="next"`;
      }
      return send(200, slice, headers);
    }
    if ((m = url.pathname.match(/^\/repos\/([^/]+)\/([^/]+)\/(issues|issues\/comments|releases)$/))) {
      const key = { issues: 'issues', 'issues/comments': 'comments', releases: 'releases' }[m[3]];
      const items = (data[key]?.[`${m[1]}/${m[2]}`]) || [];
      const since = url.searchParams.get('since');
      return send(200, since ? items.filter((i) => i.updated_at >= since) : items);
    }
    return send(404, { message: 'Not Found' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return { url: `http://127.0.0.1:${server.address().port}`, calls };
}

/** Capture what the CLI prints. */
export function capture() {
  const stdout = [];
  const stderr = [];
  return {
    streams: {
      stdout: { write: (s) => stdout.push(s) },
      stderr: { write: (s) => stderr.push(s) },
    },
    get stdout() { return stdout.join(''); },
    get stderr() { return stderr.join(''); },
  };
}

/** Every file below a folder (relative paths, forward slashes). */
export function walk(dir, base = dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? walk(full, base) : [path.relative(base, full).replace(/\\/g, '/')];
  });
}
