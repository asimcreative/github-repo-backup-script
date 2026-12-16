import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createClient, parseLinkHeader, GitHubError } from '../src/github.js';

// A fetch stand-in: routes map a path (with query) to a handler or response spec.
function fakeFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    const key = u.pathname + u.search;
    calls.push({ url, key, headers: init.headers });
    let route = routes[key] ?? routes[u.pathname];
    if (typeof route === 'function') route = route(calls.length);
    if (route instanceof Error) throw route;
    if (!route) return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    return new Response(JSON.stringify(route.body ?? null), { status: route.status ?? 200, headers: route.headers ?? {} });
  };
  return { fetchImpl, calls };
}

const noSleep = () => {
  const waits = [];
  return { sleep: async (ms) => { waits.push(ms); }, waits };
};

test('parseLinkHeader', () => {
  assert.deepEqual(parseLinkHeader('<https://api.github.com/x?page=2>; rel="next", <https://api.github.com/x?page=5>; rel="last"'), {
    next: 'https://api.github.com/x?page=2',
    last: 'https://api.github.com/x?page=5',
  });
  assert.deepEqual(parseLinkHeader(null), {});
});

test('sends API headers, and the token only as a bearer header', async () => {
  const { fetchImpl, calls } = fakeFetch({ '/users/acme': { body: { login: 'acme', type: 'User' } } });
  await createClient({ apiUrl: 'https://api.example.com/', token: 'tok', fetchImpl }).owner('acme');
  assert.equal(calls[0].url, 'https://api.example.com/users/acme');
  assert.equal(calls[0].headers.authorization, 'Bearer tok');
  assert.equal(calls[0].headers.accept, 'application/vnd.github+json');
  assert.equal(calls[0].headers['x-github-api-version'], '2022-11-28');

  const anon = fakeFetch({ '/users/acme': { body: { login: 'acme', type: 'User' } } });
  await createClient({ fetchImpl: anon.fetchImpl }).owner('acme');
  assert.equal(anon.calls[0].headers.authorization, undefined);
});

test('paginate follows Link: rel="next" until the end', async () => {
  const { fetchImpl, calls } = fakeFetch({
    '/items?per_page=2': { body: [1, 2], headers: { link: '<https://api.github.com/items?per_page=2&page=2>; rel="next"' } },
    '/items?per_page=2&page=2': { body: [3, 4], headers: { link: '<https://api.github.com/items?per_page=2&page=3>; rel="next"' } },
    '/items?per_page=2&page=3': { body: [5] },
  });
  const items = await createClient({ fetchImpl }).paginate('/items?per_page=2');
  assert.deepEqual(items, [1, 2, 3, 4, 5]);
  assert.equal(calls.length, 3);
});

test('listRepos picks the endpoint for organizations, users and yourself', async () => {
  const routes = {
    '/users/acme': { body: { login: 'acme', type: 'Organization' } },
    '/users/jane': { body: { login: 'jane', type: 'User' } },
    '/users/Me': { body: { login: 'me', type: 'User' } },
    '/user': { body: { login: 'me' } },
    '/orgs/acme/repos': { body: [{ name: 'org-repo' }] },
    '/users/jane/repos': { body: [{ name: 'jane-repo' }] },
    '/user/repos': { body: [{ name: 'my-private-repo' }] },
  };
  const { fetchImpl, calls } = fakeFetch(routes);
  const client = createClient({ token: 'tok', fetchImpl });
  assert.equal((await client.listRepos('acme')).repos[0].name, 'org-repo');
  assert.equal((await client.listRepos('jane')).repos[0].name, 'jane-repo');
  assert.equal((await client.listRepos('Me')).repos[0].name, 'my-private-repo');
  assert.ok(calls.some((c) => c.key === '/orgs/acme/repos?type=all&sort=full_name&per_page=100'));
  assert.ok(calls.some((c) => c.key === '/users/jane/repos?type=owner&sort=full_name&per_page=100'));
  assert.ok(calls.some((c) => c.key === '/user/repos?affiliation=owner&visibility=all&sort=full_name&per_page=100'));
  assert.equal(calls.filter((c) => c.key === '/user').length, 1, 'the authenticated user is looked up once');
});

test('without a token /user is never called', async () => {
  const { fetchImpl, calls } = fakeFetch({
    '/users/jane': { body: { login: 'jane', type: 'User' } },
    '/users/jane/repos': { body: [] },
  });
  await createClient({ fetchImpl }).listRepos('jane');
  assert.ok(!calls.some((c) => c.key === '/user'));
});

test('issues and comments pass since for incremental exports', async () => {
  const { fetchImpl, calls } = fakeFetch({ '/repos/acme/app/issues': { body: [] }, '/repos/acme/app/issues/comments': { body: [] } });
  const client = createClient({ fetchImpl });
  await client.listIssues('acme/app', '2026-12-01T00:00:00Z');
  await client.listIssueComments('acme/app');
  assert.equal(calls[0].key, '/repos/acme/app/issues?state=all&sort=updated&direction=asc&per_page=100&since=2026-12-01T00%3A00%3A00Z');
  assert.equal(calls[1].key, '/repos/acme/app/issues/comments?sort=updated&direction=asc&per_page=100');
});

test('waits for the rate limit reset, then retries', async () => {
  const reset = Math.floor(Date.now() / 1000) + 30;
  const { fetchImpl, calls } = fakeFetch({
    '/users/acme': (n) => (n === 1
      ? { status: 403, body: { message: 'API rate limit exceeded' }, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) } }
      : { body: { login: 'acme', type: 'User' } }),
  });
  const { sleep, waits } = noSleep();
  const seen = [];
  const owner = await createClient({ fetchImpl, sleep, onWait: (s) => seen.push(s) }).owner('acme');
  assert.equal(owner.login, 'acme');
  assert.equal(calls.length, 2);
  assert.ok(seen[0] >= 29 && seen[0] <= 32, `waited ${seen[0]}s`);
  assert.equal(waits[0], seen[0] * 1000);
});

test('honours Retry-After for secondary rate limits', async () => {
  const { fetchImpl } = fakeFetch({
    '/users/acme': (n) => (n === 1 ? { status: 429, headers: { 'retry-after': '5' } } : { body: { login: 'acme' } }),
  });
  const { sleep, waits } = noSleep();
  await createClient({ fetchImpl, sleep }).owner('acme');
  assert.deepEqual(waits, [5000]);
});

test('gives up when the rate limit resets too far in the future', async () => {
  const reset = Math.floor(Date.now() / 1000) + 3600;
  const { fetchImpl } = fakeFetch({
    '/users/acme': { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) } },
  });
  await assert.rejects(createClient({ fetchImpl, sleep: async () => {} }).owner('acme'),
    /rate limit reached; it resets in 6[01] minutes\. Set GITHUB_TOKEN/);
});

test('retries server errors and network failures with backoff', async () => {
  const { fetchImpl, calls } = fakeFetch({
    '/users/acme': (n) => (n === 1 ? { status: 502 } : n === 2 ? new TypeError('fetch failed') : { body: { login: 'acme' } }),
  });
  const { sleep, waits } = noSleep();
  await createClient({ fetchImpl, sleep }).owner('acme');
  assert.equal(calls.length, 3);
  assert.deepEqual(waits, [1000, 2000]);
});

test('clear errors for 401, 404, forbidden and repeated failures', async () => {
  const { fetchImpl } = fakeFetch({
    '/users/a': { status: 401, body: { message: 'Bad credentials' } },
    '/users/c': { status: 403, body: { message: 'Resource not accessible by integration' } },
    '/users/d': { status: 500 },
  });
  const client = createClient({ fetchImpl, sleep: async () => {} });
  await assert.rejects(client.owner('a'), (e) => e instanceof GitHubError && e.status === 401 && /rejected the token/.test(e.message));
  await assert.rejects(client.owner('b'), (e) => e.status === 404 && e.message === 'Not found: /users/b');
  await assert.rejects(client.owner('c'), /GitHub API error 403 for \/users\/c: Resource not accessible by integration/);
  await assert.rejects(client.owner('d'), /GitHub API error 500/);
});
