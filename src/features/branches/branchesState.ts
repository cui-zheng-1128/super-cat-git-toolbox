import type { FileIconDescriptor } from '../../fileIcons';
import type { Node, TreeReader } from '../../treeModel';
import type { BranchesState, RepoDto, RepoOutcome, TimelineRowDto } from '../../webview';

export type TimelineEntry = {
  id: string; key: string; root: string; branch: string; commits: Node[]; uncommitted?: Node; uncommittedLoaded: boolean;
};

export type BranchStateSources = {
  tree: TreeReader;
  fileIcons: {
    resolveFile(name: string, languageId?: string): FileIconDescriptor | undefined;
    resolveFolder(name: string, expanded: boolean): FileIconDescriptor | undefined;
  };
  timelineCache: ReadonlyMap<string, TimelineEntry>;
  loadingIds: ReadonlySet<string>;
  outcomeScopes?: ReadonlyMap<string, RepoOutcome>;
  selectedId?: string;
  defaultBranch: string;
  hasRepositories: boolean;
};

export function scopeResultKey(root: string, branch: string): string {
  return `${root}\0${branch}`;
}

function changeTone(change: { status: string; untracked?: boolean }): 'added' | 'modified' | 'deleted' | undefined {
  const code = change.status.charAt(0);
  if (change.untracked || code === 'A' || code === 'C' || code === '?') { return 'added'; }
  if (code === 'M' || code === 'R' || code === 'T') { return 'modified'; }
  if (code === 'D') { return 'deleted'; }
  return undefined;
}

function rowDto(sources: BranchStateSources, node: Node, repo: RepoDto, depth: number): TimelineRowDto {
  const context = node.context ?? '';
  if (context.startsWith('catCommit:')) {
    const expanded = sources.tree.isExpandedId(node.id);
    return {
      id: node.id, kind: 'commit', label: node.label, description: node.description, tooltip: node.tooltip,
      expanded, fullyExpanded: expanded && sources.tree.allFoldersExpanded(node.children ?? []),
      commitOid: node.commitOid, latest: !!node.latest,
      uncommitted: context.includes(':uncommitted'), current: context.includes(':current')
    };
  }
  if (node.children?.length) {
    const expanded = sources.tree.isExpandedId(node.id);
    return {
      id: node.id, kind: 'folder', label: node.label, tooltip: node.tooltip,
      indent: depth, ownerId: repo.id, expanded,
      folderIcon: sources.fileIcons.resolveFolder(node.folderName ?? node.label, expanded)
    };
  }
  if (node.diff) {
    const change = node.diff.change;
    return {
      id: node.id, kind: 'file', label: node.label, tooltip: node.tooltip,
      indent: depth, ownerId: repo.id, status: change.status, tone: changeTone(change),
      path: change.path, oldPath: change.oldPath, untracked: !!change.untracked,
      canOpen: !change.status.startsWith('D'), canRevert: true,
      fileIcon: sources.fileIcons.resolveFile(node.label, node.languageId)
    };
  }
  return {
    id: node.id, kind: 'notice', label: node.label, description: node.description, tooltip: node.tooltip,
    indent: depth, loading: !!node.icon?.includes('loading')
  };
}

function flattenRows(sources: BranchStateSources, children: readonly Node[], depth: number, repo: RepoDto, out: TimelineRowDto[]): void {
  for (const child of children) {
    out.push(rowDto(sources, child, repo, depth));
    if (child.children?.length && sources.tree.isExpandedId(child.id)) {
      flattenRows(sources, child.children, depth + 1, repo, out);
    }
  }
}

function repoDto(sources: BranchStateSources, node: Node): RepoDto {
  const scope = node.scopes?.[0];
  const context = node.context ?? '';
  const entry = sources.timelineCache.get(node.id);
  const expanded = sources.tree.isExpandedId(node.id);
  const dto: RepoDto = {
    id: node.id, root: scope?.root ?? '', name: node.label,
    description: node.description, current: context.includes(':current'), dirty: context.includes(':dirty'),
    upstream: context.includes(':upstream'), deletable: context.includes(':deletable'),
    canCheckout: context.includes(':checkout'), canPull: context.includes(':pull'), expanded,
    loading: sources.loadingIds.has(node.id),
    outcome: scope?.branch ? sources.outcomeScopes?.get(scopeResultKey(scope.root, scope.branch)) : undefined,
    timelineKey: entry?.key || undefined,
    folderIcon: sources.fileIcons.resolveFolder(node.label, expanded), rows: []
  };
  for (const child of node.children ?? []) {
    dto.rows.push(rowDto(sources, child, dto, 1));
    if (child.context?.startsWith('catCommit') && sources.tree.isExpandedId(child.id) && child.children?.length) {
      flattenRows(sources, child.children, 1, dto, dto.rows);
    }
  }
  return dto;
}

export function createBranchesState(sources: BranchStateSources): BranchesState {
  const branches: BranchesState['branches'] = [];
  const issues: BranchesState['issues'] = [];
  for (const root of sources.tree.getRoots()) {
    if (root.context?.startsWith('catBranch')) {
      branches.push({
        id: root.id, name: root.label, description: root.description ?? '',
        default: root.label === sources.defaultBranch, hasCurrent: root.context.includes(':current'),
        deletable: root.context.includes(':deletable'),
        addable: root.context.includes(':addable'), expanded: sources.tree.isExpandedId(root.id),
        repos: (root.children ?? []).filter(child => child.context?.startsWith('catRepo')).map(child => repoDto(sources, child))
      });
    } else {
      issues.push({ id: root.id, label: root.label, tooltip: root.tooltip });
    }
  }
  return {
    defaultBranch: sources.defaultBranch, branches, issues, selectedId: sources.selectedId,
    emptyMessage: !sources.hasRepositories && !issues.length ? 'No Git worktrees found in the workspace.' : undefined
  };
}
