import type { Change, Repository, Span } from './core/git';

export type Scope = { root: string; branch?: string };
export type FileDiff = { repo: Repository; change: Change; span: Span };

export type Node = {
  id: string;
  label: string;
  description?: string;
  tooltip?: string;
  icon?: string;
  color?: string;
  children?: Node[];
  expanded?: boolean;
  commitOid?: string;
  parentOid?: string;
  commitMessage?: string;
  latest?: boolean;
  diff?: FileDiff;
  languageId?: string;
  folderName?: string;
  workflowId?: number;
  runsLoaded?: boolean;
  loadError?: boolean;
  // 基础类型与以冒号分隔的标记，菜单通过该字符串判断节点能力。
  context?: string;
  scopes?: Scope[];
  // 点击地球按钮时打开的 github.com 页面。
  url?: string;
};

// 只读的展开状态视图，供状态映射等纯函数使用。
export type TreeReader = {
  getRoots(): readonly Node[];
  isExpandedId(id: string): boolean;
  allFoldersExpanded(nodes: readonly Node[]): boolean;
};

// 可修改节点和展开状态的树接口，供工作流和 PR 视图更新使用。
export type TreeWriter = TreeReader & {
  showChildren(node: Node, children: Node[], expanded?: boolean): void;
  setChildren(node: Node, children: Node[]): void;
  setExpandedMany(nodes: readonly Node[], expanded: boolean): void;
  setExpansionState(id: string, expanded: boolean): void;
  touch(node: Node): void;
};

// 提供节点查找和父节点访问的树接口。
export type TreeNavigator = {
  find(id: string): Node | undefined;
  getParent(node: Node): Node | undefined;
};

export type TreeController = TreeWriter & TreeNavigator;

export function notice(id: string, label: string, tooltip?: string): Node {
  return { id, label, tooltip, icon: 'info' };
}
