import * as vscode from 'vscode';
import type { Logger } from '../logging/log';

export type CommandRegistrar = <Args extends unknown[]>(name: string, run: (...args: Args) => Promise<unknown>) => vscode.Disposable;

// 所有 superCat 命令统一加日志、错误上报和停用保护；命令名本身仍由调用方决定。
export function createCommandRegistrar(logger: Logger, isDisposed: () => boolean, report: (error: unknown) => void): CommandRegistrar {
  return <Args extends unknown[]>(name: string, run: (...args: Args) => Promise<unknown>) => {
    return vscode.commands.registerCommand(`superCat.${name}`, async (...args: Args) => {
      const span = logger.begin('command', `执行命令 superCat.${name}`);
      try {
        const result = await run(...args);
        span.end();
        return result;
      } catch (error) {
        span.fail(error);
        if (!isDisposed()) { report(error); }
      }
    });
  };
}
