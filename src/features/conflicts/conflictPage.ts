import * as vscode from 'vscode';
import type {
  ConflictAbortResult, ConflictApplyResult, ConflictContinueResult, ConflictDecisionResult, ConflictDetailResult, ConflictFileRequestDto,
  ConflictFileUpdateResult, ConflictHunkChoice, ConflictListResult, ConflictRepoDto, DiscardFileRequestDto, DiscardHunkRequestDto,
  ResolveHunkRequestDto, ResolveWholeFileRequestDto
} from '../../core/conflicts';
import { EditorWebviewPanel } from '../../editorPanel';
import { describe, type Logger } from '../../logging/log';

export type ConflictPageOptions = {
  listRepos: () => Promise<ConflictListResult>;
  reloadRepos: () => Promise<ConflictListResult>;
  readRepo: (repoId: string) => Promise<ConflictListResult>;
  readDetail: (repoId: string) => Promise<ConflictDetailResult>;
  readFile: (request: ConflictFileRequestDto) => Promise<ConflictFileUpdateResult>;
  chooseHunk: (request: ResolveHunkRequestDto) => Promise<ConflictDecisionResult>;
  discardHunk: (request: DiscardHunkRequestDto) => Promise<ConflictFileUpdateResult>;
  discardFile: (request: DiscardFileRequestDto) => Promise<ConflictFileUpdateResult>;
  chooseWholeFile: (request: ResolveWholeFileRequestDto) => Promise<ConflictDecisionResult>;
  applyResolutions: (repoId: string) => Promise<ConflictApplyResult>;
  continueOperation: (repoId: string) => Promise<ConflictContinueResult>;
  abortOperation: (repoId: string) => Promise<ConflictAbortResult>;
  openEditor: (repoId: string, path: string) => Promise<void>;
  onDispose: () => void;
  logger: Logger;
};

type ClientMessage =
  | { type: 'ready' }
  | { type: 'reloadRepos' }
  | { type: 'refresh' }
  | { type: 'openDetail'; repoId?: unknown; requestId?: unknown }
  | { type: 'chooseHunk'; repoId?: unknown; path?: unknown; revision?: unknown; index?: unknown; choice?: unknown; text?: unknown }
  | { type: 'discardHunk'; repoId?: unknown; path?: unknown; revision?: unknown; index?: unknown }
  | { type: 'discardFile'; repoId?: unknown; path?: unknown }
  | { type: 'chooseWholeFile'; repoId?: unknown; path?: unknown; revision?: unknown; choice?: unknown }
  | { type: 'apply'; repoId?: unknown }
  | { type: 'continue'; repoId?: unknown }
  | { type: 'abort'; repoId?: unknown }
  | { type: 'openEditor'; repoId?: unknown; path?: unknown };

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

function requestIdField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function choiceField(value: unknown): ConflictHunkChoice | undefined {
  return value === 'current' || value === 'incoming' || value === 'both' || value === 'manual' ? value : undefined;
}

// 冲突页面与远程分支页面采用相同的宿主驱动模式；这里额外按仓库维护版本并只推送增量快照，避免新增冲突导致整页重载。
export class ConflictPanel extends EditorWebviewPanel<ConflictPageOptions> {
  private busy = false;
  private listSeq = 0;
  private sawRepos = false;
  private pendingFocus: string | undefined;
  private lastRepos = new Map<string, ConflictRepoDto>();
  private choiceChain: Promise<void> = Promise.resolve();
  private readonly pendingFileSyncs = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly fileSyncSequences = new Map<string, number>();

  constructor(extensionUri: vscode.Uri, options: ConflictPageOptions) {
    super(extensionUri, options, {
      viewType: 'superCat.conflicts',
      title: 'Resolve conflicts',
      page: {
        title: 'Resolve conflicts', stylesheets: ['webview-common.css', 'panel.css', 'conflict.css'],
        scripts: ['webview-common.js', 'conflict.js'], body: '<div id="app"></div>'
      },
      logTag: 'conflict-page',
      createdLog: '冲突处理页面已创建',
      disposedLog: '冲突处理页面已销毁'
    });
  }

  protected override onReceiveError(error: string): void {
    this.post({ type: 'reposError', error });
  }

  reveal(root?: string): void {
    if (this.disposed) { return; }
    this.panel.reveal(vscode.ViewColumn.Active);
    if (root) { this.pendingFocus = root; }
    if (!this.ready) { return; }
    if (root) { void this.refreshSingleRepo(root); }
    else { void this.syncRepos(); }
  }

  sync(root?: string): void {
    if (this.disposed) { return; }
    if (root) { this.pendingFocus = root; }
    if (!this.ready) { return; }
    if (root) { void this.refreshSingleRepo(root); }
    else { void this.syncRepos(); }
  }

  // 编辑器保存或外部写入后只按目标文件防抖同步，不再重读整个仓库的冲突详情。
  notifyFileChanged(root: string, path: string): void {
    if (this.disposed || !this.ready) { return; }
    const repo = this.lastRepos.get(root);
    if (!repo) { return; }
    const normalized = path.replace(/\\/g, '/');
    if (!(repo.files ?? []).some(file => file.path === normalized)) { return; }
    const key = this.fileKey(root, normalized);
    const existing = this.pendingFileSyncs.get(key);
    if (existing) { clearTimeout(existing); }
    const timer = setTimeout(() => {
      this.pendingFileSyncs.delete(key);
      void this.syncFile(root, normalized);
    }, 200);
    this.pendingFileSyncs.set(key, timer);
  }

  private fileKey(root: string, path: string): string {
    return `${root}\0${path}`;
  }

  private async syncFile(root: string, path: string): Promise<void> {
    if (this.disposed) { return; }
    const key = this.fileKey(root, path);
    const seq = (this.fileSyncSequences.get(key) ?? 0) + 1;
    this.fileSyncSequences.set(key, seq);
    try {
      const result = await this.options.readFile({ repoId: root, path });
      if (this.disposed || this.fileSyncSequences.get(key) !== seq) { return; }
      if (!result.ok) {
        this.options.logger.warn('conflict-page', '读取单个冲突文件失败', { root, path, error: result.error ?? '' });
        return;
      }
      if (!result.changed && !result.removed) { return; }
      this.postFileUpdate(root, path, result);
    } catch (error) {
      this.options.logger.warn('conflict-page', '同步单个冲突文件失败', { root, path, error: describe(error) });
    }
  }

  private postFileUpdate(root: string, path: string, result: ConflictFileUpdateResult): void {
    const key = this.fileKey(root, path);
    this.fileSyncSequences.set(key, (this.fileSyncSequences.get(key) ?? 0) + 1);
    const pending = this.pendingFileSyncs.get(key);
    if (pending) { clearTimeout(pending); this.pendingFileSyncs.delete(key); }
    const previous = this.lastRepos.get(root);
    if (previous && result.version !== undefined) {
      this.lastRepos.set(root, { ...previous, version: result.version });
    }
    this.post({
      type: 'repoFileUpdated', repoId: root, path,
      ...(result.removed ? { removed: true } : result.file ? { file: result.file } : {}),
      ...(result.version !== undefined ? { version: result.version } : {})
    });
  }

  override dispose(): void {
    for (const timer of this.pendingFileSyncs.values()) { clearTimeout(timer); }
    this.pendingFileSyncs.clear();
    this.fileSyncSequences.clear();
    super.dispose();
  }

  private postReposDelta(repos: readonly ConflictRepoDto[]): ConflictRepoDto[] {
    const next = new Map(repos.map(repo => [repo.id, repo] as const));
    for (const repo of repos) {
      const previous = this.lastRepos.get(repo.id);
      if (!previous || JSON.stringify(previous) !== JSON.stringify(repo)) {
        this.post({ type: 'repoUpsert', repo });
      }
    }
    for (const id of [...this.lastRepos.keys()]) {
      if (!next.has(id)) { this.post({ type: 'repoRemoved', repoId: id }); }
    }
    this.lastRepos = next;
    if (repos.length > 0) { this.sawRepos = true; }
    return [...repos];
  }

  private async initialRepos(): Promise<void> {
    const seq = ++this.listSeq;
    try {
      const result = await this.options.listRepos();
      if (this.disposed || seq !== this.listSeq) { return; }
      if (!result.ok) {
        this.post({ type: 'reposError', error: result.error || 'Could not read conflicts.' });
        return;
      }
      const repos = result.repos ?? [];
      this.lastRepos = new Map(repos.map(repo => [repo.id, repo] as const));
      if (repos.length > 0) { this.sawRepos = true; }
      const focusRepo = this.pendingFocus;
      this.pendingFocus = undefined;
      this.post({ type: 'repos', repos, ...(focusRepo ? { focusRepo } : {}) });
    } catch (error) {
      if (!this.disposed && seq === this.listSeq) { this.post({ type: 'reposError', error: describe(error) }); }
    }
  }

  private async refreshReposExplicit(): Promise<void> {
    const seq = ++this.listSeq;
    try {
      const result = await this.options.reloadRepos();
      if (this.disposed || seq !== this.listSeq) { return; }
      if (!result.ok) {
        this.post({ type: 'reposError', error: result.error || 'Could not read conflicts.' });
        return;
      }
      const repos = result.repos ?? [];
      if (repos.length === 0 && this.sawRepos) {
        this.options.logger.info('conflict-page', '所有冲突操作已结束，自动关闭页面');
        this.dispose();
        return;
      }
      this.lastRepos = new Map(repos.map(repo => [repo.id, repo] as const));
      if (repos.length > 0) { this.sawRepos = true; }
      this.post({ type: 'repos', repos, refreshed: true });
    } catch (error) {
      if (!this.disposed && seq === this.listSeq) { this.post({ type: 'reposError', error: describe(error) }); }
    }
  }

  private async syncRepos(): Promise<void> {
    if (this.disposed) { return; }
    const seq = ++this.listSeq;
    try {
      const result = await this.options.listRepos();
      if (this.disposed || seq !== this.listSeq) { return; }
      if (!result.ok) { this.post({ type: 'reposError', error: result.error || 'Could not read conflicts.' }); return; }
      const repos = this.postReposDelta(result.repos ?? []);
      if (repos.length === 0 && this.sawRepos) {
        this.options.logger.info('conflict-page', '所有冲突操作已结束，自动关闭页面');
        this.dispose();
      }
    } catch (error) {
      if (!this.disposed && seq === this.listSeq) { this.post({ type: 'reposError', error: describe(error) }); }
    }
  }

  private async refreshSingleRepo(root: string): Promise<void> {
    if (this.disposed) { return; }
    try {
      const result = await this.options.readRepo(root);
      if (this.disposed) { return; }
      if (!result.ok) { return; }
      const repo = result.repos?.[0];
      const previous = this.lastRepos.get(root);
      if (repo) {
        if (!previous || JSON.stringify(previous) !== JSON.stringify(repo)) {
          this.lastRepos.set(root, repo);
          this.post({ type: 'repoUpsert', repo });
        }
        this.sawRepos = true;
      } else if (previous) {
        this.lastRepos.delete(root);
        this.post({ type: 'repoRemoved', repoId: root });
        if (this.lastRepos.size === 0 && this.sawRepos) {
          this.options.logger.info('conflict-page', '所有冲突操作已结束，自动关闭页面');
          this.dispose();
        }
      }
    } catch (error) {
      this.options.logger.warn('conflict-page', '读取单个冲突仓库失败', { root, error: describe(error) });
    }
  }

  private enqueueChoice<T extends ConflictDecisionResult>(run: () => Promise<T>, afterSuccess?: (result: T) => Promise<void> | void): void {
    this.choiceChain = this.choiceChain.then(async () => {
      const result = await run();
      if (!this.disposed && !result.ok) {
        this.post({ type: 'notice', kind: 'error', text: result.error || 'Could not record the conflict decision.' });
      } else if (!this.disposed && result.ok && afterSuccess) {
        await afterSuccess(result);
      }
    }).catch(error => {
      this.options.logger.warn('conflict-page', '记录冲突决定失败', { error: describe(error) });
      if (!this.disposed) { this.post({ type: 'notice', kind: 'error', text: describe(error) }); }
    });
  }

  protected override async receive(raw: unknown): Promise<void> {
    if (!raw || typeof raw !== 'object' || this.disposed) { return; }
    const message = raw as ClientMessage;
    this.options.logger.debug('conflict-page', '收到页面消息', { type: message.type });
    if (message.type === 'ready') {
      this.ready = true;
      this.options.logger.info('conflict-page', '页面已就绪');
      await this.initialRepos();
      return;
    }
    if (message.type === 'reloadRepos' || message.type === 'refresh') {
      this.options.logger.info('conflict-page', '用户请求重新加载仓库列表');
      await this.refreshReposExplicit();
      return;
    }
    if (message.type === 'openDetail') {
      const repoId = stringField(message.repoId);
      const requestId = requestIdField(message.requestId);
      if (!repoId) { return; }
      try {
        const result = await this.options.readDetail(repoId);
        if (this.disposed) { return; }
        if (result.repos) { this.postReposDelta(result.repos); }
        if (result.ok && result.detail) {
          this.post({ type: 'repoDetail', repoId, detail: result.detail, ...(requestId !== undefined ? { requestId } : {}) });
        } else {
          this.post({ type: 'repoDetailError', repoId, error: result.error || 'Could not read the conflict details.', ...(requestId !== undefined ? { requestId } : {}) });
        }
      } catch (error) {
        if (!this.disposed) {
          this.post({ type: 'repoDetailError', repoId, error: describe(error), ...(requestId !== undefined ? { requestId } : {}) });
        }
      }
      return;
    }
    if (message.type === 'openEditor') {
      const repoId = stringField(message.repoId);
      const path = stringField(message.path);
      if (!repoId || !path) { return; }
      try { await this.options.openEditor(repoId, path); }
      catch (error) { if (!this.disposed) { this.post({ type: 'notice', kind: 'error', text: describe(error) }); } }
      return;
    }
    if (message.type === 'chooseHunk') {
      if (this.busy) { return; }
      const repoId = stringField(message.repoId);
      const path = stringField(message.path);
      const revision = stringField(message.revision);
      const choice = choiceField(message.choice);
      if (!repoId || !path || !revision || !choice || typeof message.index !== 'number' || !Number.isInteger(message.index)) { return; }
      this.enqueueChoice(() => this.options.chooseHunk({
        repoId, path, revision, index: message.index as number, choice,
        ...(typeof message.text === 'string' ? { text: message.text } : {})
      }));
      return;
    }
    if (message.type === 'discardHunk') {
      if (this.busy) { return; }
      const repoId = stringField(message.repoId);
      const path = stringField(message.path);
      const revision = stringField(message.revision);
      if (!repoId || !path || !revision || typeof message.index !== 'number' || !Number.isInteger(message.index)) { return; }
      this.enqueueChoice(
        () => this.options.discardHunk({ repoId, path, revision, index: message.index as number }),
        result => {
          if (result.changed && (result.file || result.removed)) { this.postFileUpdate(repoId, path, result); }
        }
      );
      return;
    }
    if (message.type === 'discardFile') {
      if (this.busy) { return; }
      const repoId = stringField(message.repoId);
      const path = stringField(message.path);
      if (!repoId || !path) { return; }
      this.enqueueChoice(
        () => this.options.discardFile({ repoId, path }),
        result => {
          if (result.changed && (result.file || result.removed)) { this.postFileUpdate(repoId, path, result); }
        }
      );
      return;
    }
    if (message.type === 'chooseWholeFile') {
      if (this.busy) { return; }
      const repoId = stringField(message.repoId);
      const path = stringField(message.path);
      const revision = stringField(message.revision);
      const choice = message.choice === 'current' || message.choice === 'incoming' ? message.choice : undefined;
      if (!repoId || !path || !revision || !choice) { return; }
      this.enqueueChoice(() => this.options.chooseWholeFile({ repoId, path, revision, choice }));
      return;
    }
    if (this.busy) { return; }
    if (message.type === 'apply') {
      const repoId = stringField(message.repoId);
      if (!repoId) { return; }
      this.busy = true;
      const span = this.options.logger.begin('conflict-page', '应用并暂存冲突解决结果', { repoId });
      try {
        await this.choiceChain;
        const result = await this.options.applyResolutions(repoId);
        if (this.disposed) { return; }
        if (result.repos && result.repos.length > 0) { this.sawRepos = true; }
        this.post({
          type: 'applyFinished', repoId, ok: result.ok,
          ...(result.message ? { message: result.message } : {}), ...(result.error ? { error: result.error } : {})
        });
        if (result.ok) { span.end({ ok: true }); }
        else { span.warn('应用冲突解决结果未完成', { error: result.error ?? '' }); span.end({ ok: false }); }
        if (result.repos) {
          const repos = this.postReposDelta(result.repos);
          if (result.ok && repos.length === 0) {
            this.options.logger.info('conflict-page', '冲突解决结果已全部暂存，自动关闭页面', { repoId });
            this.dispose();
          }
        }
      } catch (error) {
        span.fail(error);
        if (!this.disposed) {
          this.post({ type: 'applyFinished', repoId, ok: false, error: describe(error) });
        }
      } finally {
        this.busy = false;
      }
      return;
    }
    if (message.type === 'continue') {
      const repoId = stringField(message.repoId);
      if (!repoId) { return; }
      this.busy = true;
      const span = this.options.logger.begin('conflict-page', '继续 Git 操作', { repoId });
      try {
        await this.choiceChain;
        const result = await this.options.continueOperation(repoId);
        if (this.disposed) { return; }
        if (result.repos && result.repos.length > 0) { this.sawRepos = true; }
        this.post({
          type: 'continueFinished', repoId, ok: result.ok,
          completed: result.completed === true, ...(result.kind ? { kind: result.kind } : {}),
          ...(result.message ? { message: result.message } : {}), ...(result.error ? { error: result.error } : {})
        });
        if (result.ok) { span.end({ completed: result.completed === true }); }
        else { span.warn('继续操作未完成', { error: result.error ?? '' }); span.end({ completed: false }); }
        if (result.repos) {
          const repos = this.postReposDelta(result.repos);
          if (result.ok && result.completed === true && repos.length === 0) {
            this.options.logger.info('conflict-page', '全部冲突操作已完成，自动关闭页面', { repoId, kind: result.kind ?? '' });
            this.dispose();
          }
        }
      } catch (error) {
        span.fail(error);
        if (!this.disposed) {
          this.post({ type: 'continueFinished', repoId, ok: false, completed: false, error: describe(error) });
        }
      } finally {
        this.busy = false;
      }
      return;
    }
    if (message.type === 'abort') {
      const repoId = stringField(message.repoId);
      if (!repoId) { return; }
      this.busy = true;
      const span = this.options.logger.begin('conflict-page', '放弃 Git 操作', { repoId });
      try {
        await this.choiceChain;
        const result = await this.options.abortOperation(repoId);
        if (this.disposed) { return; }
        this.post({
          type: 'abortFinished', repoId, ok: result.ok,
          cancelled: result.cancelled === true, aborted: result.aborted === true,
          ...(result.kind ? { kind: result.kind } : {}), ...(result.message ? { message: result.message } : {}),
          ...(result.error ? { error: result.error } : {})
        });
        if (result.ok) { span.end({ cancelled: result.cancelled === true, aborted: result.aborted === true }); }
        else { span.warn('放弃操作未完成', { error: result.error ?? '' }); span.end({ ok: false }); }
        if (result.ok && !result.cancelled && result.repos) {
          const repos = this.postReposDelta(result.repos);
          if (result.aborted === true && repos.length === 0) {
            this.options.logger.info('conflict-page', '全部冲突操作已结束，自动关闭页面', { repoId, kind: result.kind ?? '' });
            this.dispose();
          }
        }
      } catch (error) {
        span.fail(error);
        if (!this.disposed) {
          this.post({ type: 'abortFinished', repoId, ok: false, error: describe(error) });
        }
      } finally {
        this.busy = false;
      }
    }
  }

}
