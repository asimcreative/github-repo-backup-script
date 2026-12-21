// Thin wrappers around the git command line.
//
// The token is handed to git through GIT_CONFIG_* environment variables as
// an http.extraHeader. It is never put in a clone URL, so it is not saved in
// the mirror's config and does not show up in the process list.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export class GitError extends Error {
  constructor(message, { stderr = '', code = null } = {}) {
    super(message);
    this.name = 'GitError';
    this.stderr = stderr;
    this.code = code;
  }
}

/** Environment for git child processes. */
export function gitEnv(token, base = process.env) {
  const env = {
    ...base,
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    GIT_ASKPASS: '',
    SSH_ASKPASS: '',
  };
  if (token) {
    const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
    env.GIT_CONFIG_COUNT = '1';
    env.GIT_CONFIG_KEY_0 = 'http.extraHeader';
    env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${basic}`;
  }
  return env;
}

/** Remove anything that looks like a credential from git output. */
export function redact(text, token) {
  let out = String(text);
  if (token) out = out.split(token).join('***');
  return out.replace(/(https?:\/\/)[^/@\s]+@/g, '$1***@').replace(/Authorization: \S+ \S+/gi, 'Authorization: ***');
}

export function git(args, { cwd, env, token = '', timeout = 0 } = {}) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, env, timeout, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        const detail = redact(String(stderr || error.message).trim(), token);
        const lines = detail.split('\n').filter(Boolean);
        const main = lines.find((l) => /^(fatal|error):/.test(l)) || lines.pop() || 'git failed';
        reject(new GitError(main.replace(/^(fatal|error):\s*/, ''), { stderr: detail, code: error.code }));
      } else {
        resolve({ stdout, stderr });
      }
    });
  });
}

export async function gitVersion() {
  const { stdout } = await git(['--version']);
  const match = stdout.match(/(\d+)\.(\d+)/);
  return match ? { major: Number(match[1]), minor: Number(match[2]), text: stdout.trim() } : null;
}

async function exists(file) {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

export const isMirror = (dir) => exists(path.join(dir, 'HEAD'));

/**
 * Create or update a bare mirror of `url` in `dir`. A new clone goes to a
 * temporary folder first, so an interrupted clone never looks like a backup.
 * Returns 'cloned' or 'updated'.
 */
export async function mirror(url, dir, { env, token } = {}) {
  if (await isMirror(dir)) {
    await git(['-C', dir, 'remote', 'set-url', 'origin', url], { env, token });
    await git(['-C', dir, 'fetch', '--prune', '--quiet', 'origin'], { env, token });
    return 'updated';
  }
  const partial = `${dir}.partial`;
  await fs.rm(partial, { recursive: true, force: true });
  await fs.mkdir(path.dirname(dir), { recursive: true });
  try {
    await git(['clone', '--mirror', '--quiet', url, partial], { env, token });
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rename(partial, dir);
  } catch (error) {
    await fs.rm(partial, { recursive: true, force: true });
    throw error;
  }
  return 'cloned';
}

/**
 * Point the mirror's HEAD at the default branch. `git fetch` never moves HEAD,
 * so after a rename (master to main) it would name a branch that is gone, and
 * a clone of the mirror or bundle would check out no files. A branch the
 * mirror does not have (an empty repository) is left alone.
 */
export async function setDefaultBranch(dir, branch) {
  if (!branch) return;
  const ref = `refs/heads/${branch}`;
  const { stdout } = await git(['-C', dir, 'for-each-ref', '--format=%(refname)', ref]);
  if (stdout.split('\n').includes(ref)) await git(['-C', dir, 'symbolic-ref', 'HEAD', ref]);
}

/** "sha refname" lines for every ref, and a hash of them. */
export async function refs(dir) {
  const { stdout } = await git(['-C', dir, 'for-each-ref', '--format=%(objectname) %(refname)']);
  const lines = stdout.trim();
  return {
    count: lines ? lines.split('\n').length : 0,
    hash: createHash('sha256').update(lines).digest('hex'),
  };
}

/** Write a bundle with every ref, verified, via a temporary file. */
export async function bundle(dir, file, { env } = {}) {
  const partial = `${file}.partial`;
  await fs.mkdir(path.dirname(file), { recursive: true });
  try {
    await git(['-C', dir, 'bundle', 'create', '--quiet', path.resolve(partial), '--all'], { env });
    await git(['bundle', 'verify', '--quiet', path.resolve(partial)], { cwd: dir, env });
    await fs.rename(partial, file);
  } catch (error) {
    await fs.rm(partial, { force: true });
    throw error;
  }
  return (await fs.stat(file)).size;
}

/** Errors that mean "there is no such repository", e.g. a wiki never created. */
export function isMissingRepository(error) {
  return /not found|does not exist|does not appear to be a git repository|could not read from remote|could not read Username|terminal prompts disabled/i.test(error.stderr || error.message);
}
