import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import * as vscode from 'vscode';
import {
  type ConflictAbortResult, type ConflictApplyResult, type ConflictContinueResult, type ConflictDecisionResult, type ConflictDetailResult,
  type ConflictFileRequestDto, type ConflictFileUpdateResult, type ConflictListResult,
  type DiscardFileRequestDto, type DiscardHunkRequestDto,
  type ResolveHunkRequestDto, type ResolveWholeFileRequestDto
} from './core/conflicts';
import { fastForwardArguments, mapLimited, type Ref, type RemoteHead, type Repository, snapshot, statusDirty, untrackedFiles } from './core/git';
import { uniqueRepositories } from './core/policy';
import { dirtyAt, parseRemoteTrackingRef, worktreeOf } from './core/repository';
import { ConflictService } from './features/conflicts/conflictService';
import { GitWriteRunner } from './features/git/writeRunner';
import { probeRemoteHeads, RemoteBranchService, validateBranchName, type RemoteBranchPageOptions } from './features/pullRemote/remoteBranchService';
import { describe, type Logger } from './logging/log';
import type { Node } from './treeModel';
import { openConflictFile, refreshOpenConflictDocument } from './vscode/conflictDocument';
import { confirm, input, pickMany, pickOne } from './vscode/dialogs';

export type ActionHost = {
  logger: Logger;
  findRepository(root: string): Repository;
  repositories(): Repository[];
  defaultBranch(): string;
  refresh(root?: string): Promise<void>;
  // 显示视图进度，并在用户停止任务时返回 undefined。
  track<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T | undefined>;
  notifySuccess(root: string, branch?: string): void;
  notifyFailure(root: string, branch?: string): void;
  showConflicts(root?: string): void;
  command: {
    (name: string, run: (node: Node) => Promise<unknown>): vscode.Disposable;
    <Args extends unknown[]>(name: string, run: (...args: Args) => Promise<unknown>): vscode.Disposable;
  };
};

type Target = { repo: Repository; branch: string };

const safeRefName = /^[A-Za-z0-9._/-]+$/;
const objectIdPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
function refArgument(ref: Ref): string {
  return safeRefName.test(ref.name) && !ref.name.startsWith('-') ? ref.name : ref.oid;
}

export function registerGitActions(host: ActionHost): vscode.Disposable[] {
  const writes = new GitWriteRunner({
    logger: host.logger, refresh: root => host.refresh(root), track: run => host.track(run),
    notifySuccess: (root, branch) => host.notifySuccess(root, branch)
  });
  const execute = writes.execute.bind(writes);
  const executeNative = writes.executeNative.bind(writes);
  const runNativeConflictAware = writes.runNativeConflictAware.bind(writes);
  const runConflictAware = writes.runConflictAware.bind(writes);

  const conflicts = new ConflictService({
    logger: host.logger,
    findRepository: root => host.findRepository(root),
    repositories: () => host.repositories(),
    refresh: root => host.refresh(root),
    confirm: (message, detail, action) => confirm(message, detail, action),
    refreshOpenDocument: (root, path) => refreshOpenConflictDocument(root, path)
  });

  const remoteBranches = new RemoteBranchService({
    logger: host.logger,
    repositories: () => host.repositories(),
    refresh: root => host.refresh(root),
    track: run => host.track(run),
    executeGit: async (cwd, args, refresh, branch) => { await execute(cwd, args, refresh, branch ? { branch } : undefined); }
  });

  function resolveNode(node: Node): Target {
    const scope = node.scopes?.[0];
    if (!scope?.branch) { throw new Error('Choose a branch or a repository under a branch.'); }
    return { repo: host.findRepository(scope.root), branch: scope.branch };
  }

  async function withFailure<T>(root: string | undefined, branch: string | undefined, run: () => Promise<T>): Promise<T> {
    try { return await run(); }
    catch (error) {
      if (root && branch) { host.notifyFailure(root, branch); }
      throw error;
    }
  }

  async function targetCommand<T>(node: Node, run: (target: Target) => Promise<T>): Promise<T> {
    const target = resolveNode(node);
    return await withFailure(target.repo.root, target.branch, () => run(target));
  }

  function recordRepoFailure(errors: string[], root: string, branch: string, name: string, error: unknown): void {
    host.notifyFailure(root, branch);
    errors.push(`${name}: ${describe(error)}`);
  }

  function requireCurrent({ repo, branch }: Target) {
    if (repo.branch !== branch) { throw new Error(`${repo.name} is no longer on ${branch}. Refresh the view.`); }
  }

  function ensureNoOperationInProgress(repo: Repository): void {
    if (repo.operation) { throw new Error(`${repo.name} already has a ${repo.operation.kind} in progress. Resolve or abort it first.`); }
  }

  type PushPlan = { remote: string; branch: string; upstream: boolean };

  function findUpstreamPlan(repo: Repository, ref: Ref | undefined): PushPlan | undefined {
    const parsed = parseRemoteTrackingRef(repo, ref?.upstream);
    return parsed ? { ...parsed, upstream: true } : undefined;
  }

  async function choosePushRemote({ repo, branch }: Target): Promise<PushPlan | undefined> {
    const planned = findUpstreamPlan(repo, repo.local.find(ref => ref.name === branch));
    if (planned) { return planned; }
    const names = repo.remotes.map(remote => remote.name);
    if (!names.length) { throw new Error(`${repo.name} has no Git remote.`); }
    const remote = names.length === 1 ? names[0] : names.includes('origin') ? 'origin'
      : await pickOne(names, { title: `Push ${branch} to which remote?` });
    return remote ? { remote, branch, upstream: false } : undefined;
  }

  // 优先询问远程仓库；远程无法应答时，使用已缓存的远程跟踪引用判断。
  async function checkRemoteBranch(repo: Repository, plan: PushPlan): Promise<boolean | undefined> {
    const cached = () => repo.tracking.some(ref => ref.fullName === `refs/remotes/${plan.remote}/${plan.branch}`);
    try {
      return await host.track(async signal => {
        const heads = await probeRemoteHeads(repo.root, plan.remote, signal, plan.branch);
        return heads.some(head => head.name === plan.branch);
      });
    } catch (error) {
      host.logger.warn('push', '无法连接远程，改用已缓存的远程分支判断', { remote: plan.remote, error: describe(error) });
      return cached();
    }
  }

  function buildPushArguments(plan: PushPlan, force: boolean): string[] {
    const args = force ? ['push', '--force-with-lease'] : ['push'];
    return plan.upstream ? args : [...args, plan.remote, plan.branch];
  }

  async function pushTarget(target: Target): Promise<void> {
    requireCurrent(target);
    const { repo, branch } = target;
    const plan = await choosePushRemote(target);
    if (!plan) { host.logger.info('push', '用户取消了推送目标选择', { repo: repo.name, branch }); return; }
    host.logger.info('push', '推送方案已确定', { repo: repo.name, branch, remote: plan.remote, remoteBranch: plan.branch, upstream: plan.upstream });
    const exists = await checkRemoteBranch(repo, plan);
    if (exists === undefined) { host.logger.info('push', '远程分支检查已停止', { repo: repo.name, branch }); return; }
    host.logger.info('push', '远程分支检查完成', { repo: repo.name, remote: plan.remote, remoteBranch: plan.branch, exists });
    if (!exists) {
      if (await executeNative('git push --set-upstream', repo.root, true, native => native.push(repo.root, plan.remote, branch, true, false), true, branch)) { return; }
      await execute(repo.root, ['push', '--set-upstream', plan.remote, branch], true, { branch });
      return;
    }
    const options = [
      { label: '$(repo-push) Push', description: buildPushArguments(plan, false).join(' '), force: false },
      { label: '$(repo-force-push) Force Push', description: buildPushArguments(plan, true).join(' '), force: true }
    ];
    const picked = await pickOne(options, { title: `Push · ${repo.name} (${branch} → ${plan.remote}/${plan.branch})` });
    if (!picked) { host.logger.info('push', '用户取消了推送方式选择', { repo: repo.name, branch }); return; }
    if (picked.force) {
      const confirmed = await confirm(`Force push ${branch} in ${repo.name}?`,
        'Force-pushes with lease. Overwrites the remote branch if it changed since your last fetch.',
        'Force Push');
      host.logger.info('push', '强制推送确认结果', { repo: repo.name, branch, confirmed });
      if (!confirmed) { return; }
    }
    // 已配置 upstream 时沿用 Git 自己的推送映射，与不带参数的 git push 一致。
    const remote = plan.upstream ? undefined : plan.remote;
    const remoteBranch = plan.upstream ? undefined : plan.branch;
    if (await executeNative(picked.force ? 'git push --force-with-lease' : 'git push', repo.root, true,
      native => native.push(repo.root, remote, remoteBranch, false, picked.force), true, branch)) { return; }
    await execute(repo.root, buildPushArguments(plan, picked.force), true, { branch });
  }

  function rebaseTargets({ repo, branch }: Target): (vscode.QuickPickItem & { ref: Ref })[] {
    return [...repo.local, ...repo.tracking].filter(ref => ref.name !== branch).map(ref => ({
      label: ref.name, description: ref.fullName.startsWith('refs/heads/') ? 'Local' : 'Remote-tracking (cached)', ref
    }));
  }

  async function pickOperationRef(target: Target, title: (target: Target) => string): Promise<{ target: Target; ref: string } | undefined> {
    requireCurrent(target);
    ensureNoOperationInProgress(target.repo);
    const picked = await pickOne(rebaseTargets(target), { title: title(target), matchOnDescription: true });
    return picked ? { target, ref: refArgument(picked.ref) } : undefined;
  }

  function checkoutTargetFor(repo: Repository, branch: string, defaultBranch: string): string {
    const names = repo.local.map(ref => ref.name);
    if (branch !== defaultBranch) {
      if (!names.includes(defaultBranch)) {
        throw new Error(`${repo.name} has no local ${defaultBranch} branch to check out.`);
      }
      if (worktreeOf(repo, defaultBranch)) {
        throw new Error(`${branch} is checked out in another worktree, and ${defaultBranch} is already checked out elsewhere.`);
      }
      return defaultBranch;
    }
    const fallback = names
      .filter(name => name !== branch && !worktreeOf(repo, name))
      .sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }) || a.localeCompare(b))[0];
    if (!fallback) {
      throw new Error(`No other local branch in ${repo.name} is free to check out while ${branch} is deleted.`);
    }
    return fallback;
  }

  async function createBranch(repo: Repository, branch: string, base: Ref): Promise<void> {
    const current = host.findRepository(repo.root);
    if (current.local.some(ref => ref.name === branch)) { throw new Error(`${branch} already exists in ${repo.name}.`); }
    if (!current.local.some(ref => ref.fullName === base.fullName && ref.oid === base.oid)) {
      throw new Error(`${base.name} changed in ${repo.name}. Start the operation again.`);
    }
    if (await executeNative('git branch', repo.root, false, native => native.createBranch(repo.root, branch, base.oid), true, branch)) { return; }
    await execute(repo.root, ['branch', '--no-track', branch, base.oid], false, { branch });
  }

  async function inspectRemoteBranch(repo: Repository, branch: string, signal: AbortSignal): Promise<{ heads: RemoteHead[]; errors: string[] }> {
    const heads: RemoteHead[] = [];
    const errors: string[] = [];
    await Promise.all(repo.remotes.map(async ({ name: remote }) => {
      try {
        const found = await probeRemoteHeads(repo.root, remote, signal, branch);
        heads.push(...found.filter(head => head.name === branch));
      } catch (error) {
        if (signal.aborted) { throw error; }
        host.logger.warn('remote-probe', '探测远程同名分支失败', { repo: repo.name, remote, branch, error: describe(error) });
        errors.push(`${remote}: ${describe(error)}`);
      }
    }));
    return { heads: heads.sort((a, b) => a.remote.localeCompare(b.remote)), errors };
  }

  async function popStash(worktree: string, branch: string): Promise<void> {
    await execute(worktree, ['stash', 'pop', '--index'], false, { silent: true, branch });
  }

  async function deleteBranch(repo: Repository, branch: string): Promise<void> {
    host.logger.info('branch-delete', '开始删除分支', { repo: repo.name, branch, root: repo.root });
    const current = await snapshot(repo.root);
    if (!current.local.some(ref => ref.name === branch)) { host.logger.info('branch-delete', '分支已不存在，无需删除', { repo: repo.name, branch }); return; }
    if (current.local.length <= 1) { throw new Error(`Cannot delete the only local branch in ${repo.name}.`); }
    const worktree = worktreeOf(current, branch);
    if (!worktree) {
      host.logger.info('branch-delete', '分支未被任何工作树检出，直接删除', { repo: repo.name, branch });
      if (!(await executeNative('git branch -D', repo.root, false, native => native.deleteBranch(repo.root, branch), false, branch))) {
        await execute(repo.root, ['branch', '-D', branch], false, { silent: true, branch });
      }
      return;
    }
    const checkout = checkoutTargetFor(current, branch, host.defaultBranch());
    const stashed = dirtyAt(current, branch);
    host.logger.info('branch-delete', '已确定检出切换目标', { repo: repo.name, branch, worktree, checkout, stashed });
    if (stashed) {
      await execute(worktree, ['stash', 'push', '--include-untracked', '-m', `Super Cat: migrate changes before deleting ${branch}`], false, { silent: true, branch });
    }
    try { await execute(worktree, ['checkout', checkout, '--'], false, { silent: true, branch }); }
    catch (error) {
      host.logger.warn('branch-delete', '切换分支失败，准备恢复暂存', { repo: repo.name, branch, stashed });
      if (stashed) {
        try { await popStash(worktree, branch); }
        catch (restoreError) { throw new Error(`${describe(error)} Restoring the temporary stash also failed: ${describe(restoreError)}`, { cause: restoreError }); }
      }
      throw error;
    }
    try { await execute(repo.root, ['branch', '-D', branch], false, { silent: true, branch }); }
    catch (error) {
      host.logger.warn('branch-delete', '删除分支失败，准备切回原分支', { repo: repo.name, branch, stashed });
      try {
        await execute(worktree, ['checkout', branch, '--'], false, { silent: true, branch });
        if (stashed) { await popStash(worktree, branch); }
      } catch (rollbackError) { throw new Error(`${describe(error)} Restoring ${branch} also failed: ${describe(rollbackError)}`, { cause: rollbackError }); }
      throw error;
    }
    if (stashed) {
      host.logger.info('branch-delete', '分支已删除，正在恢复暂存更改', { repo: repo.name, worktree });
      try { await popStash(worktree, branch); }
      catch (error) {
        throw new Error(`${branch} was deleted and ${checkout} is checked out, but its uncommitted changes could not all be restored. Resolve any conflicts and keep the temporary stash until recovery is complete. ${describe(error)}`, { cause: error });
      }
    }
    host.logger.info('branch-delete', '分支删除完成', { repo: repo.name, branch, checkout });
  }

  async function commitTarget(target: Target): Promise<void> {
    requireCurrent(target);
    const message = await input({
      title: `Commit all changes · ${target.repo.name} (${target.branch})`, prompt: 'Commit message',
      validateInput: value => value.trim() ? undefined : 'Enter a commit message.'
    });
    if (!message) { return; }
    // 暂存不会改变视图展示的脏状态，提交完成后再统一刷新。
    await execute(target.repo.root, ['add', '-A'], false, { silent: true, branch: target.branch });
    try {
      if (await executeNative('git commit', target.repo.root, true, native => native.commit(target.repo.root, message), true, target.branch)) { return; }
      await execute(target.repo.root, ['commit', '-m', message], true, { branch: target.branch });
    } catch (error) {
      host.logger.warn('commit', '提交失败，已暂存的更改保留在索引中', { repo: target.repo.name, branch: target.branch });
      throw error;
    }
  }

  async function resetCommit(target: Target, oid: string | undefined, hard: boolean): Promise<void> {
    const { repo, branch } = target;
    const worktree = worktreeOf(repo, branch);
    if (!worktree) { throw new Error(`Check out ${branch} before resetting it.`); }
    const current = await snapshot(worktree);
    if (current.branch !== branch) { throw new Error(`${branch} is no longer checked out in this worktree. Refresh the view.`); }
    if (!oid) { throw new Error('Choose a commit to reset to.'); }
    // 仅当提交就是时间线首行时禁止重置。存在未提交修改时，HEAD 上方还有未提交行，因此允许重置到 HEAD。
    if (current.head === oid && !current.dirty) { throw new Error('The first row of the timeline cannot be reset because it is already the current HEAD.'); }
    const mode = hard ? '--hard' : '--soft';
    if (!await confirm(`Reset ${branch} in ${repo.name} ${mode} to ${oid.slice(0, 7)}?`,
      hard ? 'Moves the branch to this commit and resets tracked files. Untracked files remain.'
        : 'Moves the branch to this commit. Index and worktree stay unchanged.', 'Reset')) { return; }
    await execute(worktree, ['reset', mode, oid], true, { branch });
  }

  async function deleteToTrash(worktree: string, path: string): Promise<void> {
    await vscode.workspace.fs.delete(vscode.Uri.file(resolve(worktree, path)), { useTrash: true });
  }

  async function removeWorktreePath(worktree: string, path: string): Promise<void> {
    if (existsSync(resolve(worktree, path))) { await deleteToTrash(worktree, path); }
  }

  async function revertCommittedFile(repo: Repository, diff: NonNullable<Node['diff']>): Promise<void> {
    const { change, span } = diff;
    if (!span.right || !objectIdPattern.test(span.right)) { throw new Error('The selected commit is no longer available.'); }
    ensureNoOperationInProgress(repo);
    if (!repo.branch) { throw new Error(`Check out a branch in ${repo.name} before reverting a committed file as an uncommitted change.`); }
    const parent = span.left;
    const canRestore = !!parent && objectIdPattern.test(parent);
    const label = change.oldPath ? `${change.oldPath} → ${change.path}` : change.path;
    if (!await confirm(`Revert ${label} from commit ${span.right.slice(0, 7)} in ${repo.name}?`,
      'Restores this path to its pre-commit state as an uncommitted change. Overwrites local edits to it and leaves the index unchanged; the commit itself is untouched.', 'Revert')) { return; }
    const worktree = repo.root;
    try {
      if (change.status.startsWith('R')) {
        if (!canRestore) { throw new Error('The parent of the selected commit is unavailable.'); }
        const oldPath = change.oldPath ?? change.path;
        if (oldPath !== change.path) { await removeWorktreePath(worktree, change.path); }
        await execute(worktree, ['restore', `--source=${parent}`, '--worktree', '--', oldPath], false, { silent: true, branch: repo.branch });
      } else if (change.status.startsWith('A') || change.status.startsWith('C')) {
        await removeWorktreePath(worktree, change.path);
      } else {
        if (!canRestore) { throw new Error(`The parent of commit ${span.right.slice(0, 7)} has no version of ${change.path} to restore.`); }
        await execute(worktree, ['restore', `--source=${parent}`, '--worktree', '--', change.path], false, { silent: true, branch: repo.branch });
      }
      host.logger.info('revert', '已提交修改已还原到工作树', { repo: repo.name, commit: span.right, path: change.path, oldPath: change.oldPath, worktree });
    } finally {
      await writes.refreshSafely(repo.root);
    }
    host.notifySuccess(repo.root, repo.branch);
  }

  async function revertFile(node: Node): Promise<void> {
    const diff = node.diff;
    if (!diff) { throw new Error('Choose a changed file to revert.'); }
    const repo = host.findRepository(diff.repo.root);
    const worktree = diff.span.worktree;
    if (!worktree) { await revertCommittedFile(repo, diff); return; }
    if (repo.branch !== diff.repo.branch || repo.root !== worktree) {
      throw new Error('The branch or worktree changed. Refresh the view before reverting this file.');
    }
    const { change } = diff;
    if (!await confirm(`Revert ${change.path} in ${repo.name}?`,
      change.untracked ? 'Moves this untracked file to the recycle bin.' : 'Discards all staged and unstaged changes and restores HEAD.', 'Revert')) { return; }
    try {
      if (change.untracked) {
        await deleteToTrash(worktree, change.path);
        host.logger.info('revert', '未跟踪文件已移入回收站', { path: change.path, worktree });
      } else if (change.status.startsWith('A') || change.status.startsWith('C')) {
        await execute(worktree, ['restore', '--staged', '--', change.path], false, { silent: true, branch: diff.repo.branch });
        await deleteToTrash(worktree, change.path);
        host.logger.info('revert', '已取消暂存并移除新增文件', { path: change.path, worktree });
      } else if (change.status.startsWith('R')) {
        const oldPath = change.oldPath ?? change.path;
        await execute(worktree, ['restore', '--source=HEAD', '--staged', '--worktree', '--', oldPath], false, { silent: true, branch: diff.repo.branch });
        await execute(worktree, ['restore', '--staged', '--', change.path], false, { silent: true, branch: diff.repo.branch });
        await deleteToTrash(worktree, change.path);
        host.logger.info('revert', '已恢复重命名前的文件并移除新路径', { oldPath, path: change.path, worktree });
      } else {
        await execute(worktree, ['restore', '--source=HEAD', '--staged', '--worktree', '--', change.path], false, { silent: true, branch: diff.repo.branch });
      }
    } finally {
      await writes.refreshSafely(repo.root);
    }
    host.notifySuccess(repo.root, diff.repo.branch);
  }

  async function reportFailures(errors: string[]): Promise<void> {
    if (errors.length) { host.logger.warn('batch', '批量操作存在失败项', { failed: errors.length, errors: errors.join(' | ') }); }
    await writes.refreshSafely();
    if (errors.length) { throw new Error(errors.join('\n')); }
  }

  // 当前分支执行真实 pull（含冲突识别）；未检出分支只做快进抓取，不切换检出。
  async function pullBranch(repo: Repository, branch: string): Promise<void> {
    const cwd = worktreeOf(repo, branch);
    if (cwd && await statusDirty(cwd)) { throw new Error('Commit or revert the uncommitted changes before pulling this branch.'); }
    if (cwd) {
      const nativeOutcome = await runNativeConflictAware(cwd, 'git pull', native => native.pull(cwd), branch);
      if (nativeOutcome === 'conflict') { host.showConflicts(cwd); return; }
      if (nativeOutcome !== 'unavailable') { return; }
      const outcome = await runConflictAware(cwd, ['pull'], {}, branch);
      if (outcome === 'conflict') { host.showConflicts(cwd); }
      return;
    }
    const ref = repo.local.find(entry => entry.name === branch);
    if (!ref?.upstream) {
      throw new Error(`${branch} has no upstream branch. Check it out and set an upstream before pulling this branch.`);
    }
    await execute(repo.root, fastForwardArguments(repo, ref), true, { branch });
  }

  function conflictBranch(root: string): string | undefined {
    try {
      const repo = host.findRepository(root);
      return repo.operation?.branch ?? repo.branch;
    } catch {
      return undefined;
    }
  }

  async function recordConflictOutcome<T extends { ok: boolean; cancelled?: boolean }>(
    repoId: unknown, run: () => Promise<T>, ignoreCancelled = false
  ): Promise<T> {
    let root: string | undefined;
    try { root = conflicts.resolveRoot(repoId); } catch { /* 保留服务返回的错误结构 */ }
    let result: T;
    try { result = await run(); }
    catch (error) {
      if (root) { host.notifyFailure(root, conflictBranch(root)); }
      throw error;
    }
    if (!root || (ignoreCancelled && result.cancelled)) { return result; }
    const branch = conflictBranch(root);
    if (result.ok) { host.notifySuccess(root, branch); }
    else { host.notifyFailure(root, branch); }
    return result;
  }

  return [
    host.command('git.checkout', async node => targetCommand(node, async ({ repo, branch }) => {
      if (await executeNative('git checkout', repo.root, true, native => native.checkout(repo.root, branch), true, branch)) { return; }
      await execute(repo.root, ['checkout', branch, '--'], true, { branch });
    })),
    host.command('createBranches', async () => {
      const repositories = uniqueRepositories(host.repositories());
      const name = await input({
        title: 'Create a local branch without checkout', prompt: 'New branch name',
        validateInput: validateBranchName
      });
      if (!name) { return; }
      const branch = name.trim();
      const bases = new Map(repositories.flatMap(repo => repo.local).map(ref => [ref.name, ref]));
      if (!bases.size) { throw new Error('No local base branches are available.'); }
      const base = await pickOne([...bases.keys()].sort(), { title: `Base branch for ${branch}` });
      if (!base) { return; }
      const eligible = repositories.filter(repo => repo.local.some(ref => ref.name === base) && !repo.local.some(ref => ref.name === branch));
      if (!eligible.length) { throw new Error(`No repository can create ${branch} from ${base}.`); }
      const picked = await pickMany(eligible.map(repo => ({
        label: repo.name, description: repo.root,
        picked: false, repo
      })), { canPickMany: true, title: `Create ${branch} in which repositories?`, matchOnDescription: true });
      if (!picked?.length) { return; }
      const errors: string[] = [];
      for (const { repo } of picked) {
        try { await createBranch(repo, branch, repo.local.find(ref => ref.name === base)!); }
        catch (error) { recordRepoFailure(errors, repo.root, branch, repo.name, error); }
      }
      await reportFailures(errors);
    }),
    host.command('addBranchRepos', async node => {
      const scope = node.scopes?.[0];
      if (!scope?.branch) { throw new Error('Choose a branch.'); }
      const branch = scope.branch;
      const repositories = uniqueRepositories(host.repositories()).filter(repo => !repo.local.some(ref => ref.name === branch));
      if (!repositories.length) { throw new Error(`Every local repository already has ${branch}.`); }
      const picked = await pickMany(repositories.map(repo => ({ label: repo.name, description: repo.root, picked: false, repo })),
        { canPickMany: true, title: `Add ${branch} to which repositories?`, matchOnDescription: true });
      if (!picked?.length) { return; }
      const checked = await host.track(signal => Promise.all(picked.map(async ({ repo }) => ({
        repo, ...(await inspectRemoteBranch(repo, branch, signal))
      }))));
      if (!checked) { return; }
      const pullPlans: { repo: Repository; remote: string; branch: string }[] = [];
      const createPlans: { repo: Repository; base: Ref }[] = [];
      for (const { repo, heads, errors: remoteErrors } of checked) {
        const options: ({ label: string; description: string; detail?: string } & ({ mode: 'pull'; head: RemoteHead } | { mode: 'local' }))[] = [
          ...heads.map(head => ({
            label: '$(repo-pull) Pull remote branch', description: `${head.remote}/${head.name} · ${head.oid.slice(0, 7)}`,
            detail: 'Fetch and create a tracking branch without checkout.', mode: 'pull' as const, head
          })),
          {
            label: '$(git-branch) Create locally', mode: 'local' as const,
            description: remoteErrors.length ? `Remote check failed: ${remoteErrors.join('; ')}`
              : heads.length ? 'Create from a local base branch' : 'No remote branch found; create locally'
          }
        ];
        const choice = await pickOne(options, { title: `${repo.name}: add ${branch}`, matchOnDescription: true });
        if (!choice) { return; }
        if (choice.mode === 'pull') {
          pullPlans.push({ repo, remote: choice.head.remote, branch });
          continue;
        }
        const base = await pickOne(repo.local.map(ref => ({ label: ref.name, description: ref.oid.slice(0, 7), ref })),
          { title: `${repo.name}: base branch for ${branch}` });
        if (!base) { return; }
        createPlans.push({ repo, base: base.ref });
      }
      const errors: string[] = [];
      for (const plan of pullPlans) {
        try { await remoteBranches.pullTrackingBranch(await snapshot(plan.repo.root), plan.remote, plan.branch); }
        catch (error) { recordRepoFailure(errors, plan.repo.root, plan.branch, plan.repo.name, error); }
      }
      for (const { repo, base } of createPlans) {
        try { await createBranch(repo, branch, base); }
        catch (error) { recordRepoFailure(errors, repo.root, branch, repo.name, error); }
      }
      await reportFailures(errors);
    }),
    host.command('git.pull', async node => targetCommand(node, ({ repo, branch }) => pullBranch(repo, branch))),
    host.command('deleteBranchEverywhere', async node => {
      const scope = node.scopes?.[0];
      if (!scope?.branch) { throw new Error('Choose a branch.'); }
      const branch = scope.branch;
      const all = uniqueRepositories(host.repositories());
      const branchNames = new Set(all.flatMap(repo => repo.local.map(ref => ref.name)));
      if (branch === host.defaultBranch() || branchNames.size <= 1) {
        throw new Error('This branch cannot be deleted because it is the default branch or the only local branch in the workspace.');
      }
      const affected = uniqueRepositories(node.scopes?.map(item => host.findRepository(item.root)) ?? [])
        .filter(repo => repo.local.some(ref => ref.name === branch));
      if (!affected.length) { return; }
      if (!await confirm(`Delete ${branch} in ${affected.length} repositor${affected.length === 1 ? 'y' : 'ies'}?`,
        `Checks out ${host.defaultBranch()} where needed, stashes and restores local changes, then force-deletes ${branch}. Unmerged commits can be lost.`, 'Delete All')) { return; }
      const errors: string[] = [];
      for (const repo of affected) {
        try { await deleteBranch(repo, branch); }
        catch (error) { recordRepoFailure(errors, repo.root, branch, repo.name, error); }
      }
      await reportFailures(errors);
    }),
    host.command('git.deleteBranch', async node => targetCommand(node, async ({ repo, branch }) => {
      const current = await snapshot(repo.root);
      const worktree = worktreeOf(current, branch);
      const dirty = worktree ? dirtyAt(current, branch) : false;
      const checkout = worktree ? checkoutTargetFor(current, branch, host.defaultBranch()) : undefined;
      if (!await confirm(`Delete branch ${branch} in ${repo.name}?`,
        worktree ? `Checks out ${checkout} first, carrying local changes when Git can do so safely${dirty ? ' (this worktree is dirty)' : ''}, then force-deletes ${branch}. Unmerged commits can be lost.`
          : `Force-deletes ${branch}, even with unmerged commits. Those commits can be lost.`, 'Delete')) { return; }
      try { await deleteBranch(repo, branch); }
      catch (error) { await writes.refreshSafely(repo.root); throw error; }
      await writes.refreshSafely(repo.root);
    })),
    host.command('git.commit', async node => targetCommand(node, target => commitTarget(target))),
    host.command('commitAll', async node => targetCommand(node, target => commitTarget(target))),
    host.command('resetSoft', async node => targetCommand(node, target => resetCommit(target, node.commitOid, false))),
    host.command('resetHard', async node => targetCommand(node, target => resetCommit(target, node.commitOid, true))),
    host.command('git.revertFile', async node => {
      const diff = node.diff;
      if (!diff) { throw new Error('Choose a changed file to revert.'); }
      return await withFailure(diff.repo.root, diff.repo.branch, () => revertFile(node));
    }),
    host.command('revertAll', async node => targetCommand(node, async ({ repo, branch }) => {
      requireCurrent({ repo, branch });
      if (!await statusDirty(repo.root)) { throw new Error('There are no uncommitted changes.'); }
      const untracked = await untrackedFiles(repo.root);
      if (!await confirm(`Discard all uncommitted changes in ${repo.name}?`,
        `Resets tracked files to HEAD and moves ${untracked.length} untracked item${untracked.length === 1 ? '' : 's'} to the recycle bin. Ignored files stay untouched.`, 'Discard All')) { return; }
      try {
        await execute(repo.root, ['reset', '--hard', 'HEAD'], false, { silent: true, branch });
        for (const path of untracked) {
          await vscode.workspace.fs.delete(vscode.Uri.file(resolve(repo.root, path)), { useTrash: true });
        }
        host.logger.info('revert', '未跟踪路径已移入回收站', { count: untracked.length, root: repo.root });
      } finally { await writes.refreshSafely(repo.root); }
      host.notifySuccess(repo.root, branch);
    })),
    host.command('git.pushMenu', async node => targetCommand(node, target => pushTarget(target))),
    host.command('listRemoteBranches', async (root: string, options?: RemoteBranchPageOptions) => await remoteBranches.listBranches(root, options)),
    host.command('git.pullRemoteBranch', async (payload: { root: string; remote: string; branch: string }) => {
      await withFailure(payload.root, payload.branch, () => remoteBranches.pullRemoteBranch(payload.root, payload.remote, payload.branch));
    }),
    host.command('git.pullRemoteBranchResult', async (payload: { root: string; remote: string; branch: string }) => {
      return await withFailure(payload.root, payload.branch, async () => {
        const result = await remoteBranches.pullRemoteBranchResult(payload.root, payload.remote, payload.branch);
        if (!result.ok) { host.notifyFailure(payload.root, payload.branch); }
        return result;
      });
    }),
    host.command('git.rebase', async node => targetCommand(node, async target => {
      const picked = await pickOperationRef(target, item => `Rebase ${item.branch} onto which branch?`);
      if (!picked) { return; }
      const { ref } = picked;
      const editor = vscode.env.appName.includes('Insiders') ? 'code-insiders --wait' : 'code --wait';
      host.logger.info('rebase', '开始交互式变基', { repo: target.repo.name, branch: target.branch, onto: ref, cwd: target.repo.root });
      const outcome = await runConflictAware(target.repo.root, ['rebase', '-i', ref], {
        env: { GIT_SEQUENCE_EDITOR: editor, GIT_EDITOR: editor }, timeout: 0
      }, target.branch);
      if (outcome === 'conflict') { host.showConflicts(target.repo.root); }
    })),
    host.command('git.merge', async node => targetCommand(node, async target => {
      const picked = await pickOperationRef(target, item => `Merge which branch into ${item.branch}?`);
      if (!picked) { return; }
      const { ref } = picked;
      host.logger.info('merge', '开始合并分支', { repo: target.repo.name, branch: target.branch, source: ref, cwd: target.repo.root });
      const outcome = await runConflictAware(target.repo.root, ['merge', '--no-edit', ref], { env: { GIT_EDITOR: 'true' } }, target.branch);
      if (outcome === 'conflict') { host.showConflicts(target.repo.root); }
    })),
    host.command('git.cherryPick', async node => {
      const scope = node.scopes?.[0];
      if (!scope?.branch) { throw new Error('Choose a commit under a branch.'); }
      const repo = host.findRepository(scope.root);
      return await withFailure(repo.root, repo.branch, async () => {
        ensureNoOperationInProgress(repo);
        // 只允许从非当前分支的时间线拣选到该仓库当前检出的分支。
        const targetBranch = repo.branch;
        if (!targetBranch) { throw new Error(`${repo.name} has no branch checked out to receive the cherry-picked commit.`); }
        const oid = node.commitOid;
        if (!oid || !objectIdPattern.test(oid)) { throw new Error('Choose a commit to cherry-pick.'); }
        if (scope.branch === targetBranch) {
          throw new Error(`Cherry Pick to Current Branch is only available for commits on a branch other than ${targetBranch}.`);
        }
        host.logger.info('cherry-pick', '开始拣选提交', { repo: repo.name, branch: targetBranch, commit: oid, source: scope.branch, cwd: repo.root });
        const outcome = await runConflictAware(repo.root, ['cherry-pick', '--no-edit', oid], { env: { GIT_EDITOR: 'true' } }, targetBranch);
        if (outcome === 'conflict') { host.showConflicts(repo.root); }
      });
    }),
    host.command('conflictListResult', async (): Promise<ConflictListResult> => {
      try { return { ok: true, repos: await conflicts.listRepos() }; }
      catch (error) {
        host.logger.warn('conflict', '读取冲突仓库列表失败', { error: describe(error) });
        return { ok: false, error: describe(error) };
      }
    }),
    host.command('conflictRepoResult', async (repoId?: unknown): Promise<ConflictListResult> => {
      try {
        const repo = await conflicts.repoSummary(conflicts.resolveRoot(repoId));
        return { ok: true, repos: repo ? [repo] : [] };
      } catch (error) { return { ok: false, error: describe(error) }; }
    }),
    host.command('conflictDetailResult', async (repoId?: unknown): Promise<ConflictDetailResult> => {
      try {
        const root = conflicts.resolveRoot(repoId);
        const detail = await conflicts.repoDetail(root);
        const repos = await conflicts.listRepos();
        if (!detail) { return { ok: false, error: 'No conflict operation is in progress for this repository.', repos }; }
        return { ok: true, detail, repos };
      } catch (error) { return { ok: false, error: describe(error) }; }
    }),
    host.command('conflictChooseHunkResult', async (payload?: Partial<ResolveHunkRequestDto>): Promise<ConflictDecisionResult> => await conflicts.chooseHunk(payload)),
    host.command('conflictFileResult', async (payload?: Partial<ConflictFileRequestDto>): Promise<ConflictFileUpdateResult> => {
      try {
        const root = conflicts.resolveRoot(payload?.repoId);
        const path = typeof payload?.path === 'string' ? payload.path : '';
        if (!path) { throw new Error('The conflict path is missing.'); }
        return await conflicts.syncFile(root, path);
      } catch (error) { return { ok: false, error: describe(error) }; }
    }),
    host.command('conflictDiscardHunkResult', async (payload?: Partial<DiscardHunkRequestDto>): Promise<ConflictFileUpdateResult> => await conflicts.discardHunk(payload)),
    host.command('conflictDiscardFileResult', async (payload?: Partial<DiscardFileRequestDto>): Promise<ConflictFileUpdateResult> => await conflicts.discardFile(payload)),
    host.command('conflictChooseWholeFileResult', async (payload?: Partial<ResolveWholeFileRequestDto>): Promise<ConflictDecisionResult> => await conflicts.chooseWholeFile(payload)),
    host.command('conflictApplyResult', (repoId?: unknown): Promise<ConflictApplyResult> =>
      recordConflictOutcome(repoId, () => conflicts.applyResolutions(repoId))),
    host.command('conflictContinueResult', (repoId?: unknown): Promise<ConflictContinueResult> =>
      recordConflictOutcome(repoId, () => conflicts.continueOperation(repoId))),
    host.command('conflictAbortResult', (repoId?: unknown): Promise<ConflictAbortResult> =>
      recordConflictOutcome(repoId, () => conflicts.abortOperation(repoId), true)),
    host.command('conflictOpenFile', async (repoId: unknown, path: unknown) => {
      const root = conflicts.resolveRoot(repoId);
      if (typeof path !== 'string' || !path) { throw new Error('The conflict path is missing.'); }
      await openConflictFile(root, path);
    }),
    host.command('fetchAllFromRemote', async (node: Node) => {
      const roots = [...new Set((node.scopes ?? []).map(scope => scope.root))];
      const targets = roots.flatMap(root => {
        try { return [host.findRepository(root)]; } catch { return []; }
      });
      if (!targets.length) { throw new Error('No repositories are available to fetch.'); }
      const branch = host.defaultBranch();
      const errors: string[] = [];
      await mapLimited(targets, 4, async repo => {
        if (!repo.local.some(entry => entry.name === branch)) {
          errors.push(`${repo.name}: ${branch} no longer exists.`);
          return;
        }
        try {
          host.logger.info('pull', '从远程获取默认分支提交', { repo: repo.name, branch, root: repo.root });
          await pullBranch(repo, branch);
        } catch (error) {
          host.logger.warn('pull', '获取远程默认分支失败', { repo: repo.name, branch, root: repo.root, error: describe(error) });
          host.notifyFailure(repo.root, branch);
          errors.push(`${repo.name}: ${describe(error)}`);
        }
      });
      if (errors.length) { throw new Error(errors.join('\n')); }
    })
  ];
}
