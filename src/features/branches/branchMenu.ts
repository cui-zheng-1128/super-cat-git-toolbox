import type { Node } from '../../treeModel';
import type { BranchMenuItem } from '../../webview';

export type CommitMenuCapabilities = {
  showCherryPick: boolean;
  canCherryPick: boolean;
  canReset: boolean;
};

export type BranchMenuCapabilities = {
  isDefaultBranch: boolean;
  canShowPullRequests: boolean;
  canOpenRemoteWorkflow: boolean;
  canFetchAll: boolean;
  canMerge: boolean;
  canAddBranchRepos: boolean;
  canDeleteRepositoryBranch: boolean;
  canDeleteBranchEverywhere: boolean;
  commit?: CommitMenuCapabilities;
  commitMessage?: string;
};

export function normalizedCommitMessage(message: string | undefined): string {
  return (message ?? '').replace(/\r\n?/g, '\n').replace(/\n+$/, '');
}

// 分支与提交行的右键菜单只消费能力判定结果，不直接读取仓库或树状态。
export function buildBranchMenu(node: Node, capabilities: BranchMenuCapabilities): BranchMenuItem[] {
  const context = node.context ?? '';
  if (context.startsWith('catBranch')) {
    const primary: BranchMenuItem = capabilities.isDefaultBranch
      ? { id: 'fetchAllFromRemote', label: 'Fetch All from Remote', enabled: capabilities.canFetchAll, separatorAfter: true }
      : { id: 'showPullRequests', label: 'View Pull Requests', enabled: capabilities.canShowPullRequests, separatorAfter: true };
    return [
      primary,
      { id: 'copyBranchName', label: 'Copy Branch Name', enabled: !!node.label, separatorAfter: true },
      { id: 'addBranchRepos', label: 'Add to Repositories…', enabled: capabilities.canAddBranchRepos },
      { id: 'deleteBranchEverywhere', label: 'Delete Branch Everywhere…', enabled: capabilities.canDeleteBranchEverywhere, danger: true }
    ];
  }
  if (context.startsWith('catRepo')) {
    const primary: BranchMenuItem = capabilities.isDefaultBranch
      ? { id: 'viewRemoteWorkflow', label: 'View Remote Workflow', enabled: capabilities.canOpenRemoteWorkflow, separatorAfter: true }
      : { id: 'showRepoPullRequest', label: 'View Pull Request', enabled: capabilities.canShowPullRequests, separatorAfter: true };
    const items: BranchMenuItem[] = [primary];
    if (capabilities.canMerge) { items.push({ id: 'git.merge', label: 'Merge into Current Branch…', enabled: true }); }
    items.push({ id: 'git.deleteBranch', label: 'Delete Branch Here…', enabled: capabilities.canDeleteRepositoryBranch, danger: true });
    return items;
  }
  if (context.includes(':uncommitted')) {
    return [
      { id: 'commitAll', label: 'Commit All…', enabled: true },
      { id: 'revertAll', label: 'Discard All Changes…', enabled: true, danger: true }
    ];
  }
  if (context.includes(':committed')) {
    const commit = capabilities.commit;
    if (!commit) { return []; }
    const message = normalizedCommitMessage(capabilities.commitMessage);
    const items: BranchMenuItem[] = [
      { id: 'copyCommitMessage', label: 'Copy Commit Message', enabled: !!message, separatorAfter: true }
    ];
    if (commit.showCherryPick) {
      items.push({ id: 'git.cherryPick', label: 'Cherry Pick to Current Branch', enabled: commit.canCherryPick });
    }
    items.push(
      { id: 'resetSoft', label: 'Reset Soft to Here…', enabled: commit.canReset },
      { id: 'resetHard', label: 'Reset Hard to Here…', enabled: commit.canReset, danger: true }
    );
    return items;
  }
  return [];
}
