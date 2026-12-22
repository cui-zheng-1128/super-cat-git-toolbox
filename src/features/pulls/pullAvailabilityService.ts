import { mapLimited, type Repository } from '../../core/git';
import { GithubClient, type GithubClientCache, resolveBranchSource } from '../../core/github';
import { describe, type Logger } from '../../logging/log';
import type { Node, Scope } from '../../treeModel';
import { queryOpenPulls } from './pullQuery';

export type PullAvailabilityPorts = {
  logger: Logger;
  githubCache: GithubClientCache;
  findRepository: (root: string) => Repository | undefined;
  isDisposed: () => boolean;
  silentGithubToken: () => Promise<string | undefined>;
  cancellable: <T>(key: string, run: (signal: AbortSignal) => Promise<T>) => Promise<T | undefined>;
};

export function availabilityKey(scope: Scope): string {
  return `${scope.root}\0${scope.branch ?? ''}`;
}

// 维护分支是否存在开放 PR 的可用性缓存，并在选中行时按需做静默预检。
export class PullAvailabilityService {
  private readonly availability = new Map<string, boolean>();
  private readonly loading = new Set<string>();

  constructor(private readonly ports: PullAvailabilityPorts) {}

  clear(): void {
    this.availability.clear();
  }

  set(key: string, available: boolean): void {
    this.availability.set(key, available);
  }

  enabled(scopes: readonly Scope[]): boolean {
    if (!scopes.length) { return false; }
    const states = scopes.map(scope => this.availability.get(availabilityKey(scope)));
    return states.some(state => state === true) || states.some(state => state === undefined);
  }

  private branchHasGithubRemote(scope: Scope): boolean {
    const repo = this.ports.findRepository(scope.root);
    const ref = repo?.local.find(entry => entry.name === scope.branch);
    if (!repo || !ref) { return false; }
    try { resolveBranchSource(repo, ref); return true; }
    catch { return false; }
  }

  prEnabled(scopes: readonly Scope[]): boolean {
    const candidates = scopes.filter(scope => this.branchHasGithubRemote(scope));
    return candidates.length > 0 && this.enabled(candidates);
  }

  async prepare(node: Node): Promise<void> {
    const { logger } = this.ports;
    if (!node.context?.startsWith('catBranch') && !node.context?.startsWith('catRepo')) { return; }
    const scopes = node.scopes ?? [];
    const pending = scopes.filter(scope => !this.availability.has(availabilityKey(scope)) && !this.loading.has(availabilityKey(scope)));
    if (!pending.length) { return; }
    const sources = pending.flatMap(scope => {
      const repo = this.ports.findRepository(scope.root);
      const ref = repo?.local.find(entry => entry.name === scope.branch);
      if (!repo || !ref) { return []; }
      try { return [{ repo, source: resolveBranchSource(repo, ref), key: availabilityKey(scope) }]; }
      catch { this.availability.set(availabilityKey(scope), false); return []; }
    });
    if (!sources.length) { return; }
    // 在等待静默会话之前占位，避免同一分支在会话解析期间被重复预取。
    for (const { key } of sources) { this.loading.add(key); }
    try {
      const token = await this.ports.silentGithubToken();
      if (!token || this.ports.isDisposed()) { logger.debug('pr-availability', '没有静默会话，跳过 PR 可用性检查', { branches: sources.length }); return; }
      const span = logger.begin('pr-availability', '检查 PR 可用性', { branches: sources.length }, 'debug');
      let availableCount = 0;
      try {
        const finished = await this.ports.cancellable('superCat.loadingPulls', async signal => {
          const client = new GithubClient(token, signal, logger, this.ports.githubCache, 'prefetch');
          await mapLimited(sources, 3, async ({ repo, source, key }) => {
            try {
              const result = await queryOpenPulls(client, source, signal, true);
              if (result.issues.length) {
                logger.warn('pr-availability', '检查 PR 可用性失败', { repo: repo.name, branch: source.branch, error: result.issues.join(' | ') });
                return;
              }
              const found = result.pulls.length > 0;
              if (found) { availableCount++; }
              this.availability.set(key, found);
            } catch (error) {
              signal.throwIfAborted();
              logger.warn('pr-availability', '检查 PR 可用性失败', { repo: repo.name, branch: source.branch, error: describe(error) });
            }
          });
          return true;
        });
        if (finished) {
          span.end({ available: availableCount, checked: sources.length });
        } else {
          span.debug('PR 可用性检查已停止', { available: availableCount });
          span.end({ stopped: true, available: availableCount });
        }
      } catch (error) {
        span.fail(error);
        throw error;
      }
    } finally {
      for (const { key } of sources) { this.loading.delete(key); }
    }
  }
}
