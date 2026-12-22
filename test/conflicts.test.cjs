const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { existsSync, realpathSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { localBranchNames, readGitState, snapshot } = require('../dist/core/git');
const { createLogger } = require('../dist/logging/log');
const { ConflictService } = require('../dist/features/conflicts/conflictService');
const {
  abortConflictOperation, continueConflictOperation, emptyPendingDecisions, inspectConflictFile, inspectConflictRepo,
  inspectConflictRepoDetail, operationCapabilities, readOperationState, reconcileConflictPath, reconcileConflictSession,
  restoreConflictFile, submitConflictDecisions
} = require('../dist/core/conflicts');

function git(cwd, ...args) {
  return execFileSync('git', args, {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    env: { ...process.env, GIT_EDITOR: 'true' }
  }).trim();
}

function run(cwd, ...args) {
  return spawnSync('git', args, {
    cwd, encoding: 'utf8', windowsHide: true,
    env: { ...process.env, GIT_EDITOR: 'true' }
  });
}

async function fixture(t, name = 'repo') {
  const folder = realpathSync(await mkdtemp(join(tmpdir(), 'super-cat-conflict-')));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const repo = join(folder, name);
  await writeFile(join(folder, '.keep'), '');
  git(folder, 'init', '-b', 'main', name);
  git(repo, 'config', 'user.name', 'Fixture');
  git(repo, 'config', 'user.email', 'fixture@example.invalid');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'config', 'core.autocrlf', 'false');
  return repo;
}

test('should reconcile partial manual resolution against the baseline and restore conflict content', async t => {
  const repo = await fixture(t);
  const context = 'same-1\nsame-2\nsame-3\nsame-4\nsame-5\nsame-6\n';
  await writeFile(join(repo, 'a.txt'), `start\nbase-one\n${context}base-two\nend\n`);
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'base');
  git(repo, 'switch', '-c', 'feature');
  await writeFile(join(repo, 'a.txt'), `start\nfeature-one\n${context}feature-two\nend\n`);
  git(repo, 'commit', '-am', 'feature');
  git(repo, 'switch', 'main');
  await writeFile(join(repo, 'a.txt'), `start\nmain-one\n${context}main-two\nend\n`);
  git(repo, 'commit', '-am', 'main');
  git(repo, 'switch', 'feature');
  const merge = run(repo, 'merge', 'main');
  assert.notEqual(merge.status, 0);

  const original = await readFile(join(repo, 'a.txt'), 'utf8');
  assert.equal((original.match(/^<<<<<<< /gm) || []).length, 2);
  const pending = emptyPendingDecisions();
  const baselines = new Map();
  assert.equal(await reconcileConflictSession(repo, pending, baselines), false);
  const initial = await inspectConflictRepoDetail(repo, 'repo', [], pending, 1, baselines);
  assert.equal(initial.files[0].hunks.length, 2);
  pending.hunks['a.txt'] = { 0: { choice: 'current' }, 1: { choice: 'incoming' } };
  pending.revisions['a.txt'] = initial.files[0].revision;

  // 手动消除第一个冲突块的标记，保留第二个冲突块。
  const manuallyEdited = original.replace(/<<<<<<<[^\n]*\n[\s\S]*?>>>>>>>[^\n]*\n/, 'feature-one\n');
  await writeFile(join(repo, 'a.txt'), manuallyEdited);
  assert.equal((manuallyEdited.match(/^<<<<<<< /gm) || []).length, 1);
  assert.equal(await reconcileConflictSession(repo, pending, baselines), true);
  const synced = await inspectConflictRepoDetail(repo, 'repo', [], pending, 2, baselines);
  const file = synced.files[0];
  assert.equal(file.hunks.length, 1);
  assert.deepEqual(file.manualResolved.map(hunk => hunk.index), [0]);
  assert.equal(file.hunks[0].displayIndex, 1);
  assert.deepEqual(pending.hunks['a.txt'], { 0: { choice: 'incoming' } }, 'The surviving pending decision follows the remaining conflict block.');
  assert.equal(pending.revisions['a.txt'], file.revision);
  assert.equal(synced.pending, 0, 'The manually resolved block and the surviving pending decision both count as resolved.');
  assert.equal(synced.total, 2);
  assert.equal(synced.resolvedFiles, 1);
  assert.equal(synced.ready, true);
  const single = await inspectConflictFile(repo, 'a.txt', baselines.get('a.txt'), pending);
  assert.equal(single.hunks.length, 1);
  assert.deepEqual(single.manualResolved.map(hunk => hunk.index), [0]);
  assert.equal(single.hunks[0].displayIndex, 1);
  assert.equal(single.hunks[0].pending.choice, 'incoming');

  const restored = await restoreConflictFile(repo, 'a.txt', baselines.get('a.txt'));
  assert.equal(await readFile(join(repo, 'a.txt'), 'utf8'), original);
  assert.equal(restored.hunks.length, 2);
  assert.equal(restored.manualResolved, undefined);

  // 没有基线快照时退回 Git 原生命令重建文本冲突标记，仍保留未合并索引。
  await writeFile(join(repo, 'a.txt'), 'manual rewrite without markers\n');
  const fallback = await restoreConflictFile(repo, 'a.txt');
  assert.equal(fallback.hunks.length, 2);
  assert.match(await readFile(join(repo, 'a.txt'), 'utf8'), /<<<<<<<[\s\S]*=======[\s\S]*>>>>>>>/);
  assert.match(git(repo, 'ls-files', '-u'), /a\.txt/);
});

test('should preserve pending decisions on manually edited hunks only while the file content stays unchanged', async t => {
  const repo = await fixture(t, 'manual-hunks');
  const context = 'same-1\nsame-2\nsame-3\nsame-4\nsame-5\nsame-6\n';
  await writeFile(join(repo, 'a.txt'), `start\nbase-one\n${context}base-two\nend\n`);
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'base');
  git(repo, 'switch', '-c', 'feature');
  await writeFile(join(repo, 'a.txt'), `start\nfeature-one\n${context}feature-two\nend\n`);
  git(repo, 'commit', '-am', 'feature');
  git(repo, 'switch', 'main');
  await writeFile(join(repo, 'a.txt'), `start\nmain-one\n${context}main-two\nend\n`);
  git(repo, 'commit', '-am', 'main');
  git(repo, 'switch', 'feature');
  assert.notEqual(run(repo, 'merge', 'main').status, 0);

  const original = await readFile(join(repo, 'a.txt'), 'utf8');
  const pending = emptyPendingDecisions();
  const baselines = new Map();
  await reconcileConflictSession(repo, pending, baselines);
  const edited = original.replace('feature-one', 'feature-one-edited').replace('feature-two', 'feature-two-edited');
  await writeFile(join(repo, 'a.txt'), edited);
  assert.equal(await reconcileConflictSession(repo, pending, baselines), true);
  let file = await inspectConflictFile(repo, 'a.txt', baselines.get('a.txt'), pending);
  assert.equal(file.hunks.length, 2);
  pending.hunks['a.txt'] = { 0: { choice: 'current' }, 1: { choice: 'incoming' } };
  pending.revisions['a.txt'] = file.revision;

  // 内容未变化时，手动改写过的块仍然保留按当前索引保存的决定，不能被映射到第一个未匹配块。
  assert.equal(await reconcileConflictSession(repo, pending, baselines), false);
  assert.deepEqual(pending.hunks['a.txt'], { 0: { choice: 'current' }, 1: { choice: 'incoming' } });

  // 文件再次变化后，无法追溯基线身份的旧决定应被清除，等待用户重新确认。
  await writeFile(join(repo, 'a.txt'), edited.replace('feature-two-edited', 'feature-two-second'));
  assert.equal(await reconcileConflictSession(repo, pending, baselines), true);
  assert.equal(pending.hunks['a.txt'], undefined);
  assert.equal(pending.revisions['a.txt'], undefined);

  file = await inspectConflictFile(repo, 'a.txt', baselines.get('a.txt'), pending);
  pending.hunks['a.txt'] = { 0: { choice: 'current' }, 1: { choice: 'incoming' } };
  pending.revisions['a.txt'] = file.revision;
  assert.equal(await reconcileConflictSession(repo, pending, baselines), false);
  assert.deepEqual(await submitConflictDecisions(repo, pending), ['a.txt']);
  const resolved = (await readFile(join(repo, 'a.txt'), 'utf8')).split('\n');
  assert.ok(resolved.includes('feature-one-edited'));
  assert.ok(!resolved.includes('main-one'));
  assert.ok(resolved.includes('main-two'));
  assert.ok(!resolved.includes('feature-two-second'));
});

test('should reconcile only the requested conflict path without touching other files', async t => {
  const repo = await fixture(t, 'targeted');
  await writeFile(join(repo, 'a.txt'), 'a base\n');
  await writeFile(join(repo, 'b.txt'), 'b base\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'base');
  git(repo, 'switch', '-c', 'feature');
  await writeFile(join(repo, 'a.txt'), 'a feature\n');
  await writeFile(join(repo, 'b.txt'), 'b feature\n');
  git(repo, 'commit', '-am', 'feature');
  git(repo, 'switch', 'main');
  await writeFile(join(repo, 'a.txt'), 'a main\n');
  await writeFile(join(repo, 'b.txt'), 'b main\n');
  git(repo, 'commit', '-am', 'main');
  git(repo, 'switch', 'feature');
  assert.notEqual(run(repo, 'merge', 'main').status, 0);

  const pending = emptyPendingDecisions();
  const baselines = new Map();
  assert.equal(await reconcileConflictPath(repo, 'a.txt', pending, baselines), false);
  assert.equal(await reconcileConflictPath(repo, 'b.txt', pending, baselines), false);
  const initial = await inspectConflictRepoDetail(repo, 'repo', [], pending, 1, baselines);
  const initialA = initial.files.find(file => file.path === 'a.txt');
  const initialB = initial.files.find(file => file.path === 'b.txt');
  pending.hunks['a.txt'] = { 0: { choice: 'current' } };
  pending.hunks['b.txt'] = { 0: { choice: 'incoming' } };
  pending.revisions['a.txt'] = initialA.revision;
  pending.revisions['b.txt'] = initialB.revision;
  const baselineBRevision = baselines.get('b.txt').observedRevision;
  const originalB = await readFile(join(repo, 'b.txt'), 'utf8');

  // 只手动解决 a.txt；b.txt 的磁盘内容、基线版本与待提交决定都不应被这次同步触碰。
  await writeFile(join(repo, 'a.txt'), 'a manual resolution\n');
  assert.equal(await reconcileConflictPath(repo, 'a.txt', pending, baselines), true);
  assert.equal(await readFile(join(repo, 'b.txt'), 'utf8'), originalB);
  assert.equal(baselines.get('b.txt').observedRevision, baselineBRevision);
  assert.deepEqual(pending.hunks['b.txt'], { 0: { choice: 'incoming' } });
  assert.equal(pending.revisions['b.txt'], initialB.revision);
  assert.equal(await reconcileConflictPath(repo, 'a.txt', pending, baselines), false);

  const baselineAAfterSync = baselines.get('a.txt').observedRevision;
  const syncedA = await inspectConflictFile(repo, 'a.txt', baselines.get('a.txt'), pending);
  assert.equal(syncedA.hunks.length, 0);
  assert.deepEqual(syncedA.manualResolved.map(hunk => hunk.index), [0]);
  assert.equal(syncedA.modifiedOnDisk, true);
  assert.equal(syncedA.resolvedOnDisk, true);
  const untouchedB = await inspectConflictFile(repo, 'b.txt', baselines.get('b.txt'), pending);
  assert.equal(untouchedB.hunks.length, 1);
  assert.equal(untouchedB.manualResolved, undefined);
  assert.equal(untouchedB.modifiedOnDisk, undefined);
  assert.equal(untouchedB.hunks[0].pending.choice, 'incoming');

  // 再手动解决 b.txt 时只清理 b.txt 的决定，a.txt 已同步的基线版本保持不变。
  await writeFile(join(repo, 'b.txt'), 'b manual resolution\n');
  assert.equal(await reconcileConflictPath(repo, 'b.txt', pending, baselines), true);
  assert.equal(baselines.get('a.txt').observedRevision, baselineAAfterSync);
  assert.equal(pending.hunks['b.txt'], undefined);
  assert.equal(pending.revisions['b.txt'], undefined);
  const syncedB = await inspectConflictFile(repo, 'b.txt', baselines.get('b.txt'), pending);
  assert.deepEqual(syncedB.manualResolved.map(hunk => hunk.index), [0]);
});

test('should keep native index-stage sides during rebase and hide temporary refs', async t => {
  const repo = await fixture(t);
  await writeFile(join(repo, 'a.txt'), 'line1\nbase\nline3\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'base');
  git(repo, 'switch', '-c', 'feature');
  await writeFile(join(repo, 'a.txt'), 'line1\nfeature\nline3\n');
  git(repo, 'commit', '-am', 'feature');
  git(repo, 'switch', 'main');
  await writeFile(join(repo, 'a.txt'), 'line1\nmain\nline3\n');
  git(repo, 'commit', '-am', 'main');
  git(repo, 'switch', 'feature');
  git(repo, 'branch', 'super-cat-tmp/rebase-feature');
  git(repo, 'config', 'merge.conflictStyle', 'diff3');

  const before = await readGitState(repo);
  const rebase = run(repo, 'rebase', 'main');
  assert.notEqual(rebase.status, 0);
  const during = await readGitState(repo);
  assert.notEqual(during, before);

  const snapshotState = await snapshot(repo);
  assert.equal(snapshotState.branch, undefined);
  assert.deepEqual(snapshotState.operation, { kind: 'rebase', branch: 'feature' });
  assert.deepEqual(snapshotState.local.map(ref => ref.name).sort(), ['feature', 'main']);
  assert.deepEqual((await localBranchNames(repo)).sort(), ['feature', 'main']);

  const operation = await readOperationState(repo);
  assert.equal(operation.kind, 'rebase');
  assert.equal(operation.branch, 'feature');
  assert.equal(operation.step, 1);
  assert.equal(operation.total, 1);

  const repoDto = await inspectConflictRepo(repo, 'repo');
  assert.equal(repoDto.operation.kind, 'rebase');
  assert.deepEqual(repoDto.files.map(file => [file.path, file.status, file.unresolved, file.staged]), [['a.txt', 'UU', 1, false]]);

  const file = await inspectConflictFile(repo, 'a.txt');
  assert.equal(file.mode, 'text');
  assert.equal(file.hunks.length, 1);
  assert.match(file.hunks[0].current, /main/);
  assert.doesNotMatch(file.hunks[0].current, /feature/);
  assert.match(file.hunks[0].incoming, /feature/);
  assert.equal(file.hunks[0].currentLabel, 'HEAD');
  assert.match(file.hunks[0].incomingLabel, /feature/);
  assert.equal(file.hunks[0].base, 'base\n');
  assert.equal(file.canStage, false);

  await assert.rejects(submitConflictDecisions(repo, emptyPendingDecisions()), /Resolve all conflicts/);
  await assert.rejects(continueConflictOperation(repo), /unresolved file/);
  const stale = emptyPendingDecisions();
  stale.hunks['a.txt'] = { 0: { choice: 'current' } };
  stale.revisions['a.txt'] = 'stale';
  await assert.rejects(submitConflictDecisions(repo, stale), /changed on disk/);
  assert.match(await readFile(join(repo, 'a.txt'), 'utf8'), /<<<<<<<[\s\S]*>>>>>>>/);

  const pending = emptyPendingDecisions();
  pending.hunks['a.txt'] = { 0: { choice: 'incoming' } };
  pending.revisions['a.txt'] = file.revision;
  const stagedPaths = await submitConflictDecisions(repo, pending);
  assert.deepEqual(stagedPaths, ['a.txt']);
  assert.doesNotMatch(await readFile(join(repo, 'a.txt'), 'utf8'), /<<<<<<<|=======|>>>>>>>/);
  const afterStage = await inspectConflictRepo(repo, 'repo', stagedPaths);
  assert.deepEqual(afterStage.files.map(item => [item.path, item.staged, item.summary]), [['a.txt', true, 'Staged']]);

  const outcome = await continueConflictOperation(repo);
  assert.equal(outcome.completed, true);
  assert.equal(outcome.kind, 'rebase');
  assert.equal(await readOperationState(repo), undefined);
  const after = await readGitState(repo);
  assert.notEqual(after, during);

  const finalRepo = await snapshot(repo);
  assert.equal(finalRepo.branch, 'feature');
  assert.equal(finalRepo.operation, undefined);
  assert.equal(finalRepo.local.some(ref => ref.name.startsWith('super-cat-tmp/')), false);
  assert.equal(git(repo, 'log', '-1', '--format=%s'), 'feature');
  assert.equal(git(repo, 'show', 'HEAD:a.txt'), 'line1\nfeature\nline3');
});

test('should merge both sides, preserve CRLF and accept manual text', async t => {
  const repo = await fixture(t);
  await writeFile(join(repo, 'a.txt'), 'one\r\ntwo\r\nthree\r\n');
  await writeFile(join(repo, 'b.txt'), 'left\r\nbase\r\nright\r\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'base');
  git(repo, 'switch', '-c', 'topic');
  await writeFile(join(repo, 'a.txt'), 'one\r\ntopic\r\nthree\r\n');
  await writeFile(join(repo, 'b.txt'), 'left\r\ntopic-b\r\nright\r\n');
  git(repo, 'commit', '-am', 'topic');
  git(repo, 'switch', 'main');
  await writeFile(join(repo, 'a.txt'), 'one\r\nmain\r\nthree\r\n');
  await writeFile(join(repo, 'b.txt'), 'left\r\nmain-b\r\nright\r\n');
  git(repo, 'commit', '-am', 'main');

  const merge = run(repo, 'merge', '--no-edit', 'topic');
  assert.notEqual(merge.status, 0);
  const operation = await readOperationState(repo);
  assert.equal(operation.kind, 'merge');
  assert.equal(operation.branch, 'main');
  const repoDto = await inspectConflictRepo(repo, 'repo');
  assert.deepEqual(repoDto.files.map(file => file.path), ['a.txt', 'b.txt']);

  const a = await inspectConflictFile(repo, 'a.txt');
  assert.match(a.hunks[0].current, /main/);
  assert.match(a.hunks[0].incoming, /topic/);
  const b = await inspectConflictFile(repo, 'b.txt');
  const pending = emptyPendingDecisions();
  pending.hunks['a.txt'] = { 0: { choice: 'both' } };
  pending.hunks['b.txt'] = { 0: { choice: 'manual', text: 'resolved-one\nresolved-two\n' } };
  pending.revisions['a.txt'] = a.revision;
  pending.revisions['b.txt'] = b.revision;
  // 只记录决定时不改动工作树里的冲突标记。
  assert.match(await readFile(join(repo, 'a.txt'), 'utf8'), /<<<<<<</);
  assert.deepEqual(await submitConflictDecisions(repo, pending), ['a.txt', 'b.txt']);
  assert.equal(await readFile(join(repo, 'a.txt'), 'utf8'), 'one\r\nmain\r\ntopic\r\nthree\r\n');
  assert.equal(await readFile(join(repo, 'b.txt'), 'utf8'), 'left\r\nresolved-one\r\nresolved-two\r\nright\r\n');

  const outcome = await continueConflictOperation(repo);
  assert.equal(outcome.completed, true);
  assert.equal(outcome.kind, 'merge');
  assert.equal(git(repo, 'log', '-1', '--format=%s'), "Merge branch 'topic'");
  assert.equal(git(repo, 'show', 'HEAD:a.txt'), 'one\r\nmain\r\ntopic\r\nthree');
  assert.equal(git(repo, 'show', 'HEAD:b.txt'), 'left\r\nresolved-one\r\nresolved-two\r\nright');
});

test('should resolve a cherry-pick conflict from the picked commit and continue it', async t => {
  const repo = await fixture(t);
  await writeFile(join(repo, 'a.txt'), 'base\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'base');
  git(repo, 'switch', '-c', 'topic');
  await writeFile(join(repo, 'a.txt'), 'topic\n');
  git(repo, 'commit', '-am', 'topic commit');
  const picked = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'switch', 'main');
  await writeFile(join(repo, 'a.txt'), 'main\n');
  git(repo, 'commit', '-am', 'main commit');

  const cherryPick = run(repo, 'cherry-pick', '--no-edit', picked);
  assert.notEqual(cherryPick.status, 0);
  const operation = await readOperationState(repo);
  assert.equal(operation.kind, 'cherry-pick');
  assert.equal(operation.branch, 'main');
  const file = await inspectConflictFile(repo, 'a.txt');
  assert.match(file.hunks[0].current, /main/);
  assert.match(file.hunks[0].incoming, /topic/);
  const pending = emptyPendingDecisions();
  pending.hunks['a.txt'] = { 0: { choice: 'incoming' } };
  pending.revisions['a.txt'] = file.revision;
  assert.deepEqual(await submitConflictDecisions(repo, pending), ['a.txt']);
  const outcome = await continueConflictOperation(repo);
  assert.equal(outcome.completed, true);
  assert.equal(outcome.kind, 'cherry-pick');
  assert.equal(git(repo, 'show', 'HEAD:a.txt'), 'topic');
  assert.equal(git(repo, 'log', '-1', '--format=%s'), 'topic commit');
});

test('should choose a whole binary version and stage it before continuing a merge', async t => {
  const repo = await fixture(t);
  await writeFile(join(repo, 'data.bin'), Buffer.from([0, 1, 2, 3]));
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'base');
  git(repo, 'switch', '-c', 'topic');
  await writeFile(join(repo, 'data.bin'), Buffer.from([0, 1, 9, 3]));
  git(repo, 'commit', '-am', 'topic binary');
  git(repo, 'switch', 'main');
  await writeFile(join(repo, 'data.bin'), Buffer.from([0, 8, 2, 3]));
  git(repo, 'commit', '-am', 'main binary');

  const merge = run(repo, 'merge', '--no-edit', 'topic');
  assert.notEqual(merge.status, 0);
  const file = await inspectConflictFile(repo, 'data.bin');
  assert.equal(file.mode, 'whole-file');
  assert.equal(file.binary, true);
  assert.equal(file.hunks.length, 0);
  assert.equal(file.canStage, false);
  assert.equal(file.currentExists, true);
  assert.equal(file.incomingExists, true);
  await assert.rejects(submitConflictDecisions(repo, emptyPendingDecisions()), /Resolve all conflicts/);
  const pending = emptyPendingDecisions();
  pending.wholeFile['data.bin'] = 'current';
  pending.revisions['data.bin'] = file.revision;
  assert.deepEqual(await submitConflictDecisions(repo, pending), ['data.bin']);
  assert.deepEqual([...await readFile(join(repo, 'data.bin'))], [0, 8, 2, 3]);
  const outcome = await continueConflictOperation(repo);
  assert.equal(outcome.completed, true);
  const data = await readFile(join(repo, 'data.bin'));
  assert.deepEqual([...data], [0, 8, 2, 3]);
});

test('should report the next conflict when continuing a multi-commit rebase', async t => {
  const repo = await fixture(t);
  await writeFile(join(repo, 'a.txt'), 'base\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'base');
  git(repo, 'switch', '-c', 'feature');
  await writeFile(join(repo, 'a.txt'), 'f1\n');
  git(repo, 'commit', '-am', 'f1');
  await writeFile(join(repo, 'a.txt'), 'f2\n');
  git(repo, 'commit', '-am', 'f2');
  git(repo, 'switch', 'main');
  await writeFile(join(repo, 'a.txt'), 'm1\n');
  git(repo, 'commit', '-am', 'm1');
  git(repo, 'switch', 'feature');

  const rebase = run(repo, 'rebase', 'main');
  assert.notEqual(rebase.status, 0);
  let operation = await readOperationState(repo);
  assert.equal(operation.step, 1);
  assert.equal(operation.total, 2);
  let file = await inspectConflictFile(repo, 'a.txt');
  assert.match(file.hunks[0].current, /m1/);
  assert.match(file.hunks[0].incoming, /f1/);
  // 第一阶段故意保留上游 m1，使下一个提交 f2 的补丁上下文再次冲突。
  const firstPending = emptyPendingDecisions();
  firstPending.hunks['a.txt'] = { 0: { choice: 'current' } };
  firstPending.revisions['a.txt'] = file.revision;
  assert.deepEqual(await submitConflictDecisions(repo, firstPending), ['a.txt']);

  const firstContinue = await continueConflictOperation(repo);
  assert.equal(firstContinue.completed, false);
  assert.equal(firstContinue.stillActive, true);
  operation = await readOperationState(repo);
  assert.equal(operation.step, 2);
  file = await inspectConflictFile(repo, 'a.txt');
  assert.match(file.hunks[0].current, /m1/);
  assert.match(file.hunks[0].incoming, /f2/);
  const secondPending = emptyPendingDecisions();
  secondPending.hunks['a.txt'] = { 0: { choice: 'incoming' } };
  secondPending.revisions['a.txt'] = file.revision;
  assert.deepEqual(await submitConflictDecisions(repo, secondPending), ['a.txt']);

  const secondContinue = await continueConflictOperation(repo);
  assert.equal(secondContinue.completed, true);
  assert.equal(await readOperationState(repo), undefined);
  assert.equal(git(repo, 'show', 'HEAD:a.txt'), 'f2');
  // 第一阶段选择了上游版本，f1 重放后没有留下改动而被丢弃，历史保留 m1 与最终的 f2。
  assert.equal(git(repo, 'log', '--format=%s', '-2').split('\n').join('|'), 'f2|m1');
});

test('should defer all decisions and submit every resolved file of a repository in one batch', async t => {
  const repo = await fixture(t);
  await writeFile(join(repo, 'a.txt'), 'baseA\n');
  await writeFile(join(repo, 'b.txt'), 'baseB\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'base');
  git(repo, 'switch', '-c', 'topic');
  await writeFile(join(repo, 'a.txt'), 'topicA\n');
  await writeFile(join(repo, 'b.txt'), 'topicB\n');
  git(repo, 'commit', '-am', 'topic');
  git(repo, 'switch', 'main');
  await writeFile(join(repo, 'a.txt'), 'mainA\n');
  await writeFile(join(repo, 'b.txt'), 'mainB\n');
  git(repo, 'commit', '-am', 'main');
  const merge = run(repo, 'merge', '--no-edit', 'topic');
  assert.notEqual(merge.status, 0);

  const initial = await inspectConflictRepoDetail(repo, 'repo', [], emptyPendingDecisions(), 1);
  assert.equal(initial.files.length, 2);
  assert.equal(initial.pending, 2);
  assert.equal(initial.ready, false);
  assert.equal(initial.canSubmit, false);
  const a = initial.files.find(file => file.path === 'a.txt');
  const b = initial.files.find(file => file.path === 'b.txt');
  assert.equal(a.hunks.length, 1);
  assert.equal(b.hunks.length, 1);

  const empty = emptyPendingDecisions();
  await assert.rejects(submitConflictDecisions(repo, empty), /Resolve all conflicts/);

  const pending = emptyPendingDecisions();
  pending.hunks['a.txt'] = { 0: { choice: 'current' } };
  pending.hunks['b.txt'] = { 0: { choice: 'manual', text: 'resolved B\n' } };
  pending.revisions['a.txt'] = a.revision;
  pending.revisions['b.txt'] = b.revision;
  const marked = await inspectConflictRepoDetail(repo, 'repo', [], pending, 1);
  assert.equal(marked.pending, 0);
  assert.equal(marked.resolvedFiles, 2);
  assert.equal(marked.ready, true);
  assert.equal(marked.canSubmit, true);
  assert.equal(marked.files.find(file => file.path === 'a.txt').hunks[0].pending.choice, 'current');
  // 只记录决定时工作树保持原样。
  assert.match(await readFile(join(repo, 'a.txt'), 'utf8'), /<<<<<<</);

  const stale = { ...pending, revisions: { ...pending.revisions, 'a.txt': 'stale' } };
  await assert.rejects(submitConflictDecisions(repo, stale), /changed on disk/);
  assert.match(await readFile(join(repo, 'a.txt'), 'utf8'), /<<<<<<</);

  const stagedPaths = await submitConflictDecisions(repo, pending);
  assert.deepEqual(stagedPaths, ['a.txt', 'b.txt']);
  assert.equal(await readFile(join(repo, 'a.txt'), 'utf8'), 'mainA\n');
  assert.equal(await readFile(join(repo, 'b.txt'), 'utf8'), 'resolved B\n');
  assert.equal(git(repo, 'ls-files', '-u'), '');
  const after = await inspectConflictRepoDetail(repo, 'repo', stagedPaths, emptyPendingDecisions(), 2);
  assert.equal(after.files.length, 0);
  assert.equal(after.staged.length, 2);
  assert.equal(after.canContinue, true);
  const outcome = await continueConflictOperation(repo);
  assert.equal(outcome.completed, true);
  assert.equal(git(repo, 'show', 'HEAD:a.txt'), 'mainA');
  assert.equal(git(repo, 'show', 'HEAD:b.txt'), 'resolved B');
});

test('should defer whole-file choices and stage binary and deleted files with the same batch submit', async t => {
  const repo = await fixture(t);
  await writeFile(join(repo, 'data.bin'), Buffer.from([0, 1, 2, 3]));
  await writeFile(join(repo, 'gone.txt'), 'base\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'base');
  git(repo, 'switch', '-c', 'topic');
  await writeFile(join(repo, 'data.bin'), Buffer.from([0, 1, 9, 3]));
  git(repo, 'rm', '-q', 'gone.txt');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'topic');
  git(repo, 'switch', 'main');
  await writeFile(join(repo, 'data.bin'), Buffer.from([0, 8, 2, 3]));
  await writeFile(join(repo, 'gone.txt'), 'main changed\n');
  git(repo, 'commit', '-am', 'main');
  const merge = run(repo, 'merge', '--no-edit', 'topic');
  assert.notEqual(merge.status, 0);

  const detail = await inspectConflictRepoDetail(repo, 'repo', [], emptyPendingDecisions(), 1);
  const binary = detail.files.find(file => file.path === 'data.bin');
  const gone = detail.files.find(file => file.path === 'gone.txt');
  assert.equal(binary.mode, 'whole-file');
  assert.equal(binary.binary, true);
  assert.equal(gone.mode, 'whole-file');
  assert.equal(gone.incomingExists, false);
  const pending = emptyPendingDecisions();
  pending.wholeFile['data.bin'] = 'incoming';
  pending.wholeFile['gone.txt'] = 'incoming';
  pending.revisions['data.bin'] = binary.revision;
  pending.revisions['gone.txt'] = gone.revision;
  const marked = await inspectConflictRepoDetail(repo, 'repo', [], pending, 1);
  assert.equal(marked.ready, true);
  assert.equal(marked.pending, 0);
  // 选择暂存前仍是 Git 留下的原冲突文件。
  assert.deepEqual([...await readFile(join(repo, 'data.bin'))], [0, 8, 2, 3]);
  assert.equal(existsSync(join(repo, 'gone.txt')), true);

  const stagedPaths = await submitConflictDecisions(repo, pending);
  assert.deepEqual(stagedPaths, ['data.bin', 'gone.txt']);
  assert.deepEqual([...await readFile(join(repo, 'data.bin'))], [0, 1, 9, 3]);
  assert.equal(existsSync(join(repo, 'gone.txt')), false);
  assert.equal(git(repo, 'ls-files', '-u'), '');
  const outcome = await continueConflictOperation(repo);
  assert.equal(outcome.completed, true);
  assert.equal(existsSync(join(repo, 'gone.txt')), false);
});

test('should abort merge, rebase --apply, cherry-pick and revert conflicts and restore the previous state', async t => {
  {
    const repo = await fixture(t, 'merge-abort');
    await writeFile(join(repo, 'a.txt'), 'base\n'); git(repo, 'add', '.'); git(repo, 'commit', '-m', 'base');
    git(repo, 'switch', '-c', 'topic'); await writeFile(join(repo, 'a.txt'), 'topic\n'); git(repo, 'commit', '-am', 'topic');
    git(repo, 'switch', 'main'); await writeFile(join(repo, 'a.txt'), 'main\n'); git(repo, 'commit', '-am', 'main');
    assert.notEqual(run(repo, 'merge', '--no-edit', 'topic').status, 0);
    const state = await readOperationState(repo);
    assert.equal(state.kind, 'merge');
    assert.equal(operationCapabilities(state.kind).canAbort, true);
    const outcome = await abortConflictOperation(repo);
    assert.equal(outcome.completed, true);
    assert.equal(outcome.kind, 'merge');
    assert.equal(await readOperationState(repo), undefined);
    assert.equal(await readFile(join(repo, 'a.txt'), 'utf8'), 'main\n');
    assert.equal(git(repo, 'status', '--porcelain'), '');
  }
  {
    const repo = await fixture(t, 'rebase-apply-abort');
    await writeFile(join(repo, 'a.txt'), 'base\n'); git(repo, 'add', '.'); git(repo, 'commit', '-m', 'base');
    git(repo, 'switch', '-c', 'feature'); await writeFile(join(repo, 'a.txt'), 'feature\n'); git(repo, 'commit', '-am', 'feature');
    const original = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'switch', 'main'); await writeFile(join(repo, 'a.txt'), 'main\n'); git(repo, 'commit', '-am', 'main');
    git(repo, 'switch', 'feature');
    assert.notEqual(run(repo, 'rebase', '--apply', 'main').status, 0);
    const state = await readOperationState(repo);
    assert.equal(state.kind, 'rebase');
    assert.equal(operationCapabilities(state.kind).canAbort, true);
    const outcome = await abortConflictOperation(repo);
    assert.equal(outcome.completed, true);
    assert.equal(await readOperationState(repo), undefined);
    assert.equal(git(repo, 'rev-parse', 'HEAD'), original);
    assert.equal(await readFile(join(repo, 'a.txt'), 'utf8'), 'feature\n');
  }
  {
    const repo = await fixture(t, 'cherry-abort');
    await writeFile(join(repo, 'a.txt'), 'base\n'); git(repo, 'add', '.'); git(repo, 'commit', '-m', 'base');
    git(repo, 'switch', '-c', 'topic'); await writeFile(join(repo, 'a.txt'), 'topic\n'); git(repo, 'commit', '-am', 'topic');
    const picked = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'switch', 'main'); await writeFile(join(repo, 'a.txt'), 'main\n'); git(repo, 'commit', '-am', 'main');
    const original = git(repo, 'rev-parse', 'HEAD');
    assert.notEqual(run(repo, 'cherry-pick', '--no-edit', picked).status, 0);
    const state = await readOperationState(repo);
    assert.equal(state.kind, 'cherry-pick');
    const outcome = await abortConflictOperation(repo);
    assert.equal(outcome.completed, true);
    assert.equal(outcome.kind, 'cherry-pick');
    assert.equal(await readOperationState(repo), undefined);
    assert.equal(git(repo, 'rev-parse', 'HEAD'), original);
    assert.equal(await readFile(join(repo, 'a.txt'), 'utf8'), 'main\n');
  }
  {
    const repo = await fixture(t, 'revert-abort');
    await writeFile(join(repo, 'a.txt'), 'base\n'); git(repo, 'add', '.'); git(repo, 'commit', '-m', 'base');
    await writeFile(join(repo, 'a.txt'), 'change1\n'); git(repo, 'commit', '-am', 'change1');
    await writeFile(join(repo, 'a.txt'), 'change2\n'); git(repo, 'commit', '-am', 'change2');
    const original = git(repo, 'rev-parse', 'HEAD');
    assert.notEqual(run(repo, 'revert', '--no-edit', 'HEAD~1').status, 0);
    const state = await readOperationState(repo);
    assert.equal(state.kind, 'revert');
    const outcome = await abortConflictOperation(repo);
    assert.equal(outcome.completed, true);
    assert.equal(outcome.kind, 'revert');
    assert.equal(await readOperationState(repo), undefined);
    assert.equal(git(repo, 'rev-parse', 'HEAD'), original);
    assert.equal(await readFile(join(repo, 'a.txt'), 'utf8'), 'change2\n');
  }
});

test('should detect git am conflicts, expose am capabilities and abort them', async t => {
  const folder = realpathSync(await mkdtemp(join(tmpdir(), 'super-cat-am-')));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const repo = join(folder, 'repo');
  await writeFile(join(folder, '.keep'), '');
  git(folder, 'init', '-b', 'main', 'repo');
  git(repo, 'config', 'user.name', 'Fixture');
  git(repo, 'config', 'user.email', 'fixture@example.invalid');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'config', 'core.autocrlf', 'false');
  await writeFile(join(repo, 'a.txt'), 'base\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'base');
  git(repo, 'switch', '-c', 'side');
  await writeFile(join(repo, 'a.txt'), 'side\n');
  git(repo, 'commit', '-am', 'side patch');
  const patch = execFileSync('git', ['format-patch', '-1', '--stdout', 'side'], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git(repo, 'switch', 'main');
  await writeFile(join(repo, 'a.txt'), 'main\n');
  git(repo, 'commit', '-am', 'main');
  const patchFile = join(folder, 'side.patch');
  await writeFile(patchFile, patch);
  const apply = spawnSync('git', ['am', '--3way', patchFile], { cwd: repo, encoding: 'utf8', windowsHide: true, env: { ...process.env, GIT_EDITOR: 'true' } });
  assert.notEqual(apply.status, 0);
  const state = await readOperationState(repo);
  assert.equal(state.kind, 'am');
  assert.equal(state.branch, 'main');
  const capabilities = operationCapabilities('am');
  assert.equal(capabilities.canContinue, true);
  assert.equal(capabilities.canAbort, true);
  assert.deepEqual(capabilities.abortArgs, ['am', '--abort']);
  const file = await inspectConflictFile(repo, 'a.txt');
  assert.match(file.hunks[0].current, /main/);
  assert.match(file.hunks[0].incoming, /side/);
  const outcome = await abortConflictOperation(repo);
  assert.equal(outcome.completed, true);
  assert.equal(outcome.kind, 'am');
  assert.equal(await readOperationState(repo), undefined);
  assert.equal(await readFile(join(repo, 'a.txt'), 'utf8'), 'main\n');
});

test('should report unmerged-index conflicts without inventing continue or abort commands', async t => {
  const repo = await fixture(t);
  await writeFile(join(repo, 'a.txt'), 'base\n'); git(repo, 'add', '.'); git(repo, 'commit', '-m', 'base');
  git(repo, 'switch', '-c', 'topic'); await writeFile(join(repo, 'a.txt'), 'topic\n'); git(repo, 'commit', '-am', 'topic');
  git(repo, 'switch', 'main'); await writeFile(join(repo, 'a.txt'), 'main\n'); git(repo, 'commit', '-am', 'main');
  assert.notEqual(run(repo, 'merge', '--no-edit', 'topic').status, 0);
  // 模拟 stash pop 或手工 merge-file 只留下未合并索引、没有操作标记的状态。
  await rm(join(repo, '.git', 'MERGE_HEAD'), { force: true });
  // 已确认没有进行中操作的普通仓库可以跳过仅用于未合并索引的 git ls-files 探测。
  assert.equal(await readOperationState(repo, { probeUnmerged: false }), undefined);
  const state = await readOperationState(repo);
  assert.equal(state.kind, 'unmerged');
  const capabilities = operationCapabilities('unmerged');
  assert.equal(capabilities.canContinue, false);
  assert.equal(capabilities.canAbort, false);
  await assert.rejects(continueConflictOperation(repo), /do not support/);
  await assert.rejects(abortConflictOperation(repo), /do not support/);
});

test('should apply and stage unmerged-index decisions through ConflictService', async t => {
  const repo = await fixture(t, 'unmerged-apply');
  await writeFile(join(repo, 'a.txt'), 'base\n'); git(repo, 'add', '.'); git(repo, 'commit', '-m', 'base');
  git(repo, 'switch', '-c', 'topic'); await writeFile(join(repo, 'a.txt'), 'topic\n'); git(repo, 'commit', '-am', 'topic');
  git(repo, 'switch', 'main'); await writeFile(join(repo, 'a.txt'), 'main\n'); git(repo, 'commit', '-am', 'main');
  assert.notEqual(run(repo, 'merge', '--no-edit', 'topic').status, 0);
  await rm(join(repo, '.git', 'MERGE_HEAD'), { force: true });

  const fakeRepo = { root: repo, name: 'unmerged-apply', operation: { kind: 'unmerged' } };
  const service = new ConflictService({
    logger: createLogger({ appendLine: () => {} }),
    findRepository: root => root === repo ? fakeRepo : undefined,
    repositories: () => [fakeRepo],
    refresh: async () => {},
    confirm: async () => true,
    refreshOpenDocument: async () => {}
  });
  const detail = await service.repoDetail(repo);
  assert.equal(detail.operation.kind, 'unmerged');
  assert.equal(detail.files.length, 1);
  const file = detail.files[0];
  assert.equal(file.hunks.length, 1);
  assert.equal((await service.chooseHunk({ repoId: repo, path: 'a.txt', revision: file.revision, index: 0, choice: 'incoming' })).ok, true);
  const result = await service.applyResolutions(repo);
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(result.repos, []);
  assert.equal(await readFile(join(repo, 'a.txt'), 'utf8'), 'topic\n');
  assert.equal(git(repo, 'ls-files', '-u'), '');
  assert.equal(git(repo, 'diff', '--cached', '--name-only'), 'a.txt');
});

test('should accept the deleting side of a modify/delete conflict and stage the removal', async t => {
  const repo = await fixture(t);
  await writeFile(join(repo, 'gone.txt'), 'base\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'base');
  git(repo, 'switch', '-c', 'topic');
  git(repo, 'rm', '-q', 'gone.txt');
  git(repo, 'commit', '-m', 'delete gone');
  git(repo, 'switch', 'main');
  await writeFile(join(repo, 'gone.txt'), 'main change\n');
  git(repo, 'commit', '-am', 'modify gone');

  const merge = run(repo, 'merge', '--no-edit', 'topic');
  assert.notEqual(merge.status, 0);
  const file = await inspectConflictFile(repo, 'gone.txt');
  assert.equal(file.mode, 'whole-file');
  assert.equal(file.binary, false);
  assert.equal(file.currentExists, true);
  assert.equal(file.incomingExists, false);
  assert.equal(file.summary, 'Incoming deleted');
  assert.equal(file.canStage, false);
  const pending = emptyPendingDecisions();
  pending.wholeFile['gone.txt'] = 'incoming';
  pending.revisions['gone.txt'] = file.revision;
  assert.deepEqual(await submitConflictDecisions(repo, pending), ['gone.txt']);
  assert.equal(existsSync(join(repo, 'gone.txt')), false);
  const outcome = await continueConflictOperation(repo);
  assert.equal(outcome.completed, true);
  assert.equal(existsSync(join(repo, 'gone.txt')), false);
});
