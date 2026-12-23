const assert = require('node:assert/strict');
const { test } = require('node:test');
const { parseGithubRemote } = require('../dist/core/github');
const { createLogger } = require('../dist/logging/log');
const { WorkflowService } = require('../dist/features/pulls/workflowService');

function createTree(root) {
  let roots = [root];
  const expanded = new Map();
  const parents = new WeakMap();
  const attach = (node, children) => { for (const child of children) { parents.set(child, node); } };
  const visit = (nodes, id) => {
    for (const node of nodes) {
      if (node.id === id) { return node; }
      const nested = node.children && visit(node.children, id);
      if (nested) { return nested; }
    }
    return undefined;
  };
  return {
    getRoots: () => roots,
    find: id => visit(roots, id),
    isExpandedId: id => expanded.get(id) ?? false,
    allFoldersExpanded: () => false,
    showChildren(node, children, isExpanded = true) {
      node.children = children;
      attach(node, children);
      if (isExpanded) { expanded.set(node.id, true); }
    },
    setChildren(node, children) { node.children = children; attach(node, children); },
    setExpandedMany(nodes, value) { for (const node of nodes) { expanded.set(node.id, value); } },
    setExpansionState(id, value) { expanded.set(id, value); },
    touch() {},
    getParent: node => parents.get(node),
    replaceRoot(next) { roots = [next]; }
  };
}

function workflowRun(id, workflowId = 7, name = 'CI', number = id, createdAt = '2026-01-01T00:00:00Z') {
  return {
    id, name, workflow_id: workflowId, status: 'completed', conclusion: 'success', run_number: number, event: 'push',
    created_at: createdAt, html_url: `https://github.com/company/repo/actions/runs/${id}`
  };
}

function createService(tree, githubCache, runLimit) {
  return new WorkflowService({
    tree,
    logger: createLogger({ appendLine: () => {} }),
    githubCache,
    isDisposed: () => false,
    isPollingActive: () => false,
    githubToken: async () => 'token',
    ...(runLimit ? { runLimit } : {}),
    busy: async (_key, _views, run) => await run(),
    cancellable: async (_key, run) => await run(new AbortController().signal),
    syncToggleContext: () => {},
    syncWebview: () => {}
  });
}

function demoPull(target) {
  return {
    number: 12, title: 'Fix', state: 'open', head: { repository: target, branch: 'topic' }, base: 'main',
    target, sha: 'a'.repeat(40), url: 'https://github.com/company/repo/pull/12'
  };
}

test('should apply loaded workflows to the live PR node after the tree is rebuilt', async t => {
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/actions/workflows')) {
      return Response.json({ total_count: 1, workflows: [{ id: 7, name: 'CI' }] });
    }
    if (url.pathname.endsWith('/actions/runs')) {
      return Response.json({ total_count: 1, workflow_runs: [workflowRun(1)] });
    }
    throw new Error(`Unexpected request: ${url.pathname}`);
  });
  const target = parseGithubRemote('https://github.com/company/repo');
  const pr = {
    number: 12, title: 'Fix', state: 'open', head: { repository: target, branch: 'topic' }, base: 'main',
    target, sha: 'a'.repeat(40), url: 'https://github.com/company/repo/pull/12'
  };
  const original = { id: `pr:${target.key}#12`, label: '#12 Fix', context: 'catPull' };
  const tree = createTree(original);
  const service = new WorkflowService({
    tree,
    logger: createLogger({ appendLine: () => {} }),
    githubCache: { targets: new Map(), prefetchedPulls: new Map(), workflowNames: new Map() },
    isDisposed: () => false,
    isPollingActive: () => false,
    githubToken: async () => 'token',
    busy: async (_key, _views, run) => await run(),
    cancellable: async (_key, run) => await run(new AbortController().signal),
    syncToggleContext: () => {},
    syncWebview: () => {}
  });

  const loading = service.loadWorkflows(original, pr);
  const live = { ...original };
  tree.replaceRoot(live);
  await loading;

  assert.equal(service.cache.has(live.id), true);
  assert.ok(live.children?.some(child => child.context?.startsWith('catWorkflow')), 'The live node must receive the workflow groups.');
  assert.equal(tree.isExpandedId(live.id), true);
});

test('should refresh every workflow of a pull request and discover newly appeared workflows', async t => {
  let phase = 'initial';
  const requests = [];
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(String(input));
    requests.push(url.pathname);
    if (url.pathname === '/repos/company/repo/actions/workflows') {
      return Response.json({ total_count: 2, workflows: phase === 'initial' ? [{ id: 7, name: 'CI' }] : [{ id: 7, name: 'CI' }, { id: 8, name: 'Lint' }] });
    }
    if (url.pathname === '/repos/company/repo/actions/runs') {
      return Response.json({ total_count: 3, workflow_runs: phase === 'initial'
        ? [workflowRun(1, 7, 'CI', 1)]
        : [workflowRun(3, 8, 'Lint', 3, '2026-01-02T00:00:00Z'), workflowRun(2, 7, 'CI', 2, '2026-01-01T06:00:00Z'), workflowRun(1, 7, 'CI', 1)] });
    }
    throw new Error(`Unexpected request: ${url.pathname}`);
  });
  const target = parseGithubRemote('https://github.com/company/repo');
  const pr = demoPull(target);
  const root = { id: `pr:${target.key}#12`, label: '#12 Fix', context: 'catPull' };
  const tree = createTree(root);
  const service = createService(tree, { targets: new Map(), prefetchedPulls: new Map(), workflowNames: new Map() }, () => 2);
  await service.loadWorkflows(root, pr);
  assert.deepEqual(service.cache.get(root.id).runs.map(run => run.id), [1]);
  assert.ok(!root.children.some(child => child.workflowId === 8));
  const initialCi = root.children.find(child => child.workflowId === 7);
  assert.equal(tree.isExpandedId(root.id), true, 'The PR row expands to show its workflows.');
  assert.equal(tree.isExpandedId(initialCi.id), false, 'Workflow runs stay collapsed by default after loading workflows.');
  tree.setExpandedMany([initialCi], true);

  phase = 'refreshed';
  const workflowFetchesBefore = requests.filter(path => path === '/repos/company/repo/actions/workflows').length;
  await service.refreshPull(root, pr);
  assert.equal(requests.filter(path => path === '/repos/company/repo/actions/workflows').length, workflowFetchesBefore + 1,
    'Refreshing a PR drops cached workflow names so newly added workflows resolve their official names.');
  assert.deepEqual(service.cache.get(root.id).runs.map(run => run.id).sort(), [1, 2, 3]);
  const lint = root.children.find(child => child.workflowId === 8);
  assert.ok(lint, 'The newly appeared workflow is added to the PR node.');
  assert.equal(lint.label, 'Lint');
  assert.deepEqual(lint.children.map(child => child.label), ['#3'], 'New workflows carry their newest runs.');
  assert.equal(tree.isExpandedId(lint.id), false, 'Newly discovered workflows stay collapsed by default.');
  const ci = root.children.find(child => child.workflowId === 7);
  assert.deepEqual(ci.children.map(child => child.label), ['#2', '#1']);
  assert.equal(tree.isExpandedId(ci.id), true, 'A previously expanded workflow keeps its expansion after refresh.');
});

test('should refresh only the selected workflow through the workflow-scoped runs endpoint', async t => {
  const requested = [];
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(String(input));
    requested.push(url);
    if (url.pathname === '/repos/company/repo/actions/workflows') {
      return Response.json({ total_count: 2, workflows: [{ id: 7, name: 'CI' }, { id: 8, name: 'Lint' }] });
    }
    if (url.pathname === '/repos/company/repo/actions/workflows/7/runs') {
      return Response.json({ total_count: 2, workflow_runs: [workflowRun(2, 7, 'CI', 2, '2026-01-02T00:00:00Z'), workflowRun(1, 7, 'CI', 1)] });
    }
    if (url.pathname === '/repos/company/repo/actions/runs') {
      return Response.json({ total_count: 2, workflow_runs: [workflowRun(1, 7, 'CI', 1), workflowRun(3, 8, 'Lint', 3, '2026-01-01T01:00:00Z')] });
    }
    throw new Error(`Unexpected request: ${url.pathname}`);
  });
  const target = parseGithubRemote('https://github.com/company/repo');
  const pr = demoPull(target);
  const root = { id: `pr:${target.key}#12`, label: '#12 Fix', context: 'catPull' };
  const tree = createTree(root);
  const service = createService(tree, { targets: new Map(), prefetchedPulls: new Map(), workflowNames: new Map() }, () => 5);
  await service.loadWorkflows(root, pr);
  const ci = root.children.find(child => child.workflowId === 7);
  const lint = root.children.find(child => child.workflowId === 8);
  assert.deepEqual(ci.children.map(child => child.label), ['#1']);
  assert.deepEqual(lint.children.map(child => child.label), ['#3']);

  await service.refreshWorkflow(ci);
  const scoped = requested.find(url => url.pathname === '/repos/company/repo/actions/workflows/7/runs');
  assert.ok(scoped, 'Refreshing a workflow uses the workflow-scoped runs endpoint.');
  assert.equal(scoped.searchParams.get('branch'), 'topic');
  assert.deepEqual(ci.children.map(child => child.label), ['#2', '#1']);
  assert.deepEqual(lint.children.map(child => child.label), ['#3'], 'Other workflows stay untouched.');
  assert.deepEqual(service.cache.get(root.id).runs.map(run => run.id).sort(), [1, 2, 3]);
  assert.equal(requested.filter(url => url.pathname === '/repos/company/repo/actions/runs').length, 1, 'Only the initial load reads the whole branch.');
});

test('should run workflow detail requests under a separate task key so the PR title refresh icon stays idle', async t => {
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(String(input));
    const run = {
      id: 1, name: 'CI', workflow_id: 7, status: 'completed', conclusion: 'success', run_number: 1, event: 'push',
      created_at: '2026-01-01T00:00:00Z', html_url: 'https://github.com/company/repo/actions/runs/1'
    };
    if (url.pathname === '/repos/company/repo/actions/workflows') { return Response.json({ total_count: 1, workflows: [{ id: 7, name: 'CI' }] }); }
    if (url.pathname === '/repos/company/repo/actions/workflows/7/runs') { return Response.json({ total_count: 1, workflow_runs: [run] }); }
    if (url.pathname === '/repos/company/repo/actions/runs') { return Response.json({ total_count: 1, workflow_runs: [run] }); }
    throw new Error(`Unexpected request: ${url.pathname}`);
  });
  const target = parseGithubRemote('https://github.com/company/repo');
  const pr = demoPull(target);
  const root = { id: `pr:${target.key}#12`, label: '#12 Fix', context: 'catPull' };
  const tree = createTree(root);
  const busyKeys = [];
  const busyViews = [];
  const cancelKeys = [];
  const service = new WorkflowService({
    tree,
    logger: createLogger({ appendLine: () => {} }),
    githubCache: { targets: new Map(), prefetchedPulls: new Map(), workflowNames: new Map() },
    isDisposed: () => false,
    isPollingActive: () => false,
    githubToken: async () => 'token',
    busy: async (key, views, run) => { busyKeys.push(key); busyViews.push(views); return await run(); },
    cancellable: async (key, run) => { cancelKeys.push(key); return await run(new AbortController().signal); },
    syncToggleContext: () => {},
    syncWebview: () => {}
  });
  await service.loadWorkflows(root, pr);
  const workflow = root.children.find(child => child.workflowId === 7);
  await service.refreshWorkflow(workflow);
  await service.refreshPull(root, pr);
  assert.ok(busyKeys.length >= 3 && cancelKeys.length >= 3);
  assert.ok([...busyKeys, ...cancelKeys].every(key => key !== 'superCat.loadingPulls'), 'Detail requests must not drive the title-bar loading state.');
  assert.ok([...busyKeys, ...cancelKeys].every(key => key === 'superCat.pullDetails'));
  assert.ok(busyViews.every(views => views.length === 0), 'Detail requests must not attach view-title progress to the PR view.');
});

test('should apply the configured visible run limit per workflow', () => {
  const { workflowRunChildren } = require('../dist/features/pulls/pullPresentation');
  const runs = [1, 2, 3, 4].map(id => ({
    id, workflowId: 7, name: 'CI', status: 'completed', conclusion: 'success', number: id, event: 'push',
    createdAt: '2026-01-01T00:00:00Z', url: `https://github.com/company/repo/actions/runs/${id}`
  }));
  assert.equal(workflowRunChildren('wf', runs).length, 3, 'The default limit stays at three runs.');
  assert.equal(workflowRunChildren('wf', runs, 1).length, 1);
  assert.equal(workflowRunChildren('wf', runs, 5).length, 4);
});
