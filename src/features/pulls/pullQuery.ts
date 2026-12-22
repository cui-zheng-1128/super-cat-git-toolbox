import { type BranchSource, type GithubClient, matchesSource, type PullRequest } from '../../core/github';
import { describe } from '../../logging/log';

// 可用性检查只需要知道是否存在，找到后立即停止；完整列表则并行查询 fork 当前仓库与父仓库。
export async function queryOpenPulls(client: GithubClient, source: BranchSource, signal: AbortSignal, stopOnMatch: boolean): Promise<{ pulls: PullRequest[]; issues: string[] }> {
  const targets = await client.targets(source.repository);
  const current = { ...source, repository: targets[0] };
  const pulls: PullRequest[] = [];
  const issues: string[] = [];
  if (stopOnMatch) {
    for (const target of targets) {
      try {
        for (const pr of await client.pulls(target, 'open', current)) {
          if (matchesSource(pr, current)) { pulls.push(pr); }
        }
      } catch (error) {
        signal.throwIfAborted();
        issues.push(`${target.key}: ${describe(error)}`);
      }
      if (pulls.length) { break; }
    }
    return { pulls, issues };
  }
  const results = await Promise.all(targets.map(async target => {
    try {
      return { target, matches: (await client.pulls(target, 'open', current)).filter(pr => matchesSource(pr, current)) };
    } catch (error) {
      signal.throwIfAborted();
      return { target, error: describe(error) };
    }
  }));
  for (const result of results) {
    if ('error' in result) { issues.push(`${result.target.key}: ${result.error}`); }
    else { pulls.push(...result.matches); }
  }
  return { pulls, issues };
}
