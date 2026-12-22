const assert = require('node:assert/strict');
const { test } = require('node:test');
const { parseGithubRemote } = require('../dist/core/github');
const { createLogger } = require('../dist/logging/log');
const { WorkflowService } = require('../dist/features/pulls/workflowService');

function createTree(root) {
  let roots = [root];
  const expanded = new Map();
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
      if (isExpanded) { expanded.set(node.id, true); }
    },
    setChildren(node, children) { node.children = children; },
    setExpandedMany(nodes, value) { for (const node of nodes) { expanded.set(node.id, value); } },
    setExpansionState(id, value) { expanded.set(id, value); },
    touch() {},
    getParent: () => undefined,
    replaceRoot(next) { roots = [next]; }
  };
}

function workflowRun(id) {
  return {
    id, name: 'CI', workflow_id: 7, status: 'completed', conclusion: 'success', run_number: id, event: 'push',
    created_at: '2026-01-01T00:00:00Z', html_url: `https://github.com/company/repo/actions/runs/${id}`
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
