const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { realpathSync, writeFileSync } = require('node:fs');
const { mkdtemp, rm } = require('node:fs/promises');
const Module = require('node:module');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');

function loadWriteRunner() {
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'vscode') { return { extensions: {} }; }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    delete require.cache[require.resolve('../dist/features/git/writeRunner')];
    delete require.cache[require.resolve('../dist/core/nativeGit')];
    return require('../dist/features/git/writeRunner');
  } finally { Module._load = originalLoad; }
}

test('should keep the original Git error when the post-write refresh fails', async t => {
  const repo = realpathSync(await mkdtemp(join(tmpdir(), 'super-cat-writer-')));
  t.after(() => rm(repo, { recursive: true, force: true }));
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
  const { GitWriteRunner } = loadWriteRunner();
  const { createLogger } = require('../dist/logging/log');
  const lines = [];
  const logger = createLogger({ appendLine: line => lines.push(line) });
  const runner = new GitWriteRunner({
    logger,
    refresh: async () => { throw new Error('refresh exploded'); },
    track: run => run(new AbortController().signal)
  });

  await assert.rejects(runner.execute(repo, ['rev-parse', '--verify', 'no-such-ref'], true), /git rev-parse failed/);
  assert.ok(lines.some(line => line.includes('[WARN ') && line.includes('refresh exploded')), 'Refresh failures must still be logged.');

  // 操作成功时刷新失败仍需向上报告，避免静默跳过视图更新。
  await assert.rejects(runner.execute(repo, ['status', '--porcelain'], true), /refresh exploded/);
});

test('should preserve a detected conflict outcome when the post-write refresh fails', async t => {
  const repo = realpathSync(await mkdtemp(join(tmpdir(), 'super-cat-writer-conflict-')));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
  git('init', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.autocrlf', 'false');
  writeFileSync(join(repo, 'a.txt'), 'base\n');
  git('add', '.');
  git('commit', '-m', 'base');
  git('switch', '-c', 'topic');
  writeFileSync(join(repo, 'a.txt'), 'topic\n');
  git('commit', '-am', 'topic');
  git('switch', 'main');
  writeFileSync(join(repo, 'a.txt'), 'main\n');
  git('commit', '-am', 'main');

  const { GitWriteRunner } = loadWriteRunner();
  const { createLogger } = require('../dist/logging/log');
  const lines = [];
  const logger = createLogger({ appendLine: line => lines.push(line) });
  const runner = new GitWriteRunner({
    logger,
    refresh: async () => { throw new Error('refresh exploded'); },
    track: run => run(new AbortController().signal)
  });

  const outcome = await runner.runConflictAware(repo, ['merge', '--no-edit', 'topic'], { env: { GIT_EDITOR: 'true' } }, 'main');
  assert.equal(outcome, 'conflict');
  assert.ok(lines.some(line => line.includes('[WARN ') && line.includes('refresh exploded')));
  await runner.refreshSafely(repo);
  assert.ok(lines.some(line => line.includes('刷新视图失败，保留操作结果')));
});
