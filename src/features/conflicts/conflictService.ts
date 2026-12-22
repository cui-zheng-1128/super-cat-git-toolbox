import { basename } from 'node:path';
import {
  abortConflictOperation, continueConflictOperation, emptyPendingDecisions, inspectConflictFile, inspectConflictRepo,
  inspectConflictRepoDetail, operationCapabilities, operationKey, operationLabel, readOperationState, reconcileConflictPath,
  reconcileConflictSession, restoreConflictFile, submitConflictDecisions,
  type ConflictAbortResult, type ConflictApplyResult, type ConflictBaselines, type ConflictContinueResult, type ConflictDecisionResult,
  type ConflictFileDto, type ConflictFileUpdateResult, type ConflictHunkChoice, type ConflictRepoDetailDto, type ConflictRepoDto,
  type DiscardFileRequestDto, type DiscardHunkRequestDto, type OperationInfo, type PendingDecisions,
  type ResolveHunkRequestDto, type ResolveWholeFileRequestDto
} from '../../core/conflicts';
import { GitCommandError, unmergedEntries } from '../../core/git';
import type { Repository } from '../../core/git';
import { describe, type Logger } from '../../logging/log';

export type ConflictSession = {
  key: string;
  version: number;
  pending: PendingDecisions;
  staged: Set<string>;
  baselines: ConflictBaselines;
};

export type ConflictServicePorts = {
  logger: Logger;
  findRepository(root: string): Repository;
  repositories(): Repository[];
  refresh(root?: string): Promise<void>;
  confirm(message: string, detail: string, action: string): Promise<boolean>;
  refreshOpenDocument(root: string, path: string): Promise<void>;
};

// 冲突用例层：拥有会话状态和编排，不直接依赖 VS Code 窗口或面板。
export class ConflictService {
  private readonly conflictSessions = new Map<string, ConflictSession>();

  constructor(private readonly ports: ConflictServicePorts) {}

  private ensureSession(root: string, state: OperationInfo): ConflictSession {
    const key = operationKey(state);
    let session = this.conflictSessions.get(root);
    if (!session || session.key !== key) {
      session = { key, version: (session?.version ?? 0) + 1, pending: emptyPendingDecisions(), staged: new Set(), baselines: new Map() };
      this.conflictSessions.set(root, session);
    }
    return session;
  }

  resolveRoot(repoId: unknown): string {
    if (typeof repoId !== 'string' || !repoId) { throw new Error('The repository is missing.'); }
    return this.ports.findRepository(repoId).root;
  }

  private errorMessage(error: unknown): string {
    return error instanceof GitCommandError && error.output.trim() ? error.output.trim() : describe(error);
  }

  private async reconcileSession(root: string, session: ConflictSession): Promise<void> {
    try {
      if (await reconcileConflictSession(root, session.pending, session.baselines)) { session.version += 1; }
    } catch (error) {
      this.ports.logger.warn('conflict', '同步冲突文件状态失败', { repo: basename(root), error: describe(error) });
    }
  }

  private async reconcileFile(root: string, path: string, session: ConflictSession): Promise<boolean> {
    try {
      const changed = await reconcileConflictPath(root, path, session.pending, session.baselines);
      if (changed) { session.version += 1; }
      return changed;
    } catch (error) {
      this.ports.logger.warn('conflict', '同步冲突文件状态失败', { repo: basename(root), path, error: describe(error) });
      return false;
    }
  }

  private clearFilePending(session: ConflictSession, path: string): void {
    delete session.pending.hunks[path];
    delete session.pending.wholeFile[path];
    delete session.pending.revisions[path];
  }

  private async restoreFileAndPending(root: string, session: ConflictSession, path: string): Promise<ConflictFileUpdateResult> {
    await restoreConflictFile(root, path, session.baselines.get(path));
    this.clearFilePending(session, path);
    session.version += 1;
    await reconcileConflictPath(root, path, session.pending, session.baselines).catch(() => false);
    const file = await inspectConflictFile(root, path, session.baselines.get(path), session.pending);
    await this.ports.refreshOpenDocument(root, path);
    if (file.mode === 'staged') { return { ok: true, removed: true, changed: true, version: session.version }; }
    return { ok: true, file, changed: true, version: session.version };
  }

  async syncFile(root: string, path: string): Promise<ConflictFileUpdateResult> {
    try {
      const state = await readOperationState(root);
      if (!state) { return { ok: false, error: 'There is no conflict operation in progress.' }; }
      const session = this.ensureSession(root, state);
      const changed = await this.reconcileFile(root, path, session);
      const file = await inspectConflictFile(root, path, session.baselines.get(path), session.pending);
      if (file.mode === 'staged') {
        const hadPending = !!session.pending.hunks[path] || session.pending.wholeFile[path] !== undefined || session.pending.revisions[path] !== undefined;
        this.clearFilePending(session, path);
        if (hadPending) { session.version += 1; }
        return { ok: true, removed: true, changed: true, version: session.version };
      }
      return { ok: true, file, changed, version: session.version };
    } catch (error) { return { ok: false, error: describe(error) }; }
  }

  async listRepos(): Promise<ConflictRepoDto[]> {
    const entries = await Promise.all(this.ports.repositories().map(async repo => {
      // 已知存在进行中操作或刚从快照消失的仓库才需要额外检查仅有未合并索引的情况；
      // 普通仓库仍通过轻量标记文件读取发现 rebase、merge、cherry-pick、revert 等操作。
      const state = await readOperationState(repo.root, { probeUnmerged: !!repo.operation }).catch(() => undefined);
      if (!state) { this.conflictSessions.delete(repo.root); return undefined; }
      const session = this.ensureSession(repo.root, state);
      await this.reconcileSession(repo.root, session);
      return inspectConflictRepo(repo.root, repo.name, [...session.staged], session.pending, session.version, session.baselines).catch(error => {
        this.ports.logger.warn('conflict', '读取冲突仓库失败', { repo: repo.name, error: describe(error) });
        return undefined;
      });
    }));
    return entries.filter((entry): entry is ConflictRepoDto => !!entry)
      .sort((a, b) => a.name.localeCompare(b.name) || a.root.localeCompare(b.root));
  }

  async repoSummary(root: string): Promise<ConflictRepoDto | undefined> {
    const state = await readOperationState(root).catch(() => undefined);
    if (!state) { this.conflictSessions.delete(root); return undefined; }
    const repo = this.ports.findRepository(root);
    const session = this.ensureSession(root, state);
    await this.reconcileSession(root, session);
    return inspectConflictRepo(root, repo.name, [...session.staged], session.pending, session.version, session.baselines);
  }

  async repoDetail(root: string): Promise<ConflictRepoDetailDto | undefined> {
    const state = await readOperationState(root).catch(() => undefined);
    if (!state) { this.conflictSessions.delete(root); return undefined; }
    const repo = this.ports.findRepository(root);
    const session = this.ensureSession(root, state);
    await this.reconcileSession(root, session);
    return inspectConflictRepoDetail(root, repo.name, [...session.staged], session.pending, session.version, session.baselines);
  }

  private async loadDecisionFile(root: string, path: string, revision: string): Promise<{ session: ConflictSession; file: ConflictFileDto }> {
    const state = await readOperationState(root);
    if (!state) { throw new Error('There is no conflict operation in progress.'); }
    const session = this.ensureSession(root, state);
    const file = await inspectConflictFile(root, path);
    if (file.revision !== revision) {
      throw new Error('The file changed on disk. Review the updated conflicts and try again.');
    }
    return { session, file };
  }

  private requireTextHunk(file: ConflictFileDto, index: number): void {
    if (file.mode !== 'text' || !file.hunks.some(hunk => hunk.index === index)) {
      throw new Error('That conflict block is no longer present.');
    }
  }

  async chooseHunk(payload?: Partial<ResolveHunkRequestDto>): Promise<ConflictDecisionResult> {
    try {
      const root = this.resolveRoot(payload?.repoId);
      const path = typeof payload?.path === 'string' ? payload.path : '';
      if (!path || typeof payload?.revision !== 'string' || typeof payload?.index !== 'number' || !Number.isInteger(payload.index)) {
        throw new Error('Invalid conflict block request.');
      }
      const choices: ConflictHunkChoice[] = ['current', 'incoming', 'both', 'manual'];
      const choice = payload.choice;
      if (!choice || !choices.includes(choice)) { throw new Error('Unknown conflict choice.'); }
      if (choice === 'manual' && typeof payload.text !== 'string') { throw new Error('Enter the resolved text for this block.'); }
      const { session, file } = await this.loadDecisionFile(root, path, payload.revision);
      this.requireTextHunk(file, payload.index);
      session.pending.revisions[path] = file.revision;
      const decisions = session.pending.hunks[path] ?? (session.pending.hunks[path] = {});
      decisions[payload.index] = { choice, ...(choice === 'manual' ? { text: payload.text as string } : {}) };
      return { ok: true };
    } catch (error) { return { ok: false, error: describe(error) }; }
  }

  async discardHunk(payload?: Partial<DiscardHunkRequestDto>): Promise<ConflictFileUpdateResult> {
    try {
      const root = this.resolveRoot(payload?.repoId);
      const path = typeof payload?.path === 'string' ? payload.path : '';
      if (!path || typeof payload?.revision !== 'string' || typeof payload?.index !== 'number' || !Number.isInteger(payload.index)) {
        throw new Error('Invalid conflict block request.');
      }
      const state = await readOperationState(root);
      if (!state) { throw new Error('There is no conflict operation in progress.'); }
      const session = this.ensureSession(root, state);
      await this.reconcileFile(root, path, session);
      const baseline = session.baselines.get(path);
      const current = await inspectConflictFile(root, path, baseline);
      const manuallyResolved = current.mode === 'text' && current.hunks.length === 0 && current.canStage;
      const baselineChanged = !!baseline && baseline.exactConflictContent && current.revision !== baseline.revision;
      const revisionChanged = current.revision !== payload.revision;
      const pendingStale = session.pending.revisions[path] !== undefined && session.pending.revisions[path] !== current.revision;
      if (manuallyResolved || baselineChanged || revisionChanged || pendingStale) {
        return await this.restoreFileAndPending(root, session, path);
      }
      this.requireTextHunk(current, payload.index);
      const decisions = session.pending.hunks[path];
      if (decisions) {
        delete decisions[payload.index];
        if (!Object.keys(decisions).length) {
          delete session.pending.hunks[path];
          delete session.pending.revisions[path];
        }
      }
      return { ok: true, changed: false };
    } catch (error) { return { ok: false, error: describe(error) }; }
  }

  async discardFile(payload?: Partial<DiscardFileRequestDto>): Promise<ConflictFileUpdateResult> {
    try {
      const root = this.resolveRoot(payload?.repoId);
      const path = typeof payload?.path === 'string' ? payload.path : '';
      if (!path) { throw new Error('The conflict path is missing.'); }
      const state = await readOperationState(root);
      if (!state) { throw new Error('There is no conflict operation in progress.'); }
      const session = this.ensureSession(root, state);
      await this.reconcileFile(root, path, session);
      return await this.restoreFileAndPending(root, session, path);
    } catch (error) { return { ok: false, error: describe(error) }; }
  }

  async chooseWholeFile(payload?: Partial<ResolveWholeFileRequestDto>): Promise<ConflictDecisionResult> {
    try {
      const root = this.resolveRoot(payload?.repoId);
      const path = typeof payload?.path === 'string' ? payload.path : '';
      if (!path || typeof payload?.revision !== 'string' || (payload.choice !== 'current' && payload.choice !== 'incoming')) {
        throw new Error('Invalid whole-file conflict request.');
      }
      const { session, file } = await this.loadDecisionFile(root, path, payload.revision);
      if (file.mode !== 'whole-file' || file.canStage) { throw new Error('This file does not need a version choice.'); }
      session.pending.revisions[path] = file.revision;
      session.pending.wholeFile[path] = payload.choice;
      return { ok: true };
    } catch (error) { return { ok: false, error: describe(error) }; }
  }

  async continueOperation(repoId: unknown): Promise<ConflictContinueResult> {
    const span = this.ports.logger.begin('conflict', '提交解决结果并继续 Git 操作');
    let root: string | undefined;
    try {
      root = this.resolveRoot(repoId);
      const before: OperationInfo | undefined = await readOperationState(root);
      if (!before) { throw new Error('There is no Git operation in progress.'); }
      const beforeKey = operationKey(before);
      const session = this.ensureSession(root, before);
      await this.reconcileSession(root, session);
      // Continue 与整仓库统一提交合并为一步：仍有未合并文件时先校验全部决定、写回工作树并 git add，再执行 --continue。
      const remaining = await unmergedEntries(root);
      if (remaining.length > 0) {
        const submitSpan = this.ports.logger.begin('conflict', '写回并暂存冲突仓库', { repo: basename(root), files: new Set(remaining.map(entry => entry.path)).size });
        const stagedPaths = await submitConflictDecisions(root, session.pending);
        session.pending = emptyPendingDecisions();
        for (const path of stagedPaths) { session.staged.add(path); }
        session.version += 1;
        submitSpan.end({ files: stagedPaths.length });
        this.ports.logger.info('conflict', '冲突文件已统一写回并暂存', { repo: basename(root), files: stagedPaths.length });
      }
      const outcome = await continueConflictOperation(root);
      const after = await readOperationState(root).catch(() => undefined);
      if (!outcome.completed || !after || operationKey(after) !== beforeKey) { this.conflictSessions.delete(root); }
      const message = outcome.completed ? `${operationLabel(outcome.kind)} completed.`
        : outcome.stillActive ? 'Continue stopped; the operation is still in progress.' : 'Continue finished.';
      span.end({ completed: outcome.completed, kind: outcome.kind });
      this.ports.logger.info('conflict', outcome.completed ? 'Git 操作已完成' : 'Git 操作停在下一步', { repo: basename(root), kind: outcome.kind, completed: outcome.completed });
      const repos = await this.listRepos();
      return { ok: true, completed: outcome.completed, kind: outcome.kind, message, repos };
    } catch (error) {
      span.fail(error);
      const repos = root ? await this.listRepos().catch(() => undefined) : undefined;
      return { ok: false, error: this.errorMessage(error), ...(repos ? { repos } : {}) };
    } finally {
      if (root) { await this.ports.refresh(root).catch(error => this.ports.logger.warn('conflict', '继续操作后刷新视图失败', { error: describe(error) })); }
      else { await this.ports.refresh().catch(error => this.ports.logger.warn('conflict', '继续操作后刷新视图失败', { error: describe(error) })); }
    }
  }

  async applyResolutions(repoId: unknown): Promise<ConflictApplyResult> {
    const span = this.ports.logger.begin('conflict', '写回并暂存冲突解决结果');
    let root: string | undefined;
    try {
      root = this.resolveRoot(repoId);
      const state = await readOperationState(root);
      if (!state) { throw new Error('There is no conflict operation in progress.'); }
      const session = this.ensureSession(root, state);
      await this.reconcileSession(root, session);
      const remaining = await unmergedEntries(root);
      if (remaining.length === 0) { throw new Error('There are no unresolved files to stage.'); }
      const stagedPaths = await submitConflictDecisions(root, session.pending);
      session.pending = emptyPendingDecisions();
      for (const path of stagedPaths) { session.staged.add(path); }
      session.version += 1;
      const files = new Set(remaining.map(entry => entry.path)).size;
      this.ports.logger.info('conflict', '冲突解决结果已写回并暂存', { repo: basename(root), files: stagedPaths.length });
      const repos = await this.listRepos();
      span.end({ files: stagedPaths.length });
      const message = `Resolved ${files} file${files === 1 ? '' : 's'} and staged the result.`;
      return { ok: true, message, repos };
    } catch (error) {
      span.fail(error);
      const repos = root ? await this.listRepos().catch(() => undefined) : undefined;
      return { ok: false, error: this.errorMessage(error), ...(repos ? { repos } : {}) };
    } finally {
      if (root) { await this.ports.refresh(root).catch(error => this.ports.logger.warn('conflict', '暂存冲突结果后刷新视图失败', { error: describe(error) })); }
      else { await this.ports.refresh().catch(error => this.ports.logger.warn('conflict', '暂存冲突结果后刷新视图失败', { error: describe(error) })); }
    }
  }

  async abortOperation(repoId: unknown): Promise<ConflictAbortResult> {
    const span = this.ports.logger.begin('conflict', '放弃 Git 操作');
    let root: string | undefined;
    try {
      root = this.resolveRoot(repoId);
      const state = await readOperationState(root);
      if (!state) { throw new Error('There is no Git operation in progress.'); }
      const capabilities = operationCapabilities(state.kind);
      if (!capabilities.canAbort || !capabilities.abortLabel) {
        throw new Error(`${operationLabel(state.kind)} conflicts do not support a native abort command.`);
      }
      const repo = this.ports.findRepository(root);
      const confirmed = await this.ports.confirm(`Abort ${operationLabel(state.kind)} in ${repo.name}?`,
        'Discards all resolutions and uncommitted changes from this operation, then restores the previous branch state.', 'Abort');
      if (!confirmed) {
        span.end({ cancelled: true });
        return { ok: true, cancelled: true, kind: state.kind, repos: await this.listRepos() };
      }
      const outcome = await abortConflictOperation(root);
      this.conflictSessions.delete(root);
      span.end({ aborted: outcome.completed, kind: outcome.kind });
      this.ports.logger.info('conflict', '已放弃 Git 操作', { repo: basename(root), kind: outcome.kind });
      const repos = await this.listRepos();
      return { ok: true, aborted: outcome.completed, kind: outcome.kind, message: `${operationLabel(state.kind)} aborted.`, repos };
    } catch (error) {
      span.fail(error);
      const repos = root ? await this.listRepos().catch(() => undefined) : undefined;
      return { ok: false, error: this.errorMessage(error), ...(repos ? { repos } : {}) };
    } finally {
      if (root) { await this.ports.refresh(root).catch(error => this.ports.logger.warn('conflict', '放弃操作后刷新视图失败', { error: describe(error) })); }
      else { await this.ports.refresh().catch(error => this.ports.logger.warn('conflict', '放弃操作后刷新视图失败', { error: describe(error) })); }
    }
  }
}
