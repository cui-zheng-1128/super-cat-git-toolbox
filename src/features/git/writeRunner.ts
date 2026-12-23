import { readOperationState } from '../../core/conflicts';
import { GitCommandError, runGit, unmergedEntries, type RunGitOptions } from '../../core/git';
import { getNativeGit, type NativeGit } from '../../core/nativeGit';
import { describe, type Logger, type LogSpan } from '../../logging/log';

export type WriteRunnerPorts = {
  logger: Logger;
  refresh(root?: string): Promise<void>;
  track<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T | undefined>;
  notifySuccess?: (root: string, branch?: string) => void;
};

export type NativeWriteOutcome = 'done' | 'conflict' | 'stopped' | 'unavailable';
export type WriteOutcome = 'done' | 'conflict' | 'stopped';

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

// 写操作统一经过这里：记录日志跨度、响应取消、结束后刷新视图。刷新失败不会覆盖原始的 Git 错误。
export class GitWriteRunner {
  constructor(private readonly ports: WriteRunnerPorts) {}

  private async refreshAfterWrite(cwd?: string): Promise<void> {
    const refreshSpan = this.ports.logger.begin('git-write', '命令后刷新视图', { cwd }, 'debug');
    try { await this.ports.refresh(cwd); refreshSpan.end(); }
    catch (error) { refreshSpan.fail(error); throw error; }
  }

  private async refreshAfterFailure(cwd: string): Promise<void> {
    try { await this.refreshAfterWrite(cwd); }
    catch (error) { this.ports.logger.warn('git-write', '命令后刷新视图失败，保留原始错误', { cwd, error: describe(error) }); }
  }

  private async trackedWrite<T>(options: {
    cwd: string;
    label: string;
    fields?: Record<string, unknown>;
    shouldRefresh: () => boolean;
    preserveResultOnRefreshFailure?: (value: T) => boolean;
    isSuccess?: (value: T) => boolean;
    branch?: string;
  }, run: (span: LogSpan) => Promise<T>): Promise<T> {
    const { cwd, label, fields, shouldRefresh, preserveResultOnRefreshFailure, isSuccess, branch } = options;
    const span = this.ports.logger.begin('git-write', label, fields);
    let result: T;
    try {
      result = await run(span);
    } catch (error) {
      span.fail(error);
      if (shouldRefresh()) { await this.refreshAfterFailure(cwd); }
      throw error;
    }
    if (shouldRefresh()) {
      try { await this.refreshAfterWrite(cwd); }
      catch (refreshError) {
        if (preserveResultOnRefreshFailure?.(result)) {
          this.ports.logger.warn('git-write', '命令后刷新视图失败，保留业务结果', { cwd, error: describe(refreshError) });
        } else {
          throw refreshError;
        }
      }
    }
    if (isSuccess?.(result)) { this.ports.notifySuccess?.(cwd, branch); }
    return result;
  }

  // 用于不在 GitWriteRunner 内执行的写操作（如还原文件）在收尾刷新时保留原始结果。
  async refreshSafely(cwd?: string): Promise<void> {
    try { await this.refreshAfterWrite(cwd); }
    catch (error) { this.ports.logger.warn('git-write', '刷新视图失败，保留操作结果', { cwd, error: describe(error) }); }
  }

  private async reportConflictStop(cwd: string, span: LogSpan, native: boolean): Promise<boolean> {
    const [state, stages] = await Promise.all([
      readOperationState(cwd).catch(() => undefined),
      unmergedEntries(cwd).catch(() => [])
    ]);
    if (!state || stages.length === 0) { return false; }
    const files = new Set(stages.map(entry => entry.path)).size;
    span.end({ conflict: true, kind: state.kind, files, ...(native ? { native: true } : {}) });
    this.ports.logger.info('conflict', 'Git 操作因冲突停止', { cwd, kind: state.kind, files });
    return true;
  }

  private trackNativeWrite(native: NativeGit, operation: (native: NativeGit) => Promise<boolean>): Promise<boolean | undefined> {
    return this.ports.track(async signal => {
      signal.throwIfAborted();
      return await operation(native);
    });
  }

  // 返回 true 表示 Git 命令已完成，false 表示用户停止或任务被取消；silent 用于组合命令中的中间步骤。
  async execute(cwd: string, args: string[], refresh = true, options: RunGitOptions & { silent?: boolean; branch?: string } = {}): Promise<boolean> {
    const { silent, branch, ...runOptions } = options;
    return await this.trackedWrite({
      cwd, label: `执行 git ${args[0] ?? ''}`, fields: { command: `git ${args.join(' ')}`, cwd },
      shouldRefresh: () => refresh, isSuccess: completed => completed && !silent, branch
    }, async span => {
      try {
        const output = await this.ports.track(signal => runGit(cwd, args, signal, runOptions));
        if (output === undefined) {
          span.info('Git 命令已停止');
        } else {
          const text = output.trimEnd();
          if (text) { span.output(text); }
        }
        span.end({ stopped: output === undefined });
        return output !== undefined;
      } catch (error) {
        if (error instanceof GitCommandError && error.output.trimEnd()) { span.output(error.output.trimEnd()); }
        throw error;
      }
    });
  }

  // 内置 Git 扩展管理该仓库时，将常用写操作交给它执行；返回 false 时回退到 runGit。
  async executeNative(label: string, cwd: string, refresh: boolean, operation: (native: NativeGit) => Promise<boolean>, notify = true, branch?: string): Promise<boolean> {
    const native = await getNativeGit(this.ports.logger);
    if (!native) { return false; }
    let handled = true;
    const outcome = await this.trackedWrite<'done' | 'fallback' | 'stopped'>({
      cwd, label: `内置 Git 扩展执行 ${label}`, fields: { cwd },
      shouldRefresh: () => refresh && handled, isSuccess: value => value === 'done' && notify, branch
    }, async span => {
      try {
        const result = await this.trackNativeWrite(native, operation);
        if (result === undefined) {
          span.info('Git 命令已停止');
          span.end({ stopped: true });
          return 'stopped';
        }
        if (!result) {
          handled = false;
          span.debug('内置 Git 扩展未管理该仓库，回退 git 子进程');
          span.end({ fallback: true });
          return 'fallback';
        }
        span.end({ native: true });
        return 'done';
      } catch (error) {
        if (isAbortError(error)) {
          span.info('Git 命令已停止');
          span.end({ stopped: true });
          return 'stopped';
        }
        throw error;
      }
    });
    return outcome !== 'fallback';
  }

  // 使用内置 Git 扩展执行可能因冲突停止的操作后，仍会检查真实的仓库状态。
  async runNativeConflictAware(cwd: string, label: string, operation: (native: NativeGit) => Promise<boolean>, branch?: string): Promise<NativeWriteOutcome> {
    const native = await getNativeGit(this.ports.logger);
    if (!native) { return 'unavailable'; }
    let handled = true;
    return await this.trackedWrite({
      cwd, label: `内置 Git 扩展执行 ${label}`, fields: { cwd },
      shouldRefresh: () => handled, preserveResultOnRefreshFailure: outcome => outcome === 'conflict',
      isSuccess: outcome => outcome === 'done', branch
    }, async span => {
      try {
        const result = await this.trackNativeWrite(native, operation);
        if (result === undefined) {
          span.info('Git 命令已停止');
          span.end({ stopped: true });
          return 'stopped';
        }
        if (!result) {
          handled = false;
          span.end({ fallback: true });
          return 'unavailable';
        }
        span.end({ native: true });
        return 'done';
      } catch (error) {
        if (isAbortError(error)) {
          span.info('Git 命令已停止');
          span.end({ stopped: true });
          return 'stopped';
        }
        if (await this.reportConflictStop(cwd, span, true)) { return 'conflict'; }
        throw error;
      }
    });
  }

  // 执行可能因冲突停下的写操作。Git 非零退出后先检查真实仓库状态，再决定是进入冲突处理页还是按普通错误抛出。
  async runConflictAware(cwd: string, args: string[], options: RunGitOptions = {}, branch?: string): Promise<WriteOutcome> {
    return await this.trackedWrite({
      cwd, label: `执行 git ${args[0] ?? ''}`, fields: { command: `git ${args.join(' ')}`, cwd },
      shouldRefresh: () => true, preserveResultOnRefreshFailure: outcome => outcome === 'conflict',
      isSuccess: outcome => outcome === 'done', branch
    }, async span => {
      try {
        const output = await this.ports.track(signal => runGit(cwd, args, signal, options));
        if (output === undefined) {
          span.info('Git 命令已停止');
          span.end({ stopped: true });
          return 'stopped';
        }
        const text = output.trimEnd();
        if (text) { span.output(text); }
        span.end();
        return 'done';
      } catch (error) {
        if (error instanceof GitCommandError && error.output.trimEnd()) { span.output(error.output.trimEnd()); }
        if (error instanceof GitCommandError && await this.reportConflictStop(cwd, span, false)) { return 'conflict'; }
        throw error;
      }
    });
  }
}
