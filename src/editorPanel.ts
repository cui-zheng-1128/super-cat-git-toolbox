import type * as vscode from 'vscode';
import { describe, type Logger } from './logging/log';
import { createPageWebviewPanel, type WebviewPage } from './webviewHtml';

export type EditorPanelOptions = {
  onDispose: () => void;
  logger: Logger;
};

type EditorPanelConfig = {
  viewType: string;
  title: string;
  page: WebviewPage;
  logTag: string;
  createdLog: string;
  disposedLog: string;
};

// 两个编辑器面板共用创建、消息订阅、日志发送与销毁流程；各页面只保留自己的消息处理与错误反馈。
export abstract class EditorWebviewPanel<TOptions extends EditorPanelOptions> implements vscode.Disposable {
  protected readonly panel: vscode.WebviewPanel;
  protected readonly options: TOptions;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly logTag: string;
  private readonly disposedLog: string;
  protected ready = false;
  protected disposed = false;

  constructor(extensionUri: vscode.Uri, options: TOptions, config: EditorPanelConfig) {
    this.options = options;
    this.logTag = config.logTag;
    this.disposedLog = config.disposedLog;
    this.panel = createPageWebviewPanel(extensionUri, config.viewType, config.title, config.page);
    this.options.logger.info(this.logTag, config.createdLog);
    this.disposables.push(this.panel.webview.onDidReceiveMessage((message: unknown) => {
      void this.receive(message).catch(error => {
        const detail = describe(error);
        this.options.logger.error(this.logTag, '处理页面消息失败', { error: detail });
        if (!this.disposed) { this.onReceiveError(detail); }
      });
    }));
    this.panel.onDidDispose(() => this.dispose());
  }

  protected abstract receive(raw: unknown): Promise<void>;

  protected abstract onReceiveError(error: string): void;

  protected post(message: Record<string, unknown>): void {
    if (this.disposed) { return; }
    this.options.logger.debug(this.logTag, '发送页面消息', { type: typeof message.type === 'string' ? message.type : '' });
    void this.panel.webview.postMessage(message);
  }

  dispose(): void {
    if (this.disposed) { return; }
    this.disposed = true;
    this.options.logger.info(this.logTag, this.disposedLog);
    for (const disposable of this.disposables) { disposable.dispose(); }
    this.disposables.length = 0;
    this.panel.dispose();
    this.options.onDispose();
  }
}
