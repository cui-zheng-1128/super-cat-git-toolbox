import * as vscode from 'vscode';
import type { Logger } from '../logging/log';
import { PullBranchesPanel, type PullPageBranchResult, type PullPageRepo, type PullPageTarget } from '../features/pullRemote/pullPage';

export type PullPanelHostPorts = {
  extensionUri: vscode.Uri;
  logger: Logger;
  isDisposed: () => boolean;
  getRepos: () => PullPageRepo[];
  refreshRepos: () => Promise<PullPageRepo[]>;
  findRepoRoot: (repoId: string) => string | undefined;
};

// 拉取远程分支页面只负责协议转发，仓库定位和命令执行由宿主提供。
export class PullPanelHost {
  private panel: PullBranchesPanel | undefined;

  constructor(private readonly ports: PullPanelHostPorts) {}

  open(): void {
    if (this.ports.isDisposed()) { return; }
    if (this.panel) { this.panel.reveal(); return; }
    this.panel = new PullBranchesPanel(this.ports.extensionUri, {
      getRepos: this.ports.getRepos,
      refreshRepos: this.ports.refreshRepos,
      loadBranches: async (repoId, request, onPartial) => {
        const fallback = { branches: [], page: request.page, pageSize: request.pageSize, total: 0, hasMore: false, query: request.query };
        const root = this.ports.findRepoRoot(repoId);
        if (!root) { return { ...fallback, errors: ['This repository is no longer available.'] }; }
        const result = await vscode.commands.executeCommand<PullPageBranchResult | undefined>('superCat.listRemoteBranches', root, {
          query: request.query, page: request.page, pageSize: request.pageSize, refresh: request.refresh, onPartial
        });
        return result ?? { ...fallback, errors: ['Remote branches are not available.'] };
      },
      pullTarget: async (target: PullPageTarget) => {
        const root = this.ports.findRepoRoot(target.repoId);
        if (!root) { return { ok: false, error: 'This repository is no longer available.' }; }
        const result = await vscode.commands.executeCommand<{ ok: boolean; error?: string } | undefined>('superCat.git.pullRemoteBranchResult',
          { root, remote: target.remote, branch: target.name });
        return result ?? { ok: false, error: 'Pull failed.' };
      },
      onDispose: () => { this.panel = undefined; },
      logger: this.ports.logger
    });
  }

  syncRepos(): void {
    this.panel?.syncRepos();
  }

  dispose(): void {
    this.panel?.dispose();
    this.panel = undefined;
  }
}
