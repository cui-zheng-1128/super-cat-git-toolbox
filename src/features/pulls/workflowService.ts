import { GithubClient, type GithubClientCache, isActiveRun, type PullRequest, type WorkflowRun } from '../../core/github';
import { describe, type Logger } from '../../logging/log';
import { notice, type Node, type TreeController } from '../../treeModel';
import {
  cacheMatchesPull, DEFAULT_VISIBLE_WORKFLOW_RUNS, isWorkflowCacheFresh, plural, refreshWorkflowGroups, runsForWorkflow, setWorkflowGroups,
  updatePullNodeContext, updateWorkflowRunsPreservingState, workflowGroupsOf, workflowRunChildren,
  type WorkflowCacheEntry
} from './pullPresentation';

// 下层级工作流请求使用独立任务键，避免触发 PR 视图标题栏的刷新动画。
const DETAIL_TASK_KEY = 'superCat.pullDetails';

export type WorkflowServicePorts = {
  tree: TreeController;
  logger: Logger;
  githubCache: GithubClientCache;
  isDisposed: () => boolean;
  isPollingActive: () => boolean;
  githubToken: (silent: boolean) => Promise<string | undefined>;
  runLimit?: () => number;
  busy: <T>(key: string, viewIds: readonly string[], run: () => Promise<T>) => Promise<T>;
  cancellable: <T>(key: string, run: (signal: AbortSignal) => Promise<T>) => Promise<T | undefined>;
  syncToggleContext: () => void;
  syncWebview: () => void;
};

// 工作流缓存、按需加载和活跃状态轮询都在这里维护，树节点只负责展示。
export class WorkflowService {
  readonly cache = new Map<string, WorkflowCacheEntry>();
  private readonly loading = new Set<string>();
  private readonly pollControllers = new Set<AbortController>();
  private pollInFlight = false;

  constructor(private readonly ports: WorkflowServicePorts) {}

  get pollTaskCount(): number {
    return this.pollControllers.size;
  }

  get loadingIds(): ReadonlySet<string> {
    return this.loading;
  }

  private get runLimit(): number {
    return this.ports.runLimit?.() ?? DEFAULT_VISIBLE_WORKFLOW_RUNS;
  }

  abortPolling(): void {
    this.pollControllers.forEach(controller => controller.abort());
  }

  private async fetchBranchRuns(pr: PullRequest, onPartial?: (runs: readonly WorkflowRun[]) => void): Promise<WorkflowRun[] | undefined> {
    const { logger } = this.ports;
    const token = await this.ports.githubToken(false);
    if (!token) { throw new Error('Sign in to GitHub to load pull requests.'); }
    return await this.ports.busy(DETAIL_TASK_KEY, [], () =>
      this.ports.cancellable(DETAIL_TASK_KEY, signal => new GithubClient(token, signal, logger, this.ports.githubCache).runs(pr.target, pr.head.branch, onPartial)));
  }

  private async fetchWorkflowRuns(pr: PullRequest, workflowId: number): Promise<WorkflowRun[] | undefined> {
    const { logger } = this.ports;
    const token = await this.ports.githubToken(false);
    if (!token) { throw new Error('Sign in to GitHub to load pull requests.'); }
    return await this.ports.busy(DETAIL_TASK_KEY, [], () =>
      this.ports.cancellable(DETAIL_TASK_KEY, signal => new GithubClient(token, signal, logger, this.ports.githubCache).workflowRuns(pr.target, pr.head.branch, workflowId)));
  }

  // 只重新读取选中工作流在分支上的运行记录，不改动其他工作流节点。
  async refreshWorkflow(node: Node): Promise<void> {
    const { tree, logger } = this.ports;
    const current = tree.find(node.id) ?? node;
    if (!current.context?.startsWith('catWorkflow') || current.workflowId === undefined) { return; }
    if (this.loading.has(current.id)) { return; }
    const parent = tree.getParent(current);
    const entry = parent ? this.cache.get(parent.id) : undefined;
    if (!parent || !entry) { return; }
    const workflowId = current.workflowId;
    this.loading.add(current.id);
    this.ports.syncWebview();
    const span = logger.begin('workflow', '刷新单个工作流的运行记录', { workflow: current.label, workflowId, pr: parent.id }, 'debug');
    try {
      const runs = await this.fetchWorkflowRuns(entry.pr, workflowId);
      if (runs === undefined) {
        logger.info('workflow', '工作流刷新已停止', { workflow: current.label, workflowId });
        span.end({ stopped: true });
        return;
      }
      const live = tree.find(current.id);
      const liveParent = live ? tree.getParent(live) : undefined;
      const liveEntry = liveParent ? this.cache.get(liveParent.id) : undefined;
      if (!live || !liveParent || liveEntry !== entry) {
        logger.debug('workflow', 'PR 节点已不存在，丢弃工作流刷新结果', { workflow: current.label, workflowId });
        span.end({ discarded: true });
        return;
      }
      entry.runs = [...entry.runs.filter(run => run.workflowId !== workflowId), ...runs];
      entry.loadedWorkflowIds.add(workflowId);
      const own = runsForWorkflow(entry.runs, workflowId);
      live.runsLoaded = true;
      live.context = 'catWorkflow';
      live.tooltip = `${live.label}\n${plural(own.length, 'run')} on this branch.`;
      tree.setChildren(live, workflowRunChildren(live.id, own, this.runLimit));
      tree.setExpandedMany([live], true);
      updatePullNodeContext(tree, liveParent);
      tree.touch(liveParent);
      span.end({ runs: own.length });
    } catch (error) {
      span.fail(error, { workflow: current.label, workflowId });
      throw error;
    } finally {
      this.loading.delete(current.id);
      this.ports.syncToggleContext();
      this.ports.syncWebview();
    }
  }

  // 强制重新读取该 PR 全部分支运行记录，新出现的工作流也会加入当前节点。
  async refreshPull(node: Node, pr: PullRequest): Promise<void> {
    const { tree, logger } = this.ports;
    const current = tree.find(node.id) ?? node;
    if (!current.context?.startsWith('catPull')) { return; }
    if (this.loading.has(current.id)) { logger.debug('workflow', '忽略重复的 PR 工作流刷新', { node: current.id }); return; }
    this.loading.add(current.id);
    this.ports.syncWebview();
    const span = logger.begin('workflow', '刷新 PR 工作流', { pr: `#${pr.number}`, repo: pr.target.key, branch: pr.head.branch });
    try {
      // 丢弃工作流名称缓存，确保新出现的工作流能读取到 Actions 元数据里的正式名称。
      this.ports.githubCache.workflowNames?.delete(pr.target.key);
      const runs = await this.fetchBranchRuns(pr);
      const live = tree.find(current.id);
      if (!live) {
        logger.debug('workflow', 'PR 节点已不存在，丢弃工作流刷新结果', { node: current.id });
        span.end({ discarded: true });
        return;
      }
      if (runs === undefined) {
        logger.info('workflow', 'PR 工作流刷新已停止', { pr: `#${pr.number}` });
        span.end({ stopped: true });
        return;
      }
      const entry: WorkflowCacheEntry = { pr, runs, loadedAt: Date.now(), loadedWorkflowIds: new Set<number>() };
      if (runs.length) {
        refreshWorkflowGroups(tree, live, runs, entry, this.runLimit);
        span.end({ runs: runs.length, workflows: workflowGroupsOf(live).length });
      } else {
        live.runsLoaded = true;
        live.context = 'catPull';
        tree.setChildren(live, [notice(`${live.id}:none`, 'No workflow runs')]);
        span.end({ runs: 0, workflows: 0 });
      }
      this.cache.set(live.id, entry);
      tree.touch(live);
    } catch (error) {
      span.fail(error, { pr: `#${pr.number}` });
      throw error;
    } finally {
      this.loading.delete(current.id);
      this.ports.syncToggleContext();
      this.ports.syncWebview();
    }
  }

  async loadWorkflows(node: Node, pr: PullRequest): Promise<void> {
    const { tree, logger } = this.ports;
    const current = tree.find(node.id) ?? node;
    if (this.loading.has(current.id)) { logger.debug('workflow', '忽略重复的 PR 工作流加载', { node: current.id }); return; }
    const cached = this.cache.get(current.id);
    if (cached && isWorkflowCacheFresh(cached) && cacheMatchesPull(cached, pr)) {
      const ageMs = Date.now() - cached.loadedAt;
      logger.info('workflow', '使用缓存的工作流列表', { pr: `#${pr.number}`, repo: pr.target.key, runs: cached.runs.length, ageMs });
      cached.pr = pr;
      if (cached.runs.length) {
        setWorkflowGroups(tree, current, cached.runs, cached, this.runLimit);
      } else {
        current.runsLoaded = true;
        current.context = 'catPull';
        tree.showChildren(current, [notice(`${current.id}:none`, 'No workflow runs')], true);
      }
      this.ports.syncToggleContext();
      this.ports.syncWebview();
      return;
    }
    if (cached) {
      logger.info('workflow', '工作流缓存已失效，重新加载', { pr: `#${pr.number}`, expired: !isWorkflowCacheFresh(cached), pullChanged: !cacheMatchesPull(cached, pr) });
      this.cache.delete(current.id);
    }
    this.loading.add(current.id);
    const span = logger.begin('workflow', '加载 PR 工作流', { pr: `#${pr.number}`, repo: pr.target.key, branch: pr.head.branch });
    try {
      current.context = 'catPull';
      tree.showChildren(current, [{ id: `${current.id}:loading`, label: 'Loading workflow runs…', icon: 'loading~spin' }]);
      const token = await this.ports.githubToken(false);
      if (!token) { throw new Error('Sign in to GitHub to load pull requests.'); }
      if (!tree.find(current.id)) {
        logger.debug('workflow', 'PR 节点已不存在，丢弃工作流加载', { node: current.id });
        span.end({ discarded: true });
        return;
      }
      let partialShown = false;
      const runs = await this.ports.busy(DETAIL_TASK_KEY, [], () =>
        this.ports.cancellable(DETAIL_TASK_KEY, signal => new GithubClient(token, signal, logger, this.ports.githubCache).runs(pr.target, pr.head.branch, partial => {
          if (this.ports.isDisposed() || signal.aborted || !partial.length || partialShown || !this.loading.has(current.id)) { return; }
          const live = tree.find(current.id);
          if (!live || workflowGroupsOf(live).length) { return; }
          // 首页运行记录已经足够展示工作流与最新 Run，其余页继续在后台读取后再更新。
          partialShown = true;
          setWorkflowGroups(tree, live, partial, undefined, this.runLimit);
        })));
      const live = tree.find(current.id);
      if (!live) {
        logger.debug('workflow', 'PR 节点已不存在，丢弃工作流结果', { pr: `#${pr.number}` });
        span.end({ discarded: true });
        return;
      }
      if (runs === undefined) {
        logger.info('workflow', '工作流加载已停止', { pr: `#${pr.number}` });
        tree.showChildren(live, [notice(`${live.id}:stopped`, 'Stopped. Click the PR to retry.')]);
        span.end({ stopped: true });
        return;
      }
      const entry: WorkflowCacheEntry = { pr, runs, loadedAt: Date.now(), loadedWorkflowIds: new Set<number>() };
      this.cache.set(current.id, entry);
      if (runs.length) {
        setWorkflowGroups(tree, live, runs, entry, this.runLimit);
        span.end({ runs: runs.length, workflows: workflowGroupsOf(live).length });
      } else {
        live.runsLoaded = true;
        live.context = 'catPull';
        tree.showChildren(live, [notice(`${live.id}:none`, 'No workflow runs')]);
        span.end({ runs: 0, workflows: 0 });
      }
    } catch (error) {
      this.cache.delete(current.id);
      span.fail(error, { pr: `#${pr.number}` });
      const live = tree.find(current.id);
      if (live) { tree.showChildren(live, [notice(`${live.id}:error`, describe(error))]); }
    } finally {
      this.loading.delete(current.id);
    }
  }

  // 首次点击工作流时，只从缓存的分支运行记录中加载该工作流的运行列表。
  async loadWorkflowRuns(node: Node): Promise<void> {
    const { tree, logger } = this.ports;
    const current = tree.find(node.id) ?? node;
    if (!current.context?.startsWith('catWorkflow') || current.workflowId === undefined) { return; }
    if (current.runsLoaded) {
      if (!tree.isExpandedId(current.id)) {
        tree.setExpandedMany([current], true);
        const parent = tree.getParent(current);
        if (parent) { updatePullNodeContext(tree, parent); tree.touch(parent); }
      }
      return;
    }
    if (this.loading.has(current.id)) { return; }
    const parent = tree.getParent(current);
    const entry = parent ? this.cache.get(parent.id) : undefined;
    if (!parent || !entry) { return; }
    const workflowId = current.workflowId;
    this.loading.add(current.id);
    const span = logger.begin('workflow', '加载单个工作流的运行记录', { workflow: current.label, workflowId, pr: parent.id }, 'debug');
    try {
      tree.showChildren(current, [{ id: `${current.id}:loading`, label: 'Loading runs…', icon: 'loading~spin' }], true);
      const runs = runsForWorkflow(entry.runs, workflowId);
      const children = workflowRunChildren(current.id, runs, this.runLimit);
      current.runsLoaded = true;
      current.context = 'catWorkflow';
      entry.loadedWorkflowIds.add(workflowId);
      tree.showChildren(current, children, true);
      span.end({ runs: runs.length, source: 'cache' });
    } catch (error) {
      span.fail(error);
      tree.showChildren(current, [notice(`${current.id}:error`, describe(error))], true);
    } finally {
      this.loading.delete(current.id);
    }
    const liveParent = tree.getParent(current);
    if (liveParent) { updatePullNodeContext(tree, liveParent); tree.touch(liveParent); }
  }

  async toggleWorkflowRuns(node: Node): Promise<void> {
    const { tree } = this.ports;
    const current = tree.find(node.id) ?? node;
    if (!current.context?.startsWith('catWorkflow')) { return; }
    if (!current.runsLoaded) {
      await this.loadWorkflowRuns(current);
      return;
    }
    const parent = tree.getParent(current);
    tree.setExpandedMany([current], !tree.isExpandedId(current.id));
    if (parent) { updatePullNodeContext(tree, parent); tree.touch(parent); }
  }

  async refreshActiveWorkflowRuns(): Promise<void> {
    const { tree, logger } = this.ports;
    if (this.ports.isDisposed() || this.pollInFlight || !this.ports.isPollingActive()) { return; }
    const active = [...this.cache.entries()]
      .filter(([id, entry]) => {
        const node = tree.find(id);
        if (!node) { return false; }
        const loadedWorkflows = new Set(workflowGroupsOf(node)
          .filter(group => group.runsLoaded && group.workflowId !== undefined)
          .map(group => group.workflowId as number));
        return entry.runs.some(run => loadedWorkflows.has(run.workflowId) && isActiveRun(run));
      });
    if (!active.length) { return; }
    this.pollInFlight = true;
    const controller = new AbortController();
    this.pollControllers.add(controller);
    const span = logger.begin('workflow-poll', '刷新活跃工作流运行状态', { entries: active.length }, 'debug');
    let updated = 0;
    try {
      const token = await this.ports.githubToken(true);
      if (!token || this.ports.isDisposed()) {
        span.info('没有静默会话或扩展已停用，跳过本轮轮询');
        span.end({ skipped: true });
        return;
      }
      await Promise.all(active.map(async ([nodeId, entry]) => {
        if (controller.signal.aborted || this.ports.isDisposed()) { return; }
        try {
          const runs = await new GithubClient(token, controller.signal, logger, this.ports.githubCache).runs(entry.pr.target, entry.pr.head.branch);
          if (controller.signal.aborted || this.ports.isDisposed()) { return; }
          const current = this.cache.get(nodeId);
          const node = tree.find(nodeId);
          if (!current || current !== entry || !node) { return; }
          current.runs = runs;
          current.loadedAt = Date.now();
          updateWorkflowRunsPreservingState(tree, node, runs, this.runLimit);
          updated++;
        } catch (error) {
          if (!controller.signal.aborted) { logger.warn('workflow-poll', '刷新工作流运行状态失败，保留现有行', { node: nodeId, error: describe(error) }); }
        }
      }));
      span.end({ updated });
    } catch (error) {
      span.fail(error);
      throw error;
    } finally {
      this.pollInFlight = false;
      this.pollControllers.delete(controller);
    }
  }
}
