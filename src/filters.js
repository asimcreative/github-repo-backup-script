// Choose which repositories to back up.

/** Convert a simple glob (* and ?) to a case-insensitive RegExp. */
export function globToRegExp(glob) {
  const source = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${source}$`, 'i');
}

/**
 * Split repositories into the ones to back up and the ones skipped, with
 * the reason for each skip. `unmatched` lists the include globs that fit no
 * repository at all, which is usually a typo.
 */
export function selectRepos(repos, { include = [], exclude = [], forks = true, archived = true, visibility = 'all' } = {}) {
  const includes = include.map(globToRegExp);
  const excludes = exclude.map(globToRegExp);
  const selected = [];
  const skipped = [];

  for (const repo of repos) {
    let reason = null;
    if (includes.length && !includes.some((re) => re.test(repo.name))) reason = 'not included';
    else if (excludes.some((re) => re.test(repo.name))) reason = 'excluded';
    else if (!forks && repo.fork) reason = 'fork';
    else if (!archived && repo.archived) reason = 'archived';
    else if (visibility === 'public' && repo.private) reason = 'private';
    else if (visibility === 'private' && !repo.private) reason = 'public';

    if (reason) skipped.push({ name: repo.name, reason });
    else selected.push(repo);
  }

  selected.sort((a, b) => a.name.localeCompare(b.name));
  const unmatched = include.filter((glob, i) => !repos.some((repo) => includes[i].test(repo.name)));
  return { selected, skipped, unmatched };
}
