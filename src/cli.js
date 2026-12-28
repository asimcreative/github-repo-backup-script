// Command line front end: options, progress output, summary and exit code.

import { parseOptions, UsageError, HELP, VERSION } from './options.js';
import { createClient, GitHubError } from './github.js';
import { backupOwner } from './backup.js';
import { gitVersion } from './git.js';

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  // Move up while the rounded figure reaches 1024, so 1023.99 KB shows as 1.0 MB.
  while (unit < units.length - 1 && Number(value.toFixed(1)) >= 1024) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}

/** One human readable line for a repository result. */
export function describeResult(r) {
  const parts = [r.mirror];
  if (r.wiki && r.wiki !== 'none') parts.push(`wiki ${r.wiki}`);
  if (r.bundle) {
    const b = r.bundle;
    if (b.status === 'created') parts.push(`bundle ${formatSize(b.size)}${b.removed ? `, ${b.removed} old removed` : ''}`);
    else parts.push(`bundle ${b.status}`);
  }
  if (r.issues) parts.push(`${r.issues.issues} issues, ${r.issues.pulls} pull requests, ${r.issues.comments} comments`);
  if (r.releases !== null && r.releases !== undefined) parts.push(`${r.releases} releases`);
  const flags = [r.private && 'private', r.fork && 'fork', r.archived && 'archived'].filter(Boolean);
  const label = `${r.fullName}${flags.length ? ` (${flags.join(', ')})` : ''}`;
  return r.status === 'failed'
    ? `${label}: FAILED ${r.errors.join('; ')}`
    : `${label}: ${parts.filter(Boolean).join(', ')}`;
}

export async function main(argv, env, { stdout = process.stdout, stderr = process.stderr, fetchImpl, sleep, now } = {}) {
  const out = (line = '') => stdout.write(`${line}\n`);
  const err = (line) => stderr.write(`${line}\n`);

  let opts;
  try {
    opts = parseOptions(argv, env);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    err(`error: ${error.message}`);
    err('Run github-repo-backup --help for usage.');
    return 2;
  }
  if (opts.help) {
    out(HELP);
    return 0;
  }
  if (opts.version) {
    out(VERSION);
    return 0;
  }

  if (!opts.dryRun) {
    try {
      const version = await gitVersion();
      if (version && (version.major < 2 || (version.major === 2 && version.minor < 31))) {
        err(`error: git 2.31 or newer is needed (found ${version.text})`);
        return 2;
      }
    } catch {
      err('error: git is not installed or not in PATH');
      return 2;
    }
  }

  const client = createClient({
    apiUrl: opts.apiUrl,
    token: opts.token,
    fetchImpl,
    sleep,
    onWait: (seconds) => err(`GitHub rate limit reached, waiting ${seconds}s...`),
  });

  const log = (line) => { if (!opts.quiet && !opts.json) out(line); };
  const reports = [];
  let failed = 0;
  let fatal = false;

  if (!opts.token) log('No GITHUB_TOKEN set: backing up public repositories only (60 API requests an hour).');

  for (const owner of opts.owners) {
    try {
      const report = await backupOwner(owner, {
        opts,
        client,
        now: now ? now() : new Date(),
        onList: ({ owner: login, total, selected, skipped }) => {
          log(`${login}: ${total} repositories, ${selected} to back up${skipped.length ? `, ${skipped.length} skipped` : ''}${opts.dryRun ? ' (dry run)' : ''}`);
        },
        onRepo: (result, { done, total }) => {
          const line = `[${String(done).padStart(String(total).length)}/${total}] ${describeResult(result)}`;
          if (result.status === 'failed') {
            if (!opts.json) err(line);
          } else {
            log(line);
          }
        },
      });
      if (opts.dryRun) {
        for (const r of report.repos) log(`  ${r.fullName}${r.private ? ' (private)' : ''}`);
        for (const s of report.skipped) log(`  skip ${s.name} (${s.reason})`);
      }
      reports.push(report);
      failed += report.repos.filter((r) => r.status === 'failed').length;
      if (report.notListed.length) {
        log(`${report.owner}: kept ${report.notListed.length} local mirror(s) no longer listed on GitHub: ${report.notListed.join(', ')}`);
      }
    } catch (error) {
      if (!(error instanceof GitHubError)) throw error;
      if (error.status === 401) fatal = true;
      failed += 1;
      reports.push({ owner, error: error.message });
      if (!opts.json) err(`${owner}: ${error.message}`);
    }
  }

  // A mistyped --include must not look like a successful backup. With several
  // owners, a glob only counts as unmatched when no owner has such a repository.
  const listed = reports.filter((r) => r.unmatchedIncludes);
  if (listed.length && listed.length === reports.length) {
    for (const glob of opts.include.filter((g) => listed.every((r) => r.unmatchedIncludes.includes(g)))) {
      err(`warning: --include "${glob}" matches no repository`);
    }
  }

  const repos = reports.flatMap((r) => r.repos || []);
  if (opts.json) {
    out(JSON.stringify({ version: VERSION, ok: failed === 0, failed, owners: reports }, null, 2));
  } else if (!opts.dryRun) {
    const count = (status) => repos.filter((r) => r.mirror === status).length;
    const summary = `Done: ${repos.length} repositories (${count('cloned')} cloned, ${count('updated')} updated, ${count('unchanged')} unchanged), ${failed} failed. Backup folder: ${opts.out}`;
    if (failed) err(summary);
    else out(summary);
  }

  if (fatal) return 2;
  return failed ? 1 : 0;
}
