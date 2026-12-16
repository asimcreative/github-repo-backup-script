// Command line options. Tokens are never accepted as flags (they would end up
// in shell history and the process list): they come from the environment.

import { parseArgs } from 'node:util';

export const VERSION = '1.0.0';

export const HELP = `github-repo-backup ${VERSION}
Back up all repositories of GitHub users or organizations.

Usage:
  github-repo-backup [options] <owner> [owner ...]

Owners are GitHub user or organization names. With a token in GITHUB_TOKEN
(or GH_TOKEN) private repositories you can read are included too.

What to back up:
  --format <mirror|bundle>  mirror: incremental "git clone --mirror" copies (default)
                            bundle: also write a dated .bundle file per repository
  --wikis                   Also back up wikis
  --issues                  Save issues, pull requests and their comments as JSON
  --releases                Save releases as JSON
  --all                     Same as --wikis --issues --releases

Which repositories:
  --include <glob>          Only names matching the glob (repeatable), e.g. "api-*"
  --exclude <glob>          Skip names matching the glob (repeatable)
  --no-forks                Skip forks
  --no-archived             Skip archived repositories
  --visibility <v>          all (default), public or private

Where and how long:
  -o, --out <dir>           Backup folder (default ./github-backup or $GITHUB_BACKUP_DIR)
  --keep <n>                Bundles to keep per repository (default 7)
  --keep-days <n>           Also delete bundles older than n days (default 0 = off)

Behaviour:
  --concurrency <n>         Repositories at the same time (default 4)
  --force                   Fetch every repository even if GitHub says it is unchanged
  --dry-run                 List what would be backed up and exit
  --api-url <url>           API base URL (default https://api.github.com, or $GITHUB_API_URL)
  --token-env <NAME>        Read the token from this variable instead of GITHUB_TOKEN/GH_TOKEN
  --json                    Print the report as JSON
  -q, --quiet               Only print failures and the summary
  -h, --help                Show this help
  -v, --version             Show the version

Exit codes: 0 everything backed up, 1 some repositories failed, 2 usage or setup error.
`;

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

function positiveInt(name, value, { min = 1 } = {}) {
  if (!/^\d+$/.test(String(value)) || Number(value) < min) {
    throw new UsageError(`--${name} must be a whole number of at least ${min}, got "${value}"`);
  }
  return Number(value);
}

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

export function parseOptions(argv, env = {}) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        out: { type: 'string', short: 'o' },
        format: { type: 'string', default: 'mirror' },
        wikis: { type: 'boolean', default: false },
        issues: { type: 'boolean', default: false },
        releases: { type: 'boolean', default: false },
        all: { type: 'boolean', default: false },
        include: { type: 'string', multiple: true, default: [] },
        exclude: { type: 'string', multiple: true, default: [] },
        'no-forks': { type: 'boolean', default: false },
        'no-archived': { type: 'boolean', default: false },
        visibility: { type: 'string', default: 'all' },
        keep: { type: 'string', default: '7' },
        'keep-days': { type: 'string', default: '0' },
        concurrency: { type: 'string', default: '4' },
        force: { type: 'boolean', default: false },
        'dry-run': { type: 'boolean', default: false },
        'api-url': { type: 'string' },
        'token-env': { type: 'string' },
        json: { type: 'boolean', default: false },
        quiet: { type: 'boolean', short: 'q', default: false },
        help: { type: 'boolean', short: 'h', default: false },
        version: { type: 'boolean', short: 'v', default: false },
      },
    });
  } catch (error) {
    throw new UsageError(error.message.replace(/\. To specify a positional argument.*$/s, ''));
  }

  const v = parsed.values;
  if (v.help || v.version) return { help: v.help, version: v.version && !v.help };

  const owners = [...new Set(parsed.positionals.map((o) => o.trim()).filter(Boolean))];
  if (owners.length === 0) throw new UsageError('Give at least one GitHub user or organization name');
  for (const owner of owners) {
    if (!OWNER.test(owner)) throw new UsageError(`"${owner}" is not a valid GitHub user or organization name`);
  }
  if (!['mirror', 'bundle'].includes(v.format)) throw new UsageError('--format must be mirror or bundle');
  if (!['all', 'public', 'private'].includes(v.visibility)) throw new UsageError('--visibility must be all, public or private');

  const apiUrl = (v['api-url'] || env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '');
  if (!/^https?:\/\//.test(apiUrl)) throw new UsageError('--api-url must start with http:// or https://');

  const tokenEnv = v['token-env'];
  if (tokenEnv && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(tokenEnv)) throw new UsageError('--token-env must be an environment variable name');
  const token = (tokenEnv ? env[tokenEnv] : env.GITHUB_TOKEN || env.GH_TOKEN) || '';
  if (tokenEnv && !token) throw new UsageError(`${tokenEnv} is empty or not set`);

  return {
    owners,
    out: v.out || env.GITHUB_BACKUP_DIR || 'github-backup',
    format: v.format,
    wikis: v.wikis || v.all,
    issues: v.issues || v.all,
    releases: v.releases || v.all,
    include: v.include,
    exclude: v.exclude,
    forks: !v['no-forks'],
    archived: !v['no-archived'],
    visibility: v.visibility,
    keep: positiveInt('keep', v.keep),
    keepDays: positiveInt('keep-days', v['keep-days'], { min: 0 }),
    concurrency: Math.min(positiveInt('concurrency', v.concurrency), 32),
    force: v.force,
    dryRun: v['dry-run'],
    apiUrl,
    token: token.trim(),
    json: v.json,
    quiet: v.quiet,
  };
}
