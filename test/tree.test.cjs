const assert = require('node:assert/strict');
const { join } = require('node:path');
const Module = require('node:module');
const { test } = require('node:test');

function loadTree() {
  class EventEmitter {
    constructor() { this.handlers = new Set(); }
    get event() { return listener => { this.handlers.add(listener); return { dispose: () => this.handlers.delete(listener) }; }; }
    fire(value) { for (const handler of [...this.handlers]) { handler(value); } }
    dispose() { this.handlers.clear(); }
  }
  class Uri {
    constructor(scheme, path, query = '') { this.scheme = scheme; this.path = path.replace(/\\/g, '/'); this.fsPath = path; this.query = query; }
    static file(path) { return new Uri('file', path); }
    static from({ scheme, path, query }) { return new Uri(scheme, path, query ?? ''); }
  }
  class TreeItem { constructor(label, collapsibleState) { this.label = label; this.collapsibleState = collapsibleState; } }
  class ThemeIcon { constructor(id, color) { this.id = id; this.color = color; } }
  class ThemeColor { constructor(id) { this.id = id; } }
  class FileDecoration { constructor(badge, tooltip, color) { this.badge = badge; this.tooltip = tooltip; this.color = color; } }
  ThemeIcon.File = { id: 'file-theme' };
  ThemeIcon.Folder = { id: 'folder-theme' };
  const vscode = {
    EventEmitter, Uri, TreeItem, ThemeIcon, ThemeColor, FileDecoration,
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 }
  };
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'vscode') { return vscode; }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    for (const key of Object.keys(require.cache)) {
      if (key.endsWith(join('dist', 'tree.js'))) { delete require.cache[key]; }
    }
    return { vscode, module: require('../dist/tree.js') };
  } finally { Module._load = originalLoad; }
}

test('should build compact folder nodes for changed files', () => {
  const { module } = loadTree();
  const root = process.platform === 'win32' ? 'C:\\work\\repo' : '/work/repo';
  const repo = { root, commonDir: root, name: 'repo', dirty: false, otherWorktreeDirty: {}, local: [], tracking: [], remotes: [], otherWorktrees: {} };
  const span = { left: 'a'.repeat(40), right: 'b'.repeat(40), worktree: root };
  const changes = [
    { status: 'M', path: 'src/deep/file.ts', uncommitted: true },
    { status: 'A', path: 'added.txt', uncommitted: true, untracked: true },
    { status: 'D', path: 'gone.txt', uncommitted: true }
  ];
  const children = module.files('branch:main:repo:uncommitted', repo, changes, span, new Set(['src']), '\\');
  const folder = children.find(node => node.children);
  assert.equal(folder.label, 'src\\deep');
  assert.equal(folder.folderName, 'deep');
  assert.deepEqual(folder.children.map(node => node.label), ['file.ts']);
  const file = folder.children[0];
  assert.equal(file.label, 'file.ts');
  assert.equal(file.tooltip, 'M src/deep/file.ts');
  assert.deepEqual(file.diff.change, changes[0]);
  assert.equal(file.diff.repo, repo);
  assert.equal(file.diff.span, span);
  assert.deepEqual(children.map(node => node.label), ['added.txt', 'gone.txt', 'src\\deep']);
});

test('should expand branch roots by default without overriding user expansion choices', () => {
  const { module } = loadTree();
  const tree = new module.Tree();
  const buildBranch = id => {
    const repo = { id: `${id}:repo`, label: 'repo', children: [{ id: `${id}:repo:commit`, label: 'commit' }] };
    return { root: { id, label: id, children: [repo] }, repo };
  };
  let main = buildBranch('branch:main');
  tree.seedDefaultExpansion([main.root.id], true);
  tree.setRoots([main.root]);
  assert.equal(tree.isExpandedId(main.root.id), true);
  assert.equal(tree.isExpandedId(main.repo.id), false);

  tree.setExpandedId(main.root.id, false);
  main = buildBranch('branch:main');
  const topic = buildBranch('branch:topic');
  tree.seedDefaultExpansion([main.root.id, topic.root.id], true);
  tree.setRoots([main.root, topic.root]);
  assert.equal(tree.isExpandedId(main.root.id), false);
  assert.equal(tree.isExpandedId(topic.root.id), true);
  assert.equal(tree.isExpandedId(topic.repo.id), false);

  tree.collapseAll();
  const next = buildBranch('branch:next');
  tree.seedDefaultExpansion([next.root.id], true);
  tree.setRoots([next.root]);
  assert.equal(tree.isExpandedId(next.root.id), false);

  const run = { id: 'run', label: '#1' };
  const workflow = { id: 'workflow', label: 'Build', children: [run] };
  const pull = { id: 'pr', label: '#12', children: [workflow] };
  const repo = { id: 'repo', label: 'repo', children: [pull] };
  tree.setRoots([repo]);
  tree.setExpandedMany([repo, pull, workflow], true);
  tree.expandTopLevelOnly(true);
  assert.equal(tree.isExpandedId(repo.id), true);
  assert.equal(tree.isExpandedId(pull.id), false);
  assert.equal(tree.isExpandedId(workflow.id), true, 'Preparing the PR level keeps remembered workflow expansion.');
  tree.dispose();
});

test('should track folder expansion and prune stale ids when roots are replaced', () => {
  const { module } = loadTree();
  const file = { id: 'c:file:a', label: 'a.ts' };
  const folder = { id: 'c:dir:src/', label: 'src', children: [file] };
  const commit = { id: 'c', label: 'Commit', context: 'catCommit:committed:current', children: [folder] };
  const tree = new module.Tree();
  tree.setRoots([commit]);
  tree.setFolderExpansion(commit.children, true);
  tree.setExpandedMany([commit], true);
  assert.equal(tree.isExpandedId(commit.id), true);
  assert.equal(tree.allFoldersExpanded(commit.children), true);
  tree.setExpandedMany([folder], false);
  assert.equal(tree.isExpandedId(folder.id), false);
  assert.equal(tree.allFoldersExpanded(commit.children), false);

  const next = { id: 'branch:next', label: 'next' };
  tree.setRoots([next], [commit.id, folder.id, file.id]);
  assert.equal(tree.isExpandedId(commit.id), true, 'Temporarily hidden cached nodes must keep their expansion state.');
  assert.equal(tree.isExpandedId(folder.id), false);
  tree.setRoots([next]);
  assert.equal(tree.isExpandedId(commit.id), false, 'Removed nodes must not stay in expansion memory.');
  assert.equal(tree.isExpandedId(folder.id), false);
  tree.setRoots([commit]);
  assert.equal(tree.isExpandedId(commit.id), false, 'Returning ids start from the default state after pruning.');
  tree.dispose();
});

test('should release a forced collapse so newly seeded groups open while remembered expansion stays', () => {
  const { module } = loadTree();
  const tree = new module.Tree();
  tree.collapseAll();
  const pull = { id: 'pr:1', label: '#1' };
  const repo = { id: 'pulls:repo', label: 'repo', children: [pull] };
  tree.seedDefaultExpansion([repo.id], true);
  tree.setRoots([repo]);
  assert.equal(tree.isExpandedId(repo.id), false, 'A forced collapse ignores seeding until it is released.');
  tree.releaseForcedExpansion();
  tree.seedDefaultExpansion([repo.id], true);
  assert.equal(tree.isExpandedId(repo.id), true);
  tree.setExpandedMany([pull], true);
  tree.releaseForcedExpansion();
  assert.equal(tree.isExpandedId(pull.id), true, 'Releasing the forced state must keep existing expansion memory.');
  tree.dispose();
});