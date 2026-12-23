import * as vscode from 'vscode';
import type { Change, Repository, Span } from './core/git';
import type { FileDiff, Node, TreeController } from './treeModel';

export type { FileDiff, Node, Scope, TreeController, TreeNavigator, TreeReader, TreeWriter } from './treeModel';
export { notice } from './treeModel';

export class Tree implements vscode.Disposable, TreeController {
  private readonly event = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.event.event;
  private readonly memory = new Map<string, boolean>();
  private roots: Node[] = [];
  private readonly parents = new WeakMap<Node, Node>();
  private forced: boolean | undefined;

  private attachParents(parent: Node, children: readonly Node[]) {
    for (const child of children) {
      this.parents.set(child, parent);
      if (child.children?.length) { this.attachParents(child, child.children); }
    }
  }

  // 保持节点 id 稳定，使刷新后能够恢复展开记忆。
  // 只清理既不在新根节点树中、也没有被显式保留的 id。
  setRoots(roots: Node[], retainedIds?: Iterable<string>) {
    this.roots = roots;
    const live = new Set<string>(retainedIds ?? []);
    const collect = (node: Node): void => {
      live.add(node.id);
      for (const child of node.children ?? []) { collect(child); }
    };
    roots.forEach(collect);
    for (const id of [...this.memory.keys()]) {
      if (!live.has(id)) { this.memory.delete(id); }
    }
    for (const root of roots) { this.attachParents(root, root.children ?? []); }
    this.event.fire(undefined);
  }

  getRoots(): readonly Node[] { return this.roots; }

  collapseAll() { this.setExpansion(false); }

  expandRoots() {
    this.forced = false;
    this.memory.clear();
    for (const root of this.roots) { this.memory.set(root.id, true); }
    this.event.fire(undefined);
  }

  // 展开顶层分组并保持直接子节点（例如 Pull Request）折叠。
  // 保留后代节点的记忆状态，便于之后打开这些子节点时恢复工作流和运行的展开状态。
  expandTopLevelOnly(preserveDescendants = false) {
    this.forced = undefined;
    if (!preserveDescendants) { this.memory.clear(); }
    const collapseDescendants = (nodes: readonly Node[] | undefined) => {
      for (const node of nodes ?? []) {
        this.memory.set(node.id, false);
        collapseDescendants(node.children);
      }
    };
    for (const root of this.roots) {
      this.memory.set(root.id, true);
      if (preserveDescendants) {
        for (const child of root.children ?? []) { this.memory.set(child.id, false); }
      } else {
        collapseDescendants(root.children);
      }
    }
    this.event.fire(undefined);
  }

  hasExpandedRoots() {
    return this.roots.some(root => this.memory.get(root.id) ?? this.forced ?? root.expanded ?? false);
  }

  // 为新发现的根节点设置默认展开状态，不覆盖用户已经做出的选择。
  seedDefaultExpansion(ids: readonly string[], expanded: boolean) {
    if (this.forced !== undefined) { return; }
    for (const id of ids) {
      if (!this.memory.has(id)) { this.memory.set(id, expanded); }
    }
  }

  // 释放由启动或整体折叠设置的强制状态，保留节点已有的展开记忆。
  releaseForcedExpansion() {
    this.forced = undefined;
  }

  setExpanded(node: Node, expanded: boolean) {
    this.setExpandedId(node.id, expanded);
  }

  setExpandedId(id: string, expanded: boolean) {
    this.memory.set(id, expanded);
    this.event.fire(undefined);
  }

  isExpanded(node: Node): boolean {
    return this.isExpandedId(node.id);
  }

  isExpandedId(id: string): boolean {
    return this.memory.get(id) ?? this.forced ?? false;
  }

  // 替换已显示节点的子节点并将其展开。
  showChildren(node: Node, children: Node[], expanded = true) {
    node.children = children;
    this.attachParents(node, children);
    this.memory.set(node.id, expanded);
    this.event.fire(undefined);
  }

  // 更新单个节点的子节点而不改变节点 id，保留祖先节点和文件夹的展开状态。
  setChildren(node: Node, children: Node[]) {
    node.children = children;
    this.attachParents(node, children);
    this.event.fire(node);
  }

  touch(node: Node) { this.event.fire(node); }

  find(id: string): Node | undefined {
    const visit = (nodes: Node[]): Node | undefined => {
      for (const node of nodes) {
        if (node.id === id) { return node; }
        const nested = node.children && visit(node.children);
        if (nested) { return nested; }
      }
      return undefined;
    };
    return visit(this.roots);
  }

  getParent(node: Node) { return this.parents.get(node); }

  // 一次性应用多个展开状态变化。先固化之前的强制状态，避免影响无关节点。
  setExpandedMany(nodes: readonly Node[], expanded: boolean) {
    this.materializeForcedExpansion();
    for (const node of nodes) { this.memory.set(node.id, expanded); }
    this.event.fire(undefined);
  }

  private materializeForcedExpansion() {
    if (this.forced === undefined) { return; }
    const forced = this.forced;
    const visit = (nodes: readonly Node[] | undefined) => {
      for (const node of nodes ?? []) {
        const current = this.memory.get(node.id);
        this.memory.set(node.id, current ?? forced ?? node.expanded ?? false);
        visit(node.children);
      }
    };
    visit(this.roots);
    this.forced = undefined;
  }

  setExpansionState(id: string, expanded: boolean) {
    this.memory.set(id, expanded);
  }

  setFolderExpansion(nodes: readonly Node[], expanded: boolean) {
    for (const child of nodes) {
      if (!child.children?.length) { continue; }
      this.memory.set(child.id, expanded);
      this.setFolderExpansion(child.children, expanded);
    }
  }

  allFoldersExpanded(nodes: readonly Node[]): boolean {
    for (const child of nodes) {
      if (!child.children?.length) { continue; }
      if (!this.isExpanded(child) || !this.allFoldersExpanded(child.children)) { return false; }
    }
    return true;
  }

  // 原地替换提交的文件树，保留已知文件夹的展开状态并展开新文件夹。
  updateChangedChildren(node: Node, children: Node[]) {
    const previous = new Map<string, boolean>();
    const collect = (list: readonly Node[]) => {
      for (const child of list) {
        if (!child.children?.length) { continue; }
        previous.set(child.id, this.isExpanded(child));
        collect(child.children);
      }
    };
    collect(node.children ?? []);
    const apply = (list: readonly Node[]) => {
      for (const child of list) {
        if (!child.children?.length) { continue; }
        const known = previous.get(child.id);
        this.memory.set(child.id, known ?? true);
        apply(child.children);
      }
    };
    apply(children);
    node.children = children;
    this.attachParents(node, children);
  }

  dispose() { this.event.dispose(); }

  // 清空每个节点的展开记忆并强制使用默认状态，从而折叠所有节点。
  private setExpansion(expanded: boolean) {
    this.forced = expanded;
    this.memory.clear();
    this.event.fire(undefined);
  }

}

function compactFolders(nodes: Node[], parentPath: string, compactable: ReadonlySet<string>, separator: string): void {
  for (const node of nodes) {
    if (!node.children?.length) { continue; }
    let path = parentPath ? `${parentPath}/${node.label}` : node.label;
    let current = node;
    const labels = [node.label];
    while (compactable.has(path) && current.children?.length === 1 && current.children[0].children) {
      current = current.children[0];
      path = `${path}/${current.label}`;
      labels.push(current.label);
    }
    if (labels.length > 1) {
      node.label = labels.join(separator);
      node.folderName = current.label;
      node.children = current.children;
    }
    compactFolders(node.children ?? [], path, compactable, separator);
  }
}

export function files(id: string, repo: Repository, changes: readonly Change[], span: Span,
  compactable?: ReadonlySet<string>, separator = '/'): Node[] {
  const children: Node[] = [];
  const directories = new Map<string, Node[]>();
  for (const change of [...changes].sort((a, b) => a.path.localeCompare(b.path))) {
    const parts = change.path.split('/');
    const label = parts.pop() ?? change.path;
    let parent = children;
    let path = '';
    for (const part of parts) {
      path += `${part}/`;
      let nested = directories.get(path);
      if (!nested) {
        nested = [];
        directories.set(path, nested);
        parent.push({ id: `${id}:dir:${path}`, label: part, expanded: true, children: nested });
      }
      parent = nested;
    }
    const diff: FileDiff = { repo, change, span };
    parent.push({
      id: `${id}:file:${change.path}`,
      label,
      diff,
      tooltip: `${change.status} ${change.oldPath ? `${change.oldPath} → ${change.path}` : change.path}`
    });
  }
  if (compactable?.size) { compactFolders(children, '', compactable, separator); }
  return children;
}
