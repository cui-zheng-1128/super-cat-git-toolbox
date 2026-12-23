import { compareRunsNewestFirst, groupRunsByWorkflow, type FoundPull, type PullRequest, type WorkflowRun } from '../../core/github';
import type { Repository } from '../../core/git';
import { notice, type Node, type TreeReader, type TreeWriter } from '../../treeModel';
import type { PullRequestsState, PullRowDto, PullRowTone } from '../../webview';

const pullStyles: Record<string, { icon: string; color: string }> = {
  open: { icon: 'git-pull-request', color: 'charts.green' },
  draft: { icon: 'git-pull-request-draft', color: 'disabledForeground' }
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

export const DEFAULT_VISIBLE_WORKFLOW_RUNS = 3;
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
    icon: style.icon, color: style.color, context: 'catPull', url: pr.url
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

type WorkflowGroupSummary = { workflowId: number; name: string; runs: readonly WorkflowRun[] };

function updateWorkflowHeader(header: Node, group: WorkflowGroupSummary): Node {
  header.label = group.name;
  delete header.description;
  header.tooltip = `${group.name}\n${plural(group.runs.length, 'run')} on this branch.`;
  return header;
}

export function createWorkflowGroupNode(parent: string, group: WorkflowGroupSummary): Node {
  return updateWorkflowHeader({
    id: `${parent}:workflow:${group.workflowId}`, label: group.name,
    context: 'catWorkflow', workflowId: group.workflowId, runsLoaded: false
  }, group);
}

export function workflowGroupNodes(parent: string, runs: readonly WorkflowRun[]): Node[] {
  return groupRunsByWorkflow(runs).map(group => createWorkflowGroupNode(parent, group));
}

export function workflowGroupsOf(node: Node): Node[] {
  return (node.children ?? []).filter(child => child.context?.startsWith('catWorkflow'));
}

function workflowGroupIndex(node: Node): Map<number, Node> {
  const groups = new Map<number, Node>();
  for (const group of workflowGroupsOf(node)) {
    if (group.workflowId !== undefined) { groups.set(group.workflowId, group); }
  }
  return groups;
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

export function createPullRequestsState(tree: TreeReader, message: string, refreshingIds: ReadonlySet<string> = new Set()): PullRequestsState {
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
        depth, expanded, icon: node.icon, tone: pullTone(node.color), refreshing: refreshingIds.has(node.id),
        hasGroups, groupsExpanded: expanded && hasGroups && allWorkflowGroupsExpanded(tree, node),
        loaded: !!node.runsLoaded || hasGroups
      });
      if (expanded) { for (const child of node.children ?? []) { addRow(child, depth + 1); } }
      return;
    }
    if (node.context?.startsWith('catWorkflow')) {
      const expanded = tree.isExpandedId(node.id);
      rows.push({
        id: node.id, kind: 'workflow', label: node.label, description: node.description, tooltip: node.tooltip,
        depth, expanded, refreshing: refreshingIds.has(node.id),
        loading: !node.runsLoaded && (node.children?.length ?? 0) > 0
      });
      if (expanded) { for (const child of node.children ?? []) { addRow(child, depth + 1); } }
      return;
    }
    if (node.context?.startsWith('catRun')) {
      rows.push({
        id: node.id, kind: 'run', label: node.label, description: node.description, tooltip: node.tooltip,
        depth, icon: node.icon, tone: pullTone(node.color)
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

export function workflowRunChildren(parentId: string, runs: readonly WorkflowRun[], limit = DEFAULT_VISIBLE_WORKFLOW_RUNS): Node[] {
  const visible = [...runs].sort(compareRunsNewestFirst).slice(0, limit);
  return visible.length ? visible.map(run => runNode(parentId, run)) : [notice(`${parentId}:none`, 'No runs')];
}

export function attachWorkflowRuns(header: Node, runs: readonly WorkflowRun[], workflowId: number, limit = DEFAULT_VISIBLE_WORKFLOW_RUNS): void {
  const own = runsForWorkflow(runs, workflowId);
  header.runsLoaded = true;
  header.context = 'catWorkflow';
  header.tooltip = `${header.label}\n${plural(own.length, 'run')} on this branch.`;
  header.children = workflowRunChildren(header.id, own, limit);
}

export function restoreCachedWorkflows(tree: TreeReader, node: Node, entry: WorkflowCacheEntry, limit = DEFAULT_VISIBLE_WORKFLOW_RUNS): Node[] {
  node.runsLoaded = true;
  if (!entry.runs.length) {
    node.context = 'catPull';
    return [notice(`${node.id}:none`, 'No workflow runs')];
  }
  const groups = workflowGroupNodes(node.id, entry.runs);
  for (const group of groups) {
    if (group.workflowId !== undefined && entry.loadedWorkflowIds.has(group.workflowId)) {
      attachWorkflowRuns(group, entry.runs, group.workflowId, limit);
    }
  }
  node.children = groups;
  updatePullNodeContext(tree, node);
  return groups;
}

export function setWorkflowGroups(tree: TreeWriter, node: Node, runs: readonly WorkflowRun[], entry?: WorkflowCacheEntry, limit = DEFAULT_VISIBLE_WORKFLOW_RUNS): void {
  node.runsLoaded = true;
  if (!runs.length) {
    node.context = 'catPull';
    tree.showChildren(node, [notice(`${node.id}:none`, 'No workflow runs')], true);
    return;
  }
  const groups = workflowGroupNodes(node.id, runs);
  for (const group of groups) {
    if (group.workflowId !== undefined) {
      attachWorkflowRuns(group, runs, group.workflowId, limit);
      entry?.loadedWorkflowIds.add(group.workflowId);
    }
  }
  tree.showChildren(node, groups, true);
  updatePullNodeContext(tree, node);
}

// 刷新整个 PR 的工作流时保留已有工作流的展开状态；新出现的工作流默认折叠其 runs。
export function refreshWorkflowGroups(tree: TreeWriter, node: Node, runs: readonly WorkflowRun[], entry: WorkflowCacheEntry, limit = DEFAULT_VISIBLE_WORKFLOW_RUNS): void {
  const previous = workflowGroupIndex(node);
  entry.loadedWorkflowIds.clear();
  const groups: Node[] = groupRunsByWorkflow(runs).map(group => {
    const fresh = !previous.has(group.workflowId);
    const header = updateWorkflowHeader(previous.get(group.workflowId) ?? createWorkflowGroupNode(node.id, group), group);
    previous.delete(group.workflowId);
    if (fresh || header.runsLoaded) {
      header.runsLoaded = true;
      header.context = 'catWorkflow';
      header.children = workflowRunChildren(header.id, group.runs, limit);
      entry.loadedWorkflowIds.add(group.workflowId);
      if (fresh) { tree.setExpansionState(header.id, false); }
    } else {
      header.runsLoaded = false;
      delete header.children;
    }
    return header;
  });
  node.runsLoaded = true;
  if (!groups.length) {
    tree.setChildren(node, [notice(`${node.id}:none`, 'No workflow runs')]);
    updatePullNodeContext(tree, node);
    return;
  }
  tree.setChildren(node, groups);
  updatePullNodeContext(tree, node);
  for (const group of groups) { if (group.runsLoaded) { tree.touch(group); } }
}

// 轮询期间更新工作流摘要，同时保留已加载工作流及其展开状态。
export function updateWorkflowRunsPreservingState(tree: TreeWriter, node: Node, runs: readonly WorkflowRun[], limit = DEFAULT_VISIBLE_WORKFLOW_RUNS): void {
  const previous = workflowGroupIndex(node);
  const groups: Node[] = groupRunsByWorkflow(runs).map(group => {
    let header = previous.get(group.workflowId);
    if (!header) {
      header = createWorkflowGroupNode(node.id, group);
    } else {
      previous.delete(group.workflowId);
    }
    updateWorkflowHeader(header, group);
    if (header.runsLoaded) { header.children = workflowRunChildren(header.id, group.runs, limit); }
    return header;
  });
  if (!groups.length) {
    tree.showChildren(node, [notice(`${node.id}:none`, 'No workflow runs')], tree.isExpandedId(node.id));
    updatePullNodeContext(tree, node);
    return;
  }
  tree.setChildren(node, groups);
  updatePullNodeContext(tree, node);
  for (const group of groups) { if (group.runsLoaded) { tree.touch(group); } }
}
