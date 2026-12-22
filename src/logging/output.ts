import * as vscode from 'vscode';
import { createLogger, normalizeLogLevel, type Logger, type LogLevel } from './log';

export type ExtensionLogging = {
  logger: Logger;
  output: vscode.OutputChannel;
  readonly level: LogLevel;
  applyConfiguration(): void;
};

// VS Code 输出通道和配置监听都封装在日志层，业务模块只接收 Logger。
export function createExtensionLogging(name = "Super Cat's Git Toolbox"): ExtensionLogging {
  const output = vscode.window.createOutputChannel(name);
  let level = normalizeLogLevel(vscode.workspace.getConfiguration('superCat').get<string>('logLevel', 'info'));
  const logger = createLogger(output, () => level);
  return {
    logger,
    output,
    get level() { return level; },
    applyConfiguration() {
      level = normalizeLogLevel(vscode.workspace.getConfiguration('superCat').get<string>('logLevel', 'info'));
      logger.info('config', '日志级别已更新', { level });
    }
  };
}
