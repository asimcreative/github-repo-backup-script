# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## 1.1.2 - 2026-12-31

Published from GitHub Actions with npm provenance, so npm shows where and how this version was built.

## 1.1.1 - 2026-12-31

Published to npm as `@asimcreative/github-repo-backup-script`.

### Fixed

- A bundle just under 1 MB (or 1 GB) was reported as `1024.0 KB` (or `1024.0 MB`). The size now moves up to the next unit, so it reads `1.0 MB`.

## 1.1.0 - 2026-12-21

### Changed

- README: the restore command pushes branches and tags (`refs/heads/*` and `refs/tags/*`) instead of using `git push --mirror`, which fails against GitHub because the mirror's pull request refs (`refs/pull/*`) are rejected as hidden refs.

### Fixed

- After the default branch was renamed on GitHub (for example `master` to `main`), the mirror's `HEAD` still named the old branch, so cloning the mirror or a new bundle warned about a nonexistent ref and checked out no files. `HEAD` now follows the repository's default branch on every run.

### Added

- A warning when an `--include` glob matches no repository, also with `--quiet`. Before, a typo such as `--include webiste` in a cron job backed up nothing and still ended with exit code 0 and no message. The report lists them as `unmatchedIncludes`.

## 1.0.1 - 2026-12-16

### Changed

- README: the force-push claim is now accurate. The default mirror mode follows GitHub (`git fetch --prune`), so it does not keep history that was force-pushed away; only `--format bundle` keeps older states, for as long as `--keep` / `--keep-days` retain them. A new "Choosing a mode" section compares the two and recommends bundles.
- README: the static "tests" badge is replaced by a plain note on how to run the tests.

## 1.0.0 - 2026-12-16

First public release.

### Added

- `github-repo-backup` CLI for one or more GitHub users or organizations.
- Repository listing through the REST API with pagination: your own repositories (private included) via `/user/repos`, organizations via `/orgs/{org}/repos`, other users via `/users/{user}/repos`.
- Incremental `git clone --mirror` backups: repositories whose `pushed_at` did not change are skipped, others are updated with `git fetch --prune`.
- `--format bundle`: verified, dated git bundles written only when refs changed, with rotation by count (`--keep`) and age (`--keep-days`).
- `--wikis`, `--issues` (issues, pull requests and comments, fetched with `since` and merged) and `--releases` exports.
- Filters: `--include`, `--exclude`, `--no-forks`, `--no-archived`, `--visibility`.
- Token from `GITHUB_TOKEN`, `GH_TOKEN` or `--token-env`, passed to git as an HTTP header through `GIT_CONFIG_*` variables and redacted from errors.
- Rate limit waits, `Retry-After` support and retries for server errors.
- `report.json` per owner, `--json`, `--quiet`, `--dry-run`, exit codes.
- GitHub Enterprise Server support with `--api-url`.
