// Minimal GitHub REST API client on top of fetch: pagination through the
// Link header, retries for server errors, and waiting out rate limits.

export class GitHubError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.name = 'GitHubError';
    this.status = status;
  }
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Parse an RFC 8288 Link header into { next: url, last: url, ... }. */
export function parseLinkHeader(header) {
  const links = {};
  if (!header) return links;
  for (const part of header.split(',')) {
    const match = part.match(/<([^>]+)>\s*;\s*rel="?([^";]+)"?/);
    if (match) links[match[2]] = match[1];
  }
  return links;
}

export function createClient({
  apiUrl = 'https://api.github.com',
  token = '',
  fetchImpl = globalThis.fetch,
  sleep = defaultSleep,
  maxRetries = 3,
  maxRateLimitWait = 15 * 60,
  userAgent = 'github-repo-backup-script',
  onWait = () => {},
} = {}) {
  const base = apiUrl.replace(/\/+$/, '');

  function headers() {
    const h = {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': userAgent,
    };
    if (token) h.authorization = `Bearer ${token}`;
    return h;
  }

  async function rateLimitDelay(response) {
    const retryAfter = response.headers.get('retry-after');
    if (retryAfter && /^\d+$/.test(retryAfter)) return Number(retryAfter);
    if (response.headers.get('x-ratelimit-remaining') === '0') {
      const reset = Number(response.headers.get('x-ratelimit-reset'));
      if (reset) return Math.max(1, reset - Math.floor(Date.now() / 1000) + 1);
    }
    return null;
  }

  async function request(pathOrUrl) {
    const url = /^https?:\/\//.test(pathOrUrl) ? pathOrUrl : `${base}${pathOrUrl}`;
    let attempt = 0;
    for (;;) {
      let response;
      try {
        response = await fetchImpl(url, { headers: headers() });
      } catch (error) {
        if (attempt++ < maxRetries) {
          await sleep(1000 * 2 ** (attempt - 1));
          continue;
        }
        throw new GitHubError(`Cannot reach ${url}: ${error.cause?.code || error.message}`);
      }

      if (response.ok) {
        const text = await response.text();
        return { data: text ? JSON.parse(text) : null, headers: response.headers };
      }

      if (response.status === 403 || response.status === 429) {
        const wait = await rateLimitDelay(response);
        if (wait !== null) {
          if (wait > maxRateLimitWait) {
            throw new GitHubError(`GitHub rate limit reached; it resets in ${Math.ceil(wait / 60)} minutes. ${token ? '' : 'Set GITHUB_TOKEN for 5,000 requests an hour instead of 60.'}`.trim(), response.status);
          }
          onWait(wait);
          await sleep(wait * 1000);
          continue;
        }
      }

      if (response.status >= 500 && attempt++ < maxRetries) {
        await sleep(1000 * 2 ** (attempt - 1));
        continue;
      }

      let detail = '';
      try {
        detail = (await response.json()).message || '';
      } catch {
        // not JSON
      }
      const path = url.slice(base.length) || url;
      if (response.status === 401) throw new GitHubError(`GitHub rejected the token (401 ${detail || 'Bad credentials'})`, 401);
      if (response.status === 404) throw new GitHubError(`Not found: ${path}`, 404);
      throw new GitHubError(`GitHub API error ${response.status} for ${path}${detail ? `: ${detail}` : ''}`, response.status);
    }
  }

  /** Every item of a paginated list endpoint. */
  async function paginate(path) {
    const items = [];
    let next = path;
    while (next) {
      const { data, headers: h } = await request(next);
      if (!Array.isArray(data)) throw new GitHubError(`Expected a list from ${path}`);
      items.push(...data);
      next = parseLinkHeader(h.get('link')).next || null;
    }
    return items;
  }

  let me;
  async function authenticatedUser() {
    if (!token) return null;
    if (me === undefined) me = (await request('/user')).data;
    return me;
  }

  const enc = encodeURIComponent;

  return {
    request,
    paginate,
    authenticatedUser,

    /** { login, type: 'User' | 'Organization' } */
    async owner(name) {
      return (await request(`/users/${enc(name)}`)).data;
    },

    /**
     * All repositories owned by a user or organization. With a token, your
     * own private repositories (and an organization's, if you are a member)
     * are included.
     */
    async listRepos(name) {
      const owner = await this.owner(name);
      const self = await authenticatedUser();
      let path;
      if (self && self.login.toLowerCase() === owner.login.toLowerCase()) {
        path = '/user/repos?affiliation=owner&visibility=all&sort=full_name&per_page=100';
      } else if (owner.type === 'Organization') {
        path = `/orgs/${enc(owner.login)}/repos?type=all&sort=full_name&per_page=100`;
      } else {
        path = `/users/${enc(owner.login)}/repos?type=owner&sort=full_name&per_page=100`;
      }
      const repos = await paginate(path);
      return { owner, repos };
    },

    listIssues(fullName, since) {
      const q = since ? `&since=${enc(since)}` : '';
      return paginate(`/repos/${fullName}/issues?state=all&sort=updated&direction=asc&per_page=100${q}`);
    },

    listIssueComments(fullName, since) {
      const q = since ? `&since=${enc(since)}` : '';
      return paginate(`/repos/${fullName}/issues/comments?sort=updated&direction=asc&per_page=100${q}`);
    },

    listReleases(fullName) {
      return paginate(`/repos/${fullName}/releases?per_page=100`);
    },
  };
}
