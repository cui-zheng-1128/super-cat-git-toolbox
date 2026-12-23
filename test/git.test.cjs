const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtemp, mkdir, readFile, writeFile, rm } = require('node:fs/promises');
const { existsSync, realpathSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { commitChanges, compactableDirectories, discover, fastForwardArguments, localBranchNames, readBlob, readGitState, readHead, recentCommits, runGit, snapshot, worktreeChanges } = require('../dist/core/git');
const { canAddBranchToRepository, canDeleteBranchEverywhere, canDeleteRepositoryBranch } = require('../dist/core/policy');

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

async function fixture(t) {
  // Windows 的临时目录可能是 8.3 短路径，原生 realpath 才会展开成与 git 输出一致的长路径。
  const folder = realpathSync.native(await mkdtemp(join(tmpdir(), 'super-cat-test-')));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return folder;
}

function init(repo) {
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'Fixture');
  git(repo, 'config', 'user.email', 'fixture@example.invalid');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'config', 'core.autocrlf', 'false');
}

test('should only report a repository as conflicted while unmerged index entries remain', async t => {
  const repo = await fixture(t);
  init(repo);
  await writeFile(join(repo, 'a.txt'), 'base\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'base');
  git(repo, 'switch', '-c', 'feature');
  await writeFile(join(repo, 'a.txt'), 'feature\n');
  git(repo, 'commit', '-am', 'feature change');
  git(repo, 'switch', 'main');
  await writeFile(join(repo, 'a.txt'), 'main\n');
  git(repo, 'commit', '-am', 'main change');
  try { git(repo, 'merge', '--no-edit', 'feature'); } catch { /* expected conflict */ }
  const conflicted = await snapshot(repo);
  assert.equal(conflicted.operation?.kind, 'merge');
  assert.equal(conflicted.conflicted, true);
  await writeFile(join(repo, 'a.txt'), 'resolved\n');
  git(repo, 'add', 'a.txt');
  const resolved = await snapshot(repo);
  assert.equal(resolved.operation?.kind, 'merge', 'The operation marker stays until the merge is committed.');
  assert.equal(resolved.conflicted, false, 'Once every conflict is staged the repository no longer reports an active conflict.');
});

test('should discover nested repositories and linked worktrees exactly once', async t => {
  const folder = await fixture(t);
  const repo = join(folder, 'a', 'repo');
  const worktree = join(folder, 'linked');
  const ignored = join(folder, 'node_modules', 'ignored');
  for (const path of [repo, ignored]) {
    await mkdir(path, { recursive: true });
    init(path);
  }
  git(repo, 'commit', '--allow-empty', '-m', 'Initial commit');
  git(repo, 'worktree', 'add', '-b', 'feature/linked', worktree);

  const found = await discover([folder, repo]);
  assert.deepEqual(found.errors, []);
  assert.deepEqual(found.roots, [repo, worktree].sort());
  assert.equal((await snapshot(worktree)).branch, 'feature/linked');
  assert.deepEqual((await snapshot(repo)).otherWorktrees, { 'feature/linked': worktree });
});

test('should read the five newest commits and pin each commit diff to its first parent', async t => {
  const repo = await fixture(t);
  init(repo);
  const subjects = ['Base', 'Topic 2', 'Topic 3', 'Topic 4', 'Topic 5', 'Topic 6', 'Topic 7'];
  for (const [index, subject] of subjects.entries()) {
    await writeFile(join(repo, 'history.txt'), `${subject}\n`);
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', subject, ...(index === subjects.length - 1 ? ['-m', 'Final body'] : []));
    if (index === 1) { await writeFile(join(repo, 'only-in-first-topic.txt'), 'first\n'); }
  }
  const tip = git(repo, 'rev-parse', 'HEAD');
  const parent = git(repo, 'rev-parse', 'HEAD~1');
  const commits = await recentCommits(repo, tip, 5);
  assert.deepEqual(commits.map(commit => commit.subject), ['Topic 7', 'Topic 6', 'Topic 5', 'Topic 4', 'Topic 3']);
  assert.equal(commits[0].message, 'Topic 7\n\nFinal body');
  assert.equal(commits[1].message, 'Topic 6');
  assert.deepEqual(commits[0].parents, [commits[1].oid]);
  assert.deepEqual((await recentCommits(repo, tip, 1)).map(commit => commit.subject), ['Topic 7']);
  const rootCommit = git(repo, 'rev-list', '--max-parents=0', 'HEAD');
  assert.deepEqual((await recentCommits(repo, rootCommit, 1))[0].parents, []);
  const { changes, span } = await commitChanges(repo, git(repo, 'rev-parse', 'HEAD~2'));
  assert.deepEqual(changes.map(change => change.path), ['history.txt']);
  assert.equal(span.left, git(repo, 'rev-parse', 'HEAD~3'));
  assert.equal(span.right, git(repo, 'rev-parse', 'HEAD~2'));
  assert.equal(parent, commits[1].oid);
  assert.equal((await readBlob(repo, tip, 'only-in-first-topic.txt')).toString(), 'first\n');
});

test('should reuse cached first parents and list snapshot folders in one tree read', async t => {
  const repo = await fixture(t);
  init(repo);
  for (const path of ['src/deep/nested/a.ts', 'src/other/b.ts', 'solo/inner/c.ts']) {
    await mkdir(join(repo, path, '..'), { recursive: true });
    await writeFile(join(repo, path), 'base\n');
  }
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'Base');
  await writeFile(join(repo, 'src/deep/nested/a.ts'), 'changed\n');
  await writeFile(join(repo, 'solo/inner/c.ts'), 'changed\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'Topic');
  const tip = git(repo, 'rev-parse', 'HEAD');
  const parent = git(repo, 'rev-parse', 'HEAD~1');
  const commits = await recentCommits(repo, tip, 1);
  assert.deepEqual(commits[0].parents, [parent]);
  const { changes, span } = await commitChanges(repo, tip, undefined, commits[0].parents[0]);
  assert.equal(span.left, parent);
  assert.equal(span.right, tip);
  assert.deepEqual(changes.map(change => change.path).sort(), ['solo/inner/c.ts', 'src/deep/nested/a.ts']);
  const compactable = await compactableDirectories(repo, span, changes);
  // src 下还有 other 兄弟目录，不能压缩；src/deep 只有 nested，solo 只有 inner；末级目录包含文件，不能压缩。
  assert.deepEqual([...compactable].sort(), ['solo', 'src/deep']);
  const root = git(repo, 'rev-list', '--max-parents=0', 'HEAD');
  const rootDiff = await commitChanges(repo, root, undefined, '');
  assert.equal(rootDiff.span.left, '');
});

test('should derive branch deletion and repository addition availability', () => {
  const ref = name => ({ name, fullName: `refs/heads/${name}`, oid: 'a'.repeat(40) });
  const repo = (commonDir, names) => ({ root: commonDir, commonDir, name: commonDir, dirty: false, otherWorktreeDirty: {}, local: names.map(ref), tracking: [], remotes: [], otherWorktrees: {} });
  const oneBranch = repo('one', ['main']);
  const twoBranches = repo('two', ['main', 'topic']);
  const featureOnly = repo('feature', ['topic']);
  assert.equal(canDeleteRepositoryBranch(oneBranch, 'main', 'main'), false);
  assert.equal(canDeleteRepositoryBranch(twoBranches, 'topic', 'main'), true);
  assert.equal(canDeleteRepositoryBranch(twoBranches, 'main', 'main'), true);
  assert.equal(canDeleteRepositoryBranch(featureOnly, 'topic', 'main'), false);
  assert.equal(canDeleteBranchEverywhere([oneBranch], 'main', 'main'), false);
  assert.equal(canDeleteBranchEverywhere([twoBranches, featureOnly], 'topic', 'main'), true);
  assert.equal(canDeleteBranchEverywhere([{ ...featureOnly, local: [ref('topic')] }], 'topic', 'main'), false);
  assert.equal(canAddBranchToRepository([twoBranches, featureOnly], 'topic'), false);
  assert.equal(canAddBranchToRepository([twoBranches, featureOnly], 'main'), true);
  assert.equal(canAddBranchToRepository([twoBranches, { ...featureOnly, local: [] }], 'topic'), false);
});

test('should read root and merge commits against the empty tree or first parent', async t => {
  const repo = await fixture(t);
  init(repo);
  await writeFile(join(repo, 'root.txt'), 'root\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'Root');
  const root = git(repo, 'rev-parse', 'HEAD');
  const rootDiff = await commitChanges(repo, root);
  assert.deepEqual(rootDiff.changes.map(change => [change.status, change.path]), [['A', 'root.txt']]);
  assert.equal(rootDiff.span.left, '');
  git(repo, 'switch', '-c', 'side');
  await writeFile(join(repo, 'side.txt'), 'side\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'Side');
  git(repo, 'switch', 'main');
  await writeFile(join(repo, 'main.txt'), 'main\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'Main');
  const main = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'merge', '--no-ff', 'side', '-m', 'Merge');
  const merge = git(repo, 'rev-parse', 'HEAD');
  const mergeDiff = await commitChanges(repo, merge);
  assert.equal(mergeDiff.span.left, main);
  assert.deepEqual(mergeDiff.changes.map(change => change.path), ['side.txt']);
  assert.equal((await readBlob(repo, mergeDiff.span.right, 'side.txt')).toString(), 'side\n');
});

test('should refresh a remote-tracking ref without changing the branch or worktree', async t => {
  const folder = await fixture(t);
  const remote = join(folder, 'remote');
  const local = join(folder, 'local');
  await mkdir(remote);
  init(remote);
  git(remote, 'commit', '--allow-empty', '-m', 'Initial');
  git(folder, 'clone', remote, local);
  git(remote, 'commit', '--allow-empty', '-m', 'New remote commit');
  const before = await snapshot(local);
  await runGit(local, ['fetch', '--no-recurse-submodules', '--', 'origin']);
  const after = await snapshot(local);
  assert.notEqual(after.tracking.find(ref => ref.name === 'origin/main').oid, before.tracking[0].oid);
  assert.equal(after.head, before.head);
});

test('should read head state and local branch names without a full snapshot', async t => {
  const repo = await fixture(t);
  init(repo);
  await writeFile(join(repo, 'a.txt'), 'a');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'Base');
  git(repo, 'branch', 'feature/one');
  git(repo, 'branch', 'feature/two');
  const expected = git(repo, 'rev-parse', 'HEAD');
  assert.deepEqual(await readHead(repo), { head: expected, branch: 'main' });
  assert.deepEqual((await localBranchNames(repo)).sort(), ['feature/one', 'feature/two', 'main']);
  git(repo, 'checkout', '--detach');
  const detached = await readHead(repo);
  assert.equal(detached.head, expected);
  assert.equal(detached.branch, undefined);
});

test('should pass a commit message with shell characters unchanged and keep the Git error output', async t => {
  const repo = await fixture(t);
  init(repo);
  await writeFile(join(repo, 'a.txt'), 'a');
  await runGit(repo, ['add', '-A']);
  const message = `it's "quoted" $HOME; & | done`;
  await runGit(repo, ['commit', '-m', message]);
  assert.equal(git(repo, 'log', '-1', '--format=%s'), message);
  await assert.rejects(runGit(repo, ['checkout', 'no-such-branch', '--']), error => /no-such-branch/.test(error.output));
});

test('should fast-forward main without checking it out and refuse a diverged main', async t => {
  const folder = await fixture(t);
  const remote = join(folder, 'remote');
  const local = join(folder, 'local');
  await mkdir(remote);
  init(remote);
  git(remote, 'commit', '--allow-empty', '-m', 'Initial');
  git(folder, 'clone', remote, local);
  init(local);
  git(local, 'switch', '-c', 'topic');
  git(remote, 'commit', '--allow-empty', '-m', 'Remote update');
  let repo = await snapshot(local);
  await runGit(local, fastForwardArguments(repo, repo.local.find(ref => ref.name === 'main')));
  repo = await snapshot(local);
  assert.equal(repo.local.find(ref => ref.name === 'main').oid, git(remote, 'rev-parse', 'HEAD'));
  assert.equal(repo.branch, 'topic');

  git(remote, 'commit', '--allow-empty', '-m', 'Second remote update');
  git(local, 'update-ref', 'refs/heads/main', git(local, 'commit-tree', 'main^{tree}', '-p', 'main', '-m', 'Local only'));
  repo = await snapshot(local);
  await assert.rejects(runGit(local, fastForwardArguments(repo, repo.local.find(ref => ref.name === 'main'))),
    error => /non-fast-forward|rejected/.test(error.output));
});

test('should fast-forward a non-current feature branch from its configured remote branch', async t => {
  const folder = await fixture(t);
  const remote = join(folder, 'remote');
  const local = join(folder, 'local');
  await mkdir(remote);
  init(remote);
  git(remote, 'commit', '--allow-empty', '-m', 'Initial');
  git(remote, 'branch', 'feature');
  git(folder, 'clone', remote, local);
  init(local);
  git(local, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/mirror/*');
  git(local, 'fetch', 'origin');
  git(local, 'branch', '--track', 'mine', 'origin/mirror/feature');
  git(remote, 'commit', '--allow-empty', '-m', 'Remote feature update');
  git(remote, 'update-ref', 'refs/heads/feature', 'HEAD');
  let repo = await snapshot(local);
  const ref = repo.local.find(entry => entry.name === 'mine');
  assert.deepEqual(fastForwardArguments(repo, ref).slice(-2), ['origin', 'refs/heads/feature:refs/heads/mine']);
  await runGit(local, fastForwardArguments(repo, ref));
  repo = await snapshot(local);
  assert.equal(repo.local.find(entry => entry.name === 'mine').oid, git(remote, 'rev-parse', 'feature'));
  assert.equal(repo.branch, 'main');
});

test('should restore added, modified and renamed files to a commit parent version', async t => {
  const repo = await fixture(t);
  init(repo);
  await writeFile(join(repo, 'a.txt'), 'base\n');
  await writeFile(join(repo, 'b.txt'), 'moved\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'Base');
  git(repo, 'switch', '-c', 'topic');
  await writeFile(join(repo, 'a.txt'), 'topic\n');
  await writeFile(join(repo, 'c.txt'), 'added\n');
  git(repo, 'mv', 'b.txt', 'd.txt');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'Topic');
  const { head } = await snapshot(repo);
  const { changes, span } = await commitChanges(repo, head);
  for (const change of changes) {
    const paths = [...new Set([change.oldPath, change.path].filter(Boolean))];
    await runGit(repo, ['restore', `--source=${span.left}`, '--worktree', '--', ...paths]);
  }
  assert.equal(await readFile(join(repo, 'a.txt'), 'utf8'), 'base\n');
  assert.equal(await readFile(join(repo, 'b.txt'), 'utf8'), 'moved\n');
  assert.equal(existsSync(join(repo, 'c.txt')), false);
  assert.equal(existsSync(join(repo, 'd.txt')), false);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), head);
});

test('should change the git state only when branch files change, including in a linked worktree', async t => {
  const folder = await fixture(t);
  const repo = join(folder, 'repo');
  const linked = join(folder, 'linked');
  await mkdir(repo);
  init(repo);
  git(repo, 'commit', '--allow-empty', '-m', 'Initial commit');
  git(repo, 'worktree', 'add', '-b', 'feature/linked', linked);
  const before = await readGitState(repo);
  await writeFile(join(repo, 'edit.txt'), 'not a branch change\n');
  git(repo, 'status');
  assert.equal(await readGitState(repo), before);
  const linkedBefore = await readGitState(linked);
  git(linked, 'branch', 'feature/nested/new');
  assert.notEqual(await readGitState(repo), before);
  assert.notEqual(await readGitState(linked), linkedBefore);
});

test('should list only staged, unstaged, and untracked worktree changes', async t => {
  const repo = await fixture(t);
  init(repo);
  await writeFile(join(repo, 'a.txt'), 'base\n');
  await writeFile(join(repo, 'b.txt'), 'base\n');
  await writeFile(join(repo, 'staged.txt'), 'base\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'Base');
  git(repo, 'switch', '-c', 'topic');
  await writeFile(join(repo, 'a.txt'), 'committed\n');
  git(repo, 'commit', '-am', 'Topic');
  await writeFile(join(repo, 'b.txt'), 'edited\n');
  await writeFile(join(repo, 'staged.txt'), 'staged\n');
  git(repo, 'add', 'staged.txt');
  await writeFile(join(repo, 'new.txt'), 'untracked\n');
  const { head, dirty } = await snapshot(repo);
  assert.equal(dirty, true);
  const { changes, span } = await worktreeChanges(repo, head);
  const byPath = Object.fromEntries(changes.map(change => [change.path, change]));
  assert.deepEqual(Object.keys(byPath).sort(), ['b.txt', 'new.txt', 'staged.txt']);
  assert.ok(changes.every(change => change.uncommitted));
  assert.equal(byPath['new.txt'].status, 'A');
  assert.equal(byPath['new.txt'].untracked, true);
  assert.equal(span.worktree, repo);
  assert.equal(span.left, head);
  assert.equal((await readBlob(repo, head, 'a.txt')).toString(), 'committed\n');
});