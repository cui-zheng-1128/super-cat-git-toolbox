const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync } = require('node:fs');
const { rm } = require('node:fs/promises');
const Module = require('node:module');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');

function loadFreshExtension() {
  const dist = join(__dirname, '..', 'dist');
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(dist)) { delete require.cache[key]; }
  }
  return require('../dist/extension.js');
}

function createVscodeMock(root, logLines, state) {
  const disposable = () => ({ dispose() {} });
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
    static joinPath(base, ...parts) { return Uri.file(join(base.fsPath, ...parts)); }
    static parse(value) { return new Uri('https', value); }
    toString() { return `${this.scheme}://${this.path}${this.query ? `?${this.query}` : ''}`; }
  }
  class TreeItem { constructor(label, collapsibleState) { this.label = label; this.collapsibleState = collapsibleState; } }
  class ThemeIcon { constructor(id, color) { this.id = id; this.color = color; } }
  class ThemeColor { constructor(id) { this.id = id; } }
  class FileDecoration { constructor(badge, tooltip, color) { this.badge = badge; this.tooltip = tooltip; this.color = color; } }
  ThemeIcon.File = { id: 'file-theme' };
  ThemeIcon.Folder = { id: 'folder-theme' };
  const registered = new Map();
  const contexts = new Map();
  const vscode = {
    EventEmitter, Uri, TreeItem, ThemeIcon, ThemeColor, FileDecoration,
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    ColorThemeKind: { Light: 1, Dark: 2, HighContrast: 3, HighContrastLight: 4 },
    ViewColumn: { Active: -1 },
    workspace: {
      isTrusted: true,
      workspaceFolders: [{ uri: Uri.file(root), name: 'fixture', index: 0 }],
      textDocuments: [],
      getConfiguration: section => ({
        get: (key, fallback) => {
          if (section === 'superCat' && key === 'logLevel') { return state.logLevel ?? 'info'; }
          if (section === 'superCat' && key === 'defaultBranch') { return 'main'; }
          if (section === 'explorer' && key === 'compactFolders') { return false; }
          return fallback;
        }
      }),
      fs: { delete: async uri => { await rm(uri.fsPath, { recursive: true, force: true }); } },
      createFileSystemWatcher: pattern => {
        const watcher = {
          pattern, create: [], change: [], remove: [],
          onDidCreate(handler) { this.create.push(handler); return disposable(); },
          onDidChange(handler) { this.change.push(handler); return disposable(); },
          onDidDelete(handler) { this.remove.push(handler); return disposable(); },
          dispose() {}
        };
        (state.watchers ??= []).push(watcher);
        return watcher;
      },
      onDidChangeConfiguration: handler => { (state.configListeners ??= []).push(handler); return disposable(); },
      onDidChangeWorkspaceFolders: () => disposable(),
      registerTextDocumentContentProvider: () => disposable(),
      openTextDocument: async () => ({ languageId: 'plaintext' }),
      onDidSaveTextDocument: () => disposable()
    },
    window: {
      activeColorTheme: { kind: 2 },
      createOutputChannel: () => ({ appendLine: line => { logLines.push(line); }, dispose() {} }),
      createTreeView: (id, options) => {
        const view = {
          id, provider: options.treeDataProvider, message: '', visible: true,
          expandHandlers: [], collapseHandlers: [], selectionHandlers: [],
          onDidExpandElement(handler) { this.expandHandlers.push(handler); return disposable(); },
          onDidCollapseElement(handler) { this.collapseHandlers.push(handler); return disposable(); },
          onDidChangeSelection(handler) { this.selectionHandlers.push(handler); return disposable(); },
          dispose() {}
        };
        state.treeViews[id] = view;
        return view;
      },
      registerWebviewViewProvider: (id, provider) => {
        if (id === 'superCat.branches') { state.branchesProvider = provider; }
        else if (id === 'superCat.pullRequests') { state.pullsProvider = provider; }
        return disposable();
      },
      registerFileDecorationProvider: provider => { state.decorationProvider = provider; return disposable(); },
      createWebviewPanel: (viewType, title, column, options) => {
        const handlers = new Set();
        const panel = {
          viewType, title, column, options, messages: [], revealed: false, disposed: false, disposeHandlers: [],
          webview: {
            cspSource: 'vscode-webview:', options: {}, html: '',
            asWebviewUri: uri => uri,
            postMessage: async message => { panel.messages.push(message); return true; },
            onDidReceiveMessage: handler => { handlers.add(handler); return { dispose: () => handlers.delete(handler) }; }
          },
          reveal() { panel.revealed = true; },
          onDidDispose(handler) { panel.disposeHandlers.push(handler); return { dispose() {} }; },
          dispose() {
            if (panel.disposed) { return; }
            panel.disposed = true;
            for (const handler of panel.disposeHandlers) { handler(); }
          },
          send(message) { for (const handler of [...handlers]) { handler(message); } }
        };
        state.panels.push(panel);
        return panel;
      },
      onDidChangeActiveColorTheme: handler => { (state.themeListeners ??= []).push(handler); return disposable(); },
      onDidCloseTerminal: () => disposable(),
      withProgress: async (_options, task) => task(),
      showErrorMessage: async message => { state.errors.push(String(message)); return undefined; },
      showInformationMessage: async message => { (state.infoMessages ??= []).push(String(message)); return undefined; },
      showWarningMessage: async (...args) => args[args.length - 1],
      showInputBox: async () => undefined,
      showQuickPick: async (items, options) => {
        if (state.pickRef && options && typeof options.title === 'string' && options.title.startsWith('Merge which branch')) {
          return items.find(item => item.ref && item.ref.name === state.pickRef);
        }
        return undefined;
      },
      showTextDocument: async () => ({})
    },
    commands: {
      registerCommand: (name, handler) => { registered.set(name, handler); return disposable(); },
      executeCommand: async (name, ...args) => {
        if (registered.has(name)) { return registered.get(name)(...args); }
        if (name === 'setContext') { contexts.set(args[0], args[1]); return undefined; }
        return undefined;
      }
    },
    authentication: { getSession: async () => state.githubSession },
    extensions: { all: [], onDidChange: () => disposable() },
    env: {
      appName: 'Visual Studio Code',
      openExternal: async uri => { (state.openedUrls ??= []).push(String(uri)); return true; },
      clipboard: { writeText: async text => { state.clipboard = String(text); } }
    }
  };
  return { vscode, registered, contexts };
}

function setupConflictRepo(root, name) {
  const repo = join(root, name);
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.autocrlf', 'false');
  writeFileSync(join(repo, 'a.txt'), 'base\n');
  git('add', '.');
  git('commit', '-m', 'base');
  git('switch', '-c', 'feature');
  writeFileSync(join(repo, 'a.txt'), `${name} feature\n`);
  git('commit', '-am', `${name} feature`);
  git('switch', 'main');
  writeFileSync(join(repo, 'a.txt'), `${name} main\n`);
  git('commit', '-am', `${name} main`);
  git('switch', 'feature');
  return { repo, git };
}

function makeHarness(root) {
  const logLines = [];
  const state = { errors: [], panels: [], pickRef: 'main', treeViews: {}, branchMessages: [], branchHandlers: new Set(), pullMessages: [], pullHandlers: new Set() };
  const mock = createVscodeMock(root, logLines, state);
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'vscode') { return mock.vscode; }
    return originalLoad.call(this, request, parent, isMain);
  };
  let context;
  const waitFor = async (check, message, timeout = 15000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const value = await check();
      if (value) { return value; }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error(`${message}\nLogs:\n${logLines.slice(-50).join('\n')}\nErrors: ${state.errors.join(' | ')}`);
  };
  const openBranches = () => {
    const fakeView = {
      visible: true,
      webview: {
        cspSource: 'vscode-webview:', options: {}, html: '',
        asWebviewUri: uri => uri,
        postMessage: async message => { state.branchMessages.push(message); return true; },
        onDidReceiveMessage: handler => { state.branchHandlers.add(handler); return { dispose: () => state.branchHandlers.delete(handler) }; }
      },
      onDidDispose: () => ({ dispose() {} }),
      onDidChangeVisibility: () => ({ dispose() {} }),
      show() {}
    };
    state.branchesProvider.resolveWebviewView(fakeView, { state: undefined }, { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) });
    state.branchView = fakeView;
    state.sendBranch = message => { for (const handler of [...state.branchHandlers]) { handler(message); } };
    state.sendBranch({ type: 'ready' });
    return fakeView;
  };
  const latestBranchState = () => state.branchMessages.slice().reverse().find(message => message.type === 'state')?.state;
  const openPulls = () => {
    const fakeView = {
      visible: true,
      webview: {
        cspSource: 'vscode-webview:', options: {}, html: '',
        asWebviewUri: uri => uri,
        postMessage: async message => { state.pullMessages.push(message); return true; },
        onDidReceiveMessage: handler => { state.pullHandlers.add(handler); return { dispose: () => state.pullHandlers.delete(handler) }; }
      },
      onDidDispose: () => ({ dispose() {} }),
      onDidChangeVisibility: () => ({ dispose() {} }),
      show() {}
    };
    state.pullsProvider.resolveWebviewView(fakeView, { state: undefined }, { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) });
    state.pullView = fakeView;
    state.sendPull = message => { for (const handler of [...state.pullHandlers]) { handler(message); } };
    state.sendPull({ type: 'ready' });
    return fakeView;
  };
  const latestPullState = () => state.pullMessages.slice().reverse().find(message => message.type === 'state')?.state;
  return {
    logLines, state, mock, waitFor, openBranches, latestBranchState, openPulls, latestPullState,
    async activate() {
      const extension = loadFreshExtension();
      context = { extensionUri: mock.vscode.Uri.file(join(__dirname, '..')), subscriptions: [] };
      extension.activate(context);
      await mock.registered.get('superCat.refresh')();
      assert.deepEqual(state.errors, []);
    },
    async cleanup() {
      Module._load = originalLoad;
      for (const item of context?.subscriptions ?? []) {
        try { item.dispose?.(); } catch { /* 释放订阅与定时器 */ }
      }
      await new Promise(resolve => setTimeout(resolve, 50));
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => undefined);
    }
  };
}

test('should open the conflict page after git merge, batch submit all decisions and close after continue', async t => {
  // Windows 的临时目录可能是 8.3 短路径，原生 realpath 才会展开成与 git 输出一致的长路径。
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'super-cat-conflict-host-')));
  const alpha = setupConflictRepo(root, 'demo');
  const harness = makeHarness(root);
  const { state, mock, waitFor } = harness;
  t.after(() => harness.cleanup());
  await harness.activate();
  for (const id of ['superCat.showConflicts', 'superCat.git.merge', 'superCat.git.cherryPick', 'superCat.conflictListResult',
    'superCat.conflictRepoResult', 'superCat.conflictDetailResult', 'superCat.conflictFileResult', 'superCat.conflictChooseHunkResult', 'superCat.conflictDiscardHunkResult', 'superCat.conflictDiscardFileResult', 'superCat.conflictContinueResult',
    'superCat.conflictAbortResult']) {
    assert.ok(mock.registered.has(id), `Missing command ${id}`);
  }
  assert.equal(mock.registered.has('superCat.conflictSubmitRepoResult'), false, 'Submit is merged into Continue.');

  await mock.registered.get('superCat.git.merge')({ scopes: [{ root: alpha.repo, branch: 'feature' }] });
  const panel = await waitFor(() => state.panels[0], 'Conflict page did not open.');
  assert.equal(panel.viewType, 'superCat.conflicts');
  assert.ok(panel.webview.html.includes('conflict.js'));
  assert.equal(panel.revealed, true);
  assert.equal(mock.contexts.get('superCat.hasConflicts'), true);

  panel.send({ type: 'ready' });
  const reposMessage = await waitFor(() => panel.messages.find(message => message.type === 'repos'), 'Initial repositories missing.');
  const repoDto = reposMessage.repos.find(item => item.id === alpha.repo);
  assert.equal(repoDto.operation.kind, 'merge');
  assert.equal(repoDto.operation.canContinue, true);
  assert.equal(repoDto.operation.canAbort, true);
  assert.equal(repoDto.pending, 1);
  assert.equal(repoDto.total, 1);
  assert.equal(repoDto.ready, false);
  assert.equal(reposMessage.focusRepo, alpha.repo);

  // 重新加载会重新扫描工作区仓库，并重新发布完整的冲突列表。
  panel.send({ type: 'reloadRepos' });
  const reloaded = await waitFor(() => panel.messages.find(message => message.type === 'repos' && message.refreshed === true), 'Reload did not republish repositories.');
  assert.deepEqual(reloaded.repos.map(item => item.id), [alpha.repo]);

  panel.send({ type: 'openDetail', repoId: alpha.repo, requestId: 100 });
  const detailMessage = await waitFor(() => panel.messages.find(message => message.type === 'repoDetail' && message.requestId === 100), 'Conflict detail missing.');
  assert.equal(detailMessage.detail.files.length, 1);
  assert.equal(detailMessage.detail.files[0].hunks.length, 1);
  assert.match(detailMessage.detail.files[0].hunks[0].current, /demo feature/);
  assert.match(detailMessage.detail.files[0].hunks[0].incoming, /demo main/);
  assert.match(readFileSync(join(alpha.repo, 'a.txt'), 'utf8'), /<<<<<<<|=======/);

  // 仅记录决定时不写文件：工作树仍保留冲突标记。
  const revision = detailMessage.detail.files[0].revision;
  panel.send({ type: 'chooseHunk', repoId: alpha.repo, path: 'a.txt', revision, index: 0, choice: 'current' });
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.match(readFileSync(join(alpha.repo, 'a.txt'), 'utf8'), /<<<<<<<|=======/);
  assert.notEqual(execFileSync('git', ['ls-files', '-u'], { cwd: alpha.repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), '');
  assert.equal(panel.messages.some(message => message.type === 'submitFinished'), false);

  // 丢弃只撤回待提交决定；冲突文件保持不变，该冲突块重新变为未解决状态。
  panel.send({ type: 'discardHunk', repoId: alpha.repo, path: 'a.txt', revision, index: 0 });
  await new Promise(resolve => setTimeout(resolve, 150));
  panel.send({ type: 'openDetail', repoId: alpha.repo, requestId: 101 });
  const afterDiscard = await waitFor(() => panel.messages.find(message => message.type === 'repoDetail' && message.requestId === 101), 'Detail after discard missing.');
  assert.equal(afterDiscard.detail.files[0].hunks[0].pending, undefined);
  assert.equal(afterDiscard.detail.pending, 1);
  assert.match(readFileSync(join(alpha.repo, 'a.txt'), 'utf8'), /<<<<<<<|=======/);
  assert.notEqual(execFileSync('git', ['ls-files', '-u'], { cwd: alpha.repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), '');

  panel.send({ type: 'chooseHunk', repoId: alpha.repo, path: 'a.txt', revision, index: 0, choice: 'current' });
  await new Promise(resolve => setTimeout(resolve, 150));

  // Continue 合并了统一提交：写回文件、git add 并执行 merge --continue。
  panel.send({ type: 'continue', repoId: alpha.repo });
  const finished = await waitFor(() => panel.messages.find(message => message.type === 'continueFinished'), 'Continue did not finish.');
  assert.equal(finished.ok, true);
  assert.equal(finished.completed, true);
  assert.equal(finished.kind, 'merge');
  assert.equal(readFileSync(join(alpha.repo, 'a.txt'), 'utf8'), 'demo feature\n');
  assert.equal(execFileSync('git', ['ls-files', '-u'], { cwd: alpha.repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), '');
  await waitFor(() => panel.messages.find(message => message.type === 'repoRemoved' && message.repoId === alpha.repo), 'Finished repository was not removed.');
  await waitFor(() => panel.disposed, 'Conflict page should close automatically after the last repository completes.');
  assert.equal(mock.contexts.get('superCat.hasConflicts'), false);
  assert.equal(alpha.git('show', 'HEAD:a.txt'), 'demo feature');
  assert.match(alpha.git('log', '-1', '--format=%s'), /Merge branch 'main'/);
  assert.deepEqual(state.errors, []);
});

test('should sync manual editor conflict resolution and restore conflict markers on discard', async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'super-cat-conflict-sync-')));
  const alpha = setupConflictRepo(root, 'demo');
  const harness = makeHarness(root);
  const { state, mock, waitFor } = harness;
  t.after(() => harness.cleanup());
  await harness.activate();
  await mock.registered.get('superCat.git.merge')({ scopes: [{ root: alpha.repo, branch: 'feature' }] });
  const panel = await waitFor(() => state.panels[0], 'Conflict page did not open.');
  panel.send({ type: 'ready' });
  await waitFor(() => panel.messages.find(message => message.type === 'repos'), 'Initial repositories missing.');
  panel.send({ type: 'openDetail', repoId: alpha.repo, requestId: 200 });
  const initialDetail = await waitFor(() => panel.messages.find(message => message.type === 'repoDetail' && message.requestId === 200), 'Initial detail missing.');
  assert.equal(initialDetail.detail.files[0].hunks.length, 1);
  assert.equal(initialDetail.detail.files[0].manualResolved, undefined);
  const originalConflict = readFileSync(join(alpha.repo, 'a.txt'), 'utf8');
  const originalStages = execFileSync('git', ['ls-files', '-u'], { cwd: alpha.repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  assert.match(originalConflict, /<<<<<<<|=+/);

  // 模拟用户在编辑器中删除冲突标记并保存。
  const detailResponsesBeforeManual = panel.messages.filter(message => message.type === 'repoDetail').length;
  writeFileSync(join(alpha.repo, 'a.txt'), 'manual editor resolution\n');
  const worktreeWatcher = state.watchers.find(watcher => watcher.pattern === '**/*');
  for (const handler of worktreeWatcher.change) { handler(mock.vscode.Uri.file(join(alpha.repo, 'a.txt'))); }
  const manualUpdate = await waitFor(() => panel.messages.find(message => message.type === 'repoFileUpdated'
    && message.repoId === alpha.repo && message.path === 'a.txt' && message.version > initialDetail.detail.version),
    'Manual editor save did not publish a targeted file update.');
  assert.equal(panel.messages.filter(message => message.type === 'repoDetail').length, detailResponsesBeforeManual, 'Passive sync must not reload the repository detail.');
  assert.equal(panel.messages.filter(message => message.type === 'repoUpsert' && message.repo && message.repo.id === alpha.repo).length, 0, 'Passive sync must not push a repository-level upsert.');
  assert.equal(manualUpdate.removed, undefined);
  assert.ok(manualUpdate.file);
  assert.equal(manualUpdate.file.hunks.length, 0);
  assert.deepEqual(manualUpdate.file.manualResolved.map(hunk => hunk.index), [0]);
  assert.equal(manualUpdate.file.modifiedOnDisk, true);
  assert.equal(manualUpdate.file.resolvedOnDisk, true);
  assert.equal(manualUpdate.file.canStage, true);
  panel.send({ type: 'openDetail', repoId: alpha.repo, requestId: 201 });
  const manualDetail = await waitFor(() => panel.messages.find(message => message.type === 'repoDetail' && message.requestId === 201), 'Manual resolution detail missing.');
  const manualFile = manualDetail.detail.files[0];
  assert.equal(manualFile.hunks.length, 0);
  assert.deepEqual(manualFile.manualResolved.map(hunk => hunk.index), [0]);
  assert.equal(manualFile.modifiedOnDisk, true);
  assert.equal(manualFile.resolvedOnDisk, true);
  assert.equal(manualDetail.detail.pending, 0);
  assert.equal(manualDetail.detail.total, 1);
  assert.equal(manualDetail.detail.resolvedFiles, 1);
  assert.equal(manualDetail.detail.ready, true);

  // Discard 将工作树精确恢复为最初的冲突版本，并保持索引中的未合并 stage 不变。
  const updatesBeforeDiscard = panel.messages.filter(message => message.type === 'repoFileUpdated' && message.path === 'a.txt').length;
  const upsertsBeforeDiscard = panel.messages.filter(message => message.type === 'repoUpsert' && message.repo && message.repo.id === alpha.repo).length;
  panel.send({ type: 'discardFile', repoId: alpha.repo, path: 'a.txt' });
  const restoredUpdate = await waitFor(() => panel.messages.find(message => message.type === 'repoFileUpdated'
    && message.repoId === alpha.repo && message.path === 'a.txt' && message.version > manualUpdate.version),
    'Discard did not publish a targeted restored file update.');
  assert.equal(panel.messages.filter(message => message.type === 'repoUpsert' && message.repo && message.repo.id === alpha.repo).length, upsertsBeforeDiscard, 'Discard must not push a repository-level upsert.');
  assert.ok(restoredUpdate.file);
  assert.equal(restoredUpdate.file.hunks.length, 1);
  assert.equal(restoredUpdate.file.manualResolved, undefined);
  assert.equal(restoredUpdate.file.modifiedOnDisk, undefined);
  assert.equal(restoredUpdate.file.resolvedOnDisk, undefined);
  assert.equal(readFileSync(join(alpha.repo, 'a.txt'), 'utf8'), originalConflict);
  assert.equal(execFileSync('git', ['ls-files', '-u'], { cwd: alpha.repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), originalStages);
  // 自写入产生的后续文件监听应被版本比对吸收，不再重复推送同一文件的更新。
  await new Promise(resolve => setTimeout(resolve, 350));
  assert.equal(panel.messages.filter(message => message.type === 'repoFileUpdated' && message.path === 'a.txt').length, updatesBeforeDiscard + 1);
  panel.send({ type: 'openDetail', repoId: alpha.repo, requestId: 202 });
  const restoredDetail = await waitFor(() => panel.messages.find(message => message.type === 'repoDetail' && message.requestId === 202), 'Restored conflict detail missing.');
  assert.equal(restoredDetail.detail.files[0].hunks.length, 1);
  assert.equal(restoredDetail.detail.files[0].manualResolved, undefined);
  assert.equal(restoredDetail.detail.pending, 1);
  assert.equal(restoredDetail.detail.total, 1);
  assert.equal(restoredDetail.detail.ready, false);

  // 再次在编辑器中手动解决后，Continue 可以直接暂存该文件并完成合并。
  writeFileSync(join(alpha.repo, 'a.txt'), 'final manual resolution\n');
  panel.send({ type: 'continue', repoId: alpha.repo });
  const finished = await waitFor(() => panel.messages.find(message => message.type === 'continueFinished'), 'Manual resolution continue did not finish.');
  assert.equal(finished.ok, true);
  assert.equal(finished.completed, true);
  assert.equal(readFileSync(join(alpha.repo, 'a.txt'), 'utf8'), 'final manual resolution\n');
  assert.deepEqual(state.errors, []);
});

test('should update new repository conflicts incrementally and recover the grouped page after it is closed', async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'super-cat-conflict-multi-')));
  const alpha = setupConflictRepo(root, 'alpha');
  const beta = setupConflictRepo(root, 'beta');
  const harness = makeHarness(root);
  const { state, mock, waitFor } = harness;
  t.after(() => harness.cleanup());
  await harness.activate();

  await mock.registered.get('superCat.git.merge')({ scopes: [{ root: alpha.repo, branch: 'feature' }] });
  const first = await waitFor(() => state.panels[0], 'Conflict page did not open.');
  first.send({ type: 'ready' });
  await waitFor(() => first.messages.find(message => message.type === 'repos' && message.repos.length === 1), 'Initial repository list missing.');

  // 页面已经打开时出现第二个仓库冲突，只发送 repoUpsert，不重发完整 repos 快照。
  await mock.registered.get('superCat.git.merge')({ scopes: [{ root: beta.repo, branch: 'feature' }] });
  await waitFor(() => first.messages.find(message => message.type === 'repoUpsert' && message.repo.id === beta.repo), 'New repository was not pushed incrementally.');
  assert.equal(first.messages.filter(message => message.type === 'repos').length, 1, 'A new conflict must not reload the whole repository list.');
  assert.equal(state.panels.length, 1);

  const resolveRepo = async (panel, repo, base) => {
    panel.send({ type: 'openDetail', repoId: repo, requestId: base });
    const detail = await waitFor(() => panel.messages.find(message => message.type === 'repoDetail' && message.requestId === base), `detail missing for ${repo}`);
    const file = detail.detail.files.find(item => item.path === 'a.txt');
    panel.send({ type: 'chooseHunk', repoId: repo, path: 'a.txt', revision: file.revision, index: 0, choice: 'current' });
    // 不再单独提交：Continue 自动完成整仓库写回、暂存与 --continue。
    panel.send({ type: 'continue', repoId: repo });
    await waitFor(() => panel.messages.find(message => message.type === 'continueFinished' && message.repoId === repo && message.completed), `continue failed for ${repo}`);
  };

  await resolveRepo(first, alpha.repo, 200);
  await waitFor(() => first.messages.find(message => message.type === 'repoRemoved' && message.repoId === alpha.repo), 'alpha was not removed after finishing.');
  assert.equal(first.disposed, false, 'Page must stay open while beta still has conflicts.');

  // 模拟误关页面，再通过标题栏命令恢复剩余仓库。
  first.dispose();
  await mock.registered.get('superCat.showConflicts')();
  await waitFor(() => state.panels.length === 2, 'Conflict page did not reopen from title-bar command.');
  const second = state.panels[1];
  second.send({ type: 'ready' });
  const recovered = await waitFor(() => second.messages.find(message => message.type === 'repos' && message.repos.length === 1)?.repos, 'Remaining repository was not recovered.');
  assert.equal(recovered[0].id, beta.repo);

  await resolveRepo(second, beta.repo, 300);
  await waitFor(() => second.disposed, 'Page should close after every repository finishes.');
  assert.equal(mock.contexts.get('superCat.hasConflicts'), false);
  assert.equal(alpha.git('show', 'HEAD:a.txt'), 'alpha feature');
  assert.equal(beta.git('show', 'HEAD:a.txt'), 'beta feature');
  assert.deepEqual(state.errors, []);
});

test('should abort the conflicting merge from the conflict page and restore the branch', async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'super-cat-conflict-abort-')));
  const alpha = setupConflictRepo(root, 'alpha');
  const before = alpha.git('rev-parse', 'HEAD');
  const harness = makeHarness(root);
  const { state, mock, waitFor } = harness;
  t.after(() => harness.cleanup());
  await harness.activate();

  await mock.registered.get('superCat.git.merge')({ scopes: [{ root: alpha.repo, branch: 'feature' }] });
  const panel = await waitFor(() => state.panels[0], 'Conflict page did not open.');
  panel.send({ type: 'ready' });
  await waitFor(() => panel.messages.find(message => message.type === 'repos' && message.repos.length === 1), 'Repository list missing.');
  panel.send({ type: 'abort', repoId: alpha.repo });
  const aborted = await waitFor(() => panel.messages.find(message => message.type === 'abortFinished'), 'Abort did not finish.');
  assert.equal(aborted.ok, true);
  assert.equal(aborted.aborted, true);
  assert.equal(aborted.kind, 'merge');
  await waitFor(() => panel.disposed, 'Conflict page should close after aborting the last repository.');
  assert.equal(mock.contexts.get('superCat.hasConflicts'), false);
  assert.equal(alpha.git('rev-parse', 'HEAD'), before);
  assert.equal(readFileSync(join(alpha.repo, 'a.txt'), 'utf8'), 'alpha feature\n');
  assert.equal(alpha.git('status', '--porcelain'), '');
  assert.deepEqual(state.errors, []);
});

test('should highlight the conflict title button immediately when the extension loads with existing conflicts', async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'super-cat-conflict-load-')));
  const alpha = setupConflictRepo(root, 'alpha');
  // 在扩展激活之前就让仓库进入冲突状态。
  const conflict = require('node:child_process').spawnSync('git', ['merge', '--no-edit', 'main'], { cwd: alpha.repo, encoding: 'utf8', windowsHide: true, env: { ...process.env, GIT_EDITOR: 'true' } });
  assert.notEqual(conflict.status, 0);
  const harness = makeHarness(root);
  const { state, mock, waitFor } = harness;
  t.after(() => harness.cleanup());
  await harness.activate();
  assert.equal(mock.contexts.get('superCat.hasConflicts'), true);
  await mock.registered.get('superCat.showConflicts')();
  const panel = await waitFor(() => state.panels[0], 'Conflict page did not open for a pre-existing conflict.');
  panel.send({ type: 'ready' });
  const repos = await waitFor(() => panel.messages.find(message => message.type === 'repos')?.repos, 'Pre-existing conflict was not listed.');
  assert.deepEqual(repos.map(repo => repo.id), [alpha.repo]);
  assert.equal(repos[0].operation.kind, 'merge');
});

test('should use one conflict title action that contains both the warning symbol and the Resolve Conflicts wording', () => {
  const manifest = require('../package.json');
  const entries = manifest.contributes.menus['view/title']
    .filter(entry => entry.when.includes('superCat.branches') && entry.group.startsWith('navigation'));
  const leftToRight = entries
    .filter(entry => !['superCat.collapseBranches', 'superCat.stopRefresh'].includes(entry.command))
    .sort((a, b) => Number(a.group.split('@')[1]) - Number(b.group.split('@')[1]))
    .map(entry => entry.command);
  assert.deepEqual(leftToRight, ['superCat.showConflicts', 'superCat.createBranches', 'superCat.pullRemoteBranch', 'superCat.expandBranches', 'superCat.refresh']);
  assert.deepEqual([...leftToRight].reverse(), ['superCat.refresh', 'superCat.expandBranches', 'superCat.pullRemoteBranch', 'superCat.createBranches', 'superCat.showConflicts']);
  const conflictEntries = entries.filter(entry => entry.command === 'superCat.showConflicts');
  assert.equal(conflictEntries.length, 1, 'Conflicts use a single title action rather than a split badge and text button.');
  assert.equal(conflictEntries[0].when, 'view == superCat.branches && superCat.hasConflicts');
  assert.ok(!manifest.contributes.commands.some(command => command.command === 'superCat.showConflictsLabel' || command.title === 'Resolve Conflicts'), 'No separate Resolve Conflicts text command remains.');
  const conflict = manifest.contributes.commands.find(command => command.command === 'superCat.showConflicts');
  assert.equal(conflict.title, '⚠️ Resolve Conflicts', 'The warning symbol and wording live in the same native title label.');
  assert.equal(conflict.icon, undefined, 'The action renders its label as one text-only title button so the wording is not hidden.');
  assert.equal(existsSync(join(__dirname, '..', 'media', 'resolve-conflicts.svg')), false, 'The separate badge icon asset is no longer needed.');
});

test('should render workflow summary rows with the workflow name and no icon', () => {
  const root = join(__dirname, '..');
  const presentationTs = readFileSync(join(root, 'src', 'features', 'pulls', 'pullPresentation.ts'), 'utf8');
  const start = presentationTs.indexOf('function createWorkflowGroupNode');
  assert.ok(start >= 0);
  const end = presentationTs.indexOf('function workflowGroupsOf', start);
  assert.ok(end > start);
  const source = presentationTs.slice(start, end);
  assert.ok(source.includes('label: group.name'));
  assert.ok(source.includes("context: 'catWorkflow'"));
  assert.ok(!/\bicon\s*:/.test(source), 'Workflow summary rows must not render an icon.');
  assert.ok(!source.includes("'extensions'"), 'Workflow rows must not reuse the extensions icon.');
  const githubTs = readFileSync(join(root, 'src', 'core', 'github.ts'), 'utf8');
  assert.ok(githubTs.includes('name: run.workflowName || run.name'), 'Workflow groups prefer the workflow name resolved from Actions metadata.');
});

test('should restrict Cherry Pick to other branches and apply the same eligibility to soft and hard reset', async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'super-cat-commit-menu-')));
  const repo = join(root, 'demo');
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.autocrlf', 'false');
  for (const subject of ['first', 'second', 'third']) {
    writeFileSync(join(repo, 'a.txt'), `${subject}\n`);
    git('add', '.');
    git('commit', '-m', subject, ...(subject === 'second' ? ['-m', 'Copy body'] : []));
  }
  const harness = makeHarness(root);
  const { state, mock, waitFor, openBranches, latestBranchState } = harness;
  t.after(() => harness.cleanup());
  await harness.activate();
  openBranches();
  const expandedBranch = await waitFor(() => {
    const branch = latestBranchState()?.branches.find(candidate => candidate.name === 'main');
    return branch?.repos.length ? branch : undefined;
  }, 'Initial branch state missing.');
  assert.equal(expandedBranch.expanded, true);
  assert.ok(expandedBranch.repos.every(item => !item.expanded && item.rows.length === 0));
  const repoId = `branch:main:${repo}`;
  state.sendBranch({ type: 'activateRepo', id: repoId });
  const repoDto = await waitFor(() => {
    const item = latestBranchState()?.branches.find(branch => branch.name === 'main')?.repos.find(candidate => candidate.id === repoId);
    return item?.expanded && item.rows.filter(row => row.kind === 'commit').length === 3 ? item : undefined;
  }, 'Timeline did not load.');
  const timeline = repoDto.rows.filter(row => row.kind === 'commit');
  assert.deepEqual(timeline.map(row => row.label), ['third', 'second', 'first']);

  const menuFor = async id => {
    const before = state.branchMessages.filter(message => message.type === 'contextMenu' && message.nodeId === id).length;
    state.sendBranch({ type: 'contextMenu', id, x: 20, y: 30 });
    const message = await waitFor(() => {
      const matches = state.branchMessages.filter(entry => entry.type === 'contextMenu' && entry.nodeId === id);
      return matches.length > before ? matches[matches.length - 1] : undefined;
    }, `Context menu missing for ${id}.`);
    return Object.fromEntries(message.items.map(item => [item.id, item]));
  };
  const older = await menuFor(timeline[1].id);
  assert.deepEqual(Object.keys(older), ['copyCommitMessage', 'resetSoft', 'resetHard']);
  assert.equal(older.copyCommitMessage.label, 'Copy Commit Message');
  assert.equal(older.copyCommitMessage.enabled, true);
  assert.equal(older.copyCommitMessage.separatorAfter, true);
  assert.equal(older.resetSoft.enabled, true);
  assert.equal(older.resetHard.label, 'Reset Hard to Here…');
  assert.equal(older.resetHard.enabled, true);
  assert.equal(older.resetHard.danger, true);
  assert.equal(older.resetSoft.danger, undefined);
  // 当前分支上的提交不显示 Cherry Pick；排头提交禁止 Reset，软硬重置判定一致。
  const head = await menuFor(timeline[0].id);
  assert.deepEqual(Object.keys(head), ['copyCommitMessage', 'resetSoft', 'resetHard']);
  assert.equal('git.cherryPick' in head, false, 'Current-branch commits must not show Cherry Pick.');
  assert.equal(head.resetSoft.enabled, false, 'Only the absolute first timeline row is forbidden from resetting.');
  assert.equal(head.resetHard.enabled, false);

  state.sendBranch({ type: 'menuAction', command: 'copyCommitMessage', id: timeline[1].id });
  await waitFor(() => state.clipboard === 'second\n\nCopy body', 'The full multiline commit message was not copied.');
  assert.equal(state.infoMessages.at(-1), 'Commit message copied to clipboard.');
  assert.deepEqual(state.errors, []);
  const rootMenu = await menuFor(timeline[2].id);
  assert.equal(rootMenu.resetSoft.enabled, true);
  assert.equal(rootMenu.resetHard.enabled, true);

  // 存在未提交行时，实际 HEAD 提交上方有未提交行，因此软硬重置均可用。
  writeFileSync(join(repo, 'a.txt'), 'dirty worktree\n');
  await mock.registered.get('superCat.refresh')();
  await waitFor(() => {
    const current = latestBranchState()?.branches.find(branch => branch.name === 'main')?.repos.find(candidate => candidate.id === repoId);
    return current?.rows[0]?.uncommitted ? current : undefined;
  }, 'Uncommitted changes row was not published.');
  const withUncommitted = await menuFor(timeline[0].id);
  assert.deepEqual(Object.keys(withUncommitted), ['copyCommitMessage', 'resetSoft', 'resetHard']);
  assert.equal('git.cherryPick' in withUncommitted, false);
  assert.equal(withUncommitted.resetSoft.enabled, true, 'HEAD stops being the first row once uncommitted changes appear above it.');
  assert.equal(withUncommitted.resetHard.enabled, true);
  const dirtySecond = await menuFor(timeline[1].id);
  assert.equal(dirtySecond.resetSoft.enabled, true);
  assert.equal(dirtySecond.resetHard.enabled, true);

  // 硬重置到当前 HEAD 在执行层同样允许，并丢弃已跟踪文件的未提交修改。
  state.sendBranch({ type: 'menuAction', command: 'resetHard', id: timeline[0].id });
  // Windows 上 git reset --hard 会先删除旧文件再写出新文件，轮询期间可能短暂读不到它，应视为重置尚未完成。
  await waitFor(() => {
    try { return readFileSync(join(repo, 'a.txt'), 'utf8') === 'third\n'; }
    catch { return false; }
  }, 'Reset to the dirty branch HEAD did not discard tracked worktree changes.');
  await waitFor(() => {
    const current = latestBranchState()?.branches.find(branch => branch.name === 'main')?.repos.find(candidate => candidate.id === repoId);
    return current && !current.rows[0]?.uncommitted ? current : undefined;
  }, 'Clean worktree state was not published after Reset Hard.');
  assert.deepEqual(state.errors, []);

  // 切到基于 second 创建的 topic 后只刷新仓库快照、不重新加载 main 的时间线。
  const mainHead = git('rev-parse', 'HEAD');
  git('branch', 'topic', git('rev-parse', 'HEAD~1'));
  git('checkout', 'topic');
  await mock.registered.get('superCat.refresh')();

  const branchMenu = await menuFor('branch:main');
  assert.deepEqual(Object.keys(branchMenu), ['fetchAllFromRemote', 'copyBranchName', 'addBranchRepos', 'deleteBranchEverywhere']);
  assert.equal(branchMenu.fetchAllFromRemote.label, 'Fetch All from Remote');
  assert.equal(branchMenu.fetchAllFromRemote.enabled, true);
  assert.equal(branchMenu.fetchAllFromRemote.separatorAfter, true);
  assert.equal(branchMenu.copyBranchName.label, 'Copy Branch Name');
  assert.equal(branchMenu.copyBranchName.enabled, true);
  assert.equal(branchMenu.copyBranchName.separatorAfter, true);
  assert.equal(branchMenu.addBranchRepos.separatorAfter, undefined);
  state.sendBranch({ type: 'menuAction', command: 'copyBranchName', id: 'branch:main' });
  await waitFor(() => state.clipboard === 'main', 'The branch name was not copied.');
  assert.equal(state.infoMessages.at(-1), 'Branch name copied to clipboard.');
  assert.deepEqual(state.errors, []);

  // 非当前分支缓存行按实时仓库状态判定：显示 Cherry Pick，但没有可重置的当前工作树。
  const staleOlder = await menuFor(timeline[1].id);
  assert.deepEqual(Object.keys(staleOlder), ['copyCommitMessage', 'git.cherryPick', 'resetSoft', 'resetHard']);
  assert.equal(staleOlder.copyCommitMessage.enabled, true);
  assert.equal(staleOlder['git.cherryPick'].label, 'Cherry Pick to Current Branch');
  assert.equal(staleOlder['git.cherryPick'].enabled, true);
  assert.equal(staleOlder.resetSoft.enabled, false);
  assert.equal(staleOlder.resetHard.enabled, false);
  const remoteHead = await menuFor(timeline[0].id);
  assert.equal(remoteHead['git.cherryPick'].enabled, true);
  assert.equal(remoteHead.resetSoft.enabled, false);
  assert.equal(remoteHead.resetHard.enabled, false);
  const remoteOlder = await menuFor(timeline[2].id);
  assert.equal(remoteOlder['git.cherryPick'].enabled, true);
  assert.equal(remoteOlder.resetSoft.enabled, false);
  assert.equal(remoteOlder.resetHard.enabled, false);

  // 当前分支 topic 自己的提交不显示 Cherry Pick。
  const topicId = `branch:topic:${repo}`;
  state.sendBranch({ type: 'activateRepo', id: topicId });
  const topicRepo = await waitFor(() => {
    const item = latestBranchState()?.branches.find(branch => branch.name === 'topic')?.repos.find(candidate => candidate.id === topicId);
    return item?.expanded && item.rows.some(row => row.kind === 'commit') ? item : undefined;
  }, 'Current topic timeline did not load.');
  const topicHead = topicRepo.rows.find(row => row.kind === 'commit' && row.label === 'second');
  assert.ok(topicHead);
  const topicHeadMenu = await menuFor(topicHead.id);
  assert.deepEqual(Object.keys(topicHeadMenu), ['copyCommitMessage', 'resetSoft', 'resetHard']);
  assert.equal(topicHeadMenu.resetSoft.enabled, false);
  assert.equal(topicHeadMenu.resetHard.enabled, false);

  await mock.registered.get('superCat.git.cherryPick')({ scopes: [{ root: repo, branch: 'main' }], commitOid: mainHead });
  assert.deepEqual(state.errors, []);
  assert.equal(git('log', '-1', '--format=%s'), 'third');
  assert.equal(git('show', 'HEAD:a.txt'), 'third');

  // 动作层同样拒绝对当前分支的提交执行 Cherry Pick，即使绕过只显示在非当前分支的菜单。
  const cherryErrors = state.errors.length;
  await mock.registered.get('superCat.git.cherryPick')({ scopes: [{ root: repo, branch: 'topic' }], commitOid: git('rev-parse', 'HEAD') });
  assert.equal(state.errors.length, cherryErrors + 1);
  assert.match(state.errors.at(-1), /only available for commits on a branch other than topic/);
  state.errors.length = cherryErrors;

  // 切回 main：同样的缓存节点重新隐藏 Cherry Pick，并恢复 Reset Soft 与 Reset Hard。
  git('checkout', 'main');
  await mock.registered.get('superCat.refresh')();
  const currentAgain = await menuFor(timeline[1].id);
  assert.deepEqual(Object.keys(currentAgain), ['copyCommitMessage', 'resetSoft', 'resetHard']);
  assert.equal(currentAgain.resetSoft.enabled, true);
  assert.equal(currentAgain.resetHard.enabled, true);
  const cleanHeadAgain = await menuFor(timeline[0].id);
  assert.equal('git.cherryPick' in cleanHeadAgain, false);
  assert.equal(cleanHeadAgain.resetSoft.enabled, false);
  assert.equal(cleanHeadAgain.resetHard.enabled, false);
});

test('should revert committed files into uncommitted worktree edits without changing history', async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'super-cat-revert-committed-')));
  const repo = join(root, 'demo');
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.autocrlf', 'false');
  writeFileSync(join(repo, 'a.txt'), 'base\n');
  writeFileSync(join(repo, 'doomed.txt'), 'doomed\n');
  writeFileSync(join(repo, 'old.txt'), 'line1\nline2\nline3\nline4\n');
  git('add', '-A');
  git('commit', '-m', 'first');
  writeFileSync(join(repo, 'a.txt'), 'second\n');
  writeFileSync(join(repo, 'new.txt'), 'new\n');
  git('rm', '-q', 'doomed.txt');
  git('mv', 'old.txt', 'renamed.txt');
  git('add', '-A');
  git('commit', '-m', 'second');
  const headBefore = git('rev-parse', 'HEAD');
  const logBefore = git('log', '--format=%s');

  const harness = makeHarness(root);
  const { state, waitFor, openBranches, latestBranchState, logLines } = harness;
  t.after(() => harness.cleanup());
  await harness.activate();
  openBranches();
  const repoId = `branch:main:${repo}`;
  const repoState = () => latestBranchState()?.branches.find(branch => branch.name === 'main')?.repos.find(candidate => candidate.id === repoId);
  await waitFor(() => latestBranchState()?.branches.some(branch => branch.name === 'main'), 'Initial branch state missing.');
  state.sendBranch({ type: 'activateRepo', id: repoId });
  const loaded = await waitFor(() => {
    const item = repoState();
    return item?.expanded && item.rows.some(row => row.kind === 'commit' && row.label === 'second') ? item : undefined;
  }, 'Commit timeline did not load.');
  const secondCommit = loaded.rows.find(row => row.kind === 'commit' && row.label === 'second');
  state.sendBranch({ type: 'toggleCommit', id: secondCommit.id });
  const changedFiles = await waitFor(() => {
    const rows = repoState()?.rows ?? [];
    const start = rows.findIndex(row => row.id === secondCommit.id);
    if (start < 0) { return undefined; }
    const owned = [];
    for (let index = start + 1; index < rows.length && rows[index].kind !== 'commit'; index++) { owned.push(rows[index]); }
    return owned.length === 4 && owned.every(row => row.kind === 'file') ? owned : undefined;
  }, 'Committed changed files did not load.');
  const byPath = Object.fromEntries(changedFiles.map(row => [row.path, row]));
  assert.ok(changedFiles.every(row => row.canRevert === true), 'Every committed file row must offer Revert.');
  assert.equal(byPath['a.txt'].status, 'M');
  assert.ok(byPath['new.txt'].status.startsWith('A'));
  assert.ok(byPath['doomed.txt'].status.startsWith('D'));
  assert.ok(byPath['renamed.txt'].status.startsWith('R'));
  assert.equal(byPath['renamed.txt'].oldPath, 'old.txt');
  assert.ok(byPath['doomed.txt'].canOpen === false && byPath['doomed.txt'].canRevert === true, 'Deleted committed files can still be reverted.');

  const commandCompletions = () => logLines.filter(line => line.includes('执行命令 superCat.git.revertFile 完成')).length;
  const revert = async (row, condition, message) => {
    const before = commandCompletions();
    state.sendBranch({ type: 'revertFile', id: row.id });
    await waitFor(() => commandCompletions() > before && condition(), message);
  };

  await revert(byPath['a.txt'], () => readFileSync(join(repo, 'a.txt'), 'utf8') === 'base\n', 'Modified committed file was not restored in the worktree.');
  assert.equal(git('diff', '--name-only', '--', 'a.txt'), 'a.txt', 'Reverted committed content must appear as an unstaged modification.');
  assert.equal(git('diff', '--cached', '--name-only', '--', 'a.txt'), '', 'Reverting a committed file must not stage the change.');

  await revert(byPath['new.txt'], () => !existsSync(join(repo, 'new.txt')), 'Added committed file was not removed from the worktree.');
  assert.equal(git('diff', '--name-only', '--', 'new.txt'), 'new.txt', 'Removing an added file must appear as an unstaged deletion.');

  await revert(byPath['doomed.txt'], () => existsSync(join(repo, 'doomed.txt')), 'Deleted committed file was not restored to the worktree.');
  assert.equal(readFileSync(join(repo, 'doomed.txt'), 'utf8'), 'doomed\n');
  assert.equal(git('ls-files', '--others', '--exclude-standard', '--', 'doomed.txt'), 'doomed.txt', 'Restored deleted file must appear as an untracked addition.');

  await revert(byPath['renamed.txt'], () => existsSync(join(repo, 'old.txt')) && !existsSync(join(repo, 'renamed.txt')), 'Renamed committed file was not restored to its previous path.');
  assert.equal(readFileSync(join(repo, 'old.txt'), 'utf8'), 'line1\nline2\nline3\nline4\n');
  assert.equal(git('diff', '--name-only', '--', 'renamed.txt'), 'renamed.txt');
  assert.equal(git('ls-files', '--others', '--exclude-standard', '--', 'old.txt'), 'old.txt');
  assert.equal(git('diff', '--cached', '--name-only'), '', 'All reverted committed files must remain uncommitted worktree edits.');

  assert.equal(git('rev-parse', 'HEAD'), headBefore, 'Reverting files must never rewrite or replace the selected commit.');
  assert.equal(git('log', '--format=%s'), logBefore);
  assert.equal(git('show', 'HEAD:new.txt'), 'new');
  assert.deepEqual(state.errors, []);

  const dirtyRepo = await waitFor(() => {
    const item = repoState();
    return item?.rows[0]?.uncommitted ? item : undefined;
  }, 'Reverted committed files were not published under Uncommitted changes.');
  state.sendBranch({ type: 'toggleCommit', id: dirtyRepo.rows[0].id });
  const uncommittedFiles = await waitFor(() => {
    const rows = repoState()?.rows ?? [];
    const start = rows.findIndex(row => row.id === dirtyRepo.rows[0].id);
    if (start < 0) { return undefined; }
    const owned = [];
    for (let index = start + 1; index < rows.length && rows[index].kind !== 'commit'; index++) { owned.push(rows[index]); }
    return owned.length === 5 ? owned : undefined;
  }, 'Reverted committed files did not join the uncommitted changes tree.');
  assert.deepEqual(uncommittedFiles.map(row => row.path).sort(), ['a.txt', 'doomed.txt', 'new.txt', 'old.txt', 'renamed.txt']);
  assert.ok(uncommittedFiles.every(row => row.kind === 'file' && row.canRevert === true));
  assert.deepEqual(state.errors, []);
});

test('should hide repositories without a GitHub remote from Pull Requests instead of showing an error', async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'super-cat-pr-no-remote-')));
  const repo = join(root, 'local-only');
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  writeFileSync(join(repo, 'a.txt'), 'local\n');
  git('add', 'a.txt');
  git('commit', '-m', 'local commit');
  const harness = makeHarness(root);
  const { state, mock, waitFor, openBranches, latestBranchState, openPulls, latestPullState } = harness;
  t.after(() => harness.cleanup());
  await harness.activate();
  openBranches();
  openPulls();
  await waitFor(() => latestBranchState()?.branches.some(branch => branch.name === 'main'), 'Local branch state missing.');
  await mock.registered.get('superCat.showPullRequests')({ id: 'branch:main', label: 'main', context: 'catBranch', scopes: [{ root: repo }] });
  const pullsState = await waitFor(() => {
    const current = latestPullState();
    return current && current.rows.length === 0 && current.message === 'No pull requests found.' ? current : undefined;
  }, 'PR view did not publish its empty result.');
  assert.deepEqual(pullsState.rows, [], 'Repositories without a GitHub remote must not appear as PR groups.');
  assert.ok(!pullsState.message.includes('Open pull requests'));
  assert.ok(!pullsState.message.includes('remote'));
  assert.ok(state.pullView.webview.html.includes('pulls.js'));
  assert.ok(state.pullView.webview.html.includes('pulls.css'));
  assert.deepEqual(state.errors, [], 'Missing remote repositories must not produce a PR query error.');
  assert.ok(!harness.logLines.some(line => line.includes('PR 查询问题')), 'No remote error notice should be logged for a skipped local-only repository.');
});

test('should grow workflow rows by name, indent runs and toggle loaded PR rows through the Pull Requests Webview', async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'super-cat-pr-webview-')));
  const repo = join(root, 'demo');
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  writeFileSync(join(repo, 'a.txt'), 'base\n');
  git('add', '.');
  git('commit', '-m', 'base');
  git('remote', 'add', 'origin', 'https://github.com/company/demo.git');
  git('switch', '-c', 'topic');
  writeFileSync(join(repo, 'a.txt'), 'topic\n');
  git('commit', '-am', 'topic change');

  const originalFetch = global.fetch;
  const requests = [];
  const run = (id, workflowId, workflowName, status, conclusion, number, createdAt) => ({
    id, workflow_id: workflowId, name: workflowName, status, conclusion, run_number: number,
    event: 'push', created_at: createdAt, html_url: `https://github.com/company/demo/actions/runs/${id}`
  });
  global.fetch = async url => {
    const target = new URL(String(url));
    requests.push(target.pathname);
    if (target.pathname === '/repos/company/demo') { return Response.json({ full_name: 'company/demo' }); }
    if (target.pathname === '/repos/company/demo/pulls') {
      return Response.json([{
        number: 12, title: 'Fix layout', state: 'open', draft: false, merged_at: null,
        head: { ref: 'topic', sha: 'a'.repeat(40), repo: { full_name: 'company/demo' } },
        base: { ref: 'main' }, html_url: 'https://github.com/company/demo/pull/12'
      }]);
    }
    if (target.pathname === '/repos/company/demo/actions/workflows') {
      return Response.json({ total_count: 2, workflows: [{ id: 20, name: 'Tests' }, { id: 10, name: 'Build' }] });
    }
    if (target.pathname === '/repos/company/demo/actions/runs') {
      return Response.json({
        total_count: 6,
        workflow_runs: [
          run(1, 10, 'Build', 'completed', 'success', 1, '2026-01-01T00:00:01Z'),
          run(2, 20, 'Tests', 'queued', null, 2, '2026-01-01T00:00:03Z'),
          run(3, 10, 'Build', 'in_progress', null, 3, '2026-01-01T00:00:04Z'),
          run(4, 20, 'Tests', 'completed', 'failure', 4, '2026-01-01T00:00:10Z'),
          run(5, 10, 'Build', 'completed', 'failure', 5, '2026-01-01T00:00:06Z'),
          run(6, 10, 'Build', 'completed', 'success', 6, '2026-01-01T00:00:07Z')
        ]
      });
    }
    return new Response('not found', { status: 404 });
  };

  const harness = makeHarness(root);
  const { state, mock, waitFor, openBranches, latestBranchState, openPulls, latestPullState } = harness;
  state.githubSession = { accessToken: 'fixture-token', id: 'fixture', account: { label: 'Fixture' }, scopes: ['repo'] };
  t.after(async () => { global.fetch = originalFetch; await harness.cleanup(); });
  await harness.activate();
  openBranches();
  openPulls();
  assert.equal(mock.contexts.get('superCat.pullsExpanded'), false, 'Pull Requests starts collapsed after activation.');
  await waitFor(() => latestBranchState()?.branches.some(branch => branch.name === 'topic'), 'Local branch state missing.');
  await mock.registered.get('superCat.showPullRequests')({ id: 'branch:topic', label: 'topic', context: 'catBranch', scopes: [{ root: repo, branch: 'topic' }] });

  const shown = await waitFor(() => {
    const current = latestPullState();
    return current?.message === '' && current.rows.length === 2 && current.rows[0].kind === 'repo' && current.rows[1].kind === 'pr' ? current : undefined;
  }, 'PR list was not published to the PR level.');
  assert.deepEqual(shown.rows.map(row => [row.kind, row.label, row.expanded]), [['repo', 'demo', true], ['pr', '#12 Fix layout', false]], 'View PR opens repository groups to PR level with PR rows collapsed.');
  assert.equal(state.pullView.title, 'Pull Requests', 'The PR view title never repeats source branch names.');
  assert.equal(requests.filter(path => path.includes('/actions/')).length, 0, 'Viewing PRs must not load workflows before a PR row is clicked.');
  const prRow = shown.rows.find(row => row.kind === 'pr');
  assert.deepEqual([prRow.label, prRow.description, prRow.icon, prRow.tone, prRow.depth, prRow.expanded, prRow.hasGroups], ['#12 Fix layout', '→ main · open', 'git-pull-request', 'green', 1, false, false]);
  assert.ok(!prRow.description.includes('topic'), 'PR rows keep only the target branch and state.');
  assert.ok(!shown.rows.some(row => row.kind === 'workflow'));
  assert.equal(shown.rows.find(row => row.kind === 'repo').icon, 'folder-opened');

  state.sendPull({ type: 'activatePull', id: prRow.id });
  const loaded = await waitFor(() => {
    const current = latestPullState();
    return current?.rows.filter(row => row.kind === 'workflow').length === 2 && current.rows.filter(row => row.kind === 'run').length === 0 ? current : undefined;
  }, 'Clicking the PR row did not load workflows in their collapsed state.');
  const workflowRows = loaded.rows.filter(row => row.kind === 'workflow');
  assert.deepEqual(workflowRows.map(row => row.label), ['Build', 'Tests'], 'Workflows are sorted by name rather than run recency.');
  assert.ok(workflowRows.every(row => row.depth === 2 && row.expanded === false && row.icon === undefined), 'Workflow runs stay collapsed by default.');
  assert.ok(workflowRows.every(row => row.description === undefined), 'Workflow rows omit run counts and status wording.');
  const loadedPr = loaded.rows.find(row => row.kind === 'pr');
  assert.deepEqual([loadedPr.expanded, loadedPr.hasGroups, loadedPr.groupsExpanded, loadedPr.loaded], [true, true, false, true]);

  state.sendPull({ type: 'toggleWorkflow', id: workflowRows[0].id });
  const buildLoaded = await waitFor(() => {
    const current = latestPullState();
    return current?.rows.filter(row => row.kind === 'run').length === 3 ? current : undefined;
  }, 'Expanding the Build workflow did not show its cached runs.');
  const runRows = buildLoaded.rows.filter(row => row.kind === 'run');
  assert.deepEqual(runRows.map(row => row.label), ['#6', '#5', '#3'], 'Expanded workflows show only their three newest runs, newest first.');
  assert.ok(runRows.every(row => row.depth === 3), 'Run rows are indented one level further than their workflow.');
  assert.deepEqual(runRows.map(row => [row.icon, row.tone]), [['pass', 'green'], ['error', 'red'], ['sync~spin', 'yellow']]);
  const pad = value => String(value).padStart(2, '0');
  const expectedTime = value => {
    const date = new Date(value);
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  };
  const expectedTimes = ['2026-01-01T00:00:07Z', '2026-01-01T00:00:06Z', '2026-01-01T00:00:04Z'].map(expectedTime);
  assert.deepEqual(runRows.map(row => row.description), expectedTimes, 'Run rows display local YYYY-MM-DD HH:mm:ss timestamps.');
  assert.ok(runRows.every(row => !/in_progress|success|push/.test(row.description)), 'Run rows omit status wording and trigger events.');
  assert.equal(buildLoaded.rows.find(row => row.kind === 'workflow' && row.label === 'Build').expanded, true);
  assert.equal(buildLoaded.rows.find(row => row.kind === 'workflow' && row.label === 'Tests').id, workflowRows[1].id);

  state.sendPull({ type: 'toggleWorkflow', id: workflowRows[0].id });
  const buildCollapsed = await waitFor(() => {
    const current = latestPullState();
    const build = current?.rows.find(row => row.kind === 'workflow' && row.label === 'Build');
    return build && build.expanded === false && current.rows.filter(row => row.kind === 'run').length === 0 ? current : undefined;
  }, 'Collapsing an expanded workflow did not hide its run rows.');
  assert.deepEqual(buildCollapsed.rows.filter(row => row.kind === 'workflow').map(row => [row.label, row.expanded]), [['Build', false], ['Tests', false]]);

  state.sendPull({ type: 'toggleWorkflow', id: workflowRows[0].id });
  await waitFor(() => {
    const current = latestPullState();
    return current?.rows.filter(row => row.kind === 'run').length === 3 ? current : undefined;
  }, 'Reopening a workflow did not restore its cached run rows.');

  state.sendPull({ type: 'toggleWorkflow', id: workflowRows[1].id });
  const bothExpanded = await waitFor(() => {
    const current = latestPullState();
    return current?.rows.filter(row => row.kind === 'run').length === 5 ? current : undefined;
  }, 'Expanding the second workflow did not show its runs.');
  assert.deepEqual(bothExpanded.rows.filter(row => row.kind === 'run').map(row => row.label), ['#6', '#5', '#3', '#4', '#2'], 'Each workflow shows at most three newest runs.');
  assert.ok(!bothExpanded.rows.some(row => row.kind === 'run' && row.label === '#1'), 'Runs older than the newest three stay hidden.');

  const prId = prRow.id;
  state.sendPull({ type: 'activatePull', id: prId });
  const collapsedPr = await waitFor(() => {
    const current = latestPullState();
    const pr = current?.rows.find(row => row.kind === 'pr');
    return pr && pr.expanded === false ? current : undefined;
  }, 'Left-clicking a loaded PR row did not collapse its children.');
  assert.deepEqual(collapsedPr.rows.map(row => row.kind), ['repo', 'pr']);
  assert.equal(collapsedPr.rows[1].groupsExpanded, false);

  state.sendPull({ type: 'activatePull', id: prId });
  const reopenedPr = await waitFor(() => {
    const current = latestPullState();
    const pr = current?.rows.find(row => row.kind === 'pr');
    return pr && pr.expanded === true && current.rows.some(row => row.kind === 'workflow') ? current : undefined;
  }, 'Left-clicking the loaded PR row again did not expand it.');
  assert.ok(reopenedPr.rows.some(row => row.kind === 'workflow' && row.label === 'Build' && row.expanded === true), 'Previously opened workflow state is retained.');
  assert.ok(reopenedPr.rows.some(row => row.kind === 'run' && row.label === '#3'));

  state.sendPull({ type: 'togglePullGroups', id: prId, expand: false });
  const groupsCollapsed = await waitFor(() => {
    const current = latestPullState();
    const workflows = current?.rows.filter(row => row.kind === 'workflow') ?? [];
    return workflows.length && workflows.every(row => row.expanded === false) ? current : undefined;
  }, 'Collapsing workflows from the PR inline action did not hide expanded run lists.');
  assert.ok(groupsCollapsed.rows.some(row => row.kind === 'pr' && row.expanded === true && row.groupsExpanded === false));
  assert.ok(!groupsCollapsed.rows.some(row => row.kind === 'run'));

  state.sendPull({ type: 'togglePullGroups', id: prId, expand: true });
  const groupsExpanded = await waitFor(() => {
    const current = latestPullState();
    return current?.rows.filter(row => row.kind === 'run').length === 5 ? current : undefined;
  }, 'Expanding workflows from the PR inline action did not load the visible workflow runs.');
  assert.ok(groupsExpanded.rows.some(row => row.kind === 'pr' && row.groupsExpanded === true));
  assert.deepEqual(groupsExpanded.rows.filter(row => row.kind === 'run').map(row => row.label), ['#6', '#5', '#3', '#4', '#2'], 'The three-run limit applies per workflow rather than across the PR.');

  await mock.registered.get('superCat.showPullRequests')({ id: 'branch:topic', label: 'topic', context: 'catBranch', scopes: [{ root: repo, branch: 'topic' }] });
  const shownAgain = await waitFor(() => {
    const current = latestPullState();
    return current?.rows.filter(row => row.kind === 'run').length === 5 ? current : undefined;
  }, 'Reopening View PR dropped the accumulated PR view instead of keeping it.');
  assert.ok(shownAgain.rows.some(row => row.kind === 'repo' && row.expanded === true));
  assert.ok(shownAgain.rows.some(row => row.kind === 'pr' && row.expanded === true));
  assert.ok(shownAgain.rows.filter(row => row.kind === 'workflow').every(row => row.expanded === true));

  assert.deepEqual(state.errors, []);
  assert.ok(requests.includes('/repos/company/demo/actions/workflows'));
  assert.ok(requests.includes('/repos/company/demo/actions/runs'));
});

test('should render Local Branches and Pull Requests as Webviews with custom menus', () => {
  const root = join(__dirname, '..');
  const manifest = require('../package.json');
  const branches = manifest.contributes.views.superCat.find(view => view.id === 'superCat.branches');
  const pulls = manifest.contributes.views.superCat.find(view => view.id === 'superCat.pullRequests');
  assert.equal(branches.type, 'webview');
  assert.equal(pulls.type, 'webview', 'Pull Requests uses a WebviewView so its rows share the Local Branches layout.');
  const itemMenus = manifest.contributes.menus['view/item/context'];
  assert.deepEqual(itemMenus, [], 'Webview rows must not depend on native view/item/context menus; PR inline actions are rendered by pulls.js.');
  const branchMenuTs = readFileSync(join(root, 'src', 'features', 'branches', 'branchMenu.ts'), 'utf8');
  for (const label of ['View Pull Requests', 'View Pull Request', 'Copy Branch Name', 'Copy Commit Message', 'Merge into Current Branch…', 'Delete Branch Here…', 'Cherry Pick to Current Branch', 'Reset Soft to Here…', 'Reset Hard to Here…']) {
    assert.ok(branchMenuTs.includes(`label: '${label}'`), `Missing Webview menu label: ${label}`);
  }
  for (const removed of ["label: 'Cherry-pick'", "label: 'Delete This Commit'", "'deleteCommit'", "'openDiffSideBySide'", "'openDiffInline'"]) {
    assert.ok(!branchMenuTs.includes(removed), `Removed Webview menu behavior must not remain: ${removed}`);
  }
  const commands = manifest.contributes.commands;
  assert.equal(commands.find(entry => entry.command === 'superCat.git.cherryPick').title, 'Cherry Pick to Current Branch');
  assert.equal(commands.find(entry => entry.command === 'superCat.resetHard').title, 'Reset Hard to Here…');
  assert.ok(!commands.some(entry => entry.command === 'superCat.deleteCommit'));
  assert.ok(!manifest.contributes.menus.commandPalette.some(entry => entry.command === 'superCat.deleteCommit'));
  assert.ok(manifest.contributes.menus.commandPalette.some(entry => entry.command === 'superCat.resetHard' && entry.when === 'false'));
  const branchesJs = readFileSync(join(root, 'media', 'branches.js'), 'utf8');
  assert.ok(branchesJs.includes("iconButton('repoAction', 'git pull'"));
  assert.ok(branchesJs.includes("iconButton('openFile', 'Open File'"));
  assert.ok(branchesJs.includes("iconButton('revertFile', 'Revert'"));
  assert.ok(branchesJs.includes("row.canOpen ? '' : 'disabled'"));
  assert.ok(branchesJs.includes("row.canRevert ? '' : 'disabled'"));
  const branchesCss = readFileSync(join(root, 'media', 'branches.css'), 'utf8');
  assert.match(branchesCss, /\.timeline-rail\s*\{/);
  assert.match(branchesCss, /\.timeline-dot\.ring\s*\{/);
  assert.ok(existsSync(join(root, 'media', 'pulls.js')));
  assert.ok(existsSync(join(root, 'media', 'pulls.css')));
  assert.ok(existsSync(join(root, 'src', 'webview.ts')));
  assert.ok(existsSync(join(root, 'src', 'fileIcons.ts')));
});

test('should give conflict actions uniform sizing and use native danger theme colors', () => {
  const root = join(__dirname, '..');
  const media = join(root, 'media');
  const conflictCss = readFileSync(join(media, 'conflict.css'), 'utf8');
  const panelCss = readFileSync(join(media, 'panel.css'), 'utf8');
  const manifest = require('../package.json');
  assert.match(panelCss, /\.secondary,\s*\.reload-button,\s*\.pull-button,\s*\.continue-button,\s*\.stage-button,\s*\.choice-button,\s*\.link-button,\s*\.abort-button,\s*\.danger-button\s*\{[^}]*min-width:\s*76px;[^}]*height:\s*28px;[^}]*padding:\s*0 14px;[^}]*line-height:\s*16px;[^}]*text-align:\s*center;[^}]*white-space:\s*nowrap;/);
  assert.match(conflictCss, /\.continue-button,\s*\.abort-button,\s*\.danger-button\s*\{\s*border:\s*0;\s*\}/);
  assert.ok(!conflictCss.includes('width: 104px'), 'Conflict actions no longer use the oversized fixed width.');
  const pullCss = readFileSync(join(media, 'pull.css'), 'utf8');
  assert.match(panelCss, /button:disabled\s*\{[^}]*opacity:\s*0\.5;/);
  assert.ok(!pullCss.includes('min-width: 104px'), 'Pull page actions share the compact Confirm geometry.');
  assert.match(conflictCss, /\.abort-button,\s*\.danger-button\s*\{[^}]*background:\s*var\(--vscode-inputValidation-errorBackground/);
  assert.match(conflictCss, /\.abort-button,\s*\.danger-button\s*\{[^}]*color:\s*var\(--vscode-errorForeground/);
  const conflictJs = readFileSync(join(media, 'conflict.js'), 'utf8');
  assert.ok(conflictJs.includes("data-action=\"discard-hunk\""));
  assert.ok(conflictJs.includes("post({ type: 'reloadRepos' })"));
  assert.ok(!conflictCss.includes('#8e1b1b'), 'Custom dark red must not remain.');
  assert.ok(!conflictCss.includes('--danger-fill'));
  assert.equal(existsSync(join(media, 'delete-branch.svg')), false, 'The custom dark red delete icon must be removed.');
  assert.equal(existsSync(join(media, 'branches.js')), true, 'Local Branches renders through its restored Webview script.');
  assert.equal(existsSync(join(media, 'branches.css')), true, 'The Webview timeline styling includes the connected rail and ring.');
  assert.equal(existsSync(join(root, 'src', 'fileIcons.ts')), true, 'The Webview resolves the active file icon theme itself.');
  assert.equal(existsSync(join(media, 'branches.js')), true);
  const icon = command => manifest.contributes.commands.find(item => item.command === command).icon;
  assert.equal(icon('superCat.git.checkout'), '$(sign-in)');
  assert.equal(icon('superCat.git.commit'), '$(git-commit)');
  assert.equal(icon('superCat.git.rebase'), '$(versions)');
  assert.equal(icon('superCat.git.pull'), '$(repo-pull)');
  assert.equal(icon('superCat.git.pushMenu'), '$(repo-push)');
  assert.equal(icon('superCat.git.deleteBranch'), '$(trash)');
  assert.equal(icon('superCat.openFile'), '$(go-to-file)');
  assert.equal(icon('superCat.git.revertFile'), '$(discard)');
  assert.equal(icon('superCat.expandCommit'), '$(expand-all)');
  assert.equal(icon('superCat.collapseCommit'), '$(collapse-all)');
});

test('should swap pull request menu entries on the default branch', () => {
  const { buildBranchMenu } = require('../dist/features/branches/branchMenu');
  const capabilities = {
    isDefaultBranch: true, canShowPullRequests: false, canOpenRemoteWorkflow: true, canFetchAll: true,
    canMerge: false, canAddBranchRepos: false, canDeleteRepositoryBranch: false, canDeleteBranchEverywhere: false
  };
  const branchItems = buildBranchMenu({ id: 'branch:main', label: 'main', context: 'catBranch:current' }, capabilities);
  assert.deepEqual(branchItems.map(item => [item.id, item.label, item.enabled]), [
    ['fetchAllFromRemote', 'Fetch All from Remote', true],
    ['copyBranchName', 'Copy Branch Name', true],
    ['addBranchRepos', 'Add to Repositories…', false],
    ['deleteBranchEverywhere', 'Delete Branch Everywhere…', false]
  ]);
  const repoItems = buildBranchMenu({ id: 'branch:main:/repo', label: 'demo', context: 'catRepo:current', scopes: [{ root: '/repo', branch: 'main' }] }, capabilities);
  assert.deepEqual(repoItems.map(item => [item.id, item.label, item.enabled]), [
    ['viewRemoteWorkflow', 'View Remote Workflow', true],
    ['git.deleteBranch', 'Delete Branch Here…', false]
  ]);
  const featureItems = buildBranchMenu({ id: 'branch:feature', label: 'feature', context: 'catBranch' }, { ...capabilities, isDefaultBranch: false, canShowPullRequests: true });
  assert.equal(featureItems[0].id, 'showPullRequests');
  assert.equal(featureItems[0].label, 'View Pull Requests');
});

test('should accumulate pull requests per repository, clear the view and sync closed PRs on title refresh', async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'super-cat-pr-accumulate-')));
  const repo = join(root, 'demo');
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  writeFileSync(join(repo, 'a.txt'), 'base\n');
  git('add', '.');
  git('commit', '-m', 'base');
  git('remote', 'add', 'origin', 'https://github.com/company/demo.git');
  git('switch', '-c', 'topic');
  writeFileSync(join(repo, 'a.txt'), 'topic\n');
  git('commit', '-am', 'topic change');
  git('switch', 'main');

  const originalFetch = global.fetch;
  const requests = [];
  let mainPullOpen = true;
  const pull = (number, title, head) => ({
    number, title, state: 'open', draft: false, merged_at: null,
    head: { ref: head, sha: 'a'.repeat(40), repo: { full_name: 'company/demo' } },
    base: { ref: 'main' }, html_url: `https://github.com/company/demo/pull/${number}`
  });
  global.fetch = async url => {
    const target = new URL(String(url));
    requests.push({ path: target.pathname, head: target.searchParams.get('head') });
    if (target.pathname === '/repos/company/demo') { return Response.json({ full_name: 'company/demo' }); }
    if (target.pathname === '/repos/company/demo/pulls') {
      const head = target.searchParams.get('head');
      if (head === 'company:topic') { return Response.json([pull(12, 'Topic work', 'topic')]); }
      if (head === 'company:main') { return Response.json(mainPullOpen ? [pull(13, 'Main work', 'main')] : []); }
      return Response.json([]);
    }
    return new Response('not found', { status: 404 });
  };

  const harness = makeHarness(root);
  const { state, mock, waitFor, openBranches, latestBranchState, openPulls, latestPullState } = harness;
  state.githubSession = { accessToken: 'fixture-token', id: 'fixture', account: { label: 'Fixture' }, scopes: ['repo'] };
  t.after(async () => { global.fetch = originalFetch; await harness.cleanup(); });
  await harness.activate();
  for (const id of ['superCat.clearPullRequests', 'superCat.viewRemoteWorkflow', 'superCat.fetchAllFromRemote']) {
    assert.ok(mock.registered.has(id), `Missing command ${id}`);
  }
  assert.equal(mock.registered.has('superCat.conflictCompareFile'), false, 'Conflict comparisons render inside the conflict page instead of opening a separate native diff tab.');
  openBranches();
  openPulls();
  await waitFor(() => latestBranchState()?.branches.some(branch => branch.name === 'topic'), 'Local branch state missing.');

  await mock.registered.get('superCat.showPullRequests')({ id: 'branch:topic', label: 'topic', context: 'catBranch', scopes: [{ root: repo, branch: 'topic' }] });
  await waitFor(() => latestPullState()?.rows.length === 2, 'Topic pull request was not shown.');
  await mock.registered.get('superCat.showPullRequests')({ id: 'branch:main', label: 'main', context: 'catBranch', scopes: [{ root: repo, branch: 'main' }] });
  const shown = await waitFor(() => {
    const current = latestPullState();
    const pulls = current?.rows.filter(row => row.kind === 'pr') ?? [];
    return pulls.length === 2 ? current : undefined;
  }, 'Viewing another branch replaced the PR view instead of adding to it.');
  assert.deepEqual(shown.rows.map(row => row.kind), ['repo', 'pr', 'pr'], 'PRs from different branches of one repository share a single repository group.');
  assert.deepEqual(shown.rows.filter(row => row.kind === 'pr').map(row => row.label), ['#13 Main work', '#12 Topic work']);
  assert.equal(shown.rows.filter(row => row.kind === 'repo').length, 1);
  assert.equal(state.pullView.title, 'Pull Requests');
  const prForMenu = shown.rows.find(row => row.kind === 'pr' && row.label === '#12 Topic work');
  state.sendPull({ type: 'menuAction', command: 'openLink', id: prForMenu.id });
  await waitFor(() => (state.openedUrls ?? []).some(url => url.endsWith('github.com/company/demo/pull/12')),
    'The PR context menu action did not open the pull request web page.');
  state.sendPull({ type: 'menuAction', command: 'deleteEverything', id: prForMenu.id });
  assert.equal((state.openedUrls ?? []).length, 1, 'Unknown menu actions must be ignored.');

  mainPullOpen = false;
  await mock.registered.get('superCat.refreshPullRequests')();
  const refreshed = await waitFor(() => {
    const current = latestPullState();
    const pulls = current?.rows.filter(row => row.kind === 'pr') ?? [];
    return pulls.length === 1 ? current : undefined;
  }, 'Refreshing the PR view did not remove the closed pull request.');
  assert.deepEqual(refreshed.rows.filter(row => row.kind === 'pr').map(row => row.label), ['#12 Topic work']);
  const refreshRequests = requests.filter(entry => entry.path === '/repos/company/demo/pulls' && entry.head === 'company:main');
  assert.equal(refreshRequests.length, 2, 'Title refresh re-queries the PR status for every accumulated branch.');

  await mock.registered.get('superCat.clearPullRequests')();
  await waitFor(() => {
    const current = latestPullState();
    return current && current.rows.length === 0 && current.message === 'Choose View Pull Requests on a repository or a branch.' ? current : undefined;
  }, 'Clear did not empty the PR view.');
  assert.equal(mock.contexts.get('superCat.hasPullRequests'), false);
  assert.equal(state.pullView.title, 'Pull Requests');
  assert.deepEqual(state.errors, []);
});

test('should concurrently fast-forward the default branch from remote for every repository that has one', async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'super-cat-fetch-all-')));
  const remoteBase = realpathSync.native(mkdtempSync(join(tmpdir(), 'super-cat-fetch-remote-')));
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).trim();
  const configure = cwd => {
    git(cwd, 'config', 'user.name', 'Fixture');
    git(cwd, 'config', 'user.email', 'fixture@example.invalid');
    git(cwd, 'config', 'commit.gpgsign', 'false');
  };
  const remote = join(remoteBase, 'origin.git');
  mkdirSync(remote);
  git(remote, 'init', '--bare', '-b', 'main');
  const seed = join(remoteBase, 'seed');
  git(remoteBase, 'clone', remote, seed);
  configure(seed);
  writeFileSync(join(seed, 'a.txt'), 'base\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-m', 'base');
  git(seed, 'push', 'origin', 'main');
  const repos = ['alpha', 'beta', 'gamma'].map(name => join(root, name));
  for (const repo of repos) {
    git(root, 'clone', remote, repo);
    configure(repo);
    git(repo, 'switch', '-c', 'topic');
  }
  git(repos[2], 'branch', '--unset-upstream', 'main');
  // 离线镜像远程只会在旧的 fetch --all 实现中拖垮整个仓库的抓取；新实现应当完全忽略它。
  git(repos[0], 'remote', 'add', 'mirror', join(root, 'missing-mirror.git'));
  writeFileSync(join(seed, 'a.txt'), 'remote advance\n');
  git(seed, 'commit', '-am', 'remote advance');
  git(seed, 'push', 'origin', 'main');
  const remoteHead = git(seed, 'rev-parse', 'HEAD');
  const mainBefore = repos.map(repo => git(repo, 'rev-parse', 'main'));

  const harness = makeHarness(root);
  const { state, mock, waitFor, openBranches, latestBranchState } = harness;
  t.after(async () => {
    await harness.cleanup();
    await rm(remoteBase, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => undefined);
  });
  await harness.activate();
  openBranches();
  const mainBranch = await waitFor(() => latestBranchState()?.branches.find(branch => branch.name === 'main' && branch.repos.length === 3),
    'Default branch group was not published for all repositories.');
  const scopes = mainBranch.repos.map(repo => ({ root: repo.root, branch: 'main' }));
  await mock.registered.get('superCat.fetchAllFromRemote')({ scopes });

  await waitFor(() => git(repos[0], 'rev-parse', 'main') === remoteHead && git(repos[1], 'rev-parse', 'main') === remoteHead,
    'Repositories with an upstream default branch were not fast-forwarded to the remote commit.');
  assert.equal(git(repos[2], 'rev-parse', 'main'), mainBefore[2], 'A repository without an upstream stays untouched.');
  for (const repo of repos) {
    assert.equal(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD'), 'topic', 'Fetching the default branch must not switch the checked-out branch.');
  }
  await waitFor(() => state.errors.some(error => error.includes('gamma') && error.includes('no upstream branch')),
    'The missing upstream error was not reported for the affected repository.');
  assert.deepEqual(state.errors.filter(error => !error.includes('gamma')), [], 'Other repositories must not report errors.');
  const markedMain = await waitFor(() => {
    const branch = latestBranchState()?.branches.find(item => item.name === 'main');
    return branch?.repos.filter(repo => repo.outcome === 'success').length === 2 &&
      branch.repos.filter(repo => repo.outcome === 'failure').length === 1 ? branch : undefined;
  }, 'Repositories did not report the transient success and failure markers.');
  assert.equal(markedMain.repos.find(repo => repo.name === 'alpha').outcome, 'success');
  assert.equal(markedMain.repos.find(repo => repo.name === 'beta').outcome, 'success');
  assert.equal(markedMain.repos.find(repo => repo.name === 'gamma').outcome, 'failure', 'The repository without an upstream shows the failure marker.');
  const topicRows = latestBranchState()?.branches.find(item => item.name === 'topic')?.repos ?? [];
  assert.equal(topicRows.length, 3);
  assert.ok(topicRows.every(repo => !repo.outcome), 'Other branches of the same repositories must not inherit the default branch result markers.');
  await waitFor(() => {
    const branch = latestBranchState()?.branches.find(item => item.name === 'main');
    return branch && branch.repos.every(repo => !repo.outcome) ? branch : undefined;
  }, 'The success and failure markers did not clear themselves shortly after the operation.', 5000);
});

test('should mark the target branch row when a real Git write command fails and clear the marker after the flash', async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'super-cat-failure-marker-')));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  writeFileSync(join(repo, 'a.txt'), 'main\n');
  git('add', '.');
  git('commit', '-m', 'base');
  git('switch', '-c', 'feature');
  writeFileSync(join(repo, 'a.txt'), 'feature\n');
  git('commit', '-am', 'feature');
  git('switch', 'main');
  writeFileSync(join(repo, 'a.txt'), 'local change\n');

  const harness = makeHarness(root);
  const { state, mock, waitFor, openBranches, latestBranchState } = harness;
  t.after(() => harness.cleanup());
  await harness.activate();
  openBranches();
  const featureBranch = await waitFor(() => {
    const branch = latestBranchState()?.branches.find(item => item.name === 'feature');
    return branch?.repos.length ? branch : undefined;
  }, 'Feature branch row did not load.');
  const errorsBefore = state.errors.length;
  await mock.registered.get('superCat.git.checkout')({ id: featureBranch.repos[0].id, scopes: [{ root: repo, branch: 'feature' }] });
  await waitFor(() => state.errors.length > errorsBefore, 'The failed Git command was not reported.');

  const marked = await waitFor(() => {
    const branch = latestBranchState()?.branches.find(item => item.name === 'feature');
    return branch?.repos[0]?.outcome === 'failure' ? branch : undefined;
  }, 'The failed Git command did not mark the target branch row.');
  assert.equal(marked.repos[0].id, featureBranch.repos[0].id);
  const mainBranch = latestBranchState()?.branches.find(item => item.name === 'main');
  assert.ok(mainBranch?.repos.every(item => item.outcome !== 'failure'), 'Other branches must not inherit the failure marker.');
  assert.equal(git('rev-parse', '--abbrev-ref', 'HEAD'), 'main', 'A failed checkout must leave the current branch untouched.');
  await waitFor(() => {
    const branch = latestBranchState()?.branches.find(item => item.name === 'feature');
    return branch && !branch.repos[0]?.outcome ? branch : undefined;
  }, 'The failure marker did not clear itself after the flash.', 5000);
});