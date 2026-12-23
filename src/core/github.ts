import { type Ref, type Repository } from './git';
import { describe, type Logger } from '../logging/log';
import { parseRemoteTrackingRef } from './repository';

export type GithubRepo = { owner: string; repo: string; key: string };
export type BranchSource = { repository: GithubRepo; branch: string };
export type PullRequest = {
  number: number; title: string; state: string; head: BranchSource; base: string; target: GithubRepo; sha: string; url: string;
};
export type PullState = 'open' | 'all';
export type WorkflowRun = {
  id: number; workflowId: number; name: string; workflowName?: string; status: string; conclusion: string | null; number: number; event: string; createdAt: string; url: string;
};

export function isActiveRun(run: Pick<WorkflowRun, 'status' | 'conclusion'>): boolean {
  return run.status !== 'completed';
}

export type WorkflowRunGroup = { workflowId: number; name: string; runs: WorkflowRun[] };

export function compareRunsNewestFirst(a: Pick<WorkflowRun, 'createdAt' | 'id'>, b: Pick<WorkflowRun, 'createdAt' | 'id'>): number {
  return b.createdAt.localeCompare(a.createdAt) || b.id - a.id;
}

// 按工作流标识对运行记录分组，组内按时间从新到旧排列，并按工作流名称排序分组。
export function groupRunsByWorkflow(runs: readonly WorkflowRun[]): WorkflowRunGroup[] {
  const sorted = [...runs].sort(compareRunsNewestFirst);
  const groups = new Map<number, WorkflowRunGroup>();
  for (const run of sorted) {
    let group = groups.get(run.workflowId);
    if (!group) {
      group = { workflowId: run.workflowId, name: run.workflowName || run.name, runs: [] };
      groups.set(run.workflowId, group);
    } else if (run.workflowName) {
      group.name = run.workflowName;
    }
    group.runs.push(run);
  }
  return [...groups.values()].sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }) || a.workflowId - b.workflowId);
}

function identity(path: string): GithubRepo | undefined {
  const match = /^([a-z0-9-]+)\/([a-z0-9_.-]+)$/i.exec(path.replace(/^\//, '').replace(/\/$/, '').replace(/\.git$/i, ''));
  if (!match || match[2] === '.' || match[2] === '..') { return undefined; }
  const [, owner, repo] = match;
  return { owner, repo, key: `${owner}/${repo}`.toLowerCase() };
}

export function parseGithubRemote(remote: string): GithubRepo | undefined {
  const scp = /^git@github\.com:(.+)$/i.exec(remote);
  if (scp) { return identity(scp[1]); }
  try {
    const url = new URL(remote);
    if (url.hostname !== 'github.com' || url.port || url.search || url.hash) { return undefined; }
    if (url.protocol === 'https:' || (url.protocol === 'ssh:' && url.username === 'git' && !url.password)) {
      return identity(url.pathname);
    }
  } catch (error) {
    if (!(error instanceof TypeError)) { throw error; }
  }
  return undefined;
}

export function resolveBranchSource(repository: Repository, ref: Ref): BranchSource {
  const remotes = [...repository.remotes].sort((a, b) => b.name.length - a.name.length);
  if (ref.upstream) {
    const parsed = parseRemoteTrackingRef(repository, ref.upstream);
    const match = parsed && remotes.find(remote => remote.name === parsed.remote);
    const upstream = match && parseGithubRemote(match.url);
    if (!parsed || !match || !upstream) { throw new Error('The upstream does not point to github.com.'); }
    return { repository: upstream, branch: parsed.branch };
  }

  const githubRemotes = remotes.flatMap(remote => {
    const github = parseGithubRemote(remote.url);
    return github ? [{ name: remote.name, github }] : [];
  });
  const tracking = githubRemotes.filter(remote =>
    repository.tracking.some(branch => branch.name === `${remote.name}/${ref.name}`));
  const candidates = new Map((tracking.length ? tracking : githubRemotes).map(remote => [remote.github.key, remote.github]));
  if (candidates.size > 1) { throw new Error('Multiple GitHub remotes match; configure the branch upstream.'); }
  const github = [...candidates.values()][0];
  if (!github) { throw new Error('No github.com remote is configured.'); }
  return { repository: github, branch: ref.name };
}

export function matchesSource(pr: PullRequest, source: BranchSource): boolean {
  return pr.head.repository.key === source.repository.key && pr.head.branch === source.branch;
}

export type FoundPull = { pr: PullRequest; repos: string[] };

const apiOrigin = 'https://api.github.com';

// Node 的 fetch 会把连接层失败报告为 TypeError，底层套接字错误保存在 cause 中；本地超时则是 TimeoutError。
function isTimeoutFailure(error: unknown): boolean {
  return !!error && typeof error === 'object' && (error as { name?: unknown }).name === 'TimeoutError';
}

function isNetworkFailure(error: unknown): boolean {
  return (error instanceof TypeError && error.message === 'fetch failed') || isTimeoutFailure(error);
}

function networkReason(error: unknown): string {
  if (isTimeoutFailure(error)) { return 'request timed out'; }
  const cause = (error as { cause?: { code?: string; message?: string } }).cause;
  return cause?.code ?? cause?.message ?? 'connection failed';
}

export function mergePulls(found: readonly { pr: PullRequest; repo: string }[]): FoundPull[] {
  const merged = new Map<string, FoundPull>();
  for (const { pr, repo } of found) {
    const key = `${pr.target.key}#${pr.number}`;
    const entry = merged.get(key) ?? { pr, repos: [] };
    if (!entry.repos.includes(repo)) { entry.repos.push(repo); }
    merged.set(key, entry);
  }
  return [...merged.values()].sort((a, b) => a.pr.target.key.localeCompare(b.pr.target.key) || b.pr.number - a.pr.number);
}

type RepoResponse = { full_name?: string; parent?: { full_name: string } };
type PullResponse = {
  number: number;
  title: string;
  state: string;
  draft?: boolean;
  merged_at?: string | null;
  head: { ref: string; sha: string; repo: { full_name: string } | null };
  base: { ref: string };
  html_url: string;
};
type RunResponse = {
  id: number; name?: string | null; workflow_id: number; status: string; conclusion: string | null; run_number: number; html_url: string;
  event?: string; created_at?: string;
};
type RunsResponse = { total_count?: number; workflow_runs?: RunResponse[] };
type WorkflowResponse = { id?: number; name?: string | null };
type WorkflowsResponse = { total_count?: number; workflows?: WorkflowResponse[] };

const githubWeb = 'https://github.com/';
const maxRunPages = 5;
const maxWorkflowPages = 5;

function safeWebUrl(url: string | undefined, fallback: string): string {
  return typeof url === 'string' && url.startsWith(githubWeb) ? url : fallback;
}

export type GithubClientCache = {
  targets?: Map<string, Promise<GithubRepo[]>>;
  prefetchedPulls?: Map<string, { at: number; request: Promise<PullRequest[]> }>;
  workflowNames?: Map<string, Promise<Map<number, string>>>;
};
export type GithubClientRole = 'default' | 'prefetch' | 'consume';
const prefetchedPullTtlMs = 10_000;
const maxRequestAttempts = 3;
const maxRetryWaitMs = 10_000;
const transientStatuses = new Set([429, 500, 502, 503, 504]);

class GithubHttpError extends Error {
  constructor(message: string, readonly status: number, readonly retryAfterMs?: number) {
    super(message);
    this.name = 'GithubHttpError';
  }
}

function parseRetryAfterMs(value: string | null): number | undefined {
  if (!value) { return undefined; }
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) { return Math.min(seconds * 1000, maxRetryWaitMs); }
  const at = Date.parse(value);
  if (Number.isFinite(at)) { return Math.min(Math.max(0, at - Date.now()), maxRetryWaitMs); }
  return undefined;
}

function parseRateLimitResetMs(value: string | null): number | undefined {
  if (!value) { return undefined; }
  const resetSeconds = Number(value);
  if (!Number.isFinite(resetSeconds) || resetSeconds <= 0) { return undefined; }
  return Math.min(Math.max(0, resetSeconds * 1000 - Date.now()), maxRetryWaitMs);
}

async function wait(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(signal?.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class GithubClient {
  private readonly targetCache: Map<string, Promise<GithubRepo[]>>;
  private readonly workflowNameCache: Map<string, Promise<Map<number, string>>>;
  private readonly pullCache = new Map<string, Promise<PullRequest[]>>();

  constructor(private readonly token: string, private readonly signal?: AbortSignal, private readonly logger?: Logger,
    private readonly cache?: GithubClientCache, private readonly role: GithubClientRole = 'default') {
    this.targetCache = cache?.targets ?? new Map<string, Promise<GithubRepo[]>>();
    this.workflowNameCache = cache?.workflowNames ?? new Map<string, Promise<Map<number, string>>>();
  }

  private async get(path: string): Promise<unknown> {
    for (let attempt = 1; ; attempt++) {
      try { return await this.request(path); }
      catch (error) {
        if (this.signal?.aborted) { throw error; }
        const lastAttempt = attempt >= maxRequestAttempts;
        if (isNetworkFailure(error)) {
          if (lastAttempt) { throw new Error(`Network error: ${networkReason(error)}.`, { cause: error }); }
          const delayMs = 500 * attempt;
          this.logger?.warn('github', '连接中断，稍后重试', { path, attempt, delayMs, error: describe(error) });
          await wait(delayMs, this.signal);
          continue;
        }
        if (error instanceof GithubHttpError) {
          if (lastAttempt) { throw new Error(error.message, { cause: error }); }
          const delayMs = error.retryAfterMs ?? 500 * attempt;
          this.logger?.warn('github', 'GitHub 暂时不可用，稍后重试', { path, attempt, delayMs, status: error.status });
          await wait(delayMs, this.signal);
          continue;
        }
        throw error;
      }
    }
  }

  // 自行跟随 GitHub 的重命名重定向，确保访问令牌只会发送到 API 主机。
  private async request(path: string): Promise<unknown> {
    const timeout = AbortSignal.timeout(20_000);
    const signal = this.signal ? AbortSignal.any([timeout, this.signal]) : timeout;
    let url = new URL(`${apiOrigin}${path}`);
    for (let hops = 0; ; hops++) {
      // 只记录请求路径和状态码，访问令牌放在请求头中，任何级别都不写入日志。
      const span = this.logger?.begin('http', 'GitHub 请求', { method: 'GET', path: `${url.pathname}${url.search}`, hop: hops }, 'debug');
      let response: Response;
      try {
        response = await fetch(url, {
          redirect: 'manual',
          signal,
          headers: {
            Accept: 'application/vnd.github+json',
            Authorization: `Bearer ${this.token}`,
            'X-GitHub-Api-Version': '2022-11-28',
            'User-Agent': 'Super-Cat-Git-Toolbox'
          }
        });
      } catch (error) {
        span?.fail(error, { path: url.pathname });
        throw error;
      }
      const location = response.headers.get('location');
      if ([301, 302, 307, 308].includes(response.status) && location) {
        const next = new URL(location, url);
        if (next.origin !== apiOrigin || hops >= 3) {
          const error = new Error(`GitHub ${response.status}: unexpected redirect.`);
          span?.fail(error, { status: response.status });
          throw error;
        }
        span?.end({ status: response.status, redirect: next.pathname });
        url = next;
        continue;
      }
      if (!response.ok) {
        const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
        const rateLimited = response.status === 429
          || (response.status === 403 && (response.headers.get('x-ratelimit-remaining') === '0' || retryAfterMs !== undefined));
        const reason = response.status === 401 ? 'sign in to GitHub again'
          : response.status === 404 ? 'repository not found or token lacks access'
          : rateLimited ? 'rate limit reached'
          : response.status === 403 ? 'access denied (check permissions or organization SSO)' : 'request failed';
        const message = `GitHub ${response.status}: ${reason}.`;
        const waitMs = retryAfterMs ?? (rateLimited ? parseRateLimitResetMs(response.headers.get('x-ratelimit-reset')) : undefined);
        const error = transientStatuses.has(response.status) || rateLimited
          ? new GithubHttpError(message, response.status, waitMs)
          : new Error(message);
        span?.fail(error, { status: response.status });
        throw error;
      }
      try {
        const data = await response.json();
        span?.end({ status: response.status });
        return data;
      } catch (error) {
        span?.fail(error, { status: response.status });
        throw error;
      }
    }
  }

  // 先返回仓库当前的 GitHub 名称，再返回其 fork 父仓库（如果存在）。
  targets(repository: GithubRepo): Promise<GithubRepo[]> {
    let request = this.targetCache.get(repository.key);
    if (!request) {
      request = this.findTargets(repository);
      this.targetCache.set(repository.key, request);
      request.catch(() => { if (this.targetCache.get(repository.key) === request) { this.targetCache.delete(repository.key); } });
    } else {
      this.logger?.debug('github', '仓库目标缓存命中', { repo: repository.key });
    }
    return request;
  }

  private async findTargets(repository: GithubRepo): Promise<GithubRepo[]> {
    const data = await this.get(`/repos/${repository.key}`) as RepoResponse;
    const current = (data.full_name && identity(data.full_name)) || repository;
    const parent = data.parent && identity(data.parent.full_name);
    const targets = parent && parent.key !== current.key ? [current, parent] : [current];
    this.logger?.debug('github', '仓库目标解析完成', { requested: repository.key, targets: targets.map(target => target.key).join(',') });
    return targets;
  }

  // 通过 Actions 工作流接口解析工作流 ID 对应的名称。每次运行的显示名称可能被自定义。
  workflowNames(target: GithubRepo): Promise<Map<number, string>> {
    let request = this.workflowNameCache.get(target.key);
    if (!request) {
      request = this.listWorkflowNames(target);
      this.workflowNameCache.set(target.key, request);
      request.catch(() => { if (this.workflowNameCache.get(target.key) === request) { this.workflowNameCache.delete(target.key); } });
    } else {
      this.logger?.debug('github', '工作流名称缓存命中', { repo: target.key });
    }
    return request;
  }

  private async listWorkflowNames(target: GithubRepo): Promise<Map<number, string>> {
    const span = this.logger?.begin('github', '拉取工作流名称', { repo: target.key }, 'debug');
    try {
      const names = new Map<number, string>();
      for (let page = 1; page <= maxWorkflowPages; page++) {
        const response = await this.get(`/repos/${target.key}/actions/workflows?per_page=100&page=${page}`) as WorkflowsResponse;
        if (!response || !Array.isArray(response.workflows)) { throw new Error('GitHub returned an invalid workflow list.'); }
        for (const workflow of response.workflows) {
          if (typeof workflow?.id === 'number' && typeof workflow.name === 'string' && workflow.name.trim()) {
            names.set(workflow.id, workflow.name.trim());
          }
        }
        if (response.workflows.length < 100) { break; }
      }
      span?.end({ count: names.size });
      return names;
    } catch (error) {
      span?.fail(error, { repo: target.key });
      throw error;
    }
  }

  pulls(repository: GithubRepo, state: PullState, source: BranchSource): Promise<PullRequest[]> {
    const head = `${source.repository.owner}:${source.branch}`;
    const key = `${repository.key}:${state}:${head.toLowerCase()}`;
    if (this.role === 'consume' && this.cache?.prefetchedPulls) {
      const prefetched = this.cache.prefetchedPulls.get(key);
      if (prefetched) {
        this.cache.prefetchedPulls.delete(key);
        if (Date.now() - prefetched.at <= prefetchedPullTtlMs) {
          this.logger?.debug('github', '复用可用性检查的 PR 结果', { repo: repository.key, state, head });
          this.pullCache.set(key, prefetched.request);
          return prefetched.request;
        }
      }
    }
    let request = this.pullCache.get(key);
    if (!request) {
      request = this.listPulls(repository, state, head);
      this.pullCache.set(key, request);
      if (this.role === 'prefetch' && this.cache?.prefetchedPulls) {
        const entry = { at: Date.now(), request };
        this.cache.prefetchedPulls.set(key, entry);
        request.catch(() => { if (this.cache?.prefetchedPulls?.get(key) === entry) { this.cache.prefetchedPulls.delete(key); } });
      }
    } else {
      this.logger?.debug('github', 'PR 缓存命中', { repo: repository.key, state, head });
    }
    return request;
  }

  // 通过 head 过滤条件让 GitHub 只返回某个分支的 Pull Request，而不是整个仓库的历史记录。
  private async listPulls(target: GithubRepo, state: PullState, head: string): Promise<PullRequest[]> {
    const span = this.logger?.begin('github', '查询 PR 列表', { repo: target.key, state, head }, 'debug');
    const result: PullRequest[] = [];
    try {
      let pages = 0;
      for (let page = 1; ; page++) {
        pages = page;
        const response = await this.get(`/repos/${target.key}/pulls?state=${state}&head=${encodeURIComponent(head)}&per_page=100&page=${page}`);
        if (!Array.isArray(response)) { throw new Error('GitHub returned an invalid pull request list.'); }
        span?.debug('PR 分页返回', { repo: target.key, page, count: response.length });
        for (const pr of response as PullResponse[]) {
          const repository = pr.head.repo && identity(pr.head.repo.full_name);
          if (repository) {
            result.push({
              number: pr.number,
              title: pr.title,
              state: pr.merged_at ? 'merged' : pr.draft && pr.state === 'open' ? 'draft' : pr.state,
              head: { repository, branch: pr.head.ref },
              base: pr.base.ref,
              target,
              sha: pr.head.sha,
              url: safeWebUrl(pr.html_url, `${githubWeb}${target.key}/pull/${pr.number}`)
            });
          }
        }
        if (response.length < 100) { break; }
      }
      span?.end({ count: result.length, pages });
      return result;
    } catch (error) {
      span?.fail(error, { repo: target.key });
      throw error;
    }
  }

  private runPage(target: GithubRepo, branch: string, page: number): Promise<RunsResponse> {
    return this.get(`/repos/${target.key}/actions/runs?branch=${encodeURIComponent(branch)}&per_page=100&page=${page}`) as Promise<RunsResponse>;
  }

  // 列出该分支上的所有运行记录（不区分触发提交或事件），按时间从新到旧排列，最多读取 maxRunPages 页。
  // 当还需要抓取更早的分页时，onPartial 会收到排序后的首页记录。
  async runs(target: GithubRepo, branch: string, onPartial?: (runs: readonly WorkflowRun[]) => void): Promise<WorkflowRun[]> {
    if (!branch) { throw new Error('The pull request has no head branch.'); }
    const span = this.logger?.begin('github', '拉取工作流运行记录', { repo: target.key, branch }, 'debug');
    const result = new Map<number, WorkflowRun>();
    const collect = (response: RunsResponse, page: number, workflowNames: ReadonlyMap<number, string>): number => {
      if (!Array.isArray(response.workflow_runs)) { throw new Error('GitHub returned an invalid workflow run list.'); }
      span?.debug('运行记录分页返回', { repo: target.key, page, count: response.workflow_runs.length });
      for (const run of response.workflow_runs) {
        result.set(run.id, {
          id: run.id, workflowId: run.workflow_id, name: run.name || `Workflow ${run.workflow_id}`,
          workflowName: workflowNames.get(run.workflow_id), status: run.status, conclusion: run.conclusion,
          number: run.run_number, event: run.event ?? '', createdAt: run.created_at ?? '',
          url: safeWebUrl(run.html_url, `${githubWeb}${target.key}/actions/runs/${run.id}`)
        });
      }
      return response.workflow_runs.length;
    };
    try {
      let pages = 1;
      // 工作流名称与运行记录并行读取；元数据失败时回退到运行名称，不影响 PR 工作流列表。
      const [first, workflowNames] = await Promise.all([
        this.runPage(target, branch, 1),
        this.workflowNames(target).catch(error => {
          this.logger?.warn('github', '读取工作流名称失败，回退到运行名称', { repo: target.key, error: describe(error) });
          return new Map<number, string>();
        })
      ]);
      const firstCount = collect(first, 1, workflowNames);
      if (firstCount >= 100) {
        if (onPartial) {
          try { onPartial([...result.values()].sort(compareRunsNewestFirst)); }
          catch (error) { this.logger?.warn('github', '展示首页运行记录失败', { repo: target.key, branch, error: describe(error) }); }
        }
        // 首页已经足够展示；后续分页失败只记录警告并保留已取回的运行记录。
        const collectLaterPage = (response: RunsResponse | undefined, page: number): number => {
          if (!response) { return 0; }
          try { return collect(response, page, workflowNames); }
          catch (error) {
            this.logger?.warn('github', '运行记录分页无效，保留已取回的结果', { repo: target.key, branch, page, error: describe(error) });
            return 0;
          }
        };
        const total = typeof first.total_count === 'number' && Number.isFinite(first.total_count) ? first.total_count : undefined;
        if (total !== undefined) {
          // 响应带有总数时，剩余页互不依赖，可并行拉取；总数缺失时退回逐页串行探测。
          const totalPages = Math.min(maxRunPages, Math.max(1, Math.ceil(total / 100)));
          const remaining = await Promise.all(Array.from({ length: totalPages - 1 }, (_, index) =>
            this.runPage(target, branch, index + 2).catch(error => {
              if (this.signal?.aborted) { throw error; }
              this.logger?.warn('github', '读取后续运行记录分页失败，保留已取回的结果', { repo: target.key, branch, page: index + 2, error: describe(error) });
              return undefined;
            })));
          remaining.forEach((response, index) => { collectLaterPage(response, index + 2); });
          pages = totalPages;
        } else {
          for (let page = 2; page <= maxRunPages; page++) {
            pages = page;
            const response = await this.runPage(target, branch, page).catch(error => {
              if (this.signal?.aborted) { throw error; }
              this.logger?.warn('github', '读取后续运行记录分页失败，保留已取回的结果', { repo: target.key, branch, page, error: describe(error) });
              return undefined;
            });
            if (collectLaterPage(response, page) < 100) { break; }
          }
        }
      }
      const runs = [...result.values()].sort(compareRunsNewestFirst);
      span?.end({ count: runs.length, pages });
      return runs;
    } catch (error) {
      span?.fail(error, { repo: target.key, branch });
      throw error;
    }
  }

  // 只读取某个工作流在指定分支上的最新运行记录，用于单工作流行刷新。
  async workflowRuns(target: GithubRepo, branch: string, workflowId: number): Promise<WorkflowRun[]> {
    if (!branch) { throw new Error('The pull request has no head branch.'); }
    const span = this.logger?.begin('github', '拉取工作流运行记录', { repo: target.key, branch, workflowId }, 'debug');
    try {
      const [response, workflowNames] = await Promise.all([
        this.get(`/repos/${target.key}/actions/workflows/${workflowId}/runs?branch=${encodeURIComponent(branch)}&per_page=100&page=1`) as Promise<RunsResponse>,
        this.workflowNames(target).catch(error => {
          this.logger?.warn('github', '读取工作流名称失败，回退到运行名称', { repo: target.key, error: describe(error) });
          return new Map<number, string>();
        })
      ]);
      if (!Array.isArray(response.workflow_runs)) { throw new Error('GitHub returned an invalid workflow run list.'); }
      const runs = response.workflow_runs.map((run): WorkflowRun => ({
        id: run.id, workflowId: run.workflow_id, name: run.name || `Workflow ${run.workflow_id}`,
        workflowName: workflowNames.get(run.workflow_id), status: run.status, conclusion: run.conclusion,
        number: run.run_number, event: run.event ?? '', createdAt: run.created_at ?? '',
        url: safeWebUrl(run.html_url, `${githubWeb}${target.key}/actions/runs/${run.id}`)
      })).sort(compareRunsNewestFirst);
      span?.end({ count: runs.length });
      return runs;
    } catch (error) {
      span?.fail(error, { repo: target.key, branch, workflowId });
      throw error;
    }
  }
}
