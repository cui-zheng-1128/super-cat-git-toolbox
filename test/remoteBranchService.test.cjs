const assert = require('node:assert/strict');
const { join } = require('node:path');
const { test } = require('node:test');
const gitModule = require('../dist/core/git');
const { RemoteBranchService, validateBranchName } = require('../dist/features/pullRemote/remoteBranchService');

function stubGit(t, replacements) {
  const originals = new Map();
  for (const [name, replacement] of Object.entries(replacements)) {
    originals.set(name, gitModule[name]);
    gitModule[name] = replacement;
  }
  t.after(() => { for (const [name, original] of originals) { gitModule[name] = original; } });
}

function createService(root, remotes = ['origin']) {
  const repository = { name: 'repo', root, remotes: remotes.map(name => ({ name, url: `https://example.invalid/${name}.git` })), local: [] };
  const logger = { begin: () => ({ debug() {}, info() {}, warn() {}, end() {}, fail() {} }), debug() {}, info() {}, warn() {}, error() {} };
  return new RemoteBranchService({
    logger,
    repositories: () => [repository],
    refresh: async () => {},
    track: async run => await run(new AbortController().signal),
    executeGit: async () => {}
  });
}

const oid = character => character.repeat(40);
const tick = () => new Promise(resolve => setImmediate(resolve));

test('should accept valid branch names and mirror git check-ref-format rules', async () => {
  const { RemoteBranchService } = require('../dist/features/pullRemote/remoteBranchService');
  for (const name of ['feature/login', 'fix-123', 'release/v1.0', 'topic']) {
    assert.equal(validateBranchName(name), undefined, name);
  }
  assert.match(validateBranchName('   '), /Enter a branch name/);
  assert.match(validateBranchName(' topic'), /start or end with whitespace/);
  assert.match(validateBranchName('topic '), /start or end with whitespace/);
  assert.match(validateBranchName('topic\n'), /start or end with whitespace/);
  assert.match(validateBranchName('-topic'), /start with "-"/);
  assert.match(validateBranchName('has space'), /cannot contain/);
  assert.match(validateBranchName('a..b'), /\.\./);
  assert.match(validateBranchName('a~1'), /cannot contain/);
  assert.match(validateBranchName('a^b'), /cannot contain/);
  assert.match(validateBranchName('a:b'), /cannot contain/);
  assert.match(validateBranchName('a?b'), /cannot contain/);
  assert.match(validateBranchName('a*b'), /cannot contain/);
  assert.match(validateBranchName('a[b'), /cannot contain/);
  assert.match(validateBranchName('a\\b'), /cannot contain/);
  assert.match(validateBranchName('@'), /cannot be "@"/);
  assert.match(validateBranchName('a@{b'), /@\{/);
  assert.match(validateBranchName('/topic'), /start or end with/);
  assert.match(validateBranchName('topic/'), /start or end with/);
  assert.match(validateBranchName('a//b'), /cannot start or end with/);
  assert.match(validateBranchName('topic.'), /end with "\."/);
  assert.match(validateBranchName('.hidden/topic'), /path component/);
  assert.match(validateBranchName('topic.lock/sub'), /path component/);

  const logger = { begin: () => ({ debug() {}, info() {}, warn() {}, end() {}, fail() {} }), debug() {}, info() {}, warn() {}, error() {} };
  let executeCalls = 0;
  const service = new RemoteBranchService({
    logger,
    repositories: () => [],
    refresh: async () => {},
    track: async run => await run(new AbortController().signal),
    executeGit: async () => { executeCalls++; }
  });
  const repo = { name: 'repo', root: '/repo', remotes: [{ name: 'origin', url: 'https://github.com/company/repo.git' }], local: [] };
  await assert.rejects(service.pullTrackingBranch(repo, 'origin', ' topic '), /start or end with whitespace/);
  assert.equal(executeCalls, 0, 'Invalid branch names must be rejected before any Git command runs.');
});

test('should publish remote heads before fetching their commit metadata', async t => {
  const root = join('virtual', 'progressive');
  const service = createService(root);
  let datesAvailable = false;
  let releaseFetch;
  const gate = new Promise(resolve => { releaseFetch = resolve; });
  const fetched = [];
  stubGit(t, {
    localBranchNames: async () => ['main'],
    listRemoteHeads: async (repoRoot, remote) => {
      assert.equal(repoRoot, root);
      return [
        { remote, name: 'main', oid: oid('a') },
        { remote, name: 'topic', oid: oid('b') }
      ];
    },
    readRefCommitDates: async () => datesAvailable ? new Map([[oid('a'), 100], [oid('b'), 200]]) : new Map(),
    fetchRemoteHeads: async (repoRoot, remote, branches) => {
      fetched.push({ remote, branches: [...branches] });
      await gate;
      datesAvailable = true;
    }
  });
  const partials = [];
  const pending = service.listBranches(root, { refresh: true, onPartial: page => partials.push(page) });
  const deadline = Date.now() + 2000;
  while ((!partials.length || !fetched.length) && Date.now() < deadline) { await tick(); }
  assert.ok(partials.length, 'A partial page is delivered while metadata is still being fetched.');
  assert.deepEqual(fetched, [{ remote: 'origin', branches: ['main', 'topic'] }]);
  const shown = partials[0];
  assert.equal(shown.page, 1);
  assert.equal(shown.total, 2);
  assert.deepEqual(shown.branches.map(branch => branch.name), ['main', 'topic'], 'Branches without dates yet are ordered by name.');
  assert.equal(shown.branches.find(branch => branch.name === 'main').local, true);
  assert.equal(shown.branches.find(branch => branch.name === 'topic').local, false);
  assert.equal(shown.branches.find(branch => branch.name === 'topic').updatedAt, 0);

  releaseFetch();
  const final = await pending;
  assert.deepEqual(final.branches.map(branch => branch.name), ['topic', 'main']);
  assert.equal(final.branches.find(branch => branch.name === 'topic').updatedAt, 200);
  assert.equal(final.branches.find(branch => branch.name === 'main').updatedAt, 100);
  assert.equal(partials.length, 1, 'Only one early snapshot is emitted before the final result.');
});

test('should reuse cached branches on refresh and fetch metadata only for newly appeared branches', async t => {
  const root = join('virtual', 'incremental');
  const service = createService(root);
  let remoteHeads = [
    { remote: 'origin', name: 'main', oid: oid('a') },
    { remote: 'origin', name: 'release', oid: oid('b') }
  ];
  let dates = new Map([[oid('a'), 100], [oid('b'), 200]]);
  const fetched = [];
  stubGit(t, {
    localBranchNames: async () => [],
    listRemoteHeads: async () => remoteHeads.map(head => ({ ...head })),
    readRefCommitDates: async () => new Map(dates),
    fetchRemoteHeads: async (repoRoot, remote, branches) => {
      fetched.push({ remote, branches: [...branches] });
      if (branches.includes('fresh')) { dates.set(oid('c'), 300); }
    }
  });

  const first = await service.listBranches(root, { refresh: true });
  assert.deepEqual(first.branches.map(branch => [branch.name, branch.updatedAt]), [['release', 200], ['main', 100]]);
  assert.equal(fetched.length, 0, 'Branches whose commits already exist locally need no metadata fetch.');

  remoteHeads = [...remoteHeads, { remote: 'origin', name: 'fresh', oid: oid('c') }];
  dates = new Map();
  const partials = [];
  const second = await service.listBranches(root, { refresh: true, onPartial: page => partials.push(page) });
  assert.deepEqual(fetched, [{ remote: 'origin', branches: ['fresh'] }], 'Only the branch that appeared since the last load is fetched.');
  assert.deepEqual(second.branches.map(branch => [branch.name, branch.updatedAt]), [['fresh', 300], ['release', 200], ['main', 100]]);
  assert.equal(partials[0].total, 2, 'The cached snapshot is published immediately.');
  assert.deepEqual(partials[0].branches.map(branch => branch.name), ['release', 'main']);
  const probed = partials.find(page => page.total === 3);
  assert.ok(probed, 'The refreshed head list is published before the new branch metadata arrives.');
  assert.deepEqual(probed.branches.map(branch => branch.name), ['release', 'main', 'fresh']);
  assert.equal(probed.branches.find(branch => branch.name === 'fresh').updatedAt, 0);

  remoteHeads = [{ remote: 'origin', name: 'main', oid: oid('a') }, { remote: 'origin', name: 'fresh', oid: oid('c') }];
  dates = new Map();
  const third = await service.listBranches(root, { refresh: true });
  assert.deepEqual(third.branches.map(branch => [branch.name, branch.updatedAt]), [['fresh', 300], ['main', 100]], 'Removed branches disappear while cached branches keep their dates.');
  assert.equal(fetched.length, 1, 'Refreshing unchanged cached branches does not fetch their metadata again.');
});

test('should keep cached branches when a remote probe fails during refresh', async t => {
  const root = join('virtual', 'probe-failure');
  const service = createService(root);
  let fail = false;
  stubGit(t, {
    localBranchNames: async () => [],
    listRemoteHeads: async (repoRoot, remote) => {
      if (fail) { throw new Error('network down'); }
      return [{ remote, name: 'main', oid: oid('a') }];
    },
    readRefCommitDates: async () => new Map([[oid('a'), 100]]),
    fetchRemoteHeads: async () => { throw new Error('Cached branches must not trigger a metadata fetch.'); }
  });
  const first = await service.listBranches(root, { refresh: true });
  assert.equal(first.total, 1);
  fail = true;
  const second = await service.listBranches(root, { refresh: true });
  assert.deepEqual(second.branches.map(branch => branch.name), ['main']);
  assert.equal(second.branches[0].updatedAt, 100);
  assert.equal(second.errors.length, 1);
});

test('should keep cached branches when a refresh is stopped', async t => {
  const root = join('virtual', 'stopped');
  const repository = { name: 'repo', root, remotes: [{ name: 'origin', url: 'https://example.invalid/origin.git' }], local: [] };
  const logger = { begin: () => ({ debug() {}, info() {}, warn() {}, end() {}, fail() {} }), debug() {}, info() {}, warn() {}, error() {} };
  let stopped = false;
  const service = new RemoteBranchService({
    logger,
    repositories: () => [repository],
    refresh: async () => {},
    track: async run => stopped ? undefined : await run(new AbortController().signal),
    executeGit: async () => {}
  });
  stubGit(t, {
    localBranchNames: async () => [],
    listRemoteHeads: async (repoRoot, remote) => [{ remote, name: 'main', oid: oid('a') }],
    readRefCommitDates: async () => new Map([[oid('a'), 100]]),
    fetchRemoteHeads: async () => {}
  });
  const first = await service.listBranches(root, { refresh: true });
  assert.equal(first.total, 1);
  stopped = true;
  const second = await service.listBranches(root, { refresh: true });
  assert.deepEqual(second.branches.map(branch => branch.name), ['main'], 'Stopping a refresh keeps the previously loaded branches.');
  assert.deepEqual(second.errors, ['Stopped.']);
  assert.equal(second.branches[0].local, false);
});
