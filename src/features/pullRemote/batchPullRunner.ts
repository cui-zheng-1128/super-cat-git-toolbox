export type PullTargetKey = { repoId: string; remote: string; name: string };
export type PullTargetResult = { ok: boolean; error?: string };

export type PullBatchProgress<T extends PullTargetKey> =
  | { status: 'running'; target: T }
  | { status: 'done'; target: T }
  | { status: 'error'; target: T; error: string };

export type PullBatchOutcome<T extends PullTargetKey> = {
  completed: T[];
  failed: (T & { error: string })[];
  stopped: boolean;
};

// 同一仓库保持串行，不同仓库并行；该用例只负责编排，不接触 VS Code 或 Webview。
export async function runPullBatch<T extends PullTargetKey>(options: {
  targets: readonly T[];
  maxConcurrency?: number;
  isStopped?: () => boolean;
  pull: (target: T) => Promise<PullTargetResult>;
  onProgress: (progress: PullBatchProgress<T>) => void;
}): Promise<PullBatchOutcome<T>> {
  const groups = new Map<string, T[]>();
  for (const target of options.targets) {
    const group = groups.get(target.repoId) ?? [];
    group.push(target);
    groups.set(target.repoId, group);
  }
  const queue = [...groups.values()];
  const completed: T[] = [];
  const failed: (T & { error: string })[] = [];
  let stopped = false;
  const isStopped = () => {
    if (options.isStopped?.()) { stopped = true; }
    return stopped;
  };
  const runTarget = async (target: T) => {
    options.onProgress({ status: 'running', target });
    let result: PullTargetResult;
    try { result = await options.pull(target); }
    catch (error) { result = { ok: false, error: error instanceof Error ? error.message : String(error) }; }
    if (result.ok) {
      completed.push(target);
      options.onProgress({ status: 'done', target });
    } else {
      const error = result.error || 'Pull failed.';
      failed.push({ ...target, error });
      options.onProgress({ status: 'error', target, error });
    }
  };
  const worker = async () => {
    while (queue.length) {
      if (isStopped()) { return; }
      const group = queue.shift()!;
      for (const target of group) {
        if (isStopped()) { return; }
        await runTarget(target);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(options.maxConcurrency ?? 4, queue.length) }, () => worker()));
  return { completed, failed, stopped };
}
