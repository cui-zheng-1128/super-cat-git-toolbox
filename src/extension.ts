import { basename, relative } from 'node:path';
import * as vscode from 'vscode';
import { registerGitActions } from './actions';
import { type DiffLayout, registerDiffDocuments, showDiff, showFile } from './diff';
import { FileIconResolver } from './fileIcons';
import { type Change, type Commit, commitChanges, compactableDirectories, discover, mapLimited, readGitState, readHead, recentCommits, type Repository, setGitLogger, snapshot, statusDirty, worktreeChanges } from './core/git';
import { GithubClient, type GithubClientCache, type GithubRepo, mergePulls, parseGithubRemote, type PullRequest, resolveBranchSource } from './core/github';
import { createPullRequestsState, isPullNode, cacheMatchesPull, isWorkflowCacheFresh, plural, pullNode, repositoryNode, restoreCachedWorkflows, updatePullNodeContext, updateWorkflowRunsPreservingState, workflowGroupsOf } from './features/pulls/pullPresentation';
import { WorkflowService } from './features/pulls/workflowService';
import { queryOpenPulls } from './features/pulls/pullQuery';
import { availabilityKey, PullAvailabilityService } from './features/pulls/pullAvailabilityService';
import { buildBranchMenu, normalizedCommitMessage } from './features/branches/branchMenu';
import { createBranchesState, scopeResultKey, type TimelineEntry } from './features/branches/branchesState';
import { describe } from './logging/log';
import { createExtensionLogging } from './logging/output';
import { notify, showError } from './vscode/dialogs';
import { ConflictPanelHost } from './vscode/conflictPanelHost';
import { PullPanelHost } from './vscode/pullPanelHost';
import { createCommandRegistrar } from './vscode/commands';
import { getGithubSession, getSilentGithubSession } from './vscode/githubAuth';
import { getNativeGit, type NativeGit } from './core/nativeGit';
import { canAddBranchToRepository, canDeleteBranchEverywhere, canDeleteRepositoryBranch, uniqueRepositories } from './core/policy';
import type { PullPageRepo } from './features/pullRemote/pullPage';
import { dirtyAt, isPathInside, sameFsPath, worktreeOf } from './core/repository';
import { files, Tree } from './tree';
import { notice, type FileDiff, type Node, type Scope } from './treeModel';
import { type BranchesClientMessage, BranchesWebviewProvider, type BranchMenuItem, type PullRequestsClientMessage, PullRequestsWebviewProvider, type RepoOutcome } from './webview';

type Source = { repo: Repository; branch?: string; oid?: string };
type BranchResult = { prs: PullRequest[]; issue?: string };
type RootEntry = { root: string; state: string; repo?: Repository; issue?: Node };
const REPO_RESULT_FLASH_MS = 2_000;
const PULLS_PROMPT = 'Choose View Pull Requests on a repository or a branch.';

function boundedCount(value: unknown, fallback: number, max: number): number {
  const numeric = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.min(max, Math.max(1, numeric));
}

function branchResultKey(root: string, branch: string): string {
  return `${root}\0${branch}`;
}

function contextOf(kind: string, flags: Record<string, boolean>): string {
  return [kind, ...Object.entries(flags).filter(([, on]) => on).map(([flag]) => flag)].join(':');
}

export function activate(context: vscode.ExtensionContext) {
  const logging = createExtensionLogging();
  const logger = logging.logger;
  setGitLogger(logger);
  // 在发现工作区仓库的同时，开始激活内置 Git 扩展。
  void getNativeGit(logger);
  void vscode.commands.executeCommand('setContext', 'superCat.hasConflicts', false);
  const activation = logger.begin('lifecycle', '扩展激活', { logLevel: logging.level, folders: vscode.workspace.workspaceFolders?.length ?? 0 });
  const branchesTree = new Tree();
  const pullsTree = new Tree();
  const fileIcons = new FileIconResolver();
  const iconStarted = Date.now();
  fileIcons.load();
  logger.debug('icons', '文件图标主题加载完成', { fonts: fileIcons.getFonts().length, elapsedMs: Date.now() - iconStarted });
  let pullsMessage = PULLS_PROMPT;
  let selectedId: string | undefined;
  let webviewSyncPending = false;
  let pullsSyncPending = false;
  const branchesProvider = new BranchesWebviewProvider(context.extensionUri, message => {
    void handleBranchesMessage(message).catch(error => report(error));
  });
  const pullsProvider = new PullRequestsWebviewProvider(context.extensionUri, message => {
    void handlePullsMessage(message).catch(error => report(error));
  });
  pullsProvider.setState(createPullRequestsState(pullsTree, pullsMessage));

  const repos = new Map<string, Repository>();
  const knownRoots = new Set<string>();
  const active = new Set<AbortController>();
  const stoppable = new Map<string, Set<AbortController>>();
  const busyCounts = new Map<string, number>();
  let roots: string[] = [];
  let discoveryIssues: Node[] = [];
  const statusIssues = new Map<string, Node>();
  const gitStates = new Map<string, string>();
  let generation = 0;
  let refreshTask: Promise<void> | undefined;
  let pendingRescan = false;
  let activePass: { rescan: boolean; discovered: boolean } | undefined;
  const rootsWaiters: { resolve: () => void; reject: (error: unknown) => void }[] = [];
  let fingerprint = '';
  let disposed = false;
  let nextRefresh: ReturnType<typeof setTimeout> | undefined;
  let nextDirty: ReturnType<typeof setTimeout> | undefined;
  let pendingDirtyAll = false;
  const pendingDirtyRoots = new Set<string>();
  let defaultBranch = vscode.workspace.getConfiguration('superCat').get<string>('defaultBranch', 'main').trim() || 'main';
  const readConfig = () => vscode.workspace.getConfiguration('superCat');
  let commitCount = boundedCount(readConfig().get<number>('commitCount', 5), 5, 100);
  let runCount = boundedCount(readConfig().get<number>('runCount', 3), 3, 50);
  let expandBranchesOnStartup = readConfig().get<boolean>('expandBranchesOnStartup', true);
  const loadingChanges = new Map<string, Promise<void>>();
  const loadingTimelines = new Map<string, Promise<void>>();
  const loadingRepos = new Set<string>();
  const timelineCache = new Map<string, TimelineEntry>();
  let pullScopes: Scope[] = [];
  const branchResults = new Map<string, BranchResult>();
  let pullQueryGeneration = 0;
  let activePullQuery: AbortController | undefined;
  const pullRequestsByNode = new Map<string, PullRequest>();
  const recentResults = new Map<string, { outcome: RepoOutcome; timer: ReturnType<typeof setTimeout> }>();
  // 仓库目标解析在会话内复用；可用性检查刚拿到的开放 PR 仅由紧随其后的列表查询消费一次。
  const githubCache: GithubClientCache = { targets: new Map(), prefetchedPulls: new Map(), workflowNames: new Map() };
  const workflowService = new WorkflowService({
    tree: pullsTree,
    logger,
    githubCache,
    isDisposed: () => disposed,
    isPollingActive: () => pullsProvider.visible,
    githubToken: async silent => silent ? (await getSilentGithubSession())?.accessToken : (await getGithubSession(logger)).accessToken,
    runLimit: () => runCount,
    busy: (key, views, run) => busy(key, views, run),
    cancellable: (key, run) => cancellable(key, run),
    syncToggleContext: () => syncPullsToggleContext(),
    syncWebview: () => syncPullsWebview()
  });
  const pullAvailabilityService = new PullAvailabilityService({
    logger,
    githubCache,
    findRepository: root => repos.get(root),
    isDisposed: () => disposed,
    silentGithubToken: async () => (await getSilentGithubSession())?.accessToken,
    cancellable: (key, run) => cancellable(key, run)
  });
  const conflictHost = new ConflictPanelHost({
    extensionUri: context.extensionUri,
    logger,
    isDisposed: () => disposed,
    refreshWorkspace: () => refresh(true, false)
  });
  const pullHost = new PullPanelHost({
    extensionUri: context.extensionUri,
    logger,
    isDisposed: () => disposed,
    getRepos: getPullPageRepos,
    refreshRepos: refreshPullRepos,
    findRepoRoot: repoId => repos.get(repoId)?.root ?? (roots.includes(repoId) ? repoId : undefined)
  });

  function report(error: unknown) {
    const message = describe(error);
    if (!logger.wasErrorLogged(error)) {
      logger.error('error', '操作失败', { error: message });
      if (error instanceof Error && error.stack) { logger.debug('error', '错误堆栈', { stack: error.stack }); }
    }
    showError(`Super Cat's Git Toolbox: ${message}`);
  }

  const command = createCommandRegistrar(logger, () => disposed, report);

  function setContext(key: string, value: boolean) {
    void vscode.commands.executeCommand('setContext', key, value);
  }

  // 操作结果只让实际执行操作的分支下对应仓库行短暂显示绿色对号或红色叉号。
  function markRepoResult(root: string, outcome: RepoOutcome, branch?: string): void {
    const resolvedBranch = branch ?? repos.get(root)?.branch;
    if (!resolvedBranch) { return; }
    const key = scopeResultKey(root, resolvedBranch);
    const existing = recentResults.get(key);
    if (existing) { clearTimeout(existing.timer); }
    const timer = setTimeout(() => {
      const current = recentResults.get(key);
      if (current?.timer !== timer) { return; }
      recentResults.delete(key);
      if (!disposed) { syncBranchesWebview(); }
    }, REPO_RESULT_FLASH_MS);
    recentResults.set(key, { outcome, timer });
    syncBranchesWebview();
  }

  function githubRemoteOf(repo: Repository): GithubRepo | undefined {
    const parsed = repo.remotes.flatMap(remote => {
      const github = parseGithubRemote(remote.url);
      return github ? [{ name: remote.name, github }] : [];
    });
    return (parsed.find(entry => entry.name === 'origin') ?? parsed[0])?.github;
  }

  function isDefaultBranchNode(node: Node | undefined): boolean {
    if (!node?.context) { return false; }
    if (node.context.startsWith('catBranch')) { return node.label === defaultBranch; }
    if (node.context.startsWith('catRepo')) { return node.scopes?.[0]?.branch === defaultBranch; }
    return false;
  }

  // 内置 Git 扩展可用时优先使用；调用方保留独立实现作为回退。
  async function nativeRead<T>(operation: string, run: (native: NativeGit) => Promise<T | undefined>): Promise<T | undefined> {
    const native = await getNativeGit(logger);
    if (!native) { return undefined; }
    try {
      const result = await run(native);
      if (result !== undefined) { logger.debug('native-git', '使用内置 Git 扩展', { operation }); }
      return result;
    } catch (error) {
      logger.warn('native-git', '内置 Git 扩展读取失败，回退独立实现', { operation, error: describe(error) });
      return undefined;
    }
  }

  async function warmNativeRepositories(targets: readonly string[]): Promise<void> {
    const native = await getNativeGit(logger);
    if (!native || disposed) { return; }
    const startedAt = Date.now();
    await mapLimited(targets, 4, async root => {
      if (disposed) { return; }
      try { await native.ensureRepository(root); }
      catch (error) { logger.debug('native-git', '内置 Git 扩展无法打开仓库', { root, error: describe(error) }); }
    });
    if (!disposed) {
      logger.debug('native-git', '后台预打开仓库完成', { repositories: targets.length, elapsedMs: Date.now() - startedAt });
    }
  }

  async function busy<T>(key: string, viewIds: readonly string[], run: () => Promise<T>): Promise<T> {
    const count = (busyCounts.get(key) ?? 0) + 1;
    busyCounts.set(key, count);
    const span = logger.begin('busy', '后台任务', { key, views: viewIds.join(','), concurrent: count }, 'debug');
    if (count === 1) { setContext(key, true); }
    try {
      const withViewProgress = viewIds.reduce<() => Promise<T>>((inner, viewId) =>
        () => Promise.resolve(vscode.window.withProgress({ location: { viewId } }, inner)), run);
      const result = await withViewProgress();
      span.end();
      return result;
    } catch (error) {
      span.fail(error);
      throw error;
    } finally {
      const left = (busyCounts.get(key) ?? 1) - 1;
      busyCounts.set(key, left);
      if (!left) { setContext(key, false); }
    }
  }

  // 进度只显示在视图内；标题栏的忙碌按钮用于停止以同一键注册的任务。
  async function cancellable<T>(key: string, run: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
    const controller = new AbortController();
    const controllers = stoppable.get(key) ?? new Set<AbortController>();
    stoppable.set(key, controllers);
    controllers.add(controller);
    active.add(controller);
    const span = logger.begin('task', '可取消任务', { key }, 'debug');
    try {
      const result = await run(controller.signal);
      span.end({ stopped: false });
      return result;
    } catch (error) {
      if (!controller.signal.aborted) { span.fail(error); throw error; }
      logger.debug('task', '任务已按用户请求停止', { key });
      span.end({ stopped: true });
      return undefined;
    } finally {
      controllers.delete(controller);
      active.delete(controller);
    }
  }

  function stop(key: string) {
    const controllers = stoppable.get(key);
    logger.info('task', '用户请求停止任务', { key, tasks: controllers?.size ?? 0 });
    controllers?.forEach(controller => controller.abort());
  }

  function targetOf(node: Node): { repo: Repository; branch: string } {
    const scope = node.scopes?.[0];
    const repo = scope && repos.get(scope.root);
    if (!scope?.branch || !repo) { throw new Error('This repository or branch is no longer available. Refresh the view.'); }
    return { repo, branch: scope.branch };
  }

  function timelineId(root: string, branch: string): string {
    return `branch:${branch}:${root}`;
  }

  function syncBranchToggleContext() {
    setContext('superCat.branchesExpanded', branchesTree.hasExpandedRoots());
  }

  function timelineKey(repo: Repository, branch: string): string {
    const head = repo.local.find(ref => ref.name === branch)?.oid ?? '';
    return `${repo.root}\0${branch}\0${head}\0${commitCount}`;
  }

  function makeUncommittedNode(repo: Repository, branch: string): Node {
    const id = timelineId(repo.root, branch);
    return {
      id: `${id}:uncommitted`, label: 'Uncommitted changes', description: 'uncommitted',
      context: 'catCommit:uncommitted:current', scopes: [{ root: repo.root, branch }]
    };
  }

  function timelineCommitNodes(repo: Repository, branch: string, commits: Commit[]): Node[] {
    const id = timelineId(repo.root, branch);
    return commits.map((commit, index): Node => {
      const worktree = worktreeOf(repo, branch);
      return {
        id: `${id}:commit:${commit.oid}`, label: commit.subject || commit.shortOid,
        description: commit.author,
        tooltip: `${commit.shortOid} · ${commit.author}\n${new Date(commit.date).toLocaleString()}\n${commit.oid}`,
        commitOid: commit.oid, parentOid: commit.parents[0] ?? '', commitMessage: commit.message, latest: index === 0,
        context: contextOf('catCommit', { committed: true, latest: index === 0, current: !!worktree }),
        scopes: [{ root: repo.root, branch }]
      };
    });
  }

  function entryChildren(entry: TimelineEntry): Node[] {
    return [...(entry.uncommitted ? [entry.uncommitted] : []), ...entry.commits];
  }

  async function annotateLanguageIds(children: readonly Node[], root: string): Promise<void> {
    const pending: Node[] = [];
    const visit = (nodes: readonly Node[]) => {
      for (const child of nodes) {
        if (child.diff) { pending.push(child); }
        if (child.children) { visit(child.children); }
      }
    };
    visit(children);
    // 大提交可能一次展开很多文件，限制并发避免同时打开大量文档。
    await mapLimited(pending, 8, async node => {
      if (!node.diff) { return; }
      node.languageId = await fileIcons.detectLanguageId(root, node.diff.change.path);
    });
  }

  async function buildFileNodes(id: string, repo: Repository, changes: readonly Change[], span: Parameters<typeof files>[3]): Promise<Node[]> {
    if (!changes.length) { return [notice(`${id}:empty`, 'No file changes')]; }
    const startedAt = Date.now();
    const compact = vscode.workspace.getConfiguration('explorer').get<boolean>('compactFolders', true);
    const compactable = compact ? await compactableDirectories(repo.root, span, changes) : undefined;
    const children = files(id, repo, changes, span, compactable, process.platform === 'win32' ? '\\' : '/');
    await annotateLanguageIds(children, repo.root);
    logger.debug('changes', '构建文件树节点完成', { repo: repo.name, changes: changes.length, compacted: compactable?.size ?? 0, snapshot: !!span.worktree, elapsedMs: Date.now() - startedAt });
    return children;
  }

  // 同一轮事件循环里的多次树变化合并成一次完整状态推送，避免重复序列化和重复渲染。
  function syncBranchesWebview(): void {
    if (disposed || webviewSyncPending) { return; }
    webviewSyncPending = true;
    queueMicrotask(() => {
      webviewSyncPending = false;
      if (disposed) { return; }
      const startedAt = Date.now();
      branchesProvider.setIconFonts(fileIcons.getFonts());
      const state = createBranchesState({
        tree: branchesTree, fileIcons, timelineCache, loadingIds: loadingRepos,
        outcomeScopes: new Map(Array.from(recentResults, ([key, entry]) => [key, entry.outcome] as const)),
        selectedId, defaultBranch, hasRepositories: repos.size > 0
      });
      branchesProvider.setState(state);
      logger.debug('webview', '推送分支视图状态', { branches: state.branches.length, issues: state.issues.length, selected: state.selectedId ?? '', elapsedMs: Date.now() - startedAt });
    });
  }

  function ensureUncommittedNode(entry: TimelineEntry, repo: Repository): boolean {
    const shouldShow = repo.branch === entry.branch && repo.dirty;
    if (shouldShow && !entry.uncommitted) {
      entry.uncommitted = makeUncommittedNode(repo, entry.branch);
      return true;
    }
    if (!shouldShow && entry.uncommitted) {
      entry.uncommitted = undefined;
      entry.uncommittedLoaded = false;
      return true;
    }
    return false;
  }

  async function loadRepoCommits(node: Node, expand = true): Promise<void> {
    const { repo, branch } = targetOf(node);
    const id = node.id;
    const key = timelineKey(repo, branch);
    const cached = timelineCache.get(id);
    if (cached?.key === key) {
      logger.debug('timeline', '使用已缓存的提交时间线', { repo: repo.name, branch, commits: cached.commits.length });
      const current = branchesTree.find(id) ?? node;
      ensureUncommittedNode(cached, repo);
      branchesTree.showChildren(current, entryChildren(cached), expand);
      return;
    }
    const existing = loadingTimelines.get(id);
    if (existing) { logger.debug('timeline', '等待进行中的时间线加载', { repo: repo.name, branch }); return existing; }
    const head = repo.local.find(ref => ref.name === branch);
    if (!head) { throw new Error(`${branch} no longer exists in ${repo.name}.`); }
    logger.info('timeline', '开始加载提交时间线', { repo: repo.name, branch, head: head.oid.slice(0, 7) });
    loadingRepos.add(id);
    syncBranchesWebview();
    let showing = false;
    const task = (async () => {
      const commits = await busy('superCat.refreshing', ['superCat.branches'], () =>
        cancellable('superCat.refreshing', async signal => {
          signal.throwIfAborted();
          const limit = commitCount;
          const native = await nativeRead('recentCommits', git => git.recentCommits(repo.root, head.oid, limit));
          signal.throwIfAborted();
          return native ?? recentCommits(repo.root, head.oid, limit, signal);
        }));
      if (!commits || disposed) { logger.info('timeline', '时间线加载已停止', { repo: repo.name, branch }); return; }
      const live = repos.get(repo.root);
      if (!live || timelineKey(live, branch) !== key) {
        logger.warn('timeline', '分支在加载期间发生变化，丢弃结果', { repo: repo.name, branch });
        throw new Error('The branch changed while its commits were loading. Click the repository to retry.');
      }
      const previous = timelineCache.get(id)?.commits;
      const commitNodes = timelineCommitNodes(live, branch, commits);
      for (const child of commitNodes) {
        const old = previous?.find(candidate => candidate.commitOid === child.commitOid);
        if (old?.children?.length) { child.children = old.children; child.loadError = old.loadError; }
      }
      const entry: TimelineEntry = { id, key, root: repo.root, branch, commits: commitNodes, uncommittedLoaded: false };
      if (live.branch === branch && live.dirty) { entry.uncommitted = makeUncommittedNode(live, branch); }
      timelineCache.set(id, entry);
      logger.info('timeline', '提交时间线加载完成', { repo: repo.name, branch, commits: commitNodes.length, dirty: !!entry.uncommitted });
      loadingRepos.delete(id);
      showing = true;
      const current = branchesTree.find(id) ?? node;
      branchesTree.showChildren(current, entryChildren(entry), expand);
    })().finally(() => {
      loadingTimelines.delete(id);
      loadingRepos.delete(id);
      if (!disposed && !showing) {
        logger.debug('timeline', '时间线加载未展示结果，恢复加载状态', { repo: repo.name, branch });
        syncBranchesWebview();
      }
    });
    loadingTimelines.set(id, task);
    return task;
  }

  async function refreshUncommittedFiles(entry: TimelineEntry, repo: Repository): Promise<void> {
    const node = entry.uncommitted;
    if (!node || !entry.uncommittedLoaded) { return; }
    const loading = loadingChanges.get(node.id);
    if (loading) { logger.debug('uncommitted', '等待进行中的未提交更改加载', { repo: repo.name, branch: entry.branch }); await loading; return; }
    if (!repo.head) { return; }
    const span = logger.begin('uncommitted', '刷新未提交文件树', { repo: repo.name, branch: entry.branch }, 'debug');
    try {
      // 内置 API 的差异列表过滤了类型变化等状态，这里保留完整 --name-status 读取以保持状态着色一致。
      const result = await busy('superCat.refreshing', ['superCat.branches'], () =>
        cancellable('superCat.refreshing', signal => worktreeChanges(repo.root, repo.head ?? '', signal)));
      if (!result || disposed) { span.info('刷新已停止'); return; }
      const liveEntry = timelineCache.get(entry.id);
      const liveRepo = repos.get(entry.root);
      if (!liveEntry || liveEntry !== entry || liveEntry.uncommitted !== node || !liveRepo || liveRepo.branch !== entry.branch) {
        span.info('状态已过期，丢弃结果');
        return;
      }
      if (!liveRepo.dirty) {
        liveEntry.uncommitted = undefined;
        liveEntry.uncommittedLoaded = false;
        const repoNode = branchesTree.find(entry.id);
        if (repoNode) { branchesTree.setChildren(repoNode, entryChildren(liveEntry)); }
        span.end({ removed: true });
        return;
      }
      const children = await buildFileNodes(node.id, liveRepo, result.changes, result.span);
      node.loadError = false;
      branchesTree.updateChangedChildren(node, children);
      branchesTree.touch(node);
      span.end({ changes: result.changes.length });
    } catch (error) {
      span.fail(error);
      throw error;
    }
  }

  async function refreshCachedUncommitted(onlyRoots?: readonly string[]): Promise<void> {
    const scope = onlyRoots ? new Set(onlyRoots) : undefined;
    const tasks: Promise<void>[] = [];
    for (const entry of timelineCache.values()) {
      if (!entry.key || (scope && !scope.has(entry.root))) { continue; }
      const repo = repos.get(entry.root);
      const repoNode = branchesTree.find(entry.id);
      if (!repo || !repoNode) { continue; }
      if (ensureUncommittedNode(entry, repo)) { branchesTree.setChildren(repoNode, entryChildren(entry)); }
      if (entry.uncommitted && entry.uncommittedLoaded) { tasks.push(refreshUncommittedFiles(entry, repo)); }
    }
    if (tasks.length) { logger.debug('uncommitted', '刷新已展开的未提交文件树', { count: tasks.length, scoped: !!scope }); }
    await Promise.all(tasks);
  }

  async function loadChanges(node: Node): Promise<void> {
    const { repo, branch } = targetOf(node);
    const uncommitted = !!node.context?.includes(':uncommitted');
    if (node.children?.length && !node.loadError) {
      logger.debug('changes', '使用已缓存的更改树', { repo: repo.name, branch, uncommitted });
      branchesTree.setFolderExpansion(node.children, true);
      branchesTree.setExpandedMany([node], true);
      return;
    }
    const existing = loadingChanges.get(node.id);
    if (existing) { logger.debug('changes', '等待进行中的更改加载', { repo: repo.name, branch, uncommitted }); return existing; }
    const span = logger.begin('changes', uncommitted ? '加载未提交更改' : '加载提交更改', {
      repo: repo.name, branch, uncommitted, commit: node.commitOid ? node.commitOid.slice(0, 7) : undefined
    });
    const task = (async () => {
      branchesTree.showChildren(node, [{ id: `${node.id}:loading`, label: 'Loading changes…', icon: 'loading~spin' }], true);
      const result = await busy('superCat.refreshing', ['superCat.branches'], () =>
        cancellable('superCat.refreshing', async signal => {
          if (!uncommitted) { return commitChanges(repo.root, node.commitOid ?? '', signal, node.parentOid); }
          // 分支校验与差异读取并行，分支在读取期间变化时丢弃旧结果并按最新 HEAD 重读。
          const head = repo.head ?? '';
          const [live, initial] = await Promise.all([readHead(repo.root, signal), worktreeChanges(repo.root, head, signal)]);
          if (live.branch !== branch) {
            logger.warn('changes', '工作树分支已变化，放弃加载未提交更改', { repo: repo.name, branch, current: live.branch ?? '' });
            throw new Error(`${branch} is no longer checked out. Refresh the view.`);
          }
          if (live.head && live.head !== head) { return worktreeChanges(repo.root, live.head, signal); }
          return initial;
        }));
      if (!result || disposed) {
        logger.info('changes', '更改加载已停止', { repo: repo.name, branch, uncommitted });
        node.children = undefined;
        branchesTree.setExpandedMany([node], false);
        span.end({ stopped: true });
        return;
      }
      const entry = uncommitted ? timelineCache.get(timelineId(repo.root, branch)) : undefined;
      if (uncommitted && entry?.uncommitted === node) { entry.uncommittedLoaded = true; }
      const children = await buildFileNodes(node.id, repo, result.changes, result.span);
      node.loadError = false;
      branchesTree.setFolderExpansion(children, true);
      branchesTree.showChildren(node, children, true);
      span.end({ changes: result.changes.length, nodes: children.length });
    })().catch(error => {
      span.fail(error, { repo: repo.name, branch, uncommitted });
      node.loadError = true;
      branchesTree.showChildren(node, [notice(`${node.id}:error`, `${describe(error)} Click the commit to retry.`)], true);
    }).finally(() => { loadingChanges.delete(node.id); });
    loadingChanges.set(node.id, task);
    return task;
  }

  function retainedTimelineNodeIds(): Set<string> {
    const ids = new Set<string>();
    const collect = (node: Node): void => {
      ids.add(node.id);
      for (const child of node.children ?? []) { collect(child); }
    };
    for (const entry of timelineCache.values()) {
      const repo = repos.get(entry.root);
      if (!repo || !repo.local.some(ref => ref.name === entry.branch)) { continue; }
      if (entry.uncommitted) { collect(entry.uncommitted); }
      for (const commit of entry.commits) { collect(commit); }
    }
    return ids;
  }

  function publish(issues: Node[]) {
    const branchIndex = new Map<string, { repo: Repository; current: boolean }[]>();
    branchIndex.set(defaultBranch, []);
    for (const repo of repos.values()) {
      for (const ref of repo.local) {
        const entries = branchIndex.get(ref.name) ?? [];
        entries.push({ repo, current: ref.name === repo.branch });
        branchIndex.set(ref.name, entries);
      }
    }

    const repositories = [...repos.values()];
    const branchNames = new Intl.Collator('en', { sensitivity: 'base' });
    const branches = [...branchIndex.entries()].sort(([a], [b]) => {
      if (a === defaultBranch && b === defaultBranch) { return 0; }
      if (a === defaultBranch) { return 1; }
      if (b === defaultBranch) { return -1; }
      return branchNames.compare(a, b) || a.localeCompare(b);
    }).map<Node>(([branch, entries]) => {
      const hasCurrent = entries.some(entry => entry.current);
      return {
      id: `branch:${branch}`, label: branch, icon: 'git-branch',
      color: hasCurrent ? 'charts.green' : 'descriptionForeground',
      description: `${branch === defaultBranch ? 'default · ' : ''}${plural(entries.length, 'repo')}`,
      context: contextOf('catBranch', {
        current: hasCurrent,
        deletable: canDeleteBranchEverywhere(repositories, branch, defaultBranch),
        addable: canAddBranchToRepository(repositories, branch)
      }),
      scopes: entries.map(({ repo }) => ({ root: repo.root, branch })),
      children: entries.map(({ repo, current: isCurrent }) => {
        const id = `branch:${branch}:${repo.root}`;
        const elsewhere = repo.otherWorktrees[branch];
        const operating = repo.operation && repo.operation.branch === branch ? repo.operation : undefined;
        const dirty = dirtyAt(repo, branch);
        const upstream = !!repo.local.find(ref => ref.name === branch)?.upstream;
        const key = timelineKey(repo, branch);
        const cached = timelineCache.get(id);
        return {
          id, label: repo.name, tooltip: repo.root,
          description: isCurrent ? repo.dirty ? 'uncommitted changes' : undefined : operating ? `${operating.kind} in progress` : elsewhere ? 'in another worktree' : undefined,
          context: contextOf('catRepo', {
            current: isCurrent, checkout: !isCurrent && !elsewhere && !operating,
            dirty, clean: !dirty, upstream,
            pull: !repo.operation && !dirty && upstream,
            deletable: !operating && canDeleteRepositoryBranch(repo, branch, defaultBranch)
          }),
          scopes: [{ root: repo.root, branch }],
          children: cached?.key === key ? entryChildren(cached) : undefined
        };
      })
      };
    });
    branchesTree.seedDefaultExpansion(branches.map(branch => branch.id), expandBranchesOnStartup);
    branchesTree.setRoots([...branches, ...issues], retainedTimelineNodeIds());
    setContext('superCat.hasConflicts', [...repos.values()].some(repo => !!repo.conflicted));
    syncBranchToggleContext();
    const selected = selectedId ? branchesTree.find(selectedId) : undefined;
    if (!selected) { selectedId = undefined; }
    if (selected && !isDefaultBranchNode(selected)) { void pullAvailabilityService.prepare(selected).catch(report); }
    logger.debug('publish', '发布分支视图', { branches: branches.length, repositories: repos.size, issues: issues.length, selected: selectedId ?? '' });
    syncBranchesWebview();
  }

  function resolveRootsWaiters() {
    for (const waiter of rootsWaiters.splice(0)) { waiter.resolve(); }
  }

  function rejectRootsWaiters(error: unknown) {
    for (const waiter of rootsWaiters.splice(0)) { waiter.reject(error); }
  }

  function getPullPageRepos(): PullPageRepo[] {
    const seen = new Set<string>();
    const list: PullPageRepo[] = [];
    for (const root of roots) {
      const repo = repos.get(root);
      const key = repo?.commonDir ?? `root:${root}`;
      if (seen.has(key)) { continue; }
      seen.add(key);
      list.push({ id: root, name: repo?.name ?? basename(root), root, branch: repo?.branch });
    }
    return list.sort((a, b) => a.name.localeCompare(b.name) || a.root.localeCompare(b.root));
  }

  async function refreshPullRepos(): Promise<PullPageRepo[]> {
    if (disposed || !vscode.workspace.isTrusted) { return getPullPageRepos(); }
    // 只等待目录发现完成，使仓库列表先于较慢的 git status 快照显示出来。
    const rootsReady = new Promise<void>((resolve, reject) => { rootsWaiters.push({ resolve, reject }); });
    // 复用已经进行中的发现流程，避免重复安排第二次扫描。
    if (!(activePass?.rescan && !activePass.discovered)) {
      void refresh(true, true).catch(error => {
        rejectRootsWaiters(error);
        report(error);
      });
    }
    try { await rootsReady; } catch { /* 保留之前的列表，并展示已经上报的错误 */ }
    return getPullPageRepos();
  }

  function refresh(rescan = false, visible = false): Promise<void> {
    if (disposed || !vscode.workspace.isTrusted) {
      logger.debug('refresh', '跳过刷新请求', { disposed, trusted: vscode.workspace.isTrusted, rescan });
      return Promise.resolve();
    }
    logger.debug('refresh', '收到刷新请求', { rescan, visible, queued: pendingRescan, running: !!refreshTask });
    pendingRescan ||= rescan;
    if (!refreshTask) {
      refreshTask = (async () => {
        do {
          const scan = pendingRescan;
          pendingRescan = false;
          activePass = { rescan: scan, discovered: !scan };
          try { await refreshOnce(scan); }
          finally { activePass = undefined; }
        } while (pendingRescan && !disposed);
      })().catch(error => {
        rejectRootsWaiters(error);
        throw error;
      }).finally(() => { refreshTask = undefined; });
    }
    const task = refreshTask;
    return visible ? busy('superCat.refreshing', ['superCat.branches'], () => task) : task;
  }

  async function refreshOnce(rescan: boolean) {
    const controller = new AbortController();
    active.add(controller);
    generation++;
    const span = logger.begin('refresh', rescan ? '重新扫描工作区' : '刷新仓库状态', { roots: roots.length });
    try {
      if (rescan) {
        const folders = (vscode.workspace.workspaceFolders ?? [])
          .filter(folder => ['file', 'vscode-remote'].includes(folder.uri.scheme)).map(folder => folder.uri.fsPath);
        const discoverSpan = logger.begin('discover', '发现工作区仓库', { folders: folders.length }, 'debug');
        const result = await discover(folders, controller.signal);
        discoverSpan.end({ roots: result.roots.length, errors: result.errors.length });
        if (result.errors.length) { logger.warn('discover', '部分目录无法扫描', { errors: result.errors.map(issue => `${issue.path}: ${issue.error}`).join(' | ') }); }
        if (disposed) { span.end({ cancelled: true }); return; }
        roots = result.roots;
        discoveryIssues = result.errors.map(issue =>
          notice(`scan:${issue.path}`, `Cannot scan ${issue.path}`, issue.error));
        if (activePass) { activePass.discovered = true; }
        pullHost.syncRepos();
        resolveRootsWaiters();
        span.info('仓库发现完成', { roots: roots.length, issues: discoveryIssues.length });
        // 内置 Git 打开仓库只影响原生快速路径，放到后台，不阻塞仓库列表与快照读取。
        void warmNativeRepositories(roots);
      }
      const entries = await mapLimited(roots, 8, root => readRoot(root, controller.signal));
      if (disposed || pendingRescan) { span.end({ superseded: true, roots: entries.length }); return; }
      const signature = JSON.stringify([entries, discoveryIssues]);
      if (signature === fingerprint) {
        logger.debug('refresh', '仓库状态与上次一致，跳过发布', { roots: entries.length });
        span.end({ changed: false, roots: entries.length });
        return;
      }
      fingerprint = signature;
      pullAvailabilityService.clear();
      repos.clear();
      statusIssues.clear();
      gitStates.clear();
      entries.forEach(storeRoot);
      publishAll();
      span.end({ changed: true, roots: entries.length, issues: entries.filter(entry => entry.issue).length });
    } catch (error) {
      span.fail(error, { rescan });
      throw error;
    } finally {
      active.delete(controller);
    }
  }

  // 先读取轻量的指纹，使快照读取期间发生的变更能在下一次检查时被发现。
  async function readRoot(root: string, signal?: AbortSignal, knownState?: string): Promise<RootEntry> {
    signal?.throwIfAborted();
    const state = knownState ?? await readGitState(root).catch(() => '');
    try {
      const repo = await snapshot(root, signal);
      logger.debug('root', '仓库快照读取完成', { root, name: repo.name, branch: repo.branch ?? '', dirty: repo.dirty, local: repo.local.length, tracking: repo.tracking.length });
      return { root, state, repo };
    } catch (error) {
      signal?.throwIfAborted();
      logger.warn('root', '读取仓库快照失败', { root, error: describe(error) });
      return { root, state, issue: notice(`status:${root}`, `Cannot read ${root}`, describe(error)) };
    }
  }

  function storeRoot(entry: RootEntry) {
    gitStates.set(entry.root, entry.state);
    if (entry.repo) {
      repos.set(entry.root, entry.repo);
      knownRoots.add(entry.root);
      statusIssues.delete(entry.root);
    } else {
      repos.delete(entry.root);
      if (entry.issue) { statusIssues.set(entry.root, entry.issue); }
    }
  }

  async function refreshTimelines(onlyRoots?: readonly string[]): Promise<void> {
    await reloadInvalidTimelines();
    await refreshCachedUncommitted(onlyRoots);
  }

  function publishAll(onlyRoots?: readonly string[]) {
    let invalidated = 0;
    for (const [id, entry] of timelineCache) {
      const current = repos.get(entry.root);
      if (!current || !current.local.some(ref => ref.name === entry.branch) || timelineKey(current, entry.branch) !== entry.key) {
        if (entry.key) { invalidated++; }
        timelineCache.set(id, { ...entry, key: '' });
      }
    }
    logger.debug('publish', '重建视图状态', { repositories: repos.size, issues: statusIssues.size, cachedTimelines: timelineCache.size, invalidated, scoped: !!onlyRoots });
    publish([...discoveryIssues, ...statusIssues.values()]);
    pullHost.syncRepos();
    void refreshTimelines(onlyRoots).catch(error => report(error));
  }

  // 只更新指定仓库的未提交状态。传入 generation 时，发现期间有新一轮刷新就丢弃过期结果。
  async function updateDirty(onlyRoots?: readonly string[], expectedGeneration?: number): Promise<string[]> {
    const candidates = (onlyRoots ?? roots).filter((root, index, list) => list.indexOf(root) === index && repos.has(root));
    if (!candidates.length) { return []; }
    const paths = new Set<string>(candidates);
    for (const root of candidates) {
      for (const path of Object.keys(repos.get(root)?.otherWorktreeDirty ?? {})) { paths.add(path); }
    }
    const span = logger.begin('dirty', '读取工作树未提交状态', { repositories: candidates.length, paths: paths.size }, 'debug');
    const statuses = new Map(await mapLimited([...paths], 8, async path => [path, await statusDirty(path).catch(() => undefined)] as const));
    if (expectedGeneration !== undefined && expectedGeneration !== generation) {
      span.end({ discarded: true });
      return [];
    }
    const targets = new Set(candidates);
    const changedRoots: string[] = [];
    for (const [root, previous] of repos) {
      if (!targets.has(root)) { continue; }
      const dirty = statuses.get(root);
      if (dirty === undefined) { continue; }
      const otherDirty = Object.fromEntries(Object.entries(previous.otherWorktreeDirty).map(([path, old]) => [path, statuses.get(path) ?? old]));
      if (previous.dirty === dirty && Object.entries(previous.otherWorktreeDirty).every(([path, value]) => otherDirty[path] === value)) { continue; }
      repos.set(root, { ...previous, dirty, otherWorktreeDirty: otherDirty });
      changedRoots.push(root);
    }
    span.end({ changed: changedRoots.length });
    if (changedRoots.length) {
      logger.info('dirty', '工作树未提交状态变化', { repositories: changedRoots.length, names: changedRoots.map(root => repos.get(root)?.name ?? root).join(',') });
    }
    return changedRoots;
  }

  async function refreshDirty(onlyRoots?: readonly string[]): Promise<void> {
    if (!roots.length) { return; }
    const changedRoots = await updateDirty(onlyRoots);
    if (disposed) { return; }
    if (changedRoots.length) {
      // 同一批事件里已经处于脏状态的仓库也要刷新未提交文件树，不能只处理脏标记发生翻转的仓库。
      publishAll(onlyRoots ? [...new Set([...onlyRoots, ...changedRoots])] : undefined);
    } else { await refreshCachedUncommitted(onlyRoots); }
  }

  // 写入命令只刷新目标仓库及共享同一 Git 目录的工作树；普通检查按需验证其余仓库的脏状态。
  function refreshScope(onlyRoots: readonly string[]): string[] | undefined {
    const requested = new Set(roots.filter(root => onlyRoots.some(target => sameFsPath(root, target))));
    if (!requested.size) { return undefined; }
    const commonDirs = new Set([...requested].map(root => repos.get(root)?.commonDir ?? root));
    return roots.filter(root => requested.has(root) || commonDirs.has(repos.get(root)?.commonDir ?? root));
  }

  // 只重新读取分支文件发生变化的工作树；期间启动的完整刷新优先。
  async function refreshChanged(onlyRoots?: readonly string[], checkUnchangedDirty = true): Promise<void> {
    if (disposed || !vscode.workspace.isTrusted) { return; }
    while (refreshTask) { await refreshTask.catch(() => undefined); }
    const started = generation;
    const scope = onlyRoots?.length ? refreshScope(onlyRoots) : undefined;
    if (onlyRoots?.length && !scope) {
      logger.debug('refresh', '目标仓库不在当前快照中，改为检查全部仓库', { roots: onlyRoots.length });
    }
    const targetRoots = scope ?? roots;
    const span = logger.begin('refresh', '增量检查仓库变化', { roots: targetRoots.length, scoped: !!scope, checkDirty: checkUnchangedDirty }, 'debug');
    try {
      const states = await mapLimited(targetRoots, 8, async root => ({ root, state: await readGitState(root).catch(() => '') }));
      if (disposed || started !== generation) { span.end({ discarded: true }); return; }
      const stateByRoot = new Map(states.map(({ root, state }) => [root, state] as const));
      const changed = states.filter(({ root, state }) => !state || state !== gitStates.get(root)).map(({ root }) => root);
      const changedSet = new Set(changed);
      const entries = changed.length ? await mapLimited(changed, 8, root => readRoot(root, undefined, stateByRoot.get(root))) : [];
      if (disposed || started !== generation) { span.end({ discarded: true }); return; }
      if (entries.length) {
        entries.forEach(storeRoot);
        fingerprint = '';
        pullAvailabilityService.clear();
        logger.info('refresh', '仓库元数据变化，已更新快照', { repositories: entries.length, names: entries.map(entry => repos.get(entry.root)?.name ?? entry.root).join(',') });
      }
      // 快照已包含自身 status 结果；只有需要检查未提交状态的调用才访问其余未变化仓库。
      const unchanged = targetRoots.filter(root => !changedSet.has(root));
      const dirtyChangedRoots = checkUnchangedDirty && unchanged.length ? await updateDirty(unchanged, started) : [];
      if (disposed || started !== generation) { span.end({ discarded: true }); return; }
      if (entries.length || dirtyChangedRoots.length) {
        const changedRoots = [...new Set([...changed, ...dirtyChangedRoots])];
        publishAll(changedRoots);
        span.end({ snapshots: entries.length, dirtyChanged: dirtyChangedRoots.length });
      } else {
        span.end({ changed: false });
      }
    } catch (error) {
      span.fail(error);
      throw error;
    }
  }

  function selectedScopes(node: Node, selection?: readonly Node[]): Scope[] {
    const candidates = selection ?? [node];
    const picked = candidates.some(candidate => candidate.id === node.id) ? candidates : [node];
    const seen = new Set<string>();
    return picked.flatMap(candidate => candidate.scopes ?? []).filter(scope => {
      const key = `${scope.root}\0${scope.branch ?? ''}`;
      if (seen.has(key)) { return false; }
      seen.add(key);
      return true;
    });
  }

  function resolveSources(scopes: readonly Scope[]): Source[] {
    return scopes.map(scope => {
      const repo = repos.get(scope.root);
      if (!repo) { throw new Error('This worktree is no longer available. Rescan the workspace.'); }
      return { repo, branch: scope.branch, oid: scope.branch === undefined
        ? repo.head : repo.local.find(ref => ref.name === scope.branch)?.oid };
    });
  }

  function schedule(rescan = false, checkDirty = false) {
    clearTimeout(nextRefresh);
    if (rescan) {
      logger.debug('schedule', '立即重新扫描工作区', { reason: 'git-metadata-or-workspace' });
      void refresh(true).catch(error => report(error));
    } else {
      // 定时检查只读取轻量指纹与变化仓库快照；工作树脏状态主要由文件监听器驱动，并按低频兜底核对。
      logger.debug('schedule', '安排增量检查', { delayMs: 400, checkDirty });
      nextRefresh = setTimeout(() => { void refreshChanged(undefined, checkDirty).catch(error => report(error)); }, 400);
    }
  }

  async function reloadInvalidTimelines(): Promise<void> {
    const tasks: Promise<void>[] = [];
    for (const entry of timelineCache.values()) {
      if (entry.key) { continue; }
      const repo = repos.get(entry.root);
      if (!repo || !repo.local.some(ref => ref.name === entry.branch)) { continue; }
      const node = branchesTree.find(timelineId(entry.root, entry.branch));
      if (node) { tasks.push(loadRepoCommits(node, branchesTree.isExpandedId(node.id))); }
    }
    if (tasks.length) { logger.debug('timeline', '重新加载失效的时间线', { count: tasks.length }); }
    await Promise.all(tasks);
  }

  // 把变更文件映射到所属仓库，只检查受影响的工作树。
  function repositoriesContaining(filePath: string): string[] | undefined {
    if (!repos.size) { return undefined; }
    const matched: string[] = [];
    for (const root of roots) {
      const repo = repos.get(root);
      if (!repo) { continue; }
      const worktrees = [root, ...Object.keys(repo.otherWorktreeDirty)];
      if (worktrees.some(path => isPathInside(path, filePath))) { matched.push(root); }
    }
    return matched.length ? matched : undefined;
  }

  function scheduleDirty(uri?: vscode.Uri) {
    const matched = uri ? repositoriesContaining(uri.fsPath) : undefined;
    if (matched) { for (const root of matched) { pendingDirtyRoots.add(root); } }
    else if (!uri || !repos.size) { pendingDirtyAll = true; }
    else {
      // 工作区中不属于任何已知仓库的文件变化不影响 Git 脏状态。
      logger.debug('schedule', '忽略仓库外的文件变化', { path: uri.fsPath });
      return;
    }
    logger.debug('schedule', '安排未提交状态检查', { path: uri?.fsPath ?? '', matched: matched?.length ?? 'all', delayMs: 400 });
    clearTimeout(nextDirty);
    nextDirty = setTimeout(() => {
      const checkAll = pendingDirtyAll;
      const targets = [...pendingDirtyRoots];
      pendingDirtyAll = false;
      pendingDirtyRoots.clear();
      void refreshDirty(checkAll ? undefined : targets).catch(error => report(error));
    }, 400);
  }

  function isTimelineHeadCommit(node: Node): boolean {
    if (!node.latest) { return false; }
    const scope = node.scopes?.[0];
    if (!scope?.branch) { return true; }
    const entry = timelineCache.get(timelineId(scope.root, scope.branch));
    return !entry?.uncommitted;
  }

  // 提交节点的上下文在时间线加载时写入缓存，当前检出分支可能已经变化，因此每次打开菜单时按实时仓库状态判定。
  function commitMenuCapabilities(node: Node): { showCherryPick: boolean; canCherryPick: boolean; canReset: boolean } {
    const scope = node.scopes?.[0];
    const live = scope && repos.get(scope.root);
    const branch = scope?.branch;
    const worktree = live && branch ? worktreeOf(live, branch) : undefined;
    const oid = node.commitOid;
    const validOid = !!oid && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid);
    const available = !!live && !live.operation;
    const otherBranch = !!live?.branch && !!branch && branch !== live.branch;
    return {
      // Cherry Pick 只出现在非当前分支的时间线上，目标是该仓库当前检出的分支。
      showCherryPick: otherBranch,
      canCherryPick: available && otherBranch && validOid,
      // Reset Soft 与 Reset Hard 共用判定：仅禁止整条时间线的第一行；顶部有未提交行时 HEAD 提交也可重置。
      canReset: available && !!worktree && !isTimelineHeadCommit(node)
    };
  }

  // 右键菜单的启用条件在打开菜单时按实时仓库状态计算。
  function capabilitiesFor(node: Node) {
    const scopes = node.scopes ?? [];
    const scope = node.scopes?.[0];
    const live = scope && repos.get(scope.root);
    const repo = node.context?.startsWith('catRepo:') && live && scope?.branch ? { repo: live, branch: scope.branch } : undefined;
    const all = uniqueRepositories([...repos.values()]);
    const branchName = node.context?.startsWith('catBranch:') ? node.label : undefined;
    const repoTarget = repo && live ? { repo: live, branch: repo.branch } : undefined;
    const isDefaultBranch = isDefaultBranchNode(node);
    const isBranchNode = !!node.context?.startsWith('catBranch');
    return {
      isDefaultBranch,
      canShowPullRequests: !isDefaultBranch && (isBranchNode || !!repo) && pullAvailabilityService.prEnabled(scopes),
      canOpenRemoteWorkflow: !!repo && !!githubRemoteOf(repo.repo),
      canFetchAll: isBranchNode && scopes.some(item => repos.has(item.root)),
      canMerge: !!repoTarget && !live?.operation && live?.branch === repoTarget.branch,
      canAddBranchRepos: !!branchName && canAddBranchToRepository(all, branchName),
      canDeleteRepositoryBranch: !!repoTarget && canDeleteRepositoryBranch(repoTarget.repo, repoTarget.branch, defaultBranch),
      canDeleteBranchEverywhere: !!branchName && canDeleteBranchEverywhere(all, branchName, defaultBranch)
    };
  }

  function mergePullScopes(existing: readonly Scope[], incoming: readonly Scope[]): Scope[] {
    const result = existing.map(scope => ({ ...scope }));
    const hasRepoWide = (root: string) => result.some(scope => scope.root === root && scope.branch === undefined);
    for (const scope of incoming) {
      if (scope.branch === undefined) {
        if (hasRepoWide(scope.root)) { continue; }
        for (let index = result.length - 1; index >= 0; index--) {
          if (result[index].root === scope.root) { result.splice(index, 1); }
        }
        result.push({ ...scope });
      } else {
        if (hasRepoWide(scope.root)) { continue; }
        if (result.some(item => item.root === scope.root && item.branch === scope.branch)) { continue; }
        result.push({ ...scope });
      }
    }
    return result;
  }

  // 分支可用性检查和 PR 列表共用同一套目标解析、来源过滤逻辑；多次入口累加查询范围而不是替换。
  async function showPullRequests(node: Node, selection?: Node[]) {
    const incoming = selectedScopes(node, selection);
    resolveSources(incoming);
    pullScopes = mergePullScopes(pullScopes, incoming);
    logger.info('pr', '加入开放 PR 查询范围', { added: incoming.length, total: pullScopes.length });
    setContext('superCat.hasPullRequests', true);
    syncPullsToggleContext();
    syncPullsWebview();
    try {
      await vscode.commands.executeCommand('superCat.pullRequests.focus');
    } catch (error) {
      logger.debug('pr', '无法聚焦 Pull Requests 视图，继续加载数据', { error: describe(error) });
    }
    if (!pullScopes.length) { return; }
    await runPulls(false);
  }

  function buildPullGroups() {
    let total = 0;
    let cacheHits = 0;
    const pullRequests = new Map<string, PullRequest>();
    const perRepo = new Map<string, { prs: { pr: PullRequest; branch: string }[]; issues: Set<string> }>();
    for (const [key, result] of branchResults) {
      const separator = key.indexOf('\0');
      const root = key.slice(0, separator);
      const branch = key.slice(separator + 1);
      const entry = perRepo.get(root) ?? { prs: [], issues: new Set<string>() };
      for (const pr of result.prs) { entry.prs.push({ pr, branch }); }
      if (result.issue) { entry.issues.add(result.issue); }
      perRepo.set(root, entry);
    }
    const repoOrder: Repository[] = [];
    const seen = new Set<string>();
    for (const scope of pullScopes) {
      const repo = repos.get(scope.root);
      if (repo && !seen.has(repo.root)) { seen.add(repo.root); repoOrder.push(repo); }
    }
    for (const root of perRepo.keys()) {
      const repo = repos.get(root);
      if (repo && !seen.has(repo.root)) { seen.add(repo.root); repoOrder.push(repo); }
    }
    const groups = repoOrder.flatMap(repo => {
      const entry = perRepo.get(repo.root);
      if (!entry) { return []; }
      const pulls = mergePulls(entry.prs.map(item => ({ pr: item.pr, repo: repo.root }))).map(found => {
        const node = pullNode(found, repo.root);
        const cached = workflowService.cache.get(node.id);
        if (cached && isWorkflowCacheFresh(cached) && cacheMatchesPull(cached, found.pr)) {
          cacheHits++;
          cached.pr = found.pr;
          if (cached.runs.length) {
            restoreCachedWorkflows(pullsTree, node, cached, runCount);
          } else {
            node.runsLoaded = true;
            node.children = [notice(`${node.id}:none`, 'No workflow runs')];
          }
        }
        pullRequests.set(node.id, found.pr);
        return node;
      });
      const issueNodes = [...entry.issues].map(message => notice(`pr-issue:${repo.root}:${message}`, message));
      total += pulls.length;
      const children = [...pulls, ...issueNodes];
      return children.length ? [{ ...repositoryNode(repo, `pulls:${repo.root}`, children, plural(pulls.length, 'pull request')), expanded: true }] : [];
    });
    return { groups, total, pullRequests, cacheHits };
  }

  function applyPullSnapshot(interim = false) {
    const snapshot = buildPullGroups();
    pullRequestsByNode.clear();
    for (const [id, pr] of snapshot.pullRequests) { pullRequestsByNode.set(id, pr); }
    for (const [id, cached] of [...workflowService.cache]) {
      const currentPr = snapshot.pullRequests.get(id);
      if (!currentPr || !isWorkflowCacheFresh(cached) || !cacheMatchesPull(cached, currentPr)) {
        workflowService.cache.delete(id);
      }
    }
    if (!interim || snapshot.groups.length) { pullsMessage = snapshot.groups.length ? '' : 'No pull requests found.'; }
    pullsTree.releaseForcedExpansion();
    pullsTree.seedDefaultExpansion(snapshot.groups.map(group => group.id), true);
    pullsTree.setRoots(snapshot.groups);
    syncPullsToggleContext();
    syncPullsWebview();
    return snapshot;
  }

  async function runPulls(fresh = false) {
    const queryId = ++pullQueryGeneration;
    activePullQuery?.abort();
    const queryController = new AbortController();
    activePullQuery = queryController;
    const isCurrent = () => !disposed && pullQueryGeneration === queryId;
    try {
      pullScopes = pullScopes.filter(scope => repos.has(scope.root));
      // 没有 GitHub 远程仓库的本地仓库不会产生 PR，整组隐藏而不是显示“未配置远程”的错误提示。
      const pullSources = resolveSources(pullScopes).filter(({ repo }) => repo.remotes.some(remote => !!parseGithubRemote(remote.url)));
      const branches = pullSources.flatMap(({ repo, branch }) =>
        (branch === undefined ? repo.local : repo.local.filter(ref => ref.name === branch)).map(ref => {
          try { return { repo, branch: ref.name, source: resolveBranchSource(repo, ref), issue: undefined }; }
          catch (error) { return { repo, branch: ref.name, source: undefined, issue: describe(error) }; }
        }));
      const activeKeys = new Set(branches.map(item => branchResultKey(item.repo.root, item.branch)));
      for (const key of [...branchResults.keys()]) {
        if (!activeKeys.has(key)) { branchResults.delete(key); }
      }
      const needsAuth = branches.some(item => item.source);
      const session = needsAuth ? await getGithubSession(logger) : undefined;
      if (!isCurrent()) { return; }
      logger.info('pr', '开始查询 PR', { branches: branches.length, authenticated: !!session, fresh });
      if (session) {
        // 可用性检查刚刚取回的 PR 只复用一次；显式刷新丢弃预取并直接查询最新结果，同时刷新工作流名称。
        if (fresh) { githubCache.prefetchedPulls?.clear(); githubCache.workflowNames?.clear(); }
        const results = await busy('superCat.loadingPulls', ['superCat.pullRequests'], () =>
          cancellable('superCat.loadingPulls', async signal => {
            const querySignal = AbortSignal.any([signal, queryController.signal]);
            try {
              const client = new GithubClient(session.accessToken, querySignal, logger, githubCache, fresh ? 'default' : 'consume');
              await mapLimited(branches, 4, async ({ repo, branch, source, issue }) => {
                const key = branchResultKey(repo.root, branch);
                const previous = branchResults.get(key);
                if (issue) {
                  branchResults.set(key, { prs: [], issue });
                  logger.warn('pr', 'PR 查询问题', { repo: repo.name, branch, message: issue });
                } else if (source) {
                  querySignal.throwIfAborted();
                  try {
                    const result = await queryOpenPulls(client, source, querySignal, false);
                    const message = result.issues.join(' | ');
                    branchResults.set(key, message
                      ? { prs: result.pulls.length ? result.pulls : previous?.prs ?? [], issue: message }
                      : { prs: result.pulls });
                    if (message) { logger.warn('pr', 'PR 查询问题', { repo: repo.name, branch, message }); }
                  } catch (error) {
                    querySignal.throwIfAborted();
                    const message = describe(error);
                    branchResults.set(key, { prs: previous?.prs ?? [], issue: message });
                    logger.warn('pr', 'PR 查询问题', { repo: repo.name, branch, message });
                  }
                }
                if (isCurrent() && !querySignal.aborted && !disposed) { applyPullSnapshot(true); }
              });
              if (!isCurrent()) { return undefined; }
              const availability = branches.flatMap(({ repo, branch, source, issue }) => source && !issue
                ? [[availabilityKey({ root: repo.root, branch }), (branchResults.get(branchResultKey(repo.root, branch))?.prs.length ?? 0) > 0] as const] : []);
              return { availability };
            } catch (error) {
              if (queryController.signal.aborted && !signal.aborted) { return undefined; }
              throw error;
            }
          }));
        if (!isCurrent()) { return; }
        if (!results) { logger.info('pr', 'PR 查询已停止'); return; }
        for (const [key, available] of results.availability) { pullAvailabilityService.set(key, available); }
      } else if (branchResults.size === 0) {
        for (const item of branches) { branchResults.set(branchResultKey(item.repo.root, item.branch), { prs: [] }); }
      }
      const snapshot = applyPullSnapshot();
      logger.info('pr', 'PR 查询完成', { branches: branches.length, repositories: snapshot.groups.length, total: snapshot.total, workflowCacheHits: snapshot.cacheHits });
    } finally {
      if (activePullQuery === queryController) { activePullQuery = undefined; }
    }
  }

  function clearPullRequests(): void {
    pullQueryGeneration++;
    activePullQuery?.abort();
    activePullQuery = undefined;
    pullScopes = [];
    branchResults.clear();
    pullRequestsByNode.clear();
    workflowService.cache.clear();
    workflowService.abortPolling();
    pullsTree.setRoots([]);
    pullsMessage = PULLS_PROMPT;
    setContext('superCat.hasPullRequests', false);
    syncPullsToggleContext();
    syncPullsWebview();
  }

  async function refreshPullRequests(): Promise<void> {
    if (!pullScopes.length) { return; }
    await refreshChanged(undefined, false);
    if (!pullScopes.length) { return; }
    await runPulls(true);
  }

  function syncPullsToggleContext() {
    setContext('superCat.pullsExpanded', pullsTree.hasExpandedRoots());
  }

  function syncPullsWebview(): void {
    if (disposed || pullsSyncPending) { return; }
    pullsSyncPending = true;
    queueMicrotask(() => {
      pullsSyncPending = false;
      if (disposed) { return; }
      pullsProvider.setState(createPullRequestsState(pullsTree, pullsMessage, workflowService.loadingIds));
    });
  }

  function syncWorkflowTree(node: Node) { updatePullNodeContext(pullsTree, node); }

  async function togglePullGroups(node: Node, expand: boolean) {
    let current = pullsTree.find(node.id) ?? node;
    if (!isPullNode(current)) { return; }
    if (!workflowGroupsOf(current).length) {
      const pr = pullRequestsByNode.get(current.id);
      if (pr && !workflowService.cache.has(current.id)) {
        await workflowService.loadWorkflows(current, pr);
        current = pullsTree.find(node.id) ?? current;
      }
    }
    let groups = workflowGroupsOf(current);
    if (!groups.length) { return; }
    if (expand) {
      for (const group of groups) {
        if (!group.runsLoaded) { await workflowService.loadWorkflowRuns(group); }
      }
      groups = workflowGroupsOf(pullsTree.find(node.id) ?? current);
      pullsTree.setExpandedMany([current, ...groups], true);
    } else {
      pullsTree.setExpandedMany(groups, false);
    }
    syncWorkflowTree(current);
    pullsTree.touch(current);
    syncPullsToggleContext();
    syncPullsWebview();
  }

  // 首次点击 PR 时加载工作流列表，已加载后切换展开状态。
  async function activatePullNode(node: Node): Promise<void> {
    const current = pullsTree.find(node.id) ?? node;
    if (!isPullNode(current)) { return; }
    const groups = workflowGroupsOf(current);
    if (!groups.length && !current.runsLoaded) {
      const pr = pullRequestsByNode.get(current.id);
      if (pr) { await workflowService.loadWorkflows(current, pr); }
      return;
    }
    pullsTree.setExpandedMany([current], !pullsTree.isExpandedId(current.id));
    syncPullsWebview();
  }

  async function handlePullsMessage(message: PullRequestsClientMessage): Promise<void> {
    switch (message.type) {
      case 'activateRepo': {
        const node = pullsTree.find(message.id);
        if (!node?.context?.startsWith('catPullRepo')) { return; }
        pullsTree.setExpandedMany([node], !pullsTree.isExpandedId(node.id));
        break;
      }
      case 'activatePull': {
        const node = pullsTree.find(message.id);
        if (node && isPullNode(node)) { await activatePullNode(node); }
        break;
      }
      case 'toggleWorkflow': {
        const node = pullsTree.find(message.id);
        if (node?.context?.startsWith('catWorkflow')) { await workflowService.toggleWorkflowRuns(node); }
        break;
      }
      case 'togglePullGroups': {
        const node = pullsTree.find(message.id);
        if (node && isPullNode(node)) { await togglePullGroups(node, message.expand); }
        break;
      }
      case 'refreshPull': {
        const node = pullsTree.find(message.id);
        if (!node || !isPullNode(node)) { return; }
        const pr = pullRequestsByNode.get(node.id);
        if (pr) { await workflowService.refreshPull(node, pr); }
        break;
      }
      case 'refreshWorkflow': {
        const node = pullsTree.find(message.id);
        if (node?.context?.startsWith('catWorkflow')) { await workflowService.refreshWorkflow(node); }
        break;
      }
      case 'openLink': {
        const node = pullsTree.find(message.id);
        if (node?.url?.startsWith('https://github.com/')) {
          await vscode.commands.executeCommand('superCat.openLink', node);
        }
        break;
      }
      case 'menuAction': {
        if (message.command !== 'openLink') { return; }
        const node = pullsTree.find(message.id);
        if (node && isPullNode(node) && node.url?.startsWith('https://github.com/')) {
          await vscode.commands.executeCommand('superCat.openLink', node);
        }
        break;
      }
      default:
        break;
    }
  }

  async function toggleRepoNode(node: Node): Promise<void> {
    const current = branchesTree.find(node.id) ?? node;
    if (!current.context?.startsWith('catRepo')) { return; }
    const cached = timelineCache.get(current.id);
    if (cached?.key && current.children?.length && branchesTree.isExpandedId(current.id)) {
      branchesTree.setExpanded(current, false);
      syncBranchToggleContext();
      return;
    }
    await loadRepoCommits(current, true);
  }

  async function toggleCommitVisibility(node: Node): Promise<void> {
    const current = branchesTree.find(node.id) ?? node;
    if (!current.context?.startsWith('catCommit')) { return; }
    if (loadingChanges.has(current.id)) { return; }
    if (!current.children?.length || current.loadError) {
      await loadChanges(current);
      return;
    }
    branchesTree.setExpandedMany([current], !branchesTree.isExpandedId(current.id));
  }

  async function toggleCommitTree(node: Node): Promise<void> {
    const current = branchesTree.find(node.id) ?? node;
    if (!current.context?.startsWith('catCommit')) { return; }
    if (loadingChanges.has(current.id) || !branchesTree.isExpandedId(current.id)) { return; }
    if (!current.children?.length || current.loadError) {
      await loadChanges(current);
      return;
    }
    branchesTree.setFolderExpansion(current.children, !branchesTree.allFoldersExpanded(current.children));
    branchesTree.touch(current);
  }

  function toggleFolderById(folderId: string, _ownerId: string): void {
    const node = branchesTree.find(folderId);
    if (!node?.children?.length) { return; }
    branchesTree.setExpandedMany([node], !branchesTree.isExpandedId(folderId));
  }

  function selectNode(id?: string): void {
    selectedId = id;
    const node = id ? branchesTree.find(id) : undefined;
    if (node && !isDefaultBranchNode(node)) { void pullAvailabilityService.prepare(node).catch(report); }
    syncBranchesWebview();
  }

  function menuItemsFor(node: Node): BranchMenuItem[] {
    const capabilities = capabilitiesFor(node);
    const commit = node.context?.includes(':committed') ? commitMenuCapabilities(node) : undefined;
    return buildBranchMenu(node, {
      isDefaultBranch: capabilities.isDefaultBranch,
      canShowPullRequests: capabilities.canShowPullRequests,
      canOpenRemoteWorkflow: capabilities.canOpenRemoteWorkflow,
      canFetchAll: capabilities.canFetchAll,
      canMerge: capabilities.canMerge,
      canAddBranchRepos: capabilities.canAddBranchRepos,
      canDeleteRepositoryBranch: capabilities.canDeleteRepositoryBranch,
      canDeleteBranchEverywhere: capabilities.canDeleteBranchEverywhere,
      commit,
      commitMessage: node.commitMessage
    });
  }

  async function handleBranchesMessage(message: BranchesClientMessage): Promise<void> {
    const startedAt = Date.now();
    const target = 'id' in message ? message.id : message.type === 'toggleFolder' ? message.ownerId : '';
    const detail = message.type === 'repoAction' || message.type === 'menuAction' ? message.command : '';
    logger.debug('webview', '收到分支视图消息', { type: message.type, target, detail });
    try {
      await handleBranchesMessageInner(message);
    } finally {
      logger.debug('webview', '分支视图消息处理完成', { type: message.type, target, elapsedMs: Date.now() - startedAt });
    }
  }

  async function handleBranchesMessageInner(message: BranchesClientMessage): Promise<void> {
    switch (message.type) {
      case 'select':
        selectNode(message.id);
        break;
      case 'toggleBranch': {
        const node = branchesTree.find(message.id);
        if (!node?.context?.startsWith('catBranch')) { return; }
        branchesTree.setExpanded(node, !branchesTree.isExpandedId(node.id));
        syncBranchToggleContext();
        break;
      }
      case 'activateRepo': {
        const node = branchesTree.find(message.id);
        if (!node?.context?.startsWith('catRepo')) { return; }
        selectNode(message.id);
        await toggleRepoNode(node);
        break;
      }
      case 'toggleCommit': {
        const node = branchesTree.find(message.id);
        if (!node?.context?.startsWith('catCommit')) { return; }
        selectNode(message.id);
        await toggleCommitVisibility(node);
        break;
      }
      case 'toggleCommitTree': {
        const node = branchesTree.find(message.id);
        if (!node?.context?.startsWith('catCommit')) { return; }
        selectNode(message.id);
        await toggleCommitTree(node);
        break;
      }
      case 'toggleFolder':
        toggleFolderById(message.folderId, message.ownerId);
        break;
      case 'openDiff': {
        const node = branchesTree.find(message.id);
        if (node?.diff) {
          selectNode(message.id);
          await vscode.commands.executeCommand('superCat.openDiff', node.diff, message.layout ?? 'sideBySide');
        }
        break;
      }
      case 'openFile': {
        const node = branchesTree.find(message.id);
        if (node?.diff) { await vscode.commands.executeCommand('superCat.openFile', node); }
        break;
      }
      case 'revertFile': {
        const node = branchesTree.find(message.id);
        if (node?.diff) { await vscode.commands.executeCommand('superCat.git.revertFile', node); }
        break;
      }
      case 'repoAction': {
        const allowed = new Set(['git.checkout', 'git.commit', 'git.rebase', 'git.pushMenu', 'git.pull']);
        if (!allowed.has(message.command)) { return; }
        const node = branchesTree.find(message.id);
        if (!node?.context?.startsWith('catRepo')) { return; }
        await vscode.commands.executeCommand(`superCat.${message.command}`, node);
        break;
      }
      case 'contextMenu': {
        const node = branchesTree.find(message.id);
        if (!node || node.diff) { return; }
        selectNode(message.id);
        const items = menuItemsFor(node);
        if (items.length) { branchesProvider.sendContextMenu(node.id, message.x, message.y, items); }
        break;
      }
      case 'menuAction': {
        const allowed = new Set(['showPullRequests', 'showRepoPullRequest', 'viewRemoteWorkflow', 'fetchAllFromRemote', 'addBranchRepos', 'deleteBranchEverywhere',
          'copyBranchName', 'copyCommitMessage', 'git.merge', 'git.deleteBranch', 'commitAll', 'revertAll', 'git.cherryPick', 'resetSoft', 'resetHard']);
        if (!allowed.has(message.command)) { return; }
        const node = branchesTree.find(message.id);
        if (!node) { return; }
        await vscode.commands.executeCommand(`superCat.${message.command}`, node);
        break;
      }
      default:
        break;
    }
  }

  const gitWatcher = vscode.workspace.createFileSystemWatcher('**/.git', false, true, false);
  let pollTicks = 0;
  const poll = setInterval(() => {
    if (branchesProvider.visible) {
      pollTicks++;
      // 每 6 次（约 60 秒）额外核对未提交状态，防止极端情况下遗漏文件监听事件。
      const checkDirty = pollTicks % 6 === 0;
      logger.debug('poll', '分支视图可见，触发定时增量检查', { checkDirty });
      schedule(false, checkDirty);
    }
  }, 10_000);
  const runPoll = setInterval(() => {
    void workflowService.refreshActiveWorkflowRuns().catch(error => {
      if (!disposed && !logger.wasErrorLogged(error)) { logger.error('workflow-poll', '工作流轮询异常', { error: describe(error) }); }
    });
  }, 10_000);
  const worktreeWatcher = vscode.workspace.createFileSystemWatcher('**/*');
  const worktreeChanged = (uri: vscode.Uri) => {
    if (uri.path.includes('/.git/')) { return; }
    scheduleDirty(uri);
    if (!conflictHost.isOpen) { return; }
    const matched = repositoriesContaining(uri.fsPath);
    if (!matched) { return; }
    for (const root of matched) { conflictHost.notifyFileChanged(root, relative(root, uri.fsPath)); }
  };
  context.subscriptions.push(
    branchesTree, pullsTree, branchesProvider, pullsProvider, logging.output, gitWatcher, worktreeWatcher,
    vscode.window.registerWebviewViewProvider('superCat.branches', branchesProvider, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.window.registerWebviewViewProvider('superCat.pullRequests', pullsProvider, { webviewOptions: { retainContextWhenHidden: true } }),
    branchesTree.onDidChangeTreeData(() => syncBranchesWebview()),
    pullsTree.onDidChangeTreeData(() => { syncPullsToggleContext(); syncPullsWebview(); }),
    gitWatcher.onDidCreate(() => schedule(true)), gitWatcher.onDidDelete(() => schedule(true)),
    worktreeWatcher.onDidChange(worktreeChanged), worktreeWatcher.onDidCreate(worktreeChanged), worktreeWatcher.onDidDelete(worktreeChanged),
    vscode.workspace.onDidChangeWorkspaceFolders(() => schedule(true)),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('superCat.logLevel')) {
        logging.applyConfiguration();
      }
      if (event.affectsConfiguration('superCat.defaultBranch')) {
        const previous = defaultBranch;
        defaultBranch = vscode.workspace.getConfiguration('superCat').get<string>('defaultBranch', 'main').trim() || 'main';
        logger.info('config', '默认分支配置已更新', { previous, current: defaultBranch });
        publishAll();
      }
      if (event.affectsConfiguration('superCat.commitCount')) {
        const previous = commitCount;
        commitCount = boundedCount(readConfig().get<number>('commitCount', 5), 5, 100);
        logger.info('config', '提交数量配置已更新', { previous, current: commitCount });
        publishAll();
      }
      if (event.affectsConfiguration('superCat.runCount')) {
        const previous = runCount;
        runCount = boundedCount(readConfig().get<number>('runCount', 3), 3, 50);
        logger.info('config', '工作流运行数量配置已更新', { previous, current: runCount });
        for (const [id, entry] of workflowService.cache) {
          const node = pullsTree.find(id);
          if (node) { updateWorkflowRunsPreservingState(pullsTree, node, entry.runs, runCount); }
        }
        syncPullsToggleContext();
        syncPullsWebview();
      }
      if (event.affectsConfiguration('superCat.expandBranchesOnStartup')) {
        expandBranchesOnStartup = readConfig().get<boolean>('expandBranchesOnStartup', true);
      }
      if (event.affectsConfiguration('workbench.iconTheme')) {
        const iconStartedAt = Date.now();
        fileIcons.load();
        syncBranchesWebview();
        logger.info('icons', '图标主题配置变化，已重新加载', { fonts: fileIcons.getFonts().length, elapsedMs: Date.now() - iconStartedAt });
      }
      if (event.affectsConfiguration('files.associations')) {
        fileIcons.resetLanguageCache();
        logger.debug('icons', '文件关联配置变化，已清空语言缓存');
      }
    }),
    vscode.window.onDidChangeActiveColorTheme(() => {
      const iconStartedAt = Date.now();
      fileIcons.refreshColorTheme();
      syncBranchesWebview();
      logger.info('icons', '颜色主题变化，已刷新图标变体缓存', { fonts: fileIcons.getFonts().length, elapsedMs: Date.now() - iconStartedAt });
    }),
    vscode.extensions.onDidChange(() => {
      fileIcons.resetLanguageCache();
      logger.debug('icons', '扩展列表变化，已清空语言缓存');
    }),
    registerDiffDocuments(root => knownRoots.has(root)),
    command('pullRemoteBranch', async () => { pullHost.open(); }),
    command('showConflicts', async (root?: string) => { conflictHost.open(root); }),
    command('refresh', async () => {
      pullAvailabilityService.clear();
      await refresh(true, true);
      pullHost.syncRepos();
      conflictHost.sync();
    }),
    command('refreshPullRequests', refreshPullRequests),
    command('clearPullRequests', async () => { clearPullRequests(); }),
    command('viewRemoteWorkflow', async (node: Node) => {
      const scope = node.scopes?.[0];
      const repo = scope && repos.get(scope.root);
      if (!repo) { throw new Error('This repository is no longer available. Refresh the view.'); }
      const github = githubRemoteOf(repo);
      if (!github) { throw new Error(`${repo.name} has no github.com remote.`); }
      const url = `https://github.com/${github.owner}/${github.repo}/actions`;
      if (!await vscode.env.openExternal(vscode.Uri.parse(url))) { throw new Error('VS Code could not open the GitHub Actions page.'); }
    }),
    command('expandBranches', async () => {
      branchesTree.expandRoots();
      syncBranchToggleContext();
    }),
    command('collapseBranches', async () => {
      branchesTree.collapseAll();
      syncBranchToggleContext();
    }),
    command('loadCommits', async (node: Node) => { await toggleRepoNode(node); }),
    command('expandCommit', async (node: Node) => {
      let current = branchesTree.find(node.id) ?? node;
      if (!current.children?.length || current.loadError) { await loadChanges(current); }
      current = branchesTree.find(node.id) ?? current;
      branchesTree.setFolderExpansion(current.children ?? [], true);
      branchesTree.setExpandedMany([current], true);
    }),
    command('collapseCommit', async (node: Node) => {
      let current = branchesTree.find(node.id) ?? node;
      if (!current.children?.length || current.loadError) { await loadChanges(current); }
      current = branchesTree.find(node.id) ?? current;
      branchesTree.setFolderExpansion(current.children ?? [], false);
      branchesTree.setExpandedMany([current], true);
    }),
    command('loadCommitChanges', async (node: Node) => { await toggleCommitVisibility(node); }),
    command('toggleCommitFolder', async (folderId: string, ownerId: string) => { toggleFolderById(folderId, ownerId); }),
    command('expandPullRequests', async () => { pullsTree.expandTopLevelOnly(true); syncPullsToggleContext(); syncPullsWebview(); }),
    command('collapsePullRequests', async () => { pullsTree.collapseAll(); syncPullsToggleContext(); syncPullsWebview(); }),
    command('expandPullGroups', async (node: Node) => { await togglePullGroups(node, true); }),
    command('collapsePullGroups', async (node: Node) => { await togglePullGroups(node, false); }),
    ...registerGitActions({
      logger,
      findRepository: root => {
        const repo = repos.get(root);
        if (!repo) { throw new Error('This worktree is no longer available. Rescan the workspace.'); }
        return repo;
      },
      repositories: () => [...repos.values()],
      defaultBranch: () => defaultBranch,
      // 写操作后的目标刷新同时核对工作树：仅修改文件而不改索引的操作也必须立即显示为未提交修改。
      refresh: root => busy('superCat.refreshing', ['superCat.branches'], () => root ? refreshChanged([root], true) : refreshChanged()).catch(report),
      track: run => busy('superCat.refreshing', ['superCat.branches'], () => cancellable('superCat.refreshing', run)),
      notifySuccess: (root, branch) => markRepoResult(root, 'success', branch),
      notifyFailure: (root, branch) => markRepoResult(root, 'failure', branch),
      showConflicts: root => conflictHost.open(root),
      command: <Args extends unknown[]>(name: string, run: (...args: Args) => Promise<unknown>) => command(name, run)
    }),
    command('stopRefresh', async () => stop('superCat.refreshing')),
    command('stopPullRequests', async () => stop('superCat.loadingPulls')),
    command('showPullRequests', showPullRequests), command('showRepoPullRequest', showPullRequests),
    command('copyBranchName', async (node: Node) => {
      if (!node?.context?.startsWith('catBranch') || !node.label) { throw new Error('Choose a branch to copy its name.'); }
      await vscode.env.clipboard.writeText(node.label);
      notify('Branch name copied to clipboard.');
    }),
    command('copyCommitMessage', async (node: Node) => {
      if (!node?.context?.includes(':committed')) { throw new Error('Choose a commit to copy its message.'); }
      const message = normalizedCommitMessage(node.commitMessage);
      if (!message) { throw new Error('This commit has no message to copy.'); }
      await vscode.env.clipboard.writeText(message);
      notify('Commit message copied to clipboard.');
    }),
    command('openDiff', async (entry: FileDiff, layout?: DiffLayout) => {
      if (!knownRoots.has(entry.repo.root)) { throw new Error('The diff does not refer to a known worktree.'); }
      await showDiff(entry, layout, await getNativeGit(logger));
    }),
    command('openFile', async (node: Node) => {
      if (!node.diff || !knownRoots.has(node.diff.repo.root)) { throw new Error('The file does not refer to a known worktree.'); }
      await showFile(node.diff, await getNativeGit(logger));
    }),
    command('loadWorkflows', async (node: Node, pr: PullRequest) => { await workflowService.loadWorkflows(node, pr); }),
    command('loadWorkflowRuns', async (node: Node) => { await workflowService.toggleWorkflowRuns(node); }),
    command('openLink', async (node: Node) => {
      if (!node?.url?.startsWith('https://github.com/')) { throw new Error('This item has no GitHub link.'); }
      if (!await vscode.env.openExternal(vscode.Uri.parse(node.url))) {
        throw new Error('VS Code could not open the GitHub link.');
      }
    }),
    { dispose: () => {
      disposed = true;
      logger.info('lifecycle', '扩展停用', { activeTasks: active.size, pollTasks: workflowService.pollTaskCount });
      clearInterval(poll);
      clearInterval(runPoll);
      clearTimeout(nextRefresh);
      clearTimeout(nextDirty);
      for (const entry of recentResults.values()) { clearTimeout(entry.timer); }
      recentResults.clear();
      activePullQuery?.abort();
      active.forEach(item => item.abort());
      workflowService.abortPolling();
      pullHost.dispose();
      conflictHost.dispose();
      setGitLogger(undefined);
    } }
  );
  async function applyInitialViewLayout(): Promise<void> {
    try {
      // Pull Requests 视图保持在容器中可见，启动时强制折叠其仓库行。
      pullsTree.collapseAll();
      syncPullsToggleContext();
      syncPullsWebview();
    } catch (error) {
      logger.debug('layout', 'Unable to collapse Pull Requests during activation', { error: describe(error) });
    }
    try {
      await vscode.commands.executeCommand('superCat.branches.open', { preserveFocus: true });
    } catch (error) {
      logger.debug('layout', 'Unable to open Local Branches during activation', { error: describe(error) });
    }
  }

  activation.end();
  void applyInitialViewLayout();
  void refresh(true, true).catch(error => { if (!disposed) { report(error); } });
}
