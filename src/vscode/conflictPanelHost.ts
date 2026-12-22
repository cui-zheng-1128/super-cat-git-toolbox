import * as vscode from 'vscode';
import { ConflictPanel } from '../features/conflicts/conflictPage';
import type {
  ConflictAbortResult, ConflictApplyResult, ConflictContinueResult, ConflictDecisionResult, ConflictDetailResult, ConflictFileRequestDto,
  ConflictFileUpdateResult, ConflictListResult, DiscardFileRequestDto, DiscardHunkRequestDto, ResolveHunkRequestDto,
  ResolveWholeFileRequestDto
} from '../core/conflicts';
import { describe, type Logger } from '../logging/log';

export type ConflictPanelHostPorts = {
  extensionUri: vscode.Uri;
  logger: Logger;
  isDisposed: () => boolean;
  refreshWorkspace: () => Promise<void>;
};

// 冲突编辑器面板的创建、协议转发和文件变化通知都封装在 VS Code 适配层。
export class ConflictPanelHost {
  private panel: ConflictPanel | undefined;

  constructor(private readonly ports: ConflictPanelHostPorts) {}

  get isOpen(): boolean {
    return !!this.panel;
  }

  open(root?: string): void {
    if (this.ports.isDisposed()) { return; }
    if (this.panel) { this.panel.reveal(root); return; }
    const { logger } = this.ports;
    this.panel = new ConflictPanel(this.ports.extensionUri, {
      listRepos: async () => {
        const result = await vscode.commands.executeCommand<ConflictListResult | undefined>('superCat.conflictListResult');
        return result ?? { ok: false, error: 'Could not read conflicts.' };
      },
      reloadRepos: async () => {
        if (this.ports.isDisposed()) { return { ok: false, error: 'The extension is no longer active.' }; }
        try {
          // 重新加载会执行与“拉取远程分支”页面相同的工作区仓库重新扫描。
          await this.ports.refreshWorkspace();
        } catch (error) {
          return { ok: false, error: describe(error) };
        }
        const result = await vscode.commands.executeCommand<ConflictListResult | undefined>('superCat.conflictListResult');
        return result ?? { ok: false, error: 'Could not read conflicts.' };
      },
      readRepo: async (repoId: string) => {
        const result = await vscode.commands.executeCommand<ConflictListResult | undefined>('superCat.conflictRepoResult', repoId);
        return result ?? { ok: false, error: 'Could not read the conflict repository.' };
      },
      readDetail: async (repoId: string) => {
        const result = await vscode.commands.executeCommand<ConflictDetailResult | undefined>('superCat.conflictDetailResult', repoId);
        return result ?? { ok: false, error: 'Could not read the conflict details.' };
      },
      readFile: async (request: ConflictFileRequestDto) => {
        const result = await vscode.commands.executeCommand<ConflictFileUpdateResult | undefined>('superCat.conflictFileResult', request);
        return result ?? { ok: false, error: 'Could not read the conflict file.' };
      },
      chooseHunk: async (request: ResolveHunkRequestDto) => {
        const result = await vscode.commands.executeCommand<ConflictDecisionResult | undefined>('superCat.conflictChooseHunkResult', request);
        return result ?? { ok: false, error: 'Could not record the conflict decision.' };
      },
      discardHunk: async (request: DiscardHunkRequestDto) => {
        const result = await vscode.commands.executeCommand<ConflictFileUpdateResult | undefined>('superCat.conflictDiscardHunkResult', request);
        return result ?? { ok: false, error: 'Could not discard the conflict decision.' };
      },
      discardFile: async (request: DiscardFileRequestDto) => {
        const result = await vscode.commands.executeCommand<ConflictFileUpdateResult | undefined>('superCat.conflictDiscardFileResult', request);
        return result ?? { ok: false, error: 'Could not restore the conflicted file.' };
      },
      chooseWholeFile: async (request: ResolveWholeFileRequestDto) => {
        const result = await vscode.commands.executeCommand<ConflictDecisionResult | undefined>('superCat.conflictChooseWholeFileResult', request);
        return result ?? { ok: false, error: 'Could not record the file version choice.' };
      },
      continueOperation: async (repoId: string) => {
        const result = await vscode.commands.executeCommand<ConflictContinueResult | undefined>('superCat.conflictContinueResult', repoId);
        return result ?? { ok: false, error: 'Could not continue the operation.' };
      },
      applyResolutions: async (repoId: string) => {
        const result = await vscode.commands.executeCommand<ConflictApplyResult | undefined>('superCat.conflictApplyResult', repoId);
        return result ?? { ok: false, error: 'Could not stage the resolved conflicts.' };
      },
      abortOperation: async (repoId: string) => {
        const result = await vscode.commands.executeCommand<ConflictAbortResult | undefined>('superCat.conflictAbortResult', repoId);
        return result ?? { ok: false, error: 'Could not abort the operation.' };
      },
      openEditor: async (repoId, path) => {
        await vscode.commands.executeCommand('superCat.conflictOpenFile', repoId, path);
      },
      onDispose: () => { this.panel = undefined; },
      logger
    });
    if (root) { this.panel.reveal(root); }
  }

  sync(): void {
    this.panel?.sync();
  }

  notifyFileChanged(root: string, path: string): void {
    this.panel?.notifyFileChanged(root, path);
  }

  dispose(): void {
    this.panel?.dispose();
    this.panel = undefined;
  }
}
