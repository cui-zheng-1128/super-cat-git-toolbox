import * as vscode from 'vscode';
import { EditorWebviewPanel } from '../../editorPanel';
import { runPullBatch } from './batchPullRunner';
import { describe, type Logger } from '../../logging/log';
import { showError } from '../../vscode/dialogs';

export type PullPageRepo = { id: string; name: string; root: string; branch?: string };
export type PullPageBranch = { remote: string; name: string; oid: string; local: boolean; updatedAt?: number };
export type PullPageTarget = { repoId: string; remote: string; name: string };
export type PullPageBranchRequest = { query: string; page: number; pageSize: number; refresh: boolean; requestId?: number };
export type PullPageBranchResult = {
  branches: PullPageBranch[];
  errors: string[];
  page: number;
  pageSize: number;
  total: number;
  hasMore: boolean;
  query: string;
};
export type PullPageTargetResult = { ok: boolean; error?: string };
export type PullPageBranchPartial = (result: PullPageBranchResult) => void;

type PullPageOptions = {
  getRepos: () => PullPageRepo[];
  refreshRepos: () => Promise<PullPageRepo[]>;
  loadBranches: (repoId: string, request: PullPageBranchRequest, onPartial?: PullPageBranchPartial) => Promise<PullPageBranchResult>;
  pullTarget: (target: PullPageTarget) => Promise<PullPageTargetResult>;
  onDispose: () => void;
  logger: Logger;
};

type ClientMessage =
  | { type: 'ready' }
  | { type: 'reloadRepos' }
  | { type: 'refreshRepos' }
  | { type: 'loadBranches'; repoId?: unknown; query?: unknown; page?: unknown; pageSize?: unknown; requestId?: unknown; refresh?: unknown }
  | { type: 'pull'; targets?: unknown };

export class PullBranchesPanel extends EditorWebviewPanel<PullPageOptions> {
  private pulling = false;
  private refreshingRepos = false;

  constructor(extensionUri: vscode.Uri, options: PullPageOptions) {
    super(extensionUri, options, {
      viewType: 'superCat.pullBranches',
      title: 'Pull remote branch',
      page: {
        title: 'Pull remote branch', stylesheets: ['webview-common.css', 'panel.css', 'pull.css'],
        scripts: ['webview-common.js', 'pull.js'], body: '<div id="app"></div>'
      },
      logTag: 'pull-page',
      createdLog: '远程分支页面已创建',
      disposedLog: '远程分支页面已销毁'
    });
  }

  protected override onReceiveError(error: string): void {
    showError(`Super Cat's Git Toolbox: ${error}`);
  }

  reveal(): void {
    if (this.disposed) { return; }
    this.options.logger.debug('pull-page', '再次打开远程分支页面', { ready: this.ready, refreshingRepos: this.refreshingRepos });
    this.panel.reveal(vscode.ViewColumn.Active);
    if (!this.ready || this.refreshingRepos) { return; }
    this.lastRepos = this.options.getRepos();
    if (this.lastRepos.length) { this.post({ type: 'repos', repos: this.lastRepos }); }
    else { void this.rescanRepos(); }
  }

  // 扩展普通刷新完成后，重新发布内存中的工作区快照。
  syncRepos(): void {
    if (this.disposed) { return; }
    this.lastRepos = this.options.getRepos();
    this.options.logger.debug('pull-page', '同步本地仓库列表', { repos: this.lastRepos.length, ready: this.ready, refreshingRepos: this.refreshingRepos });
    if (this.ready && !this.refreshingRepos) { this.post({ type: 'repos', repos: this.lastRepos }); }
  }

  private async rescanRepos(): Promise<void> {
    if (this.disposed || this.refreshingRepos) { return; }
    this.refreshingRepos = true;
    const span = this.options.logger.begin('pull-page', '重新扫描本地仓库');
    this.post({ type: 'reposLoading' });
    try {
      const repos = await this.options.refreshRepos();
      if (this.disposed) { span.info('页面已销毁，丢弃扫描结果'); return; }
      this.lastRepos = repos;
      this.post({ type: 'repos', repos, refreshed: true });
      span.end({ repos: repos.length });
    } catch (error) {
      span.fail(error);
      if (!this.disposed) { this.post({ type: 'reposError', error: describe(error) }); }
    } finally {
      this.refreshingRepos = false;
    }
  }

  private lastRepos: PullPageRepo[] | undefined;

  protected override async receive(raw: unknown): Promise<void> {
    if (!raw || typeof raw !== 'object' || this.disposed) { return; }
    const message = raw as ClientMessage;
    this.options.logger.debug('pull-page', '收到页面消息', { type: message.type });
    if (message.type === 'ready') {
      this.ready = true;
      this.lastRepos = this.options.getRepos();
      this.options.logger.info('pull-page', '页面已就绪，发布本地仓库列表', { repos: this.lastRepos.length });
      if (this.lastRepos.length) { this.post({ type: 'repos', repos: this.lastRepos }); }
      else { await this.rescanRepos(); }
      return;
    }
    if (message.type === 'reloadRepos' || message.type === 'refreshRepos') {
      this.options.logger.info('pull-page', '用户请求重新加载仓库列表');
      await this.rescanRepos();
      return;
    }
    if (message.type === 'loadBranches') {
      if (typeof message.repoId !== 'string') { return; }
      const query = typeof message.query === 'string' ? message.query.trim() : '';
      const page = typeof message.page === 'number' && Number.isInteger(message.page) && message.page > 0 ? message.page : 1;
      const pageSize = typeof message.pageSize === 'number' && Number.isInteger(message.pageSize)
        ? Math.max(1, Math.min(200, message.pageSize)) : 20;
      const requestId = typeof message.requestId === 'number' && Number.isFinite(message.requestId) ? message.requestId : undefined;
      const refresh = message.refresh === true;
      await this.loadBranches(message.repoId, { query, page, pageSize, refresh, requestId });
      return;
    }
    if (message.type === 'pull') {
      if (this.pulling || !Array.isArray(message.targets)) { return; }
      const seen = new Set<string>();
      const targets: PullPageTarget[] = [];
      for (const value of message.targets) {
        if (!value || typeof value !== 'object') { continue; }
        const target = value as Partial<PullPageTarget>;
        if (typeof target.repoId !== 'string' || typeof target.remote !== 'string' || typeof target.name !== 'string') { continue; }
        const key = JSON.stringify([target.repoId, target.remote, target.name]);
        if (seen.has(key)) { continue; }
        seen.add(key);
        targets.push({ repoId: target.repoId, remote: target.remote, name: target.name });
      }
      if (!targets.length) { return; }
      this.pulling = true;
      const batch = this.options.logger.begin('pull-page', '批量拉取远程分支', { targets: targets.length });
      const completed: PullPageTarget[] = [];
      const failed: (PullPageTarget & { error: string })[] = [];
      const order = new Map(targets.map((target, index) => [JSON.stringify([target.repoId, target.remote, target.name]), index]));
      const orderOf = (target: PullPageTarget) => order.get(JSON.stringify([target.repoId, target.remote, target.name])) ?? 0;
      try {
        const outcome = await runPullBatch({
          targets,
          maxConcurrency: 4,
          isStopped: () => this.disposed,
          pull: async target => {
            this.options.logger.info('pull-page', '开始拉取远程分支', { repoId: target.repoId, remote: target.remote, branch: target.name });
            try { return await this.options.pullTarget(target); }
            catch (error) { return { ok: false, error: describe(error) }; }
          },
          onProgress: progress => {
            const target = progress.target;
            if (progress.status === 'running') {
              this.post({ type: 'pullProgress', status: 'running', ...target });
            } else if (progress.status === 'done') {
              this.options.logger.info('pull-page', '远程分支拉取成功', { repoId: target.repoId, remote: target.remote, branch: target.name });
              this.post({ type: 'pullProgress', status: 'done', ...target });
            } else {
              this.options.logger.warn('pull-page', '远程分支拉取失败', { repoId: target.repoId, remote: target.remote, branch: target.name, error: progress.error });
              this.post({ type: 'pullProgress', status: 'error', error: progress.error, ...target });
            }
          }
        });
        completed.push(...outcome.completed);
        failed.push(...outcome.failed);
        if (outcome.stopped) { batch.info('页面已销毁，停止后续拉取'); }
        completed.sort((a, b) => orderOf(a) - orderOf(b));
        failed.sort((a, b) => orderOf(a) - orderOf(b));
        batch.end({ completed: completed.length, failed: failed.length });
        if (!this.disposed) { this.post({ type: 'pullFinished', completed, failed }); }
      } finally {
        this.pulling = false;
      }
    }
  }

  private async loadBranches(repoId: string, request: PullPageBranchRequest): Promise<void> {
    const span = this.options.logger.begin('pull-page', '查询远程分支', {
      repoId, query: request.query, page: request.page, pageSize: request.pageSize, refresh: request.refresh, requestId: request.requestId
    });
    const repos = this.lastRepos ?? this.options.getRepos();
    const empty = { page: request.page, pageSize: request.pageSize, total: 0, hasMore: false, query: request.query };
    if (!repos.some(repo => repo.id === repoId)) {
      span.warn('仓库已不在当前列表中', { repoId });
      span.end({ total: 0, errors: 1 });
      this.post({ type: 'branches', repoId, branches: [], errors: ['This repository is no longer available.'], ...empty, requestId: request.requestId });
      return;
    }
    try {
      const onPartial = request.page === 1 ? (partial: PullPageBranchResult) => {
        if (this.disposed) { return; }
        this.options.logger.debug('pull-page', '发布远程分支中间结果', { repoId, total: partial.total, returned: partial.branches.length });
        this.post({ type: 'branches', repoId, ...partial, requestId: request.requestId, partial: true });
      } : undefined;
      const result = await this.options.loadBranches(repoId, request, onPartial);
      if (this.disposed) { span.info('页面已销毁，丢弃分支列表'); return; }
      span.end({ total: result.total, returned: result.branches.length, errors: result.errors.length, hasMore: result.hasMore });
      this.post({ type: 'branches', repoId, ...result, requestId: request.requestId });
    } catch (error) {
      if (this.disposed) { span.fail(error); return; }
      span.fail(error, { repoId });
      this.post({ type: 'branches', repoId, branches: [], errors: [describe(error)], ...empty, requestId: request.requestId });
    }
  }

}
