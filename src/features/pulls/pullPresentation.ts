import { compareRunsNewestFirst, groupRunsByWorkflow, type FoundPull, type PullRequest, type WorkflowRun } from '../../core/github';
import type { Repository } from '../../core/git';
import { notice, type Node, type Scope, type TreeReader, type TreeWriter } from '../../treeModel';
import type { PullRequestsState, PullRowDto, PullRowTone } from '../../webview';

const pullStyles: Record<string, { icon: string }> = {
  open: { icon: 'git-pull-request' },
  draft: { icon: 'git-pull-request-draft' }
};

const runStyles: Record<string, { icon: string; color?: string }> = {
  success: { icon: 'pass', color: 'charts.green' },
  failure: { icon: 'error', color: 'charts.red' },
  timed_out: { icon: 'error', color: 'charts.red' },
  startup_failure: { icon: 'error', color: 'charts.red' },
  action_required: { icon: 'warning', color: 'charts.yellow' },
  running: { icon: 'sync~spin', color: 'charts.yellow' },
  other: { icon: 'circle-slash', color: 'disabledForeground' }
};

export const MAX_VISIBLE_WORKFLOW_RUNS = 3;
export const WORKFLOW_CACHE_TTL_MS = 10 * 60 * 1000;

export type WorkflowCacheEntry = {
  pr: PullRequest;
  runs: WorkflowRun[];
  loadedAt: number;
  loadedWorkflowIds: Set<number>;
};

export function pullTone(color?: string): PullRowTone | undefined {
  switch (color) {
    case 'charts.green': return 'green';
    case 'charts.red': return 'red';
    case 'charts.purple': return 'purple';
    case 'charts.yellow': return 'yellow';
    case 'disabledForeground': return 'muted';
    default: return undefined;
  }
}

export function repositoryNode(repo: Repository, id: string, children: Node[], description?: string, tooltip?: string): Node {
  return { id, label: repo.name, description, tooltip: tooltip ?? repo.root, icon: 'folder-opened', context: 'catPullRepo', children };
}

export function pullNode({ pr }: FoundPull, root: string): Node {
  const style = pullStyles[pr.state] ?? pullStyles.open;
  return {
    id: `pr:${root}:${pr.target.key}#${pr.number}`, label: `#${pr.number} ${pr.title}`,
    description: `→ ${pr.base} · ${pr.state}`,
    tooltip: `${pr.url}\n${pr.head.repository.key}:${pr.head.branch} → ${pr.target.key}:${pr.base}`,
    icon: style.icon, context: 'catPull', url: pr.url
  };
}

function padTwo(value: number): string {
  return String(value).padStart(2, '0');
}

export function formatRunTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) { return ''; }
  return `${date.getFullYear()}-${padTwo(date.getMonth() + 1)}-${padTwo(date.getDate())} ${padTwo(date.getHours())}:${padTwo(date.getMinutes())}:${padTwo(date.getSeconds())}`;
}

function runStateLabel(run: WorkflowRun): string {
  return run.status === 'completed' ? run.conclusion ?? 'completed' : run.status.replace('_', ' ');
}

export function plural(count: number, singular: string): string {
  return `${count} ${singular}${count === 1 ? '' : 's'}`;
}

export function runNode(parent: string, run: WorkflowRun): Node {
  const state = run.status !== 'completed' ? 'running' : run.conclusion ?? 'other';
  const style = runStyles[state] ?? runStyles.other;
  const result = runStateLabel(run);
  return {
    id: `${parent}:run:${run.id}`, label: `#${run.number}`,
    description: formatRunTime(run.createdAt),
    tooltip: `${run.name} · #${run.number}\n${result}\n${run.url}`,
    icon: style.icon, color: style.color, context: 'catRun', url: run.url
  };
}

export function createWorkflowGroupNode(parent: string, group: { workflowId: number; name: string; runs: readonly WorkflowRun[] }): Node {
  return {
    id: `${parent}:workflow:${group.workflowId}`, label: group.name,
    tooltip: `${group.name}\n${plural(group.runs.length, 'run')} on this branch.`,
    context: 'catWorkflow', workflowId: group.workflowId, runsLoaded: false
  };
}

export function workflowGroupNodes(parent: string, runs: readonly WorkflowRun[]): Node[] {
  return groupRunsByWorkflow(runs).map(group => createWorkflowGroupNode(parent, group));
}

export function pullRequestsTitle(scopes: readonly Scope[]): string {
  const branches = [...new Set(scopes.map(scope => scope.branch).filter((branch): branch is string => !!branch))];
  return branches.length ? `Pull Requests · ${branches.join(', ')}` : 'Pull Requests';
}

export function workflowGroupsOf(node: Node): Node[] {
  return (node.children ?? []).filter(child => child.context?.startsWith('catWorkflow'));
}

export function allWorkflowGroupsExpanded(tree: TreeReader, node: Node): boolean {
  const groups = workflowGroupsOf(node);
  return groups.length > 0 && groups.every(group => tree.isExpandedId(group.id));
}

export function updatePullNodeContext(tree: TreeReader, node: Node): void {
  const groups = workflowGroupsOf(node);
  node.context = !groups.length ? 'catPull' : allWorkflowGroupsExpanded(tree, node) ? 'catPull:groupsExpanded' : 'catPull:groupsCollapsed';
}

export function isPullNode(node: Node): boolean {
  return node.context === 'catPull' || !!node.context?.startsWith('catPull:');
}

export function createPullRequestsState(tree: TreeReader, message: string): PullRequestsState {
  const rows: PullRowDto[] = [];
  const addNotice = (node: Node, depth: number) => {
    const loading = !!node.icon && (node.icon.includes('spin') || node.icon === 'loading');
    rows.push({
      id: node.id, kind: 'notice', label: node.label, tooltip: node.tooltip, depth,
      loading, icon: loading ? undefined : 'info'
    });
  };
  const addRow = (node: Node, depth: number): void => {
    if (node.context === 'catPullRepo') {
      const expanded = tree.isExpandedId(node.id);
      rows.push({
        id: node.id, kind: 'repo', label: node.label, description: node.description, tooltip: node.tooltip,
        depth, expanded, icon: expanded ? 'folder-opened' : 'folder'
      });
      if (expanded) { for (const child of node.children ?? []) { addRow(child, depth + 1); } }
      return;
    }
    if (isPullNode(node)) {
      const groups = workflowGroupsOf(node);
      const expanded = tree.isExpandedId(node.id);
      const hasGroups = groups.length > 0;
      rows.push({
        id: node.id, kind: 'pr', label: node.label, description: node.description, tooltip: node.tooltip,
        depth, expanded, icon: node.icon, url: node.url,
        hasGroups, groupsExpanded: hasGroups && expanded && groups.every(group => tree.isExpandedId(group.id)),
        loaded: !!node.runsLoaded || hasGroups
      });
      if (expanded) { for (const child of node.children ?? []) { addRow(child, depth + 1); } }
      return;
    }
    if (node.context?.startsWith('catWorkflow')) {
      const expanded = tree.isExpandedId(node.id);
      rows.push({
        id: node.id, kind: 'workflow', label: node.label, description: node.description, tooltip: node.tooltip,
        depth, expanded, loading: !node.runsLoaded && (node.children?.length ?? 0) > 0
      });
      if (expanded) { for (const child of node.children ?? []) { addRow(child, depth + 1); } }
      return;
    }
    if (node.context?.startsWith('catRun')) {
      rows.push({
        id: node.id, kind: 'run', label: node.label, description: node.description, tooltip: node.tooltip,
        depth, icon: node.icon, tone: pullTone(node.color), url: node.url
      });
      return;
    }
    addNotice(node, depth);
  };
  for (const root of tree.getRoots()) { addRow(root, 0); }
  return { rows, message };
}

export function isWorkflowCacheFresh(entry: WorkflowCacheEntry, now = Date.now()): boolean {
  return now - entry.loadedAt < WORKFLOW_CACHE_TTL_MS;
}

export function cacheMatchesPull(entry: WorkflowCacheEntry, pr: PullRequest): boolean {
  return entry.pr.number === pr.number && entry.pr.target.key === pr.target.key
    && entry.pr.head.repository.key === pr.head.repository.key && entry.pr.head.branch === pr.head.branch;
}

export function runsForWorkflow(runs: readonly WorkflowRun[], workflowId: number): WorkflowRun[] {
  return runs.filter(run => run.workflowId === workflowId).sort(compareRunsNewestFirst);
}

export function workflowRunChildren(parentId: string, runs: readonly WorkflowRun[]): Node[] {
  const visible = [...runs].sort(compareRunsNewestFirst).slice(0, MAX_VISIBLE_WORKFLOW_RUNS);
  return visible.length ? visible.map(run => runNode(parentId, run)) : [notice(`${parentId}:none`, 'No runs')];
}

export function attachWorkflowRuns(header: Node, runs: readonly WorkflowRun[], workflowId: number): void {
  const own = runsForWorkflow(runs, workflowId);
  header.runsLoaded = true;
  header.context = 'catWorkflow';
  header.tooltip = `${header.label}\n${plural(own.length, 'run')} on this branch.`;
  header.children = workflowRunChildren(header.id, own);
}

export function restoreCachedWorkflows(tree: TreeReader, node: Node, entry: WorkflowCacheEntry): Node[] {
  node.runsLoaded = true;
  if (!entry.runs.length) {
    node.context = 'catPull';
    return [notice(`${node.id}:none`, 'No workflow runs')];
  }
  const groups = workflowGroupNodes(node.id, entry.runs);
  for (const group of groups) {
    if (group.workflowId !== undefined && entry.loadedWorkflowIds.has(group.workflowId)) {
      attachWorkflowRuns(group, entry.runs, group.workflowId);
    }
  }
  node.children = groups;
  updatePullNodeContext(tree, node);
  return groups;
}

export function setWorkflowGroups(tree: TreeWriter, node: Node, runs: readonly WorkflowRun[], entry?: WorkflowCacheEntry): void {
  node.runsLoaded = true;
  if (!runs.length) {
    node.context = 'catPull';
    tree.showChildren(node, [notice(`${node.id}:none`, 'No workflow runs')], true);
    return;
  }
  const groups = workflowGroupNodes(node.id, runs);
  for (const group of groups) {
    if (group.workflowId !== undefined) {
      attachWorkflowRuns(group, runs, group.workflowId);
      entry?.loadedWorkflowIds.add(group.workflowId);
    }
    tree.setExpansionState(group.id, true);
  }
  node.context = 'catPull:groupsExpanded';
  tree.showChildren(node, groups, true);
}

// 轮询期间更新工作流摘要，同时保留已加载工作流及其展开状态。
export function updateWorkflowRunsPreservingState(tree: TreeWriter, node: Node, runs: readonly WorkflowRun[]): void {
  const previous = new Map<number, Node>();
  for (const group of workflowGroupsOf(node)) {
    if (group.workflowId !== undefined) { previous.set(group.workflowId, group); }
  }
  const groups: Node[] = groupRunsByWorkflow(runs).map(group => {
    let header = previous.get(group.workflowId);
    if (!header) {
      header = createWorkflowGroupNode(node.id, group);
    } else {
      previous.delete(group.workflowId);
    }
    header.label = group.name;
    delete header.description;
    header.tooltip = `${group.name}\n${plural(group.runs.length, 'run')} on this branch.`;
    if (header.runsLoaded) { header.children = workflowRunChildren(header.id, group.runs); }
    return header;
  });
  if (!groups.length) {
    node.context = 'catPull';
    tree.showChildren(node, [notice(`${node.id}:none`, 'No workflow runs')], tree.isExpandedId(node.id));
    return;
  }
  node.context = groups.every(group => tree.isExpandedId(group.id)) ? 'catPull:groupsExpanded' : 'catPull:groupsCollapsed';
  tree.setChildren(node, groups);
  for (const group of groups) { if (group.runsLoaded) { tree.touch(group); } }
}
