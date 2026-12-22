const assert = require('node:assert/strict');
const { test } = require('node:test');
const { PullAvailabilityService } = require('../dist/features/pulls/pullAvailabilityService');

test('should reserve a branch before awaiting the silent GitHub session', async () => {
  const root = process.platform === 'win32' ? 'C:\\work\\repo' : '/work/repo';
  const ref = { name: 'topic', fullName: 'refs/heads/topic', oid: 'a'.repeat(40) };
  const repo = {
    root, name: 'repo', remotes: [{ name: 'origin', url: 'https://github.com/company/repo.git' }],
    tracking: [], local: [ref]
  };
  const node = { id: `branch:topic:${root}`, label: 'topic', context: 'catBranch', scopes: [{ root, branch: 'topic' }] };
  const logger = { begin: () => ({ debug() {}, info() {}, warn() {}, end() {}, fail() {} }), debug() {}, info() {}, warn() {}, error() {} };
  let tokenCalls = 0;
  const pendingTokens = [];
  let cancellableCalls = 0;
  const service = new PullAvailabilityService({
    logger,
    githubCache: {},
    findRepository: candidate => candidate === root ? repo : undefined,
    isDisposed: () => false,
    silentGithubToken: () => {
      tokenCalls++;
      return new Promise(resolve => { pendingTokens.push(resolve); });
    },
    cancellable: async (_key, run) => { cancellableCalls++; return await run(new AbortController().signal); }
  });

  const first = service.prepare(node);
  const second = service.prepare(node);
  assert.equal(tokenCalls, 1, 'Concurrent selections must share the in-flight availability check.');
  for (const resolve of pendingTokens.splice(0)) { resolve(undefined); }
  await Promise.all([first, second]);
  assert.equal(cancellableCalls, 0);

  const third = service.prepare(node);
  assert.equal(tokenCalls, 2, 'A later selection must retry once the previous check has finished.');
  for (const resolve of pendingTokens.splice(0)) { resolve(undefined); }
  await third;
});
