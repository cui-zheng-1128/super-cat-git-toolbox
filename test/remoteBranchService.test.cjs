const assert = require('node:assert/strict');
const { test } = require('node:test');
const { validateBranchName } = require('../dist/features/pullRemote/remoteBranchService');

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
