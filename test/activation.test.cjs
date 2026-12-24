const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, mkdirSync, realpathSync, writeFileSync } = require('node:fs');
const { rm } = require('node:fs/promises');
const Module = require('node:module');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');

// 用最小 VS Code 替身验证扩展激活、初始刷新、时间线懒加载和格式化日志，无需启动 Electron 宿主。
function createVscodeMock(root, extensionPath, logLines, state) {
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
  class ThemeIcon { constructor(id) { this.id = id; } }
  class ThemeColor { constructor(id) { this.id = id; } }
  const registered = new Map();
  const contexts = new Map();
  const vscode = {
    EventEmitter, Uri, TreeItem, ThemeIcon, ThemeColor,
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
          if (section === 'explorer' && key === 'compactFolders') { return true; }
          return fallback;
        }
      }),
      createFileSystemWatcher: pattern => {
        const watcher = { pattern, create: [], change: [], remove: [], onDidCreate(handler) { this.create.push(handler); return disposable(); }, onDidChange(handler) { this.change.push(handler); return disposable(); }, onDidDelete(handler) { this.remove.push(handler); return disposable(); }, dispose() {} };
        (state.watchers ??= []).push(watcher);
        return watcher;
      },
      onDidChangeConfiguration: handler => { (state.configListeners ??= []).push(handler); return disposable(); },
      onDidChangeWorkspaceFolders: () => disposable(),
      registerTextDocumentContentProvider: () => disposable(),
      openTextDocument: async () => ({ languageId: 'plaintext' })
    },
    window: {
      activeColorTheme: { kind: 2 },
      createOutputChannel: () => ({ appendLine: line => { logLines.push(line); }, dispose() {} }),
      createTreeView: () => ({ message: '', visible: true, onDidExpandElement: () => disposable(), onDidCollapseElement: () => disposable(), dispose() {} }),
      registerWebviewViewProvider: (id, provider) => {
        if (id === 'superCat.branches') { state.webviewProvider = provider; }
        else if (id === 'superCat.pullRequests') { state.pullsProvider = provider; }
        return disposable();
      },
      onDidChangeActiveColorTheme: handler => { (state.themeListeners ??= []).push(handler); return disposable(); },
      onDidCloseTerminal: () => disposable(),
      withProgress: async (_options, task) => task(),
      showErrorMessage: async message => { state.errors.push(String(message)); return undefined; },
      showWarningMessage: async (...args) => args[args.length - 1],
      showInputBox: async () => undefined,
      showQuickPick: async () => undefined
    },
    commands: {
      registerCommand: (name, handler) => { registered.set(name, handler); return disposable(); },
      executeCommand: async (name, ...args) => {
        if (registered.has(name)) { return registered.get(name)(...args); }
        if (name === 'setContext') { contexts.set(args[0], args[1]); return undefined; }
        (state.hostCommands ??= []).push({ name, args });
        return undefined;
      }
    },
    authentication: { getSession: async () => undefined },
    extensions: { all: [], onDidChange: () => disposable() },
    env: { appName: 'Visual Studio Code', openExternal: async () => true }
  };
  return { vscode, registered, contexts };
}

test('should activate, refresh, load timelines lazily and emit timestamped logs', async () => {
  // Windows 的临时目录可能是 8.3 短路径，原生 realpath 才会展开成与 git 输出一致的长路径。
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'super-cat-activation-')));
  const repo = join(root, 'demo');
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.autocrlf', 'false');
  writeFileSync(join(repo, 'a.txt'), 'base\n');
  git('add', '.');
  git('commit', '-m', 'Initial commit');
  git('switch', '-c', 'topic');
  writeFileSync(join(repo, 'a.txt'), 'topic change\n');
  writeFileSync(join(repo, 'b.txt'), 'new file\n');
  git('add', '.');
  git('commit', '-m', 'Topic change');
  git('switch', 'topic');

  const logLines = [];
  const state = { errors: [], logLevel: 'info' };
  const mock = createVscodeMock(root, join(__dirname, '..'), logLines, state);
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'vscode') { return mock.vscode; }
    return originalLoad.call(this, request, parent, isMain);
  };
  let context;
  try {
    delete require.cache[require.resolve('../dist/extension.js')];
    const extension = require('../dist/extension.js');
    context = { extensionUri: mock.vscode.Uri.file(join(__dirname, '..')), subscriptions: [] };
    extension.activate(context);
    assert.ok(mock.registered.has('superCat.refresh'));
    assert.ok(state.webviewProvider);

    const posted = [];
    const handlers = new Set();
    const fakeView = {
      visible: true,
      webview: {
        cspSource: 'vscode-webview:', options: {}, html: '',
        asWebviewUri: uri => uri,
        postMessage: async message => { posted.push(message); return true; },
        onDidReceiveMessage: handler => { handlers.add(handler); return { dispose: () => handlers.delete(handler) }; }
      },
      onDidDispose: () => ({ dispose() {} }),
      onDidChangeVisibility: () => ({ dispose() {} }),
      show() {}
    };
    const send = message => { for (const handler of [...handlers]) { handler(message); } };
    state.webviewProvider.resolveWebviewView(fakeView, { state: undefined }, { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) });
    assert.match(fakeView.webview.html, /branches\.js/);
    assert.match(fakeView.webview.html, /branches\.css/);
    send({ type: 'ready' });

    const waitFor = async (check, message, timeout = 10000) => {
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        const value = await check();
        if (value) { return value; }
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      throw new Error(message);
    };
    const latestState = () => posted.slice().reverse().find(message => message.type === 'state')?.state;
    const initial = await waitFor(() => {
      const current = latestState();
      return current?.branches.some(branch => branch.name === 'topic' && branch.repos.some(item => item.root.toLowerCase() === repo.toLowerCase())) ? current : undefined;
    }, `Webview did not receive initial state. Logs:\n${logLines.join('\n')}\nErrors: ${state.errors.join(' | ')}`);
    assert.ok(initial.branches.some(branch => branch.name === 'main'));
    assert.deepEqual(state.errors, []);
    assert.deepEqual(initial.branches.map(branch => [branch.name, branch.expanded]), [['topic', true], ['main', true]]);
    assert.ok(initial.branches.every(branch => branch.repos.length > 0 && branch.repos.every(repo => !repo.expanded)));
    // 激活与重新加载只恢复内部状态，不得主动打开、聚焦或切换扩展视图；界面只能由用户手动打开时加载。
    const viewRevealCommands = (state.hostCommands ?? []).filter(call => /\.(open|focus)$/.test(call.name) || /^workbench\.view/.test(call.name));
    assert.deepEqual(viewRevealCommands, [], 'Activation must not open or focus any extension view.');
    assert.ok(!(state.hostCommands ?? []).some(call => call.name === 'superCat.branches.open'), 'Activation must wait for the user to open Local Branches manually.');
    assert.ok(state.pullsProvider, 'Pull Requests must be registered as a WebviewViewProvider.');
    assert.ok(!(state.hostCommands ?? []).some(call => call.name === 'superCat.pullRequests.removeView'), 'Activation must keep Pull Requests visible instead of hiding it.');

    send({ type: 'toggleBranch', id: 'branch:topic' });
    await waitFor(() => latestState()?.branches.find(branch => branch.name === 'topic')?.expanded === false, 'Branch did not collapse.');
    send({ type: 'toggleBranch', id: 'branch:topic' });
    await waitFor(() => latestState()?.branches.find(branch => branch.name === 'topic')?.expanded === true, 'Branch did not expand again.');
    const repoId = `branch:topic:${repo}`;
    send({ type: 'activateRepo', id: repoId });
    const timeline = await waitFor(() => {
      const repoDto = latestState()?.branches.find(branch => branch.name === 'topic')?.repos.find(item => item.id === repoId);
      return repoDto?.expanded && repoDto.rows.length === 2 ? repoDto.rows : undefined;
    }, 'Timeline did not load.');
    assert.deepEqual(timeline.map(row => row.label), ['Topic change', 'Initial commit']);

    send({ type: 'toggleCommit', id: timeline[0].id });
    const files = await waitFor(() => {
      const repoDto = latestState()?.branches.find(branch => branch.name === 'topic')?.repos.find(item => item.id === repoId);
      return repoDto?.rows.some(row => row.kind === 'file') ? repoDto.rows : undefined;
    }, 'Commit changes did not load.');
    assert.deepEqual(files.filter(row => row.kind === 'file').map(row => row.label).sort(), ['a.txt', 'b.txt']);

    // 模拟工作区文件保存：只应检查所属仓库，并实时更新未提交文件树。
    const changedFile = join(repo, 'a.txt');
    writeFileSync(changedFile, 'dirty worktree\n');
    const worktreeWatcher = state.watchers.find(watcher => watcher.pattern === '**/*');
    assert.ok(worktreeWatcher);
    for (const handler of worktreeWatcher.change) { handler({ path: `/${changedFile.replace(/\\/g, '/')}`, fsPath: changedFile }); }
    const dirtyRows = await waitFor(() => {
      const repoDto = latestState()?.branches.find(branch => branch.name === 'topic')?.repos.find(item => item.id === repoId);
      return repoDto?.rows[0]?.uncommitted ? repoDto.rows : undefined;
    }, 'Dirty state was not updated after a worktree change.');
    assert.equal(dirtyRows[0].description, 'uncommitted');
    send({ type: 'toggleCommit', id: dirtyRows[0].id });
    const dirtyFiles = await waitFor(() => {
      const rows = latestState()?.branches.find(branch => branch.name === 'topic')?.repos.find(item => item.id === repoId)?.rows ?? [];
      const start = rows.findIndex(row => row.id === dirtyRows[0].id);
      if (start < 0) { return undefined; }
      const owned = [];
      for (let index = start + 1; index < rows.length && rows[index].kind !== 'commit'; index++) { owned.push(rows[index]); }
      return owned.some(row => row.kind === 'file') ? owned : undefined;
    }, 'Uncommitted changes did not load.');
    assert.deepEqual(dirtyFiles.map(row => row.label), ['a.txt']);
    assert.equal(dirtyFiles[0].canRevert, true);
    assert.deepEqual(state.errors, []);

    git('branch', 'feature/demo');
    await mock.registered.get('superCat.refresh')();
    await waitFor(() => logLines.some(line => line.includes('[refresh#') && line.includes('完成') && line.includes('changed=true')), 'Refresh did not finish.');
    await waitFor(() => latestState()?.branches.some(branch => branch.name === 'feature/demo'), 'New branch did not appear after refresh.');

    const stamp = /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3} [+-]\d{2}:\d{2}\] \[(INFO |DEBUG|WARN |ERROR)\] \[[^#\]]+(?:#\d+)?\] /;
    assert.ok(logLines.length > 10, 'Expected formatted log lines.');
    for (const line of logLines) { assert.match(line, stamp, `Unformatted log line: ${line}`); }
    assert.ok(logLines.some(line => /\[INFO \] \[lifecycle#\d+\]/.test(line) && line.includes('扩展激活')));
    assert.ok(logLines.some(line => line.includes('开始加载提交时间线')));
    assert.ok(logLines.some(line => line.includes('提交时间线加载完成')));
    assert.ok(logLines.some(line => line.includes('开始加载提交更改')) || logLines.some(line => line.includes('加载提交更改')));
    assert.ok(logLines.every(line => !line.includes('[DEBUG]')), '默认 info 级别不应输出调试日志。');
    const fontPushes = posted.filter(message => message.type === 'iconFonts').length;
    assert.ok(fontPushes >= 1);
    for (const listener of state.themeListeners ?? []) { listener({ kind: 1 }); }
    await waitFor(() => logLines.some(line => line.includes('颜色主题变化') && line.includes('已刷新图标变体缓存')), '颜色主题变化未刷新图标变体缓存。');
    assert.equal(posted.filter(message => message.type === 'iconFonts').length, fontPushes, '字体未变化时不应重复推送图标字体。');
    state.logLevel = 'debug';
    for (const listener of state.configListeners ?? []) { listener({ affectsConfiguration: name => name === 'superCat.logLevel' }); }
    assert.ok(logLines.some(line => line.includes('日志级别已更新') && line.includes('level=debug')));
    await mock.registered.get('superCat.refresh')();
    await waitFor(() => logLines.some(line => line.includes('[DEBUG]') && line.includes('仓库状态与上次一致')), '调试级别未输出详细步骤。');
    assert.ok(logLines.some(line => line.includes('[DEBUG]') && line.includes('git status')), '调试级别未记录 Git 子进程。');
  } finally {
    Module._load = originalLoad;
    for (const item of context?.subscriptions ?? []) {
      try { item.dispose?.(); } catch { /* 尽量释放全部订阅，包括清理定时器。 */ }
    }
    await new Promise(resolve => setTimeout(resolve, 50));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => undefined);
  }
});
