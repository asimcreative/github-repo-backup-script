# github-repo-backup-script: back up all GitHub repositories of a user or organization

github-repo-backup-script is a free, open-source Node.js command-line script for developers, teams and organizations that backs up every GitHub repository of a user or organization, public and private, as incremental git mirror clones or dated git bundles, with wikis, issues, pull requests and releases saved as JSON. Zero dependencies, made for cron. Built by [Muhammad Asim Saleem](https://www.asimsaleem.dev).

```bash
npx @asimcreative/github-repo-backup-script --help
```

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Node.js 22+](https://img.shields.io/badge/node-%3E%3D22-339933?logo=node.js&logoColor=white)
![Dependencies: 0](https://img.shields.io/badge/dependencies-0-brightgreen)
[![CI](https://github.com/asimcreative/github-repo-backup-script/actions/workflows/ci.yml/badge.svg)](https://github.com/asimcreative/github-repo-backup-script/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@asimcreative/github-repo-backup-script.svg)](https://www.npmjs.com/package/@asimcreative/github-repo-backup-script)

## Sample output

A real run without a token against three public repositories of the `asimcreative` account, as dated bundles with wikis and releases:

```text
$ github-repo-backup asimcreative --include pkr-amount --include urdu-number-format --include tiny-toast --format bundle --wikis --releases
No GITHUB_TOKEN set: backing up public repositories only (60 API requests an hour).
asimcreative: 122 repositories, 3 to back up, 119 skipped
[1/3] asimcreative/urdu-number-format: cloned, bundle 144.1 KB, 2 releases
[2/3] asimcreative/pkr-amount: cloned, bundle 22.9 KB, 2 releases
[3/3] asimcreative/tiny-toast: cloned, bundle 188.0 KB, 2 releases
Done: 3 repositories (3 cloned, 0 updated, 0 unchanged), 0 failed. Backup folder: ./github-backup
```

Running the same command again fetches nothing, because GitHub reports no new pushes:

```text
[1/3] asimcreative/urdu-number-format: unchanged, bundle unchanged, 2 releases
[2/3] asimcreative/pkr-amount: unchanged, bundle unchanged, 2 releases
[3/3] asimcreative/tiny-toast: unchanged, bundle unchanged, 2 releases
Done: 3 repositories (0 cloned, 0 updated, 3 unchanged), 0 failed. Backup folder: ./github-backup
```

## Why

GitHub is reliable, but your code is still in one place. Accounts get locked, an organization owner deletes the wrong repository, a token leaks and someone force-pushes over `main`. A backup you control, on your own server or NAS, protects you against these, as long as you pick the right mode: a mirror follows GitHub, so only dated bundles keep the history from before a force-push (see [Choosing a mode](#choosing-a-mode)). Most backup scripts only `git clone`: they miss private repositories, wikis, issues and releases, re-download everything every night, and never clean up. This one does not.

## Features

- **All repositories of users and organizations**, several owners per run. Without a token: public repositories. With `GITHUB_TOKEN`: also private ones you can read (your own via `/user/repos`, organizations you belong to).
- **Mirror clones** (`git clone --mirror`): every branch, tag and pull request ref. Updated in place with `git fetch --prune`, so a mirror always matches GitHub, force-pushes included. Use bundles to keep older states.
- **Incremental**: a repository whose `pushed_at` has not changed since the last run is not fetched at all, bundles are only written when refs changed, and issues are fetched with `since=` and merged. A nightly run over 200 repositories takes seconds.
- **Bundles** (`--format bundle`): one verified `.bundle` file per repository per change, dated, easy to copy offsite or to S3, restorable with a plain `git clone`. Rotation by count (`--keep`) and age (`--keep-days`).
- **Wikis** as mirrors (and bundles), skipped quietly when a wiki has no pages.
- **Issues, pull requests, comments and releases** as JSON via the REST API.
- **Safe token handling**: read only from the environment, sent to git as an HTTP header through `GIT_CONFIG_*` variables. It is never in a clone URL, never saved in a mirror's config, never in logs (tested).
- **Crash safe**: clones and bundles are written to `.partial` files and renamed when complete; state is saved after every repository.
- **Polite to the API**: follows pagination, waits for rate limit resets, honours `Retry-After`, retries 5xx with backoff.
- **Filters**: `--include`/`--exclude` globs, `--no-forks`, `--no-archived`, `--visibility public|private`.
- **Cron friendly**: exit code `0`/`1`/`2`, `--quiet`, `--json` report, and `report.json` written next to the backup.
- Works with **GitHub Enterprise Server** through `--api-url`.

## Choosing a mode

| | `--format mirror` (default) | `--format bundle` (recommended) |
| --- | --- | --- |
| What is stored | One bare mirror per repository | The same mirror, plus a dated `.bundle` file each time the refs changed |
| Repository deleted on GitHub | Kept: the mirror stays on disk | Kept |
| Branch force-pushed or deleted on GitHub | **Not protected.** The next run updates the mirror with `git fetch --prune`, so the mirror matches GitHub again and the old commits are no longer reachable | Protected while an older bundle is kept: each bundle is a full snapshot of every ref at that time |
| Disk space | About the size of the repositories | Plus one full copy per kept bundle |

So the mirror is a copy of what GitHub has **now**. If you need to undo a force-push, a deleted branch or a deleted tag, use `--format bundle`, and set `--keep` and `--keep-days` so the bundles reach back far enough: with the default `--keep 7`, a repository that changes every day keeps about a week of history, and bundles that rotate out are deleted. Copy the bundles offsite if the backup server itself is a risk.

## Install

Needs Node.js 22+ and git 2.31+.

Run it once without installing, here backing up one public repository into `./github-backup`:

```bash
npx @asimcreative/github-repo-backup-script asimcreative --include pakistan-validators -o github-backup
```

Install the `github-repo-backup` command globally:

```bash
npm install -g @asimcreative/github-repo-backup-script
github-repo-backup --help
```

Or run it from a clone:

```bash
git clone https://github.com/asimcreative/github-repo-backup-script.git
cd github-repo-backup-script
node bin/github-repo-backup.js --help
npm link            # optional: then run github-repo-backup anywhere
```

It has no npm dependencies: the script uses only Node's standard library (`fetch`, `node:child_process`, `node:fs`).

## Usage

```bash
# Public repositories of a user
github-repo-backup octocat

# Everything of an organization, private included, with wikis, issues and releases
export GITHUB_TOKEN=github_pat_xxx
github-repo-backup acme --all --out /backups/github

# Dated bundles, keep the last 14, never older than 90 days
github-repo-backup acme --format bundle --keep 14 --keep-days 90

# Only some repositories, no forks
github-repo-backup acme --include "api-*" --include website --exclude "*-old" --no-forks

# See what would be backed up
github-repo-backup acme jane --dry-run
```

### Options

| Option | Default | Description |
| --- | --- | --- |
| `--format mirror\|bundle` | `mirror` | `bundle` also writes a dated `.bundle` per repository when it changed |
| `--wikis` | off | Back up wikis |
| `--issues` | off | Issues, pull requests and comments as JSON |
| `--releases` | off | Releases as JSON |
| `--all` | | `--wikis --issues --releases` |
| `--include <glob>` | all | Only matching names (repeatable, `*` and `?`, case-insensitive). A glob that matches no repository prints a warning, even with `--quiet` |
| `--exclude <glob>` | none | Skip matching names (repeatable) |
| `--no-forks` | | Skip forks |
| `--no-archived` | | Skip archived repositories |
| `--visibility` | `all` | `all`, `public` or `private` |
| `-o, --out <dir>` | `github-backup` | Backup folder, or `$GITHUB_BACKUP_DIR` |
| `--keep <n>` | `7` | Bundles kept per repository |
| `--keep-days <n>` | `0` (off) | Delete bundles older than n days (the newest always stays) |
| `--concurrency <n>` | `4` | Repositories processed at once (max 32) |
| `--force` | | Fetch everything, even if GitHub reports no push |
| `--dry-run` | | List repositories and exit |
| `--api-url <url>` | `https://api.github.com` | GitHub Enterprise: `https://ghe.example.com/api/v3`, or `$GITHUB_API_URL` |
| `--token-env <NAME>` | | Read the token from `NAME` instead of `GITHUB_TOKEN`/`GH_TOKEN` |
| `--json` | | Print the report as JSON |
| `-q, --quiet` | | Only failures, warnings and the summary |

There is deliberately no `--token` flag: tokens on the command line end up in shell history and the process list.

### The token

Create a [fine-grained personal access token](https://github.com/settings/personal-access-tokens/new) with **read-only** access:

- Repository access: all repositories (of the user or organization)
- Permissions: **Contents: read**, **Metadata: read**, and for `--issues` **Issues: read** and **Pull requests: read**

A classic token with the `repo` scope also works (add `read:org` for organization repositories). Without a token you get public repositories only and 60 API requests an hour, which is not enough for `--issues` on more than a few repositories.

## What ends up on disk

```text
github-backup/
  acme/
    repos/api.git/                   bare mirror (all branches, tags, PR refs)
    wikis/api.wiki.git/              wiki mirror
    bundles/api/api-20261216-023000.bundle
    bundles/api/api.wiki-20261216-023000.bundle
    metadata/api/repo.json           repository data from the API
    metadata/api/issues.json         issues and pull requests
    metadata/api/comments.json       issue and pull request comments
    metadata/api/releases.json       releases
    report.json                      what the last run did
    .backup-state.json               used for incremental runs
```

A repository that was renamed or deleted on GitHub is **never deleted** from the backup; the run lists it as "no longer listed on GitHub".

## Restore

```bash
# From a mirror: push all branches and tags to a new empty repository
git -C github-backup/acme/repos/api.git push https://github.com/acme/api-restored.git 'refs/heads/*:refs/heads/*' 'refs/tags/*:refs/tags/*'

# From a bundle: it is a normal git remote
git clone github-backup/acme/bundles/api/api-20261216-023000.bundle api
git bundle verify github-backup/acme/bundles/api/api-20261216-023000.bundle   # run inside any git repository
```

Do not use `git push --mirror` to restore to GitHub. The mirror also holds the pull request refs (`refs/pull/*`), which GitHub does not accept in a push, so `--mirror` reports `! [remote rejected] refs/pull/1/head -> refs/pull/1/head (deny updating a hidden ref)` for each of them and exits with an error, even though branches and tags were pushed. The command above pushes only branches and tags.

## Schedule it

**cron** (Linux, macOS), nightly at 02:30 with a log:

```text
30 2 * * * GITHUB_TOKEN=github_pat_xxx /usr/bin/node /opt/github-repo-backup-script/bin/github-repo-backup.js acme --all --format bundle --out /backups/github --quiet >> /var/log/github-backup.log 2>&1
```

Better: keep the token in a file only you can read and load it in a small wrapper script:

```bash
#!/usr/bin/env bash
set -a; . /home/backup/.github-backup.env; set +a   # GITHUB_TOKEN=...
exec /usr/bin/node /opt/github-repo-backup-script/bin/github-repo-backup.js acme --all --format bundle --out /backups/github --quiet
```

**systemd timer**:

```ini
# /etc/systemd/system/github-backup.service
[Service]
Type=oneshot
User=backup
EnvironmentFile=/home/backup/.github-backup.env
ExecStart=/usr/bin/node /opt/github-repo-backup-script/bin/github-repo-backup.js acme --all --format bundle --out /backups/github --quiet

# /etc/systemd/system/github-backup.timer
[Timer]
OnCalendar=*-*-* 02:30
Persistent=true

[Install]
WantedBy=timers.target
```

**Windows Task Scheduler**: run `node.exe` with `C:\tools\github-repo-backup-script\bin\github-repo-backup.js acme --out D:\Backups\GitHub` and set `GITHUB_TOKEN` as a user environment variable.

Exit codes: `0` everything backed up, `1` one or more repositories (or owners) failed, `2` usage error, bad token or git missing.

## Use it from code

```js
import { createClient, backupOwner, parseOptions } from './src/index.js';

const opts = parseOptions(['acme', '--format', 'bundle', '--wikis'], process.env);
const client = createClient({ token: opts.token });
const report = await backupOwner('acme', { opts, client });
console.log(report.repos.filter((r) => r.status === 'failed'));
```

## FAQ

### Does it need a GitHub token?

No, not for public repositories: without a token it backs up the public repositories of any user or organization, with a limit of 60 API requests an hour. A read-only `GITHUB_TOKEN` adds private repositories and enough API requests for `--issues` (see [The token](#the-token)).

### Does it back up pull requests?

The mirror contains every pull request's commits (`refs/pull/*`). With `--issues`, pull request titles, descriptions, state and comments are in `issues.json` (entries with a `pull_request` key) and `comments.json`. Review comments on code lines are not included.

### Does it download release assets?

No, only release data (names, notes, tags, asset names and URLs). Assets can be large; the tag and source are in the mirror.

### How much space does it need?

About the size of your repositories once (mirrors). Bundles add a full copy per kept version, so `--keep 7` on a changing repository stores up to seven copies; unchanged repositories get no new bundle.

### Does it back up Git LFS files?

LFS objects are not part of a mirror clone. Run `git lfs fetch --all` in a mirror if you need them.

### Can I back up repositories I collaborate on but do not own?

Pass the owner's name: with a token that can read them they are listed like any other repository.

## Development

```bash
npm test
```

The tests run the real CLI against a fake GitHub API (`node:http` on `127.0.0.1`) and bare repositories created in a temporary folder, including wikis, pagination, private repositories, rate limits, a broken repository, rotation and a check that the token never reaches the disk. They never contact github.com.

## License

[MIT](LICENSE) © 2026 Muhammad Asim Saleem.

Built by [Asim Saleem](https://www.asimsaleem.dev), Laravel and PHP developer in Karachi.
