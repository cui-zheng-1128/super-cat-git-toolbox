const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { existsSync } = require('node:fs');
const vscode = require('vscode');
const { Tree } = require('../dist/tree');
const { commitChanges, recentCommits, snapshot, worktreeChanges } = require('../dist/core/git');
const { canAddBranchToRepository, canDeleteBranchEverywhere, canDeleteRepositoryBranch } = require('../dist/core/policy');

exports.run = async function run() {
  const root = await realpath(vscode.workspace.workspaceFolders[0].uri.fsPath);
  try {
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init', '-b', 'main');
  git('config', 'user.name', 'Super Cat Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.autocrlf', 'false');
  const name = 'notes with spaces.txt';
  const srcFile = join(root, 'src', 'deep', 'file.ts');
  const testFile = join(root, 'test', 'spec.cjs');
  await mkdir(join(root, 'src', 'deep'), { recursive: true });
  await mkdir(join(root, 'test'), { recursive: true });
  await writeFile(join(root, name), 'on main\n');
  await writeFile(join(root, 'carry.txt'), 'base\n');
  await writeFile(srcFile, 'export const value = 1;\n');
  await writeFile(testFile, 'test main\n');
  git('add', '.');
  git('commit', '-m', 'Initial commit');
  git('switch', '-c', 'topic');
  const subjects = ['Topic change', 'Topic 2', 'Topic 3', 'Topic 4', 'Topic 5', 'Latest topic change'];
  for (const [index, subject] of subjects.entries()) {
    await writeFile(join(root, name), `on topic ${index + 1}\n`);
    if (index === subjects.length - 1) {
      await writeFile(srcFile, 'export const value = 2;\n');
      await writeFile(testFile, 'test topic\n');
    }
    git('add', '.');
    git('commit', '-m', subject);
  }

  const extension = vscode.extensions.all.find(candidate => candidate.packageJSON.name === 'super-cat-git-toolbox');
  assert.ok(extension);
  assert.deepEqual(extension.packageJSON.contributes.views.superCat.map(view => view.id), ['superCat.branches', 'superCat.pullRequests']);
  assert.equal(extension.packageJSON.contributes.configuration.properties['superCat.defaultBranch'].default, 'main');
  assert.equal(extension.packageJSON.contributes.views.superCat.find(view => view.id === 'superCat.branches').type, 'webview');
  let branchesProvider;
  let pullsProvider;
  const controlledViews = { branches: undefined };
  const originalError = vscode.window.showErrorMessage;
  const reportedErrors = [];
  vscode.window.showErrorMessage = async message => { reportedErrors.push(String(message)); return undefined; };
  const originalRegisterWebview = vscode.window.registerWebviewViewProvider;
  vscode.window.registerWebviewViewProvider = (id, provider, options) => {
    if (id === 'superCat.branches') {
      branchesProvider = provider;
      const resolve = provider.resolveWebviewView.bind(provider);
      // 测试接管后忽略真实宿主对贡献视图的再次解析，避免覆盖测试替身或重复注册消息监听。
      provider.resolveWebviewView = (view, context, token) => {
        if (controlledViews.branches && view !== controlledViews.branches) { return Promise.resolve(); }
        return resolve(view, context, token);
      };
    } else if (id === 'superCat.pullRequests') {
      pullsProvider = provider;
    }
    return originalRegisterWebview(id, provider, options);
  };
  try { await extension.activate(); }
  finally { vscode.window.registerWebviewViewProvider = originalRegisterWebview; }
  assert.ok(branchesProvider, 'Local Branches must be registered as a WebviewViewProvider.');
  assert.ok(pullsProvider, 'Pull Requests must be registered as a WebviewViewProvider.');

  const waitFor = async (check, message, timeout = 8000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const value = await check();
      if (value) { return value; }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error(message);
  };
  const posted = [];
  const messageHandlers = new Set();
  let latestState;
  const webview = {
    cspSource: 'vscode-webview:', options: {}, html: '',
    asWebviewUri: uri => uri,
    postMessage: async message => {
      posted.push(message);
      if (message.type === 'state') { latestState = message.state; }
      return true;
    },
    onDidReceiveMessage: handler => {
      messageHandlers.add(handler);
      return { dispose: () => messageHandlers.delete(handler) };
    }
  };
  const fakeView = {
    viewType: 'superCat.branches', webview, visible: true,
    onDidDispose: () => ({ dispose() {} }),
    onDidChangeVisibility: () => ({ dispose() {} }),
    show: () => {}
  };
  const sendToWebview = message => { for (const handler of messageHandlers) { handler(message); } };
  controlledViews.branches = fakeView;
  await branchesProvider.resolveWebviewView(fakeView, { state: undefined }, {
    isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} })
  });
  assert.ok(webview.html.includes('branches.js'));
  assert.ok(webview.html.includes('branches.css'));
  sendToWebview({ type: 'ready' });
  await vscode.commands.executeCommand('superCat.refresh');
  const state = await waitFor(() => latestState && latestState.branches.some(branch => branch.name === 'topic') &&
    latestState.branches.find(branch => branch.name === 'topic').repos.length > 0 ? latestState : undefined,
  'Webview did not receive the initial branches state.');
  const branchState = name => latestState.branches.find(branch => branch.name === name);
  const repoState = name => branchState(name)?.repos.find(repo => repo.root === root);
  assert.ok(state);
  assert.deepEqual(latestState.branches.map(branch => branch.name), ['topic', 'main']);
  assert.equal(branchState('topic').hasCurrent, true);
  assert.equal(branchState('main').hasCurrent, false);
  const commands = await vscode.commands.getCommands();
  for (const id of ['superCat.refreshPullRequests', 'superCat.git.rebase', 'superCat.git.pushMenu',
    'superCat.loadWorkflows', 'superCat.loadWorkflowRuns', 'superCat.openLink', 'superCat.openFile', 'superCat.expandBranches', 'superCat.collapseBranches',
    'superCat.expandPullRequests', 'superCat.collapsePullRequests', 'superCat.expandPullGroups', 'superCat.collapsePullGroups',
    'superCat.stopRefresh', 'superCat.createBranches', 'superCat.addBranchRepos',
    'superCat.deleteBranchEverywhere', 'superCat.showRepoPullRequest', 'superCat.commitAll', 'superCat.revertAll',
    'superCat.resetSoft', 'superCat.resetHard', 'superCat.copyCommitMessage', 'superCat.copyBranchName',
    'superCat.loadCommits', 'superCat.loadCommitChanges', 'superCat.expandCommit', 'superCat.collapseCommit',
    'superCat.git.revertFile', 'superCat.toggleCommitFolder', 'superCat.pullRemoteBranch',
    'superCat.git.pullRemoteBranch', 'superCat.git.pullRemoteBranchResult', 'superCat.listRemoteBranches']) {
    assert.ok(commands.includes(id), id);
  }
  for (const id of ['superCat.fetch', 'superCat.toggleBranches', 'superCat.openTimeline', 'superCat.timeline.focus',
    'superCat.compare', 'superCat.refreshComparison', 'superCat.expandComparison', 'superCat.expandRepositories',
    'superCat.git.checkoutNew', 'superCat.git.status', 'superCat.stopComparison', 'superCat.conflictCompareFile']) {
    assert.ok(!commands.includes(id), id);
  }
  const manifest = extension.packageJSON;
  const hasManifestString = (value, target) => {
    if (typeof value === 'string') { return value === target; }
    if (Array.isArray(value)) { return value.some(item => hasManifestString(item, target)); }
    if (value && typeof value === 'object') { return Object.values(value).some(item => hasManifestString(item, target)); }
    return false;
  };
  for (const id of ['superCat.timeline', 'superCat.fetch']) {
    assert.ok(!hasManifestString(manifest, id), `${id} must not appear in the extension manifest.`);
  }
  assert.ok(hasManifestString(manifest, 'superCat.fetchAllFromRemote'), 'The Fetch All from Remote command stays registered in the manifest.');
  const titleMenus = manifest.contributes.menus['view/title'];
  assert.deepEqual(titleMenus.filter(entry => entry.when.includes('superCat.branches') && entry.group.startsWith('navigation'))
    .map(entry => entry.command), ['superCat.expandBranches', 'superCat.collapseBranches', 'superCat.showConflicts', 'superCat.createBranches', 'superCat.pullRemoteBranch', 'superCat.refresh', 'superCat.stopRefresh']);
  assert.equal(manifest.contributes.commands.find(item => item.command === 'superCat.pullRemoteBranch').title, 'Pull remote branch');
  assert.equal(manifest.contributes.commands.find(item => item.command === 'superCat.pullRemoteBranch').icon, '$(cloud-download)');
  assert.equal(titleMenus.find(entry => entry.command === 'superCat.expandBranches').when, 'view == superCat.branches && !superCat.branchesExpanded');
  assert.equal(titleMenus.find(entry => entry.command === 'superCat.collapseBranches').when, 'view == superCat.branches && superCat.branchesExpanded');
  assert.equal(manifest.contributes.commands.find(item => item.command === 'superCat.expandBranches').icon, '$(expand-all)');
  assert.equal(manifest.contributes.commands.find(item => item.command === 'superCat.collapseBranches').icon, '$(collapse-all)');
  const contextMenus = manifest.contributes.menus['view/item/context'];
  assert.deepEqual(contextMenus, [], 'Pull Requests renders its inline actions inside the Webview.');
  assert.equal(manifest.contributes.views.superCat.find(view => view.id === 'superCat.pullRequests').type, 'webview');
  assert.equal(manifest.contributes.commands.find(item => item.command === 'superCat.showConflicts').title, '⚠️ Resolve Conflicts');
  assert.equal(manifest.contributes.commands.find(item => item.command === 'superCat.showConflicts').icon, undefined);
  assert.equal(manifest.contributes.commands.some(item => item.command === 'superCat.showConflictsLabel'), false);
  assert.equal(manifest.contributes.commands.find(item => item.command === 'superCat.expandPullGroups').icon, '$(expand-all)');
  assert.equal(manifest.contributes.commands.find(item => item.command === 'superCat.collapsePullGroups').icon, '$(collapse-all)');
  assert.equal(titleMenus.find(entry => entry.command === 'superCat.expandPullRequests').when,
    'view == superCat.pullRequests && superCat.hasPullRequests && !superCat.pullsExpanded');
  assert.equal(titleMenus.find(entry => entry.command === 'superCat.collapsePullRequests').when,
    'view == superCat.pullRequests && superCat.hasPullRequests && superCat.pullsExpanded');
  assert.equal(titleMenus.find(entry => entry.command === 'superCat.clearPullRequests').group, 'navigation@1');
  assert.equal(titleMenus.find(entry => entry.command === 'superCat.expandPullRequests').group, 'navigation@2');
  assert.equal(titleMenus.find(entry => entry.command === 'superCat.collapsePullRequests').group, 'navigation@2');
  assert.equal(titleMenus.find(entry => entry.command === 'superCat.refreshPullRequests').group, 'navigation@3');
  assert.equal(manifest.contributes.configuration.properties['superCat.conflictDiffLayout'], undefined, 'Conflict diff layout is chosen in the conflict page, not in settings.');
  const branchCss = await readFile(join(__dirname, '..', 'media', 'branches.css'), 'utf8');
  const commonCss = await readFile(join(__dirname, '..', 'media', 'webview-common.css'), 'utf8');
  assert.ok(branchCss.includes('--timeline-blue'));
  assert.ok(branchCss.includes('.timeline-rail'));
  assert.ok(branchCss.includes('.tree-guide'));
  assert.ok(branchCss.includes('--file-icon-font-size'));
  assert.ok(branchCss.includes('.branch-row.has-current .branch-icon'));
  assert.ok(commonCss.includes('.menu-item.danger'));
  assert.ok(commonCss.includes('white-space: nowrap;'), 'Context menu items stay on one line.');
  assert.ok(commonCss.includes('max-width: none;'), 'Context menus are not capped by the available panel width.');
  assert.ok(!branchCss.includes('.pull-dialog'));
  assert.ok(branchCss.includes('.file-row.tone-added'));
  assert.ok(branchCss.includes('.file-row.tone-modified'));
  assert.ok(branchCss.includes('.file-row.tone-deleted'));
  assert.ok(branchCss.includes('.file-row[class*="tone-"] .label'));
  assert.ok(!branchCss.includes('.file-row[class*="tone-"] .file-icon'));
  assert.ok(!branchCss.includes('branch-pill'));
  const branchJs = await readFile(join(__dirname, '..', 'media', 'branches.js'), 'utf8');
  const commonJs = await readFile(join(__dirname, '..', 'media', 'webview-common.js'), 'utf8');
  assert.ok(branchJs.includes('toggleCommit'));
  assert.ok(branchJs.includes('toggleCommitTree'));
  assert.ok(branchJs.includes('commit-toggle'));
  assert.ok(branchJs.includes('--file-icon-font-size'));
  assert.ok(branchJs.includes('iconFonts'));
  assert.ok(commonJs.includes('menu-separator'));
  assert.ok(branchJs.includes('createContextMenu()'));
  assert.ok(!branchJs.includes('loadRemoteBranches'));
  assert.ok(!branchJs.includes('pullRemoteBranch'));
  assert.ok(!branchJs.includes('pull-search-input'));
  assert.ok(branchJs.includes('tone-${tone}'));
  assert.ok(branchJs.includes('renderIconDescriptor(row.fileIcon, ICONS.file)'));
  assert.ok(!branchJs.includes('tinted'));
  assert.ok(!branchJs.includes('monochrome'));
  assert.ok(!branchJs.includes('branch-pill'));
  const pullJs = await readFile(join(__dirname, '..', 'media', 'pull.js'), 'utf8');
  const pullCss = await readFile(join(__dirname, '..', 'media', 'pull.css'), 'utf8');
  assert.ok(pullJs.includes('pull-search'));
  assert.ok(pullJs.includes('Search branch names'));
  assert.ok(pullJs.includes('targets: [...state.selected.values()]'));
  assert.ok(pullJs.includes('data-repo-id'));
  assert.ok(pullJs.includes("type: 'reloadRepos'"));
  assert.ok(pullJs.includes('reposLoading') && pullJs.includes('reposError'));
  assert.ok(pullJs.includes('Loading local repositories'));
  assert.ok(pullJs.includes('Load more'));
  assert.ok(pullJs.includes('scheduleSearch'));
  assert.ok(pullJs.includes('pendingRequestId'));
  assert.ok(pullJs.includes('requestId'));
  assert.ok(!pullJs.includes('repos[0]?.id'));
  const panelCss = await readFile(join(__dirname, '..', 'media', 'panel.css'), 'utf8');
  assert.ok(panelCss.includes('.layout'));
  assert.ok(!pullCss.includes('.pull-dialog'));
  const actionsJsSource = await readFile(join(__dirname, '..', 'dist', 'actions.js'), 'utf8');
  assert.ok(actionsJsSource.includes('git.pullRemoteBranchResult'));
  const actionsJs = await readFile(join(__dirname, '..', 'dist', 'actions.js'), 'utf8');
  assert.ok(!actionsJs.includes('terminal.show('));
  assert.ok(!actionsJs.includes('host.log.show('));
  const iconFonts = posted.slice().reverse().find(message => message.type === 'iconFonts');
  assert.ok(iconFonts && Array.isArray(iconFonts.fonts));
  for (const font of iconFonts.fonts) { assert.match(font.size, /^\d+(?:\.\d+)?%$/); }

  assert.equal(branchState('main').expanded, true);
  assert.equal(branchState('topic').expanded, true);
  assert.ok(branchState('main').repos.every(repo => !repo.expanded));
  assert.ok(branchState('topic').repos.every(repo => !repo.expanded));
  sendToWebview({ type: 'toggleBranch', id: 'branch:topic' });
  await waitFor(() => branchState('topic').expanded === false, 'Branch row did not collapse through the Webview message.');
  sendToWebview({ type: 'toggleBranch', id: 'branch:topic' });
  await waitFor(() => branchState('topic').expanded === true, 'Branch row did not expand through the Webview message.');

  const repoId = repoState('topic').id;
  assert.equal(repoState('topic').expanded, false);
  assert.equal(repoState('topic').rows.length, 0);
  sendToWebview({ type: 'activateRepo', id: repoId });
  const timeline = await waitFor(() => {
    const repo = repoState('topic');
    return repo.expanded && repo.rows.filter(row => row.kind === 'commit').length === 5 ? repo.rows : undefined;
  }, 'Repository timeline was not sent to the Webview.');
  assert.deepEqual(timeline.map(row => row.label), ['Latest topic change', 'Topic 5', 'Topic 4', 'Topic 3', 'Topic 2']);
  assert.equal(timeline[0].latest, true);
  assert.ok(timeline.slice(1).every(row => row.latest === false));
  assert.ok(timeline.every(row => row.kind === 'commit' && row.expanded === false && !row.uncommitted));
  const timelineKey = repoState('topic').timelineKey;
  assert.ok(timelineKey);

  const commit = timeline[0];
  sendToWebview({ type: 'toggleCommit', id: commit.id });
  const compactSource = process.platform === 'win32' ? 'src\\deep' : 'src/deep';
  const fullTreeLabels = ['Latest topic change', 'notes with spaces.txt', compactSource, 'file.ts', 'test', 'spec.cjs', 'Topic 5', 'Topic 4', 'Topic 3', 'Topic 2'];
  const expandedRows = await waitFor(() => {
    const rows = repoState('topic').rows;
    return rows.some(row => row.kind === 'file') ? rows : undefined;
  }, 'Single commit toggle did not expand changed files.');
  assert.deepEqual(expandedRows.map(row => row.label), fullTreeLabels);
  assert.deepEqual(reportedErrors, []);
  const expandedCommit = expandedRows.find(row => row.label === 'Latest topic change');
  const rootFile = expandedRows.find(row => row.label === name);
  const srcDir = expandedRows.find(row => row.label === compactSource);
  const testDir = expandedRows.find(row => row.label === 'test');
  assert.equal(expandedCommit.expanded, true);
  assert.equal(expandedCommit.fullyExpanded, true);
  assert.equal(rootFile.kind, 'file');
  assert.equal(rootFile.indent, 1);
  assert.equal(rootFile.canOpen, true);
  assert.equal(rootFile.canRevert, true);
  assert.equal(rootFile.tone, 'modified');
  assert.ok(rootFile.fileIcon && ['font', 'image', 'mask'].includes(rootFile.fileIcon.kind));
  assert.ok(['font', 'image', 'mask'].includes(expandedRows.find(row => row.label === 'file.ts').fileIcon.kind));
  assert.ok(repoState('topic').folderIcon === undefined || ['font', 'image', 'mask'].includes(repoState('topic').folderIcon.kind));
  for (const folder of [srcDir, testDir]) {
    assert.ok(folder.folderIcon === undefined || ['font', 'image', 'mask'].includes(folder.folderIcon.kind));
  }
  assert.equal(srcDir.kind, 'folder');
  assert.ok(srcDir.id.endsWith(':dir:src/'));
  assert.equal(srcDir.indent, 1);
  assert.equal(srcDir.expanded, true);
  assert.equal(testDir.expanded, true);
  assert.equal(expandedRows.find(row => row.label === 'file.ts').indent, 2);

  sendToWebview({ type: 'toggleFolder', folderId: srcDir.id, ownerId: repoId });
  await waitFor(() => {
    const rows = repoState('topic').rows;
    return !rows.some(row => row.label === 'file.ts') && repoState('topic').rows.find(row => row.label === compactSource).expanded === false;
  }, 'Folder collapse did not hide nested rows.');
  sendToWebview({ type: 'toggleFolder', folderId: srcDir.id, ownerId: repoId });
  await waitFor(() => repoState('topic').rows.length === expandedRows.length, 'Folder expand did not restore nested rows.');

  const topLevelOnly = ['Latest topic change', 'notes with spaces.txt', compactSource, 'test', 'Topic 5', 'Topic 4', 'Topic 3', 'Topic 2'];
  sendToWebview({ type: 'toggleCommit', id: commit.id });
  const hiddenChanges = await waitFor(() => {
    const rows = repoState('topic').rows;
    return rows.length === timeline.length && rows[0].expanded === false && rows[0].fullyExpanded === false ? rows : undefined;
  }, 'Clicking the commit row did not hide all changed files.');
  assert.deepEqual(hiddenChanges.map(row => row.label), timeline.map(row => row.label));

  sendToWebview({ type: 'toggleCommit', id: commit.id });
  await waitFor(() => repoState('topic').rows.length === expandedRows.length && repoState('topic').rows[0].expanded && repoState('topic').rows[0].fullyExpanded === true,
    'Reopening the commit row did not restore its fully expanded tree.');

  sendToWebview({ type: 'toggleCommitTree', id: commit.id });
  const collapsed = await waitFor(() => {
    const rows = repoState('topic').rows;
    return rows.length === topLevelOnly.length && rows[0].expanded && rows[0].fullyExpanded === false ? rows : undefined;
  }, 'The commit tree toggle did not collapse folders to the first level.');
  assert.deepEqual(collapsed.map(row => row.label), topLevelOnly);
  assert.equal(collapsed.find(row => row.label === compactSource).expanded, false);
  assert.equal(collapsed.find(row => row.label === 'test').expanded, false);

  sendToWebview({ type: 'toggleCommit', id: commit.id });
  await waitFor(() => repoState('topic').rows.length === timeline.length && repoState('topic').rows[0].expanded === false,
    'Clicking the partially collapsed commit row did not hide all changed files.');
  sendToWebview({ type: 'toggleCommit', id: commit.id });
  const reopenedPartial = await waitFor(() => {
    const rows = repoState('topic').rows;
    return rows.length === topLevelOnly.length && rows[0].expanded && rows[0].fullyExpanded === false ? rows : undefined;
  }, 'Reopening the commit row did not preserve its collapsed folders.');
  assert.deepEqual(reopenedPartial.map(row => row.label), topLevelOnly);

  sendToWebview({ type: 'toggleCommitTree', id: commit.id });
  await waitFor(() => repoState('topic').rows.length === expandedRows.length && repoState('topic').rows[0].expanded && repoState('topic').rows[0].fullyExpanded === true,
    'The commit tree toggle did not reopen all folders.');

  await vscode.commands.executeCommand('superCat.loadCommits', { id: repoId });
  await waitFor(() => repoState('topic').expanded === false, 'Repository timeline did not collapse on second click.');
  sendToWebview({ type: 'activateRepo', id: repoId });
  await waitFor(() => repoState('topic').expanded === true && repoState('topic').rows.some(row => row.kind === 'file'),
    'Repository timeline did not reopen collapsed.');

  await writeFile(join(root, name), 'dirty topic\n');
  const dirtyRows = await waitFor(() => {
    const repo = repoState('topic');
    return repo && repo.rows[0]?.uncommitted ? repo.rows : undefined;
  }, 'Uncommitted changes row was not added automatically after editing a local file.');
  assert.equal(dirtyRows[0].kind, 'commit');
  assert.equal(dirtyRows[0].expanded, false);
  assert.equal(dirtyRows[0].description, 'uncommitted');
  assert.equal(repoState('topic').description, 'uncommitted changes');
  assert.equal(repoState('main').description, undefined);
  assert.ok(!timeline.some(row => row.description && row.description.includes('topic')));
  assert.deepEqual(dirtyRows.filter(row => row.commitOid).map(row => row.id), timeline.map(row => row.id));
  assert.equal(repoState('topic').timelineKey, timelineKey);
  const uncommitted = dirtyRows[0];
  const rowsFor = (rows, ownerId) => {
    const start = rows.findIndex(row => row.id === ownerId);
    if (start < 0) { return []; }
    let end = start + 1;
    while (end < rows.length && rows[end].kind !== 'commit') { end++; }
    return rows.slice(start + 1, end);
  };
  sendToWebview({ type: 'toggleCommit', id: uncommitted.id });
  const uncommittedRows = await waitFor(() => {
    const rows = repoState('topic').rows;
    return rows.find(row => row.id === uncommitted.id)?.expanded && rowsFor(rows, uncommitted.id).some(row => row.kind === 'file') ? rows : undefined;
  }, 'Uncommitted changes did not load its files.');
  const dirtyFile = rowsFor(uncommittedRows, uncommitted.id).find(row => row.label === name);
  assert.equal(dirtyFile.kind, 'file');
  assert.equal(dirtyFile.indent, 1);
  assert.equal(dirtyFile.canOpen, true);
  assert.equal(dirtyFile.canRevert, true);
  assert.equal(dirtyFile.tone, 'modified');
  assert.ok(dirtyFile.fileIcon && ['font', 'image', 'mask'].includes(dirtyFile.fileIcon.kind));

  sendToWebview({ type: 'contextMenu', id: uncommitted.id, x: 12, y: 16 });
  const uncommittedMenu = await waitFor(() => posted.slice().reverse().find(message => message.type === 'contextMenu' && message.nodeId === uncommitted.id),
    'Context menu was not sent for uncommitted changes.');
  assert.deepEqual(uncommittedMenu.items.map(item => [item.label, item.enabled]), [['Commit All…', true], ['Discard All Changes…', true]]);

  await writeFile(srcFile, 'export const value = 3;\n');
  await writeFile(join(root, 'added.txt'), 'new file\n');
  git('rm', '--', 'carry.txt');
  const updatedRows = await waitFor(() => {
    const rows = repoState('topic').rows;
    const files = rowsFor(rows, uncommitted.id);
    return files.some(row => row.label === compactSource) && files.some(row => row.label === 'added.txt') && files.some(row => row.label === 'carry.txt') ? rows : undefined;
  }, 'Uncommitted file list did not update in place after local file changes.');
  assert.equal(updatedRows.find(row => row.id === uncommitted.id).expanded, true);
  const displayedFiles = rowsFor(updatedRows, uncommitted.id);
  assert.deepEqual(displayedFiles.map(row => row.label), ['added.txt', 'carry.txt', name, compactSource, 'file.ts']);
  assert.equal(displayedFiles.find(row => row.label === 'added.txt').tone, 'added');
  assert.equal(displayedFiles.find(row => row.label === 'carry.txt').tone, 'deleted');
  assert.equal(displayedFiles.find(row => row.label === name).tone, 'modified');
  assert.equal(displayedFiles.find(row => row.label === 'file.ts').tone, 'modified');
  assert.ok(['font', 'image', 'mask'].includes(displayedFiles.find(row => row.label === 'carry.txt').fileIcon.kind));
  assert.equal(displayedFiles.find(row => row.label === compactSource).expanded, true);
  assert.equal(repoState('topic').timelineKey, timelineKey);
  assert.deepEqual(updatedRows.filter(row => row.commitOid).map(row => row.id), timeline.map(row => row.id));
  const srcAfterEdit = displayedFiles.find(row => row.label === compactSource);
  sendToWebview({ type: 'toggleFolder', folderId: srcAfterEdit.id, ownerId: repoId });
  await waitFor(() => !rowsFor(repoState('topic').rows, uncommitted.id).some(row => row.label === 'file.ts'), 'Collapsing the uncommitted folder did not hide its children.');
  sendToWebview({ type: 'toggleFolder', folderId: srcAfterEdit.id, ownerId: repoId });
  await waitFor(() => rowsFor(repoState('topic').rows, uncommitted.id).some(row => row.label === 'file.ts'), 'Expanding the uncommitted folder did not restore its children.');

  const revertWarning = vscode.window.showWarningMessage;
  vscode.window.showWarningMessage = async (...args) => args[args.length - 1];
  try {
    const addedFileId = displayedFiles.find(row => row.label === 'added.txt').id;
    sendToWebview({ type: 'contextMenu', id: addedFileId, x: 12, y: 16 });
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.ok(!posted.some(message => message.type === 'contextMenu' && message.nodeId === addedFileId),
      'Modified file rows must not open a context menu.');
    sendToWebview({ type: 'revertFile', id: addedFileId });
    await waitFor(() => !existsSync(join(root, 'added.txt')), 'Untracked file was not moved to the recycle bin.');
    await waitFor(() => {
      const files = rowsFor(repoState('topic').rows, uncommitted.id);
      return !files.some(row => row.label === 'added.txt') && files.some(row => row.label === compactSource);
    }, 'Untracked file was not removed from the uncommitted tree.');
    let rowsAfterRevert = repoState('topic').rows;
    let filesAfterRevert = rowsFor(rowsAfterRevert, uncommitted.id);
    assert.deepEqual(filesAfterRevert.map(row => row.label), ['carry.txt', name, compactSource, 'file.ts']);
    sendToWebview({ type: 'revertFile', id: filesAfterRevert.find(row => row.label === name).id });
    await waitFor(() => !rowsFor(repoState('topic').rows, uncommitted.id).some(row => row.label === name), 'Tracked file was not removed from the uncommitted tree.');
    assert.equal(await readFile(join(root, name), 'utf8'), 'on topic 6\n');
    rowsAfterRevert = repoState('topic').rows;
    filesAfterRevert = rowsFor(rowsAfterRevert, uncommitted.id);
    assert.deepEqual(filesAfterRevert.map(row => row.label), ['carry.txt', compactSource, 'file.ts']);
    assert.equal(rowsAfterRevert.find(row => row.id === uncommitted.id).expanded, true);
    assert.equal(filesAfterRevert.find(row => row.label === compactSource).expanded, true);
  } finally {
    vscode.window.showWarningMessage = revertWarning;
  }
  const sibling = join(root, 'src', 'sibling.ts');
  await writeFile(sibling, 'export const sibling = true;\n');
  const splitRows = await waitFor(() => {
    const files = rowsFor(repoState('topic').rows, uncommitted.id);
    return files.some(row => row.label === 'src') && files.some(row => row.label === 'sibling.ts') ? files : undefined;
  }, 'Adding a sibling file did not break the compacted folder chain.');
  assert.deepEqual(splitRows.map(row => row.label), ['carry.txt', 'src', 'deep', 'file.ts', 'sibling.ts']);
  assert.equal(splitRows.find(row => row.label === 'src').expanded, true);
  await unlink(sibling);
  const recompacted = await waitFor(() => {
    const files = rowsFor(repoState('topic').rows, uncommitted.id);
    return files.length === 3 && files[1].label === compactSource ? files : undefined;
  }, 'Removing the sibling file did not restore the compacted folder chain.');
  assert.deepEqual(recompacted.map(row => row.label), ['carry.txt', compactSource, 'file.ts']);
  assert.equal(recompacted.find(row => row.label === compactSource).expanded, true);
  git('checkout', '--', srcFile);
  git('checkout', '--', name);
  git('restore', '--source=HEAD', '--staged', '--worktree', '--', 'carry.txt');
  await waitFor(() => !repoState('topic').rows.some(row => row.uncommitted),
    'Uncommitted row was not removed after the worktree became clean.');

  sendToWebview({ type: 'contextMenu', id: 'branch:main', x: 8, y: 12 });
  const mainMenu = await waitFor(() => posted.slice().reverse().find(message => message.type === 'contextMenu' && message.nodeId === 'branch:main'),
    'Branch context menu was not sent.');
  assert.deepEqual(mainMenu.items.map(item => [item.label, item.enabled]), [
    ['Fetch All from Remote', true], ['Copy Branch Name', true], ['Add to Repositories…', false], ['Delete Branch Everywhere…', false]
  ]);
  assert.equal(mainMenu.items[0].separatorAfter, true);
  assert.equal(mainMenu.items[1].separatorAfter, true);
  assert.equal(mainMenu.items[3].danger, true);
  assert.equal(mainMenu.items[2].danger, undefined);
  const mainRepoId = `branch:main:${root}`;
  sendToWebview({ type: 'contextMenu', id: mainRepoId, x: 8, y: 12 });
  const mainRepoMenu = await waitFor(() => posted.slice().reverse().find(message => message.type === 'contextMenu' && message.nodeId === mainRepoId),
    'Default branch repository context menu was not sent.');
  assert.deepEqual(mainRepoMenu.items.map(item => [item.label, item.enabled]), [
    ['View Remote Workflow', false], ['Delete Branch Here…', true]
  ]);
  assert.equal(mainRepoMenu.items[0].separatorAfter, true);
  assert.equal(mainRepoMenu.items[1].danger, true);
  sendToWebview({ type: 'contextMenu', id: 'branch:topic', x: 8, y: 12 });
  const topicMenu = await waitFor(() => posted.slice().reverse().find(message => message.type === 'contextMenu' && message.nodeId === 'branch:topic'),
    'Topic context menu was not sent.');
  assert.deepEqual(topicMenu.items.map(item => [item.label, item.enabled]), [
    ['View Pull Requests', false], ['Copy Branch Name', true], ['Add to Repositories…', false], ['Delete Branch Everywhere…', true]
  ]);
  sendToWebview({ type: 'contextMenu', id: repoId, x: 8, y: 12 });
  const repoMenu = await waitFor(() => posted.slice().reverse().find(message => message.type === 'contextMenu' && message.nodeId === repoId),
    'Repo context menu was not sent.');
  assert.deepEqual(repoMenu.items.map(item => [item.label, item.enabled]), [
    ['View Pull Request', false], ['Merge into Current Branch…', true], ['Delete Branch Here…', true]
  ]);
  const olderCommit = timeline[1];
  sendToWebview({ type: 'contextMenu', id: olderCommit.id, x: 8, y: 12 });
  const commitMenu = await waitFor(() => posted.slice().reverse().find(message => message.type === 'contextMenu' && message.nodeId === olderCommit.id),
    'Commit context menu was not sent.');
  assert.deepEqual(commitMenu.items.map(item => [item.label, item.enabled]), [
    ['Copy Commit Message', true], ['Reset Soft to Here…', true], ['Reset Hard to Here…', true]
  ]);
  assert.equal(commitMenu.items[0].separatorAfter, true);
  sendToWebview({ type: 'contextMenu', id: timeline[0].id, x: 8, y: 12 });
  const latestMenu = await waitFor(() => posted.slice().reverse().find(message => message.type === 'contextMenu' && message.nodeId === timeline[0].id),
    'Latest commit context menu was not sent.');
  assert.deepEqual(latestMenu.items.map(item => [item.label, item.enabled]), [
    ['Copy Commit Message', true], ['Reset Soft to Here…', false], ['Reset Hard to Here…', false]
  ]);

  await vscode.commands.executeCommand('superCat.collapseBranches');
  await waitFor(() => branchState('topic').expanded === false && branchState('main').expanded === false, 'Collapse Branches title command did not collapse the Webview state.');
  await vscode.commands.executeCommand('superCat.expandBranches');
  await waitFor(() => branchState('topic').expanded === true && branchState('main').expanded === true, 'Expand Branches title command did not expand the Webview state.');

  const repo = await snapshot(root);
  const commits = await recentCommits(root, repo.head, 5);
  assert.equal(commits.length, 5);
  const firstTopicCommit = git('rev-list', '--reverse', 'main..topic').toString().trim().split(/\r?\n/)[0];
  const result = await commitChanges(root, firstTopicCommit);
  assert.equal(result.changes.length, 1);
  assert.equal(result.changes[0].path, name);
  await vscode.commands.executeCommand('superCat.openDiff', { repo, change: result.changes[0], span: result.span });

  const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
  assert.ok(tab?.input instanceof vscode.TabInputTextDiff);
  const left = await vscode.workspace.openTextDocument(tab.input.original);
  const right = await vscode.workspace.openTextDocument(tab.input.modified);
  assert.equal(left.getText(), 'on main\n');
  assert.equal(right.getText(), 'on topic 1\n');

  const fileNode = { id: 'test:file', label: name, diff: { repo, change: result.changes[0], span: result.span } };
  await vscode.commands.executeCommand('superCat.openFile', fileNode);
  assert.equal(vscode.window.activeTextEditor?.document.uri.fsPath.toLowerCase(), join(root, name).toLowerCase());
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');

  const head = () => execFileSync('git', ['branch', '--show-current'], { cwd: root, encoding: 'utf8' }).trim();
  const branchNode = branch => ({ id: `test:${branch}`, label: branch, scopes: [{ root, branch }] });
  await vscode.commands.executeCommand('superCat.git.checkout', branchNode('main'));
  assert.equal(head(), 'main');
  const originalInput = vscode.window.showInputBox;
  const originalQuickPick = vscode.window.showQuickPick;
  const originalWarning = vscode.window.showWarningMessage;
  vscode.window.showWarningMessage = async (...args) => args[args.length - 1];
  const tip = branch => execFileSync('git', ['rev-parse', branch], { cwd: root, encoding: 'utf8' }).trim();
  try {
    vscode.window.showInputBox = async () => ' feature/from-topic ';
    const selections = ['topic'];
    let repositoryChoices;
    vscode.window.showQuickPick = async (items, options) => {
      if (options?.canPickMany) {
        repositoryChoices = items;
        return items;
      }
      const wanted = selections.shift();
      return items.find(item => (typeof item === 'string' ? item : item.label) === wanted);
    };
    await vscode.commands.executeCommand('superCat.createBranches');
    assert.ok(repositoryChoices.length > 0);
    assert.ok(repositoryChoices.every(item => item.picked === false));
    assert.equal(head(), 'main');
    assert.equal(tip('feature/from-topic'), tip('topic'));

    git('switch', '-c', 'second');
    await vscode.commands.executeCommand('superCat.refresh');
    await writeFile(join(root, name), 'second\n');
    git('commit', '-am', 'Second');
    await vscode.commands.executeCommand('superCat.resetSoft', { ...branchNode('second'), commitOid: tip('topic'), latest: false });
    assert.equal(tip('second'), tip('topic'));
    assert.match(git('diff', '--cached', '--name-only').toString(), /notes with spaces/);
    git('reset', '--hard', 'topic');
    git('switch', 'topic');
    await vscode.commands.executeCommand('superCat.refresh');
    const previousTopicTip = tip('topic');

    await writeFile(join(root, name), 'uncommitted\n');
    const dirty = await snapshot(root);
    const pending = await worktreeChanges(root, dirty.head);
    assert.equal(pending.changes.length, 1);
    vscode.window.showInputBox = async () => 'Committed from timeline';
    await vscode.commands.executeCommand('superCat.commitAll', branchNode('topic'));
    assert.equal(git('log', '-1', '--format=%s').toString().trim(), 'Committed from timeline');
    const latest = git('rev-parse', 'HEAD').toString().trim();
    assert.notEqual(latest, previousTopicTip);
    const oldest = commits[0].oid;
    assert.notEqual(latest, oldest);
    await vscode.commands.executeCommand('superCat.refresh');
    await vscode.commands.executeCommand('superCat.resetHard', { ...branchNode('topic'), commitOid: oldest, latest: false });
    assert.equal(head(), 'topic');
    assert.equal(tip('topic'), oldest);
    assert.equal(await readFile(join(root, name), 'utf8'), 'on topic 6\n');

    await writeFile(join(root, 'carry.txt'), 'carry me\n');
    await vscode.commands.executeCommand('superCat.git.deleteBranch', branchNode('topic'));
    assert.deepEqual(reportedErrors, []);
    assert.equal(head(), 'main');
    assert.equal(await readFile(join(root, 'carry.txt'), 'utf8'), 'carry me\n');
    assert.equal(git('stash', 'list').toString().trim(), '');
    assert.equal(git('branch', '--list', 'topic').toString().trim(), '');
    await writeFile(join(root, 'untracked.txt'), 'remove me\n');
    await vscode.commands.executeCommand('superCat.revertAll', branchNode('main'));
    assert.deepEqual(reportedErrors, []);
    assert.equal(await readFile(join(root, 'carry.txt'), 'utf8'), 'base\n');
    assert.equal(existsSync(join(root, 'untracked.txt')), false);

    await writeFile(join(root, 'carry.txt'), 'carry the default branch changes\n');
    await writeFile(join(root, 'uncommitted-default.txt'), 'keep me on the fallback branch\n');
    await vscode.commands.executeCommand('superCat.git.deleteBranch', branchNode('main'));
    assert.deepEqual(reportedErrors, []);
    assert.equal(head(), 'feature/from-topic');
    assert.equal(git('branch', '--list', 'main').toString().trim(), '');
    assert.equal(await readFile(join(root, 'carry.txt'), 'utf8'), 'carry the default branch changes\n');
    assert.equal(await readFile(join(root, 'uncommitted-default.txt'), 'utf8'), 'keep me on the fallback branch\n');
    assert.equal(git('stash', 'list').toString().trim(), '');

    const remoteBase = await realpath(await mkdtemp(join(tmpdir(), 'super-cat-remote-test-')));
    const remoteWorkspace = join(remoteBase, 'workspace');
    const remotesDirectory = join(remoteBase, 'remotes');
    await mkdir(remoteWorkspace, { recursive: true });
    await mkdir(remotesDirectory, { recursive: true });
    const gitAt = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const gitAtWithEnv = (cwd, env, ...args) => execFileSync('git', args, {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env }
    }).trim();
    const upstreamOf = (cwd, branch) => {
      try { return gitAt(cwd, 'rev-parse', '--abbrev-ref', `${branch}@{upstream}`); }
      catch { return ''; }
    };
    const initRemoteFixture = async (directory, label) => {
      await mkdir(directory, { recursive: true });
      gitAt(directory, 'init', '-b', 'main');
      gitAt(directory, 'config', 'user.name', 'Remote Fixture');
      gitAt(directory, 'config', 'user.email', 'remote@example.invalid');
      gitAt(directory, 'config', 'commit.gpgsign', 'false');
      gitAt(directory, 'config', 'core.autocrlf', 'false');
      await writeFile(join(directory, 'README.md'), `${label}\n`);
      gitAt(directory, 'add', '.');
      gitAt(directory, 'commit', '-m', `${label} main`);
    };
    const previousQuickPick = vscode.window.showQuickPick;
    let remoteFolderAdded = false;
    try {
      const alpha = join(remoteWorkspace, 'alpha');
      const beta = join(remoteWorkspace, 'beta');
      const gamma = join(remoteWorkspace, 'gamma');
      const alphaBare = join(remotesDirectory, 'alpha.git');
      const betaBare = join(remotesDirectory, 'beta.git');
      const gammaBare = join(remotesDirectory, 'gamma.git');
      for (const [directory, label, bare] of [[alpha, 'alpha', alphaBare], [beta, 'beta', betaBare], [gamma, 'gamma', gammaBare]]) {
        await initRemoteFixture(directory, label);
        await mkdir(bare, { recursive: true });
        gitAt(bare, 'init', '--bare', '-b', 'main');
        gitAt(directory, 'remote', 'add', 'origin', bare);
        gitAt(directory, 'push', 'origin', 'main');
      }
      const alphaMain = gitAt(alpha, 'rev-parse', 'HEAD');
      gitAt(alpha, 'switch', '-c', 'remote-source');
      await writeFile(join(alpha, 'remote-target.txt'), 'pulled from origin\n');
      gitAt(alpha, 'add', '.');
      gitAt(alpha, 'commit', '-m', 'Remote target');
      const alphaTarget = gitAt(alpha, 'rev-parse', 'HEAD');
      gitAt(alpha, 'push', 'origin', 'HEAD:refs/heads/feature/from-topic');
      gitAt(alpha, 'push', 'origin', 'HEAD:refs/heads/remote-only');
      gitAt(alpha, 'push', 'origin', 'HEAD:refs/heads/remote-extra');
      gitAt(alpha, 'switch', 'main');
      gitAt(alpha, 'branch', '-D', 'remote-source');
      const betaMain = gitAt(beta, 'rev-parse', 'HEAD');
      gitAt(beta, 'push', 'origin', 'HEAD:refs/heads/beta-remote-one');
      gitAt(beta, 'push', 'origin', 'HEAD:refs/heads/beta-remote-two');
      const betaTree = gitAt(beta, 'rev-parse', `${betaMain}^{tree}`);
      const oldCommit = gitAtWithEnv(beta, { GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z' },
        'commit-tree', betaTree, '-p', betaMain, '-m', 'old dated branch');
      const newCommit = gitAtWithEnv(beta, { GIT_AUTHOR_DATE: '2030-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2030-01-01T00:00:00Z' },
        'commit-tree', betaTree, '-p', betaMain, '-m', 'new dated branch');
      gitAt(beta, 'push', 'origin', `${oldCommit}:refs/heads/date-old`);
      gitAt(beta, 'push', 'origin', `${newCommit}:refs/heads/date-new`);
      for (let index = 1; index <= 22; index++) {
        gitAt(beta, '--git-dir', betaBare, 'update-ref', `refs/heads/k-${String(index).padStart(2, '0')}`, betaMain);
      }
      const gammaMain = gitAt(gamma, 'rev-parse', 'HEAD');
      gitAt(gamma, 'switch', '-c', 'remote-source');
      await writeFile(join(gamma, 'remote-target.txt'), 'different remote tip\n');
      gitAt(gamma, 'add', '.');
      gitAt(gamma, 'commit', '-m', 'Gamma remote target');
      const gammaTarget = gitAt(gamma, 'rev-parse', 'HEAD');
      gitAt(gamma, 'push', 'origin', 'HEAD:refs/heads/feature/from-topic');
      gitAt(gamma, 'switch', 'main');
      gitAt(gamma, 'branch', '-D', 'remote-source');

      const folderCount = vscode.workspace.workspaceFolders?.length ?? 0;
      assert.equal(vscode.workspace.updateWorkspaceFolders(folderCount, 0, { uri: vscode.Uri.file(remoteWorkspace), name: 'Remote fixtures' }), true);
      remoteFolderAdded = true;
      await waitFor(() => vscode.workspace.workspaceFolders?.length === folderCount + 1, 'External remote fixture folder was not added.');
      await vscode.commands.executeCommand('superCat.refresh');
      await waitFor(() => latestState?.branches.find(branch => branch.name === 'main')?.repos
        .some(repo => repo.root.toLowerCase() === alpha.toLowerCase()), 'Remote fixture repositories were not discovered.');

      let repositoryChoices;
      vscode.window.showQuickPick = async (items, options) => {
        if (options?.canPickMany) { repositoryChoices = items; return items; }
        const title = options?.title ?? '';
        if (title.includes(': add ')) {
          if (title.startsWith('alpha:')) { return items.find(item => item.mode === 'pull' && item.head.remote === 'origin'); }
          return items.find(item => item.mode === 'local');
        }
        if (title.includes('base branch for')) { return items.find(item => item.label === 'main'); }
        throw new Error(`Unexpected QuickPick in addBranchRepos test: ${title}`);
      };
      reportedErrors.length = 0;
      await vscode.commands.executeCommand('superCat.addBranchRepos', branchNode('feature/from-topic'));
      assert.deepEqual(reportedErrors, []);
      assert.deepEqual(repositoryChoices.map(item => item.label).sort(), ['alpha', 'beta', 'gamma']);

      assert.equal(gitAt(alpha, 'branch', '--show-current'), 'main');
      assert.equal(gitAt(alpha, 'rev-parse', 'refs/heads/feature/from-topic'), alphaTarget);
      assert.equal(gitAt(alpha, 'rev-parse', 'refs/heads/main'), alphaMain);
      assert.equal(upstreamOf(alpha, 'feature/from-topic'), 'origin/feature/from-topic');

      assert.equal(gitAt(beta, 'branch', '--show-current'), 'main');
      assert.equal(gitAt(beta, 'rev-parse', 'refs/heads/feature/from-topic'), betaMain);
      assert.equal(upstreamOf(beta, 'feature/from-topic'), '');

      assert.equal(gitAt(gamma, 'branch', '--show-current'), 'main');
      assert.equal(gitAt(gamma, 'rev-parse', 'refs/heads/feature/from-topic'), gammaMain);
      assert.notEqual(gammaTarget, gammaMain);
      assert.equal(upstreamOf(gamma, 'feature/from-topic'), '');

      const panelMessages = [];
      const panelHandlers = new Set();
      const panels = [];
      let panelDispose;
      let revealCount = 0;
      const previousCreateWebviewPanel = vscode.window.createWebviewPanel;
      vscode.window.createWebviewPanel = (viewType, title, showOptions, options) => {
        const webview = {
          cspSource: 'vscode-webview:', options, html: '',
          asWebviewUri: uri => uri,
          postMessage: async message => { panelMessages.push(message); return true; },
          onDidReceiveMessage: handler => {
            panelHandlers.add(handler);
            return { dispose: () => panelHandlers.delete(handler) };
          }
        };
        const panel = {
          viewType, title, webview,
          reveal: () => { revealCount++; },
          onDidDispose: handler => { panelDispose = handler; return { dispose() {} }; },
          dispose: () => { if (panelDispose) { panelDispose(); } }
        };
        panels.push(panel);
        return panel;
      };
      const sendPanel = message => { for (const handler of panelHandlers) { handler(message); } };
      try {
        await vscode.commands.executeCommand('superCat.pullRemoteBranch');
        assert.equal(panels.length, 1, 'Pull remote branch should open one main-editor WebviewPanel.');
        assert.equal(panels[0].title, 'Pull remote branch');
        assert.ok(panels[0].webview.html.includes('pull.js'));
        assert.ok(panels[0].webview.html.includes('pull.css'));
        sendPanel({ type: 'ready' });
        const reposMessage = await waitFor(() => panelMessages.find(message => message.type === 'repos'), 'Pull page did not receive repositories.');
        assert.ok(reposMessage.repos.some(repo => repo.id === alpha));
        assert.ok(reposMessage.repos.some(repo => repo.id === beta));
        assert.ok(reposMessage.repos.some(repo => repo.id === gamma));
        assert.equal(panelMessages.filter(message => message.type === 'branches').length, 0, 'The panel only pushes branch lists after the page requests them.');
        await vscode.commands.executeCommand('superCat.pullRemoteBranch');
        assert.equal(panels.length, 1, 'Opening the pull page again should reveal the existing panel.');
        assert.equal(revealCount, 1);

        sendPanel({ type: 'reloadRepos' });
        const refreshedRepos = await waitFor(() => panelMessages.slice().reverse().find(message => message.type === 'repos' && message.refreshed),
          'Refreshing the pull page did not rescan and republish local repositories.');
        assert.ok(panelMessages.some(message => message.type === 'reposLoading'));
        assert.ok(refreshedRepos.repos.some(repo => repo.id === alpha));
        assert.ok(refreshedRepos.repos.some(repo => repo.id === beta));

        const firstBetaPage = await vscode.commands.executeCommand('superCat.listRemoteBranches', beta, { page: 1, refresh: true });
        assert.equal(firstBetaPage.page, 1);
        assert.equal(firstBetaPage.pageSize, 20);
        assert.equal(firstBetaPage.total, 27);
        assert.equal(firstBetaPage.branches.length, 20);
        assert.equal(firstBetaPage.hasMore, true);
        assert.equal(firstBetaPage.branches[0].name, 'date-new');
        assert.ok(firstBetaPage.branches[0].updatedAt > firstBetaPage.branches[1].updatedAt);
        const secondBetaPage = await vscode.commands.executeCommand('superCat.listRemoteBranches', beta, { page: 2 });
        assert.equal(secondBetaPage.branches.length, 7);
        assert.equal(secondBetaPage.hasMore, false);
        assert.equal(secondBetaPage.branches[secondBetaPage.branches.length - 1].name, 'date-old');
        const searchBeta = await vscode.commands.executeCommand('superCat.listRemoteBranches', beta, { query: 'K-21', page: 1 });
        assert.equal(searchBeta.total, 1);
        assert.deepEqual(searchBeta.branches.map(branch => branch.name), ['k-21']);
        assert.equal(searchBeta.hasMore, false);
        assert.equal(searchBeta.query, 'K-21');
        const dateSearch = await vscode.commands.executeCommand('superCat.listRemoteBranches', beta, { query: 'DATE-', page: 1 });
        assert.deepEqual(dateSearch.branches.map(branch => branch.name), ['date-new', 'date-old']);

        sendPanel({ type: 'loadBranches', repoId: alpha, query: '', page: 1, pageSize: 20, requestId: 1, refresh: true });
        const alphaBranches = await waitFor(() => panelMessages.slice().reverse().find(message => message.type === 'branches' && message.repoId === alpha && message.partial !== true),
          'Pull page did not receive the alpha branch list.');
        assert.deepEqual(alphaBranches.errors, []);
        assert.equal(alphaBranches.requestId, 1);
        const alphaRemoteOnly = alphaBranches.branches.find(branch => branch.remote === 'origin' && branch.name === 'remote-only');
        assert.equal(alphaRemoteOnly.local, false);
        assert.equal(alphaRemoteOnly.oid, alphaTarget);
        assert.equal(alphaBranches.branches.find(branch => branch.remote === 'origin' && branch.name === 'remote-extra').local, false);
        assert.equal(alphaBranches.branches.find(branch => branch.remote === 'origin' && branch.name === 'feature/from-topic').local, true);
        assert.equal(alphaBranches.branches.find(branch => branch.remote === 'origin' && branch.name === 'main').local, true);

        sendPanel({ type: 'loadBranches', repoId: beta, query: '', page: 1, pageSize: 20, requestId: 1, refresh: true });
        const betaBranches = await waitFor(() => panelMessages.find(message => message.type === 'branches' && message.repoId === beta && message.partial !== true),
          'Pull page did not receive the beta branch list.');
        assert.deepEqual(betaBranches.errors, []);
        assert.equal(betaBranches.total, 27);
        assert.equal(betaBranches.branches.length, 20);
        assert.equal(betaBranches.hasMore, true);
        assert.equal(betaBranches.branches[0].name, 'date-new');
        assert.equal(betaBranches.branches.find(branch => branch.name === 'beta-remote-one').local, false);
        assert.equal(betaBranches.branches.find(branch => branch.name === 'beta-remote-two').local, false);

        sendPanel({ type: 'loadBranches', repoId: beta, query: 'k-21', page: 1, pageSize: 20, requestId: 2, refresh: false });
        const betaSearch = await waitFor(() => panelMessages.find(message => message.type === 'branches' && message.repoId === beta && message.requestId === 2 && message.partial !== true),
          'Pull page did not receive the searched beta branch list.');
        assert.equal(betaSearch.total, 1);
        assert.deepEqual(betaSearch.branches.map(branch => branch.name), ['k-21']);
        assert.equal(betaSearch.hasMore, false);
        sendPanel({ type: 'loadBranches', repoId: beta, query: '', page: 2, pageSize: 20, requestId: 3, refresh: false });
        const betaSecondPage = await waitFor(() => panelMessages.find(message => message.type === 'branches' && message.repoId === beta && message.requestId === 3 && message.partial !== true),
          'Pull page did not receive the second beta branch page.');
        assert.equal(betaSecondPage.page, 2);
        assert.equal(betaSecondPage.branches.length, 7);
        assert.equal(betaSecondPage.hasMore, false);

        reportedErrors.length = 0;
        sendPanel({ type: 'pull', targets: [
          { repoId: alpha, remote: 'origin', name: 'remote-only' },
          { repoId: alpha, remote: 'origin', name: 'remote-extra' },
          { repoId: beta, remote: 'origin', name: 'beta-remote-one' }
        ] });
        const finished = await waitFor(() => panelMessages.find(message => message.type === 'pullFinished'),
          'Batch pull across repositories did not finish.');
        assert.equal(finished.completed.length, 3);
        assert.deepEqual(finished.failed, []);
        assert.equal(panelMessages.filter(message => message.type === 'pullProgress' && message.status === 'done').length, 3);
        assert.deepEqual(reportedErrors, []);
        assert.equal(gitAt(alpha, 'rev-parse', 'refs/heads/remote-only'), alphaTarget);
        assert.equal(gitAt(alpha, 'rev-parse', 'refs/heads/remote-extra'), alphaTarget);
        assert.equal(upstreamOf(alpha, 'remote-only'), 'origin/remote-only');
        assert.equal(upstreamOf(alpha, 'remote-extra'), 'origin/remote-extra');
        assert.equal(gitAt(alpha, 'branch', '--show-current'), 'main');
        assert.equal(gitAt(beta, 'rev-parse', 'refs/heads/beta-remote-one'), betaMain);
        assert.equal(upstreamOf(beta, 'beta-remote-one'), 'origin/beta-remote-one');
        assert.equal(gitAt(beta, 'branch', '--show-current'), 'main');
        const afterPull = await vscode.commands.executeCommand('superCat.listRemoteBranches', alpha, { query: 'remote-', page: 1 });
        assert.equal(afterPull.branches.find(branch => branch.name === 'remote-only').local, true);
        assert.equal(afterPull.branches.find(branch => branch.name === 'remote-extra').local, true);
        const afterBetaPull = await vscode.commands.executeCommand('superCat.listRemoteBranches', beta, { query: 'beta-remote-one', page: 1 });
        assert.equal(afterBetaPull.branches.find(branch => branch.name === 'beta-remote-one').local, true);

        const progressBefore = panelMessages.filter(message => message.type === 'pullProgress' && message.status === 'error').length;
        sendPanel({ type: 'pull', targets: [{ repoId: alpha, remote: 'origin', name: 'remote-only' }] });
        await waitFor(() => panelMessages.filter(message => message.type === 'pullProgress' && message.status === 'error').length > progressBefore,
          'Pulling an already local branch did not report a per-target error.');
        const secondFinished = await waitFor(() => panelMessages.filter(message => message.type === 'pullFinished')[1],
          'Failed target did not finish the batch.');
        assert.equal(secondFinished.completed.length, 0);
        assert.equal(secondFinished.failed.length, 1);
        assert.match(secondFinished.failed[0].error, /already exists locally/);
      } finally {
        vscode.window.createWebviewPanel = previousCreateWebviewPanel;
        if (panelDispose) { panelDispose(); }
      }
    } finally {
      vscode.window.showQuickPick = previousQuickPick;
      if (remoteFolderAdded) {
        const folders = vscode.workspace.workspaceFolders ?? [];
        const index = folders.findIndex(folder => folder.uri.fsPath.toLowerCase() === remoteWorkspace.toLowerCase());
        if (index >= 0) { vscode.workspace.updateWorkspaceFolders(index, 1); }
        await new Promise(resolve => setTimeout(resolve, 250));
      }
      await rm(remoteBase, { recursive: true, force: true }).catch(() => undefined);
    }

    const pullRepo = { id: 'pulls:repo', label: 'repo', context: 'catPullRepo', expanded: true,
      children: [{ id: 'pulls:repo#1', label: '#1 Pull request' }] };
    const pullTree = new Tree();
    pullTree.seedDefaultExpansion([pullRepo.id], true);
    pullTree.setRoots([pullRepo]);
    assert.equal(pullTree.isExpandedId(pullRepo.id), true);
    pullTree.setExpansionState(pullRepo.id, false);
    assert.equal(pullTree.isExpandedId(pullRepo.id), false);
    pullTree.dispose();

    const branch = { id: 'branch', label: 'branch', children: [{ id: 'repo', label: 'repo' }] };
    const tree = new Tree();
    tree.setRoots([branch]);
    assert.equal(tree.isExpandedId(branch.id), false);
    assert.equal(tree.hasExpandedRoots(), false);
    tree.expandRoots();
    assert.equal(tree.hasExpandedRoots(), true);
    assert.equal(tree.isExpandedId(branch.id), true);
    tree.collapseAll();
    assert.equal(tree.hasExpandedRoots(), false);
    assert.equal(tree.isExpandedId(branch.id), false);
    tree.dispose();

    const expandedRoot = { id: 'repo-expanded', label: 'repo', expanded: true, children: [{ id: 'pr-row', label: '#1' }] };
    const expandedTree = new Tree();
    expandedTree.setRoots([expandedRoot]);
    assert.equal(expandedTree.hasExpandedRoots(), true);
    expandedTree.collapseAll();
    assert.equal(expandedTree.hasExpandedRoots(), false);
    expandedTree.expandRoots();
    assert.equal(expandedTree.hasExpandedRoots(), true);
    let touched = 0;
    expandedTree.onDidChangeTreeData(() => { touched++; });
    expandedTree.touch(expandedRoot);
    assert.equal(touched, 1);
    expandedTree.dispose();

    const workflowNode = { id: 'workflow-row', label: 'Build', workflowId: 10 };
    const prRow = { id: 'pr-row', label: '#1', children: [workflowNode] };
    const repoRow = { id: 'repo-row', label: 'repo', expanded: true, children: [prRow] };
    const pullLevelTree = new Tree();
    pullLevelTree.setRoots([repoRow]);
    pullLevelTree.expandRoots();
    assert.equal(pullLevelTree.isExpandedId(repoRow.id), true);
    assert.equal(pullLevelTree.isExpandedId(prRow.id), false);
    assert.equal(pullLevelTree.isExpandedId(workflowNode.id), false);
    pullLevelTree.expandTopLevelOnly();
    assert.equal(pullLevelTree.isExpandedId(repoRow.id), true);
    assert.equal(pullLevelTree.isExpandedId(prRow.id), false);
    assert.equal(pullLevelTree.isExpandedId(workflowNode.id), false);
    pullLevelTree.setExpandedMany([prRow, workflowNode], true);
    assert.equal(pullLevelTree.isExpandedId(prRow.id), true);
    assert.equal(pullLevelTree.isExpandedId(workflowNode.id), true);
    pullLevelTree.setExpandedMany([workflowNode], false);
    assert.equal(pullLevelTree.isExpandedId(prRow.id), true);
    assert.equal(pullLevelTree.isExpandedId(workflowNode.id), false);
    pullLevelTree.dispose();

    const ref = name => ({ name, fullName: `refs/heads/${name}`, oid: 'a'.repeat(40) });
    const policyRepo = (commonDir, names) => ({ root: commonDir, commonDir, name: commonDir, dirty: false, otherWorktreeDirty: {},
      local: names.map(ref), tracking: [], remotes: [], otherWorktrees: {} });
    const onlyMain = policyRepo('one', ['main']);
    const mainAndTopic = policyRepo('two', ['main', 'topic']);
    const topicOnly = policyRepo('three', ['topic']);
    assert.equal(canDeleteRepositoryBranch(onlyMain, 'main', 'main'), false);
    assert.equal(canDeleteRepositoryBranch(mainAndTopic, 'topic', 'main'), true);
    assert.equal(canDeleteRepositoryBranch(mainAndTopic, 'main', 'main'), true);
    assert.equal(canDeleteRepositoryBranch(topicOnly, 'topic', 'main'), false);
    assert.equal(canDeleteBranchEverywhere([onlyMain], 'main', 'main'), false);
    assert.equal(canDeleteBranchEverywhere([mainAndTopic], 'main', 'main'), false);
    assert.equal(canDeleteBranchEverywhere([mainAndTopic, topicOnly], 'topic', 'main'), true);
    assert.equal(canAddBranchToRepository([mainAndTopic, topicOnly], 'topic'), false);
    assert.equal(canAddBranchToRepository([mainAndTopic, topicOnly], 'main'), true);
  } finally {
    vscode.window.showInputBox = originalInput;
    vscode.window.showQuickPick = originalQuickPick;
    vscode.window.showWarningMessage = originalWarning;
    vscode.window.showErrorMessage = originalError;
  }
  await writeFile(join(root, '.extension-host-test-passed'), 'Activation, Explorer-style compact folders, status-colored names with theme icons, live uncommitted updates, remote/local add-repo plans, progressive main-editor pull page, PR-level expansion, lazy workflow structure, and safe branch deletion verified.\n');
  } catch (error) {
    await writeFile(join(root, '.extension-host-test-failed'), error instanceof Error ? error.stack ?? error.message : String(error));
    throw error;
  }
};
