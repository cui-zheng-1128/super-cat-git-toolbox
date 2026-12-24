import { basename } from 'node:path';
import {
  fetchRemoteHeads, listRemoteHeads, localBranchNames, readRefCommitDates, snapshot,
  type RemoteHead, type Repository
} from '../../core/git';
import { sameFsPath } from '../../core/repository';
import { describe, type Logger } from '../../logging/log';

const REMOTE_PROBE_TIMEOUT_MS = 15_000;
const REMOTE_FETCH_METADATA_TIMEOUT_MS = 120_000;
const REMOTE_BRANCH_CACHE_TTL = 30_000;

export type RemoteBranchPartial = (page: RemoteBranchPage) => void;

export type RemoteBranchPageOptions = { query?: string; page?: number; pageSize?: number; refresh?: boolean; onPartial?: RemoteBranchPartial };

export type RemoteBranchPage = {
  branches: { remote: string; name: string; oid: string; updatedAt?: number; local: boolean }[];
  errors: string[];
  page: number;
  pageSize: number;
  total: number;
  hasMore: boolean;
  query: string;
};

type RemoteBranchCacheEntry = { at: number; branches: RemoteHead[]; errors: string[] };
type RemoteListingTask = {
  promise: Promise<{ branches: RemoteHead[]; errors: string[] } | undefined>;
  listeners: Set<(branches: RemoteHead[], errors: string[]) => void>;
};

function remoteHeadKey(remote: string, name: string): string {
  return `${remote}\0${name}`;
}

function sortRemoteHeads(branches: RemoteHead[]): RemoteHead[] {
  return branches.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
    || a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }) || a.remote.localeCompare(b.remote));
}

export type RemoteBranchServicePorts = {
  logger: Logger;
  repositories(): Repository[];
  refresh(root?: string): Promise<void>;
  track<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T | undefined>;
  executeGit(cwd: string, args: string[], refresh?: boolean, branch?: string): Promise<void>;
};

const forbiddenBranchCharacters = ['~', '^', ':', '?', '*', '[', '\\'];

function hasControlOrSpace(value: string): boolean {
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code <= 0x20 || code === 0x7f) { return true; }
  }
  return false;
}

// 与 git check-ref-format --branch 规则保持一致，在执行任何 Git 进程前拒绝非法分支名。
export function validateBranchName(value: string): string | undefined {
  if (!value.trim()) { return 'Enter a branch name.'; }
  if (value !== value.trim()) { return 'A branch name cannot start or end with whitespace.'; }
  const name = value;
  if (name.startsWith('-')) { return 'A branch name cannot start with "-".'; }
  if (hasControlOrSpace(name) || forbiddenBranchCharacters.some(character => name.includes(character))) {
    return 'A branch name cannot contain spaces or any of ~ ^ : ? * [ \\ characters.';
  }
  if (name === '@') { return 'A branch name cannot be "@".'; }
  if (name.includes('..')) { return 'A branch name cannot contain "..".'; }
  if (name.includes('@{')) { return 'A branch name cannot contain "@{".'; }
  if (name.startsWith('/') || name.endsWith('/') || name.includes('//')) { return 'A branch name cannot start or end with "/" or contain "//".'; }
  if (name.endsWith('.')) { return 'A branch name cannot end with ".".'; }
  const components = name.split('/');
  if (components.some(component => component.startsWith('.'))) { return 'A branch name cannot have a path component that starts with ".".'; }
  if (components.some(component => component.endsWith('.lock'))) { return 'A branch name cannot have a path component that ends with ".lock".'; }
  return undefined;
}

export function probeRemoteHeads(root: string, remote: string, signal: AbortSignal, branch?: string): Promise<RemoteHead[]> {
  return listRemoteHeads(root, remote, AbortSignal.any([signal, AbortSignal.timeout(REMOTE_PROBE_TIMEOUT_MS)]), branch);
}

// 远程分支查询、缓存和拉取用例；页面只负责把进度转发给 Webview。
export class RemoteBranchService {
  private readonly remoteBranchCache = new Map<string, RemoteBranchCacheEntry>();
  private readonly remoteListTokens = new Map<string, number>();
  private readonly remoteListingTasks = new Map<string, RemoteListingTask>();
  private readonly metadataFetchQueues = new Map<string, Promise<void>>();

  constructor(private readonly ports: RemoteBranchServicePorts) {}

  // 同一仓库的元数据抓取排成队列，即使多个页面请求重叠，也不会同时运行多个 git fetch。
  private async fetchRemoteMetadata(root: string, remote: string, branches: readonly string[], signal: AbortSignal): Promise<void> {
    const previous = this.metadataFetchQueues.get(root) ?? Promise.resolve();
    const run = previous.then(() => {
      if (signal.aborted) { throw signal.reason; }
      return fetchRemoteHeads(root, remote, branches, AbortSignal.any([signal, AbortSignal.timeout(REMOTE_FETCH_METADATA_TIMEOUT_MS)]));
    });
    const settled = run.then(() => undefined, () => undefined);
    this.metadataFetchQueues.set(root, settled);
    try { await run; }
    finally { if (this.metadataFetchQueues.get(root) === settled) { this.metadataFetchQueues.delete(root); } }
  }

  private async collectRemoteHeads(
    root: string, current: Repository, signal: AbortSignal, cached: readonly RemoteHead[] | undefined,
    onPartial?: (branches: RemoteHead[], errors: string[]) => void
  ): Promise<{ branches: RemoteHead[]; errors: string[] }> {
    const errors: string[] = [];
    if (!current.remotes.length) { return { branches: [], errors }; }
    const span = this.ports.logger.begin('remote-branches', '读取远程分支列表', { repo: current.name, remotes: current.remotes.map(remote => remote.name).join(',') }, 'debug');
    try {
      // 本地引用日期与远程 ls-remote 互不依赖，先并发启动日期读取，再合并结果。
      const dateTask: Promise<{ dates?: Map<string, number>; error?: unknown }> = readRefCommitDates(root, signal).then(
        dates => ({ dates }),
        error => ({ error })
      );
      const listings = await Promise.all(current.remotes.map(async ({ name: remote }) => {
        try {
          return { remote, heads: await probeRemoteHeads(root, remote, signal), failed: false };
        } catch (error) {
          if (signal.aborted) { throw error; }
          this.ports.logger.warn('remote-branches', '读取远程引用失败', { repo: current.name, remote, error: describe(error) });
          errors.push(`${remote}: ${describe(error)}`);
          return { remote, heads: [] as RemoteHead[], failed: true };
        }
      }));
      if (signal.aborted) { throw signal.reason; }
      let dates: Map<string, number>;
      const dateResult = await dateTask;
      if (dateResult.dates) { dates = dateResult.dates; }
      else {
        dates = new Map();
        errors.push(`Commit dates unavailable: ${describe(dateResult.error)}`);
      }
      // 增量合并：仍存在且引用未变的分支沿用缓存里的提交时间，探测失败的远程保留缓存分支，只为新出现或引用变化的分支抓取元数据。
      const cachedByKey = new Map((cached ?? []).map(branch => [remoteHeadKey(branch.remote, branch.name), branch]));
      const heads = new Map<string, RemoteHead>();
      for (const listing of listings) {
        for (const head of listing.heads) { heads.set(remoteHeadKey(head.remote, head.name), head); }
        if (listing.failed) {
          for (const branch of cached ?? []) {
            if (branch.remote === listing.remote) { heads.set(remoteHeadKey(branch.remote, branch.name), branch); }
          }
        }
      }
      const pending: RemoteHead[] = [];
      const missing = new Map<string, string[]>();
      for (const [key, head] of heads) {
        const previous = cachedByKey.get(key);
        const cachedDate = previous && previous.oid === head.oid && previous.updatedAt !== undefined && previous.updatedAt > 0
          ? previous.updatedAt : undefined;
        const date = cachedDate ?? dates.get(head.oid);
        if (date === undefined) {
          const names = missing.get(head.remote) ?? [];
          names.push(head.name);
          missing.set(head.remote, names);
        }
        pending.push({ remote: head.remote, name: head.name, oid: head.oid, updatedAt: date });
      }
      // 远程引用列表先于提交元数据就绪，先推送带已知时间的结果，避免页面在抓取元数据期间一直空白。
      if (missing.size && onPartial) {
        sortRemoteHeads(pending);
        try { onPartial(pending.map(branch => ({ ...branch })), [...errors]); }
        catch (error) { this.ports.logger.warn('remote-branches', '发送远程分支中间结果失败', { repo: current.name, error: describe(error) }); }
      }
      if (missing.size) {
        const missingCount = [...missing.values()].reduce((count, names) => count + names.length, 0);
        this.ports.logger.info('remote-branches', '本地缺少部分远程分支提交信息，按需抓取元数据', { repo: current.name, remotes: [...missing.keys()].join(','), branches: missingCount });
        // 逐个远程分批抓取缺少的引用，避免多个 git fetch 争用引用锁，也避免下载本地已有对象。
        for (const [remote, names] of missing) {
          for (let index = 0; index < names.length; index += 100) {
            if (signal.aborted) { throw signal.reason; }
            try {
              await this.fetchRemoteMetadata(root, remote, names.slice(index, index + 100), signal);
            } catch (error) {
              if (signal.aborted) { throw error; }
              this.ports.logger.warn('remote-branches', '抓取远程分支元数据失败', { repo: current.name, remote, error: describe(error) });
              errors.push(`${remote}: could not fetch branch metadata: ${describe(error)}`);
              break;
            }
          }
        }
        try { dates = await readRefCommitDates(root, signal); }
        catch (error) {
          if (signal.aborted) { throw error; }
          errors.push(`Commit dates unavailable after fetch: ${describe(error)}`);
        }
        for (const branch of pending) {
          if (branch.updatedAt === undefined) { branch.updatedAt = dates.get(branch.oid) ?? 0; }
        }
      }
      const branches = sortRemoteHeads(pending).map(branch => ({ ...branch, updatedAt: branch.updatedAt ?? 0 }));
      span.end({ branches: branches.length, errors: errors.length });
      return { branches, errors };
    } catch (error) {
      span.fail(error);
      throw error;
    }
  }

  async listBranches(root: string, options?: RemoteBranchPageOptions): Promise<RemoteBranchPage> {
    const query = typeof options?.query === 'string' ? options.query.trim() : '';
    const page = Number.isInteger(options?.page) ? Math.max(1, options!.page as number) : 1;
    const pageSize = Number.isInteger(options?.pageSize) ? Math.max(1, Math.min(200, options!.pageSize as number)) : 20;
    const onPartial = options?.onPartial;
    const empty: RemoteBranchPage = { branches: [], errors: [], page, pageSize, total: 0, hasMore: false, query };
    const token = (this.remoteListTokens.get(root) ?? 0) + 1;
    this.remoteListTokens.set(root, token);
    const superseded = () => this.remoteListTokens.get(root) !== token;
    const listSpan = this.ports.logger.begin('remote-branches', '查询远程分支列表', { repo: basename(root), query, page, pageSize, refresh: !!options?.refresh }, 'debug');
    const repoName = basename(root);
    try {
      // 本地分支读取与远程探测可以并发；缓存命中时只等待本地引用读取。
      const localTask: Promise<{ names?: Set<string>; error?: unknown }> = localBranchNames(root).then(
        names => ({ names: new Set(names) }),
        error => ({ error })
      );
      let entry: RemoteBranchCacheEntry | undefined = this.remoteBranchCache.get(root);
      const stale = !entry || options?.refresh === true || Date.now() - entry.at > REMOTE_BRANCH_CACHE_TTL;
      const emitPartial = onPartial ? (branches: readonly RemoteHead[], errors: readonly string[]) => {
        void localTask.then(local => {
          if (!local.names || superseded()) { return; }
          this.deliverPartial(onPartial, this.toPage(branches, local.names, errors, query, page, pageSize));
        });
      } : undefined;
      if (stale) {
        this.ports.logger.info('remote-branches', entry ? '同步远程分支增量' : '缓存未命中，开始读取远程分支', { repo: repoName, refresh: !!options?.refresh, cached: !!entry });
        // 已有缓存时先把上次结果交给页面显示，等待远程探测期间无需让列表空白。
        if (emitPartial && entry) { emitPartial(entry.branches, entry.errors); }
        // 同一仓库并发到达的搜索、翻页共享同一次远程列表读取，避免重复 ls-remote 与抓取。
        let task = this.remoteListingTasks.get(root);
        if (!task) {
          const listeners = new Set<(branches: RemoteHead[], errors: string[]) => void>();
          const cachedBranches = entry?.branches;
          const listing = (async () => {
            const current = this.ports.repositories().find(repo => sameFsPath(repo.root, root)) ?? await snapshot(root);
            return await this.ports.track(signal => this.collectRemoteHeads(root, current, signal, cachedBranches, (branches, errors) => {
              for (const listener of [...listeners]) { listener(branches, errors); }
            }));
          })();
          task = {
            promise: listing.finally(() => { if (this.remoteListingTasks.get(root) === task) { this.remoteListingTasks.delete(root); } }),
            listeners
          };
          this.remoteListingTasks.set(root, task);
        }
        if (emitPartial) { task.listeners.add(emitPartial); }
        let loaded: { branches: RemoteHead[]; errors: string[] } | undefined;
        try { loaded = await task.promise; }
        finally { if (emitPartial) { task.listeners.delete(emitPartial); } }
        if (superseded()) {
          this.ports.logger.debug('remote-branches', '远程分支读取完成但请求已过期，不写入缓存', { repo: repoName, query, page });
          listSpan.end({ superseded: true });
          return empty;
        }
        if (!loaded) {
          this.ports.logger.info('remote-branches', '读取远程分支已停止', { repo: repoName });
          if (entry) {
            // 增量同步被停止时保留上一次成功加载的分支列表。
            const localResult = await localTask;
            if (!superseded() && localResult.names) {
              listSpan.end({ stopped: true });
              return this.toPage(entry.branches, localResult.names, ['Stopped.', ...entry.errors], query, page, pageSize);
            }
          }
          listSpan.end({ stopped: true });
          return { branches: [], errors: ['Stopped.'], page, pageSize, total: 0, hasMore: false, query };
        }
        entry = { at: Date.now(), ...loaded };
        this.remoteBranchCache.set(root, entry);
      }
      const localResult = await localTask;
      if (!localResult.names) { throw localResult.error; }
      const localNames = localResult.names;
      if (superseded()) {
        this.ports.logger.debug('remote-branches', '丢弃已被新请求取代的分支查询', { repo: repoName, query, page });
        listSpan.end({ superseded: true });
        return empty;
      }
      if (!entry) {
        listSpan.end({ total: 0, returned: 0, errors: 0 });
        return empty;
      }
      const result = this.toPage(entry.branches, localNames, entry.errors, query, page, pageSize);
      listSpan.end({ total: result.total, returned: result.branches.length, errors: result.errors.length });
      return result;
    } catch (error) {
      listSpan.fail(error, { repo: repoName, query, page });
      throw error;
    }
  }

  private deliverPartial(onPartial: RemoteBranchPartial, page: RemoteBranchPage): void {
    try { onPartial(page); }
    catch (error) { this.ports.logger.warn('remote-branches', '发送远程分支中间结果失败', { error: describe(error) }); }
  }

  private toPage(branches: readonly RemoteHead[], localNames: ReadonlySet<string>, errors: readonly string[], query: string, page: number, pageSize: number): RemoteBranchPage {
    const needle = query.toLowerCase();
    const filtered = branches.filter(branch => !needle || branch.name.toLowerCase().includes(needle));
    const total = filtered.length;
    const start = (page - 1) * pageSize;
    const pageItems = filtered.slice(start, start + pageSize).map(branch => ({
      remote: branch.remote, name: branch.name, oid: branch.oid, updatedAt: branch.updatedAt ?? 0, local: localNames.has(branch.name)
    }));
    return { branches: pageItems, errors: [...errors], page, pageSize, total, hasMore: start + pageItems.length < total, query };
  }

  async pullTrackingBranch(repo: Repository, remote: string, branch: string): Promise<void> {
    const invalid = validateBranchName(branch);
    if (invalid) { throw new Error(invalid); }
    if (!repo.remotes.some(entry => entry.name === remote)) {
      throw new Error(`${repo.name} no longer has the remote ${remote}.`);
    }
    if (repo.local.some(ref => ref.name === branch)) {
      throw new Error(`${branch} already exists locally in ${repo.name}.`);
    }
    const trackingRef = `refs/remotes/${remote}/${branch}`;
    await this.ports.executeGit(repo.root, ['fetch', '--no-tags', '--no-recurse-submodules', '--', remote, `+refs/heads/${branch}:${trackingRef}`], false, branch);
    await this.ports.executeGit(repo.root, ['branch', '--track', branch, trackingRef], false, branch);
  }

  async pullRemoteBranch(root: string, remote: string, branch: string): Promise<void> {
    const current = await snapshot(root);
    try { await this.pullTrackingBranch(current, remote, branch); }
    finally {
      // 保留远程列表缓存，后续刷新只需增量同步；本地标记由每次查询实时读取本地分支得出。
      await this.ports.refresh(root);
    }
  }

  async pullRemoteBranchResult(root: string, remote: string, branch: string): Promise<{ ok: boolean; error?: string }> {
    const repoName = basename(root);
    try {
      const current = await snapshot(root);
      await this.pullTrackingBranch(current, remote, branch);
      this.ports.logger.info('pull-remote', '已拉取远程分支并创建跟踪本地分支', { repo: repoName, remote, branch });
      return { ok: true };
    } catch (error) {
      const message = describe(error);
      this.ports.logger.error('pull-remote', '拉取远程分支失败', { repo: repoName, remote, branch, error: message });
      return { ok: false, error: message };
    } finally {
      await this.ports.refresh(root);
    }
  }
}
