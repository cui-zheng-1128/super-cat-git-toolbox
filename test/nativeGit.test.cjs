const assert = require('node:assert/strict');
const { join } = require('node:path');
const Module = require('node:module');
const { test } = require('node:test');

function loadNativeGit(vscode) {
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'vscode') { return vscode; }
    return originalLoad.call(this, request, parent, isMain);
  };
  for (const key of Object.keys(require.cache)) {
    if (key.endsWith(join('dist', 'core', 'nativeGit.js'))) { delete require.cache[key]; }
  }
  try { return require('../dist/core/nativeGit.js'); }
  finally { Module._load = originalLoad; }
}

test('should use built-in Git API v1 for recent commits, blobs, git URIs and common writes', async () => {
  const root = process.platform === 'win32' ? 'C:\\work\\repo' : '/work/repo';
  const uri = path => ({ scheme: 'file', path: path.replace(/\\/g, '/'), fsPath: path, toString() { return `file://${this.path}`; } });
  const calls = [];
  const repo = {
    rootUri: uri(root),
    state: { HEAD: { commit: 'a'.repeat(40) } },
    async log(options) { calls.push(['log', options]); return [
      { hash: 'a'.repeat(40), message: 'Latest subject\n\nbody', parents: ['b'.repeat(40)], authorName: 'Cat', authorDate: new Date('2026-01-02T03:04:05.000Z') }
    ]; },
    async buffer(ref, path) { calls.push(['buffer', ref, path]); return Buffer.from('content'); },
    async checkout(treeish) { calls.push(['checkout', treeish]); },
    async createBranch(name, checkout, ref) { calls.push(['createBranch', name, checkout, ref]); },
    async deleteBranch(name, force) { calls.push(['deleteBranch', name, force]); },
    async pull() { calls.push(['pull']); },
    async push(remote, branch, upstream, force) { calls.push(['push', remote, branch, upstream, force]); },
    async commit(message, opts) { calls.push(['commit', message, opts]); }
  };
  let getApiCalls = 0;
  let activated = 0;
  const api = {
    state: 'initialized', repositories: [repo],
    getRepository(candidate) { return candidate.fsPath.toLowerCase() === root.toLowerCase() ? repo : null; },
    async openRepository() { return repo; },
    toGitUri(file, ref) { calls.push(['toGitUri', file.fsPath, ref]); return { scheme: 'git', path: file.path, query: JSON.stringify([{ ref }]) }; }
  };
  const vscode = {
    Uri: { file: path => uri(path) },
    extensions: {
      getExtension(id) {
        assert.equal(id, 'vscode.git');
        return {
          isActive: false,
          async activate() {
            activated++;
            await new Promise(resolve => setTimeout(resolve, 10));
            return { getAPI(version) { getApiCalls++; assert.equal(version, 1); return api; } };
          }
        };
      }
    }
  };
  const module = loadNativeGit(vscode);
  const logs = [];
  const logger = { info: (scope, message) => logs.push([scope, message]), warn: (scope, message) => logs.push([scope, message]) };
  module.resetNativeGitForTests();
  // 激活期间的并发调用共享同一个进行中的 Promise，不会拿到空实例或重复激活。
  const [first, second] = await Promise.all([module.getNativeGit(logger), module.getNativeGit(logger)]);
  const native = first;
  assert.ok(native);
  assert.equal(first, second);
  assert.equal(activated, 1);
  assert.equal(getApiCalls, 1);
  assert.ok(logs.some(([scope]) => scope === 'native-git'));
  assert.equal(await module.getNativeGit(logger), native);
  assert.equal(activated, 1);

  const commits = await native.recentCommits(root, 'a'.repeat(40), 5);
  assert.deepEqual(commits, [{ oid: 'a'.repeat(40), shortOid: 'aaaaaaa', author: 'Cat', date: '2026-01-02T03:04:05.000Z', subject: 'Latest subject', message: 'Latest subject\n\nbody', parents: ['b'.repeat(40)] }]);
  // 内置日志 API 在传入范围时会忽略 maxEntries，因此原生路径只对 HEAD 使用不带范围的查询。
  assert.deepEqual(calls.find(call => call[0] === 'log')[1], { maxEntries: 5 });
  const logCalls = calls.filter(call => call[0] === 'log').length;
  assert.equal(await native.recentCommits(root, 'c'.repeat(40), 5), undefined);
  assert.equal(calls.filter(call => call[0] === 'log').length, logCalls, 'Non-HEAD branches must fall back to the standalone limited log reader.');

  const gitUri = native.toGitUri(root, 'a.txt', 'e'.repeat(40));
  assert.equal(gitUri.scheme, 'git');
  assert.deepEqual(calls.find(call => call[0] === 'toGitUri'), ['toGitUri', join(root, 'a.txt'), 'e'.repeat(40)]);
  assert.equal((await native.buffer(root, 'e'.repeat(40), 'a.txt')).toString(), 'content');

  assert.equal(await native.checkout(root, 'main'), true);
  assert.equal(await native.createBranch(root, 'topic', 'f'.repeat(40)), true);
  assert.equal(await native.deleteBranch(root, 'topic'), true);
  assert.equal(await native.pull(root), true);
  assert.equal(await native.push(root, 'origin', 'topic', true, false), true);
  assert.equal(await native.push(root, undefined, undefined, false, true), true);
  assert.equal(await native.commit(root, 'Message'), true);
  assert.deepEqual(calls.filter(call => ['checkout', 'createBranch', 'deleteBranch', 'pull', 'push', 'commit'].includes(call[0])), [
    ['checkout', 'main'],
    ['createBranch', 'topic', false, 'f'.repeat(40)],
    ['deleteBranch', 'topic', true],
    ['pull'],
    ['push', 'origin', 'topic', true, undefined],
    ['push', undefined, undefined, false, 1],
    ['commit', 'Message', { postCommitCommand: null }]
  ]);
});

test('should stay unavailable when the built-in Git extension is missing or disabled', async () => {
  const vscode = { Uri: { file: path => ({ fsPath: path }) }, extensions: {} };
  let module = loadNativeGit(vscode);
  module.resetNativeGitForTests();
  assert.equal(await module.getNativeGit(), undefined);

  vscode.extensions.getExtension = () => ({ isActive: true, exports: { getAPI() { throw new Error('disabled'); } }, async activate() { throw new Error('disabled'); } });
  module = loadNativeGit(vscode);
  module.resetNativeGitForTests();
  const logs = [];
  assert.equal(await module.getNativeGit({ info() {}, warn: (scope, message) => logs.push([scope, message]) }), undefined);
  assert.ok(logs.some(([scope, message]) => scope === 'native-git' && message.includes('不可用')));
});

test('should resolve fallback repository paths with the platform filesystem rules', async () => {
  const root = process.platform === 'win32' ? 'C:\\work\\repo' : '/work/repo';
  const variant = process.platform === 'win32' ? 'c:\\WORK\\REPO' : '/work/REPO';
  const uri = path => ({ scheme: 'file', path: path.replace(/\\/g, '/'), fsPath: path, toString() { return `file://${this.path}`; } });
  const repo = { rootUri: uri(variant) };
  const vscode = {
    Uri: { file: path => uri(path) },
    extensions: {
      getExtension: () => ({
        isActive: true,
        exports: { getAPI: () => ({ repositories: [repo], getRepository: () => null, toGitUri: () => ({ scheme: 'git' }) }) }
      })
    }
  };
  const module = loadNativeGit(vscode);
  module.resetNativeGitForTests();
  const native = await module.getNativeGit();
  assert.ok(native);
  const uri2 = native.toGitUri(root, 'a.txt', 'a'.repeat(40));
  if (process.platform === 'win32') {
    assert.ok(uri2, 'Windows paths are case-insensitive.');
  } else {
    assert.equal(uri2, undefined, 'Case-sensitive filesystems must not match a differently-cased path.');
  }
});