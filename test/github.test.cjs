const assert = require('node:assert/strict');
const { test } = require('node:test');
const { GithubClient, groupRunsByWorkflow, isActiveRun, matchesSource, mergePulls, parseGithubRemote, resolveBranchSource } = require('../dist/core/github');

test('should allow canonical GitHub remotes and reject unrelated hosts or remote helpers', () => {
  for (const remote of ['git@github.com:Owner/Repo.git', 'https://github.com/Owner/Repo', 'ssh://git@github.com/Owner/Repo']) {
    assert.equal(parseGithubRemote(remote).key, 'owner/repo');
  }
  for (const remote of ['https://github.com.example/Owner/Repo', 'ext::anything', 'https://github.com@other.test/Owner/Repo']) {
    assert.equal(parseGithubRemote(remote), undefined);
  }
});

test('should use the upstream branch and exclude the same branch name in another fork', () => {
  const repo = {
    remotes: [{ name: 'origin', url: 'https://github.com/company/repo' }, { name: 'fork', url: 'git@github.com:alice/repo.git' }],
    tracking: []
  };
  assert.throws(() => resolveBranchSource(repo, { name: 'local' }), /Multiple GitHub remotes/);
  const source = resolveBranchSource(repo, { name: 'local', upstream: 'refs/remotes/fork/feature/login' });
  assert.equal(source.branch, 'feature/login');
  assert.equal(matchesSource({ head: { branch: 'feature/login', repository: parseGithubRemote('git@github.com:alice/repo.git') } }, source), true);
  assert.equal(matchesSource({ head: { branch: 'feature/login', repository: parseGithubRemote('git@github.com:bob/repo.git') } }, source), false);
});

test('should discover a fork parent and reuse paginated results filtered by the source branch', async t => {
  const fork = parseGithubRemote('git@github.com:alice/repo.git');
  const calls = [];
  const mockPull = {
    number: 42, title: 'Feature', state: 'open',
    head: { ref: 'topic', repo: { full_name: 'alice/repo' } }, base: { ref: 'main' }
  };
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    calls.push(url.href);
    assert.equal(url.origin, 'https://api.github.com');
    assert.equal(options.redirect, 'manual');
    if (url.pathname === '/repos/alice/repo') {
      return Response.json({ parent: { full_name: 'company/repo' } });
    }
    assert.equal(url.pathname, '/repos/company/repo/pulls');
    assert.equal(url.searchParams.get('head'), 'alice:feature/topic');
    return Response.json(url.searchParams.get('page') === '1' ? Array(100).fill(mockPull) : [mockPull]);
  });
  const client = new GithubClient('test-token');
  const [source, parent] = await client.targets(fork);
  assert.deepEqual([source.key, parent.key], ['alice/repo', 'company/repo']);
  const branch = { repository: fork, branch: 'feature/topic' };
  const [first, second] = await Promise.all([client.pulls(parent, 'open', branch), client.pulls(parent, 'open', branch)]);
  assert.equal(first, second);
  assert.equal(first.length, 101);
  assert.equal(calls.length, 3);
});

test('should follow a GitHub rename redirect and match pull requests under the new name', async t => {
  const renamed = parseGithubRemote('https://github.com/company/old_name.git');
  const pr = { number: 387, title: 'Feature', state: 'open', head: { ref: 'topic', repo: { full_name: 'company/new-name' } }, base: { ref: 'main' } };
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input);
    if (url.pathname === '/repos/company/old_name') {
      return new Response(null, { status: 301, headers: { location: 'https://api.github.com/repositories/7' } });
    }
    if (url.pathname === '/repositories/7') { return Response.json({ full_name: 'company/new-name' }); }
    assert.equal(url.pathname, '/repos/company/new-name/pulls');
    assert.equal(url.searchParams.get('head'), 'company:topic');
    return Response.json([pr]);
  });
  const client = new GithubClient('test-token');
  const [current] = await client.targets(renamed);
  assert.equal(current.key, 'company/new-name');
  const source = { repository: current, branch: 'topic' };
  const [found] = await client.pulls(current, 'all', source);
  assert.equal(matchesSource(found, source), true);

  t.mock.method(globalThis, 'fetch', async () =>
    new Response(null, { status: 302, headers: { location: 'https://example.test/steal' } }));
  await assert.rejects(new GithubClient('test-token').targets(renamed), /unexpected redirect/);
});

test('should retry a dropped connection and report the network cause after repeated failures', async t => {
  const target = parseGithubRemote('https://github.com/company/repo');
  const branch = { repository: target, branch: 'topic' };
  const dropped = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    if (calls === 1) { throw dropped(); }
    return Response.json([]);
  });
  assert.deepEqual(await new GithubClient('test-token').pulls(target, 'all', branch), []);
  assert.equal(calls, 2);

  calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; throw dropped(); });
  await assert.rejects(new GithubClient('test-token').pulls(target, 'all', branch), /Network error: ECONNRESET/);
  assert.equal(calls, 3);
});

test('should list every run on a pull request branch newest first across pages', async t => {
  const target = parseGithubRemote('https://github.com/company/repo');
  const branch = 'feature/a b';
  const run = (id, workflow, status, conclusion, html) => ({
    id, name: `wf${workflow}`, workflow_id: workflow, status, conclusion, run_number: id, event: 'push',
    created_at: `2026-01-01T00:00:0${id}Z`, html_url: html ?? `https://github.com/company/repo/actions/runs/${id}`
  });
  const filler = Array.from({ length: 98 }, (_, index) => ({ ...run(1, 2, 'completed', 'success'), id: 1000 + index, created_at: '2025-01-01T00:00:00Z' }));
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input);
    if (url.pathname === '/repos/company/repo/actions/workflows') {
      return Response.json({ total_count: 2, workflows: [{ id: 1, name: 'Lint' }, { id: 2, name: 'Build and Test' }] });
    }
    assert.equal(url.pathname, '/repos/company/repo/actions/runs');
    assert.equal(url.searchParams.get('branch'), branch);
    return Response.json({ workflow_runs: url.searchParams.get('page') === '1'
      ? [run(3, 2, 'in_progress', null), run(2, 1, 'completed', 'failure', 'javascript:alert(1)'), ...filler]
      : [run(1, 2, 'completed', 'success')] });
  });
  const runs = await new GithubClient('test-token').runs(target, branch);
  assert.equal(runs.length, 101);
  assert.deepEqual(runs.slice(0, 3).map(entry => [entry.name, entry.workflowName, entry.status, entry.conclusion, entry.number, entry.event]),
    [['wf2', 'Build and Test', 'in_progress', null, 3, 'push'], ['wf1', 'Lint', 'completed', 'failure', 2, 'push'], ['wf2', 'Build and Test', 'completed', 'success', 1, 'push']]);
  assert.equal(runs[1].url, 'https://github.com/company/repo/actions/runs/2');
  assert.deepEqual(runs.slice(0, 3).map(entry => entry.workflowId), [2, 1, 2]);
  await assert.rejects(new GithubClient('test-token').runs(target, ''), /no head branch/);
});

test('should fetch remaining run pages in parallel when the response includes total_count', async t => {
  const target = parseGithubRemote('https://github.com/company/repo');
  const run = (id, createdAt) => ({ id, name: 'CI', workflow_id: 1, status: 'completed', conclusion: 'success', run_number: id, event: 'push', created_at: createdAt });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input);
    if (url.pathname === '/repos/company/repo/actions/workflows') {
      return Response.json({ total_count: 1, workflows: [{ id: 1, name: 'Continuous Integration' }] });
    }
    assert.equal(url.pathname, '/repos/company/repo/actions/runs');
    const page = Number(url.searchParams.get('page'));
    calls.push(page);
    if (page === 1) {
      return Response.json({ total_count: 205, workflow_runs: Array.from({ length: 100 }, (_, index) => run(1000 + index, `2026-01-01T00:00:${String(index).padStart(2, '0')}Z`)) });
    }
    if (page === 2) {
      return Response.json({ total_count: 205, workflow_runs: Array.from({ length: 100 }, (_, index) => run(2000 + index, `2026-01-02T00:00:${String(index).padStart(2, '0')}Z`)) });
    }
    return Response.json({ total_count: 205, workflow_runs: Array.from({ length: 5 }, (_, index) => run(3000 + index, `2026-01-03T00:00:0${index}Z`)) });
  });
  const runs = await new GithubClient('test-token').runs(target, 'topic');
  assert.deepEqual(calls, [1, 2, 3]);
  assert.equal(runs.length, 205);
  assert.equal(runs[0].id, 3004);
  assert.equal(runs[0].workflowName, 'Continuous Integration');
  assert.equal(runs[runs.length - 1].id, 1000);
});

test('should fall back to run names when workflow metadata cannot be read', async t => {
  const target = parseGithubRemote('https://github.com/company/repo');
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input);
    if (url.pathname === '/repos/company/repo/actions/workflows') { return new Response('forbidden', { status: 403 }); }
    return Response.json({ workflow_runs: [{
      id: 7, name: 'Custom run title', workflow_id: 9, status: 'completed', conclusion: 'success', run_number: 7,
      event: 'pull_request', created_at: '2026-01-01T00:00:00Z', html_url: 'https://github.com/company/repo/actions/runs/7'
    }] });
  });
  const runs = await new GithubClient('test-token').runs(target, 'topic');
  assert.equal(runs.length, 1);
  assert.equal(runs[0].workflowName, undefined);
  assert.equal(runs[0].name, 'Custom run title');
  assert.equal(runs[0].url, 'https://github.com/company/repo/actions/runs/7');
});

test('should group runs by workflow id using the workflow name, sort workflows by name and only poll unfinished runs', () => {
  const run = (id, workflowId, name, status, conclusion, createdAt, workflowName) => ({
    id, workflowId, name, workflowName, status, conclusion, number: id, event: 'push', createdAt, url: `https://github.com/company/repo/actions/runs/${id}`
  });
  const groups = groupRunsByWorkflow([
    run(1, 10, 'Old build display title', 'completed', 'success', '2026-01-01T00:00:01Z', 'Build'),
    run(2, 20, 'Tests', 'queued', null, '2026-01-01T00:00:03Z'),
    run(3, 10, 'PR #42 build title', 'in_progress', null, '2026-01-01T00:00:04Z', 'Build'),
    run(4, 20, 'Tests', 'completed', 'failure', '2026-01-01T00:00:02Z'),
    run(5, 30, 'Deploy', 'completed', 'success', '2026-01-01T00:00:00Z')
  ]);
  assert.deepEqual(groups.map(group => [group.workflowId, group.name, group.runs.map(item => item.id)]), [
    [10, 'Build', [3, 1]],
    [30, 'Deploy', [5]],
    [20, 'Tests', [2, 4]]
  ]);
  assert.equal(groups[0].runs.some(isActiveRun), true);
  assert.equal(groups[1].runs.some(isActiveRun), false);
  assert.equal(groups[2].runs.some(isActiveRun), true);
  assert.equal(isActiveRun(groups[1].runs[0]), false);
});

test('should merge the same pull request found from several worktrees into one entry', () => {
  const target = parseGithubRemote('https://github.com/company/repo');
  const other = parseGithubRemote('https://github.com/company/other');
  const pr = number => ({ number, target, head: { branch: 'topic' } });
  const merged = mergePulls([
    { pr: pr(7), repo: 'repo' }, { pr: pr(7), repo: 'repo-worktree' }, { pr: pr(7), repo: 'repo' },
    { pr: pr(9), repo: 'repo' }, { pr: { number: 7, target: other, head: { branch: 'topic' } }, repo: 'other' }
  ]);
  assert.deepEqual(merged.map(entry => [entry.pr.target.key, entry.pr.number, entry.repos]), [
    ['company/other', 7, ['other']], ['company/repo', 9, ['repo']], ['company/repo', 7, ['repo', 'repo-worktree']]
  ]);
});

test('should share repository targets across clients and consume a prefetched PR list once', async t => {
  const target = parseGithubRemote('https://github.com/company/repo');
  const branch = { repository: target, branch: 'topic' };
  const calls = [];
  const pr = {
    number: 5, title: 'Prefetched', state: 'open',
    head: { ref: 'topic', sha: 'a'.repeat(40), repo: { full_name: 'company/repo' } },
    base: { ref: 'main' }, html_url: 'https://github.com/company/repo/pull/5'
  };
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input);
    calls.push(url.pathname);
    if (url.pathname === '/repos/company/repo') { return Response.json({ full_name: 'company/repo' }); }
    assert.equal(url.pathname, '/repos/company/repo/pulls');
    return Response.json([pr]);
  });
  const cache = { targets: new Map(), prefetchedPulls: new Map() };
  const prefetch = new GithubClient('test-token', undefined, undefined, cache, 'prefetch');
  await prefetch.targets(target);
  const prefetched = await prefetch.pulls(target, 'open', branch);
  assert.equal(prefetched.length, 1);
  const pullsBefore = calls.filter(path => path.endsWith('/pulls')).length;

  const consumer = new GithubClient('test-token', undefined, undefined, cache, 'consume');
  assert.deepEqual(await consumer.pulls(target, 'open', branch), prefetched);
  assert.equal(calls.filter(path => path.endsWith('/pulls')).length, pullsBefore, 'The immediate list query must reuse the prefetched response.');
  // 再次列表查询不复用旧结果；共享的仓库目标信息仍然命中缓存。
  const fresh = new GithubClient('test-token', undefined, undefined, cache, 'consume');
  assert.equal((await fresh.pulls(target, 'open', branch)).length, 1);
  assert.equal(calls.filter(path => path.endsWith('/pulls')).length, pullsBefore + 1);
  await fresh.targets(target);
  assert.equal(calls.filter(path => path === '/repos/company/repo').length, 1);
});

test('should provide the sorted first run page while later pages are still loading', async t => {
  const target = parseGithubRemote('https://github.com/company/repo');
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input);
    if (url.pathname === '/repos/company/repo/actions/workflows') {
      return Response.json({ total_count: 1, workflows: [{ id: 7, name: 'CI Pipeline' }] });
    }
    assert.equal(url.pathname, '/repos/company/repo/actions/runs');
    const page = Number(url.searchParams.get('page'));
    const makeRun = id => ({
      id, name: 'CI', workflow_id: 7, status: 'completed', conclusion: 'success',
      run_number: id, event: 'push', created_at: new Date(1_700_000_000_000 + id * 1000).toISOString(), html_url: `https://github.com/company/repo/actions/runs/${id}`
    });
    if (page === 1) { return Response.json({ total_count: 150, workflow_runs: Array.from({ length: 100 }, (_, index) => makeRun(index + 1)) }); }
    return Response.json({ total_count: 150, workflow_runs: Array.from({ length: 50 }, (_, index) => makeRun(index + 101)) });
  });
  const partial = [];
  const runs = await new GithubClient('test-token').runs(target, 'topic', page => partial.push(page.map(run => run.id)));
  assert.equal(partial.length, 1);
  assert.equal(partial[0].length, 100);
  assert.equal(partial[0][0], 100);
  assert.equal(runs.length, 150);
  assert.equal(runs[0].id, 150);
});

test('should retry transient GitHub statuses honoring Retry-After', async t => {
  const target = parseGithubRemote('https://github.com/company/repo');
  const branch = { repository: target, branch: 'topic' };
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    if (calls === 1) { return new Response('busy', { status: 503, headers: { 'retry-after': '0' } }); }
    return Response.json([]);
  });
  assert.deepEqual(await new GithubClient('test-token').pulls(target, 'all', branch), []);
  assert.equal(calls, 2);

  calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return new Response('busy', { status: 503, headers: { 'retry-after': '0' } });
  });
  await assert.rejects(new GithubClient('test-token').pulls(target, 'all', branch), /GitHub 503: request failed/);
  assert.equal(calls, 3);
});

test('should retry HTTP 500 and local timeout failures', async t => {
  const target = parseGithubRemote('https://github.com/company/repo');
  const branch = { repository: target, branch: 'topic' };
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    if (calls === 1) { return new Response('busy', { status: 500, headers: { 'retry-after': '0' } }); }
    return Response.json([]);
  });
  assert.deepEqual(await new GithubClient('test-token').pulls(target, 'all', branch), []);
  assert.equal(calls, 2);

  calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    if (calls === 1) { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); }
    return Response.json([]);
  });
  assert.deepEqual(await new GithubClient('test-token').pulls(target, 'all', branch), []);
  assert.equal(calls, 2);
});

test('should keep the first run page when a later page fails', async t => {
  const target = parseGithubRemote('https://github.com/company/repo');
  const run = (id, createdAt) => ({ id, name: 'CI', workflow_id: 1, status: 'completed', conclusion: 'success', run_number: id, event: 'push', created_at: createdAt });
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input);
    if (url.pathname === '/repos/company/repo/actions/workflows') {
      return Response.json({ total_count: 1, workflows: [{ id: 1, name: 'CI' }] });
    }
    const page = Number(url.searchParams.get('page'));
    if (page === 1) {
      return Response.json({ total_count: 150, workflow_runs: Array.from({ length: 100 }, (_, index) => run(1000 + index, `2026-01-01T00:00:${String(index).padStart(2, '0')}Z`)) });
    }
    return new Response('unavailable', { status: 503, headers: { 'retry-after': '0' } });
  });
  const partial = [];
  const runs = await new GithubClient('test-token').runs(target, 'topic', page => partial.push(page.length));
  assert.deepEqual(partial, [100]);
  assert.equal(runs.length, 100);
  assert.equal(runs[0].id, 1099);
});

test('should not request extra run pages when total_count is exactly 100', async t => {
  const target = parseGithubRemote('https://github.com/company/repo');
  const run = id => ({ id, name: 'CI', workflow_id: 1, status: 'completed', conclusion: 'success', run_number: id, event: 'push', created_at: '2026-01-01T00:00:00Z' });
  const pages = [];
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input);
    if (url.pathname === '/repos/company/repo/actions/workflows') {
      return Response.json({ total_count: 1, workflows: [{ id: 1, name: 'CI' }] });
    }
    const page = Number(url.searchParams.get('page'));
    pages.push(page);
    return Response.json({ total_count: 100, workflow_runs: Array.from({ length: page === 1 ? 100 : 0 }, (_, index) => run(1000 + index)) });
  });
  const runs = await new GithubClient('test-token').runs(target, 'topic');
  assert.deepEqual(pages, [1]);
  assert.equal(runs.length, 100);
});

test('should propagate cancellation while a later run page is in flight', async t => {
  const target = parseGithubRemote('https://github.com/company/repo');
  const run = id => ({ id, name: 'CI', workflow_id: 1, status: 'completed', conclusion: 'success', run_number: id, event: 'push', created_at: '2026-01-01T00:00:00Z' });
  const controller = new AbortController();
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    if (url.pathname === '/repos/company/repo/actions/workflows') {
      return Response.json({ total_count: 1, workflows: [{ id: 1, name: 'CI' }] });
    }
    const page = Number(url.searchParams.get('page'));
    if (page === 1) {
      return Response.json({ total_count: 150, workflow_runs: Array.from({ length: 100 }, (_, index) => run(1000 + index)) });
    }
    return await new Promise((resolve, reject) => {
      const abort = () => reject(options.signal.reason ?? new Error('aborted'));
      if (options.signal.aborted) { abort(); return; }
      options.signal.addEventListener('abort', abort, { once: true });
      setTimeout(() => controller.abort(), 0);
    });
  });
  const partial = [];
  const promise = new GithubClient('test-token', controller.signal).runs(target, 'topic', page => partial.push(page.length));
  await assert.rejects(promise, error => error && error.name === 'AbortError');
  assert.deepEqual(partial, [100]);
});

test('should retry rate-limited 403 responses and not retry permission denials', async t => {
  const target = parseGithubRemote('https://github.com/company/repo');
  const branch = { repository: target, branch: 'topic' };
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    if (calls === 1) {
      return new Response('rate limited', { status: 403, headers: { 'x-ratelimit-remaining': '0', 'retry-after': '0' } });
    }
    return Response.json([]);
  });
  assert.deepEqual(await new GithubClient('test-token').pulls(target, 'all', branch), []);
  assert.equal(calls, 2);

  calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return new Response('forbidden', { status: 403 });
  });
  await assert.rejects(new GithubClient('test-token').pulls(target, 'all', branch), /GitHub 403: access denied/);
  assert.equal(calls, 1, 'Plain permission failures must not be retried.');
});
