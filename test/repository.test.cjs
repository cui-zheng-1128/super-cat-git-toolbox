const assert = require('node:assert/strict');
const { join, resolve } = require('node:path');
const { test } = require('node:test');
const { dirtyAt, isPathInside, parseRemoteTrackingRef, sameFsPath, worktreeOf } = require('../dist/core/repository');

test('should resolve worktrees and dirty state for current and linked branches', () => {
  const root = resolve('repo');
  const linked = resolve('linked');
  const repo = { root, branch: 'main', dirty: false, otherWorktrees: { feature: linked }, otherWorktreeDirty: { [linked]: true } };
  assert.equal(worktreeOf(repo, 'main'), root);
  assert.equal(worktreeOf(repo, 'feature'), linked);
  assert.equal(worktreeOf(repo, 'missing'), undefined);
  assert.equal(dirtyAt(repo, 'main'), false);
  assert.equal(dirtyAt(repo, 'feature'), true);
  assert.equal(dirtyAt({ ...repo, otherWorktreeDirty: { [linked]: false } }, 'feature'), false);
  assert.equal(dirtyAt(repo, 'missing'), false);
});

test('should compare filesystem paths consistently across platforms', () => {
  assert.equal(sameFsPath(join('workspace', 'repo'), resolve('workspace', 'repo')), true);
  assert.equal(sameFsPath(resolve('workspace', 'one'), resolve('workspace', 'two')), false);
  if (process.platform === 'win32') {
    assert.equal(sameFsPath('C:\\Workspace\\Repo', 'c:\\workspace\\repo'), true);
  }
});

test('should map changed paths to their containing worktree', () => {
  const root = resolve('workspace', 'repo');
  assert.equal(isPathInside(root, join(root, 'src', 'a.txt')), true);
  assert.equal(isPathInside(root, root), true);
  assert.equal(isPathInside(root, resolve('workspace', 'repo-other', 'a.txt')), false);
  assert.equal(isPathInside(root, resolve('workspace', 'outside.txt')), false);
});

test('should split remote-tracking refs using the longest matching remote name', () => {
  const repo = { remotes: [{ name: 'fork', url: '' }, { name: 'fork/team', url: '' }] };
  assert.deepEqual(parseRemoteTrackingRef(repo, 'refs/remotes/fork/team/feature/login'), { remote: 'fork/team', branch: 'feature/login' });
  assert.deepEqual(parseRemoteTrackingRef(repo, 'refs/remotes/fork/topic'), { remote: 'fork', branch: 'topic' });
  assert.equal(parseRemoteTrackingRef(repo, 'refs/heads/main'), undefined);
  assert.equal(parseRemoteTrackingRef(repo, 'refs/remotes/unknown/topic'), undefined);
  assert.equal(parseRemoteTrackingRef(repo, undefined), undefined);
});
