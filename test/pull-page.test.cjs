const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const Module = require('node:module');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

// 在最小 DOM 替身中直接执行 media/pull.js，验证真实页面脚本能否处理宿主发来的消息。
function createPullPage() {
  const common = readFileSync(join(__dirname, '..', 'media', 'webview-common.js'), 'utf8');
  const source = readFileSync(join(__dirname, '..', 'media', 'pull.js'), 'utf8');
  const posted = [];
  const windowListeners = new Map();
  const appListeners = new Map();
  const app = {
    innerHTML: '',
    addEventListener(type, listener) { appListeners.set(type, [...(appListeners.get(type) ?? []), listener]); },
    querySelector() { return null; }
  };
  const sandbox = {
    acquireVsCodeApi: () => ({ postMessage: message => posted.push(message), getState: () => undefined, setState() {} }),
    document: {
      getElementById: id => id === 'app' ? app : null,
      addEventListener() {},
      documentElement: { style: { setProperty() {}, removeProperty() {} } },
      createElement: () => ({}),
      head: { appendChild() {} }
    },
    window: {
      addEventListener(type, listener) { windowListeners.set(type, [...(windowListeners.get(type) ?? []), listener]); },
      scrollY: 0,
      scrollTo() {},
      innerWidth: 1200,
      innerHeight: 800
    },
    setTimeout,
    clearTimeout
  };
  vm.createContext(sandbox);
  vm.runInContext(common, sandbox);
  vm.runInContext(source, sandbox);
  return {
    html: () => app.innerHTML,
    posted,
    send(message) { for (const listener of windowListeners.get('message') ?? []) { listener({ data: message }); } },
    click(target, modifiers = {}) {
      for (const listener of appListeners.get('click') ?? []) { listener({ target, ctrlKey: false, metaKey: false, shiftKey: false, ...modifiers }); }
    }
  };
}

function branchTarget(repoId, remote, name, index) {
  const target = {
    dataset: { branchKey: JSON.stringify([repoId, remote, name]), branchIndex: String(index) },
    closest(selector) { return selector === '.branch-item' ? target : null; }
  };
  return target;
}

function actionTarget(dataset, disabled = false) {
  const target = { dataset, disabled, closest(selector) { return selector === '[data-action]' ? target : null; } };
  return target;
}

function repoTarget(repoId) {
  const target = { dataset: { repoId }, closest(selector) { return selector === '[data-repo-id]' ? target : null; } };
  return target;
}

function selectedBranches(html) {
  return [...html.matchAll(/class="branch-item selected[^"]*"[^>]*data-branch-key="([^"]*)"/g)]
    .map(match => JSON.parse(match[1].replace(/&quot;/g, '"'))[2]);
}

test('should auto-load the first repository and display remote branches progressively', () => {
  const page = createPullPage();
  assert.deepEqual(page.posted.map(message => message.type), ['ready']);
  assert.ok(page.html().includes('Loading local repositories'));

  const alpha = { id: 'C:\\work\\alpha', name: 'alpha', root: 'C:\\work\\alpha', branch: 'main' };
  const beta = { id: 'C:\\work\\beta', name: 'beta', root: 'C:\\work\\beta' };
  const gamma = { id: 'C:\\work\\gamma', name: 'gamma', root: 'C:\\work\\gamma', branch: 'topic' };
  assert.doesNotThrow(() => page.send({ type: 'repos', repos: [alpha, beta] }));
  assert.ok(!page.html().includes('Loading local repositories'));
  assert.ok(!page.html().includes('Refreshing…'));
  assert.ok(page.html().includes('>Reload</button>'));
  assert.ok(page.html().includes('alpha'));
  assert.ok(page.html().includes('beta'));

  const request = page.posted.find(message => message.type === 'loadBranches');
  assert.ok(request, 'Opening the page starts loading the first repository without a click.');
  assert.equal(request.repoId, alpha.id);
  assert.equal(request.page, 1);
  assert.equal(request.refresh, true);
  assert.equal(request.query, '');
  assert.ok(page.html().includes('Remote branches · alpha'));
  assert.ok(page.html().includes('Loading remote branches…'));
  assert.ok(page.html().includes('class="branch-loading"'));

  page.send({
    type: 'branches', repoId: alpha.id, requestId: request.requestId, partial: true, page: 1, pageSize: 20, total: 3, hasMore: false, query: '', errors: [],
    branches: [
      { remote: 'origin', name: 'main', oid: 'a'.repeat(40), local: true, updatedAt: 1700000000 },
      { remote: 'origin', name: 'feature/login', oid: 'b'.repeat(40), local: false, updatedAt: 0 },
      { remote: 'origin', name: 'feature/logout', oid: 'c'.repeat(40), local: false, updatedAt: 0 }
    ]
  });
  assert.ok(page.html().includes('feature/login'), 'Detected branch names appear before commit metadata is fetched.');
  assert.ok(page.html().includes('feature/logout'));
  assert.ok(page.html().includes('class="branch-loading"'), 'The page still indicates that commit metadata is loading.');

  page.send({
    type: 'branches', repoId: alpha.id, requestId: request.requestId, page: 1, pageSize: 20, total: 3, hasMore: false, query: '', errors: [],
    branches: [
      { remote: 'origin', name: 'main', oid: 'a'.repeat(40), local: true, updatedAt: 1700000000 },
      { remote: 'origin', name: 'feature/login', oid: 'b'.repeat(40), local: false, updatedAt: 1700000100 },
      { remote: 'origin', name: 'feature/logout', oid: 'c'.repeat(40), local: false, updatedAt: 1700000200 }
    ]
  });
  assert.ok(page.html().includes('Remote branches · alpha · 3'));
  assert.ok(page.html().includes('feature/login'));
  assert.ok(page.html().includes('origin'));
  assert.ok(page.html().includes('class="branch-icon"'));
  assert.ok(page.html().includes('role="option"'));
  assert.ok(!page.html().includes('type="checkbox"'), 'Remote branches must not render checkboxes.');
  assert.ok(!page.html().includes('branch-check'));
  assert.ok(page.html().includes('<span class="pill local">local</span>'), 'Local branches keep a distinct local tag.');
  assert.ok(page.html().includes('<span class="pill remote">origin</span>'), 'Remote branches keep a distinct origin/remote tag.');
  assert.match(page.html(), /class="pull-button"[^>]*disabled[^>]*>Confirm<\/button>/, 'The footer action is labeled Confirm and starts disabled without a selection.');
  assert.ok(!page.html().includes('Pull selected'));
  assert.ok(!page.html().includes('class="branch-loading"'), 'The loading indicator disappears after the final result arrives.');

  const login = branchTarget(alpha.id, 'origin', 'feature/login', 1);
  const logout = branchTarget(alpha.id, 'origin', 'feature/logout', 2);
  const localMain = branchTarget(alpha.id, 'origin', 'main', 0);
  page.click(login);
  assert.deepEqual(selectedBranches(page.html()), ['feature/login']);
  assert.ok(page.html().includes('1 branch in 1 repository'));
  assert.match(page.html(), /class="pull-button" data-action="pull"\s*>Confirm<\/button>/, 'Selecting branches enables the right-aligned Confirm action.');
  assert.ok(!page.html().includes('Pull selected'));

  page.click(logout, { ctrlKey: true });
  assert.deepEqual(selectedBranches(page.html()), ['feature/login', 'feature/logout']);
  assert.ok(page.html().includes('2 branches in 1 repository'));

  page.click(login, { ctrlKey: true });
  assert.deepEqual(selectedBranches(page.html()), ['feature/logout'], 'Ctrl+click toggles an already selected branch off.');
  page.click(localMain, { ctrlKey: true });
  assert.deepEqual(selectedBranches(page.html()), ['feature/logout'], 'Local branches cannot be selected.');

  page.click(login);
  assert.deepEqual(selectedBranches(page.html()), ['feature/login'], 'A plain click replaces the selection in the current repository.');
  page.click(logout, { shiftKey: true });
  assert.deepEqual(selectedBranches(page.html()), ['feature/login', 'feature/logout'], 'Shift+click selects the visible range and skips local branches.');

  page.click(actionTarget({ action: 'reload' }));
  assert.equal(page.posted.at(-1).type, 'reloadRepos');
  assert.ok(page.html().includes('>Reloading…</button>'));
  assert.match(page.html(), /data-action="reload"[^>]*disabled/);

  // 重新扫描仓库后保留仍然存在的仓库及其已加载分支，只对当前仓库发起后台增量同步。
  const requestsBeforeRescan = page.posted.filter(message => message.type === 'loadBranches').length;
  assert.doesNotThrow(() => page.send({ type: 'repos', repos: [alpha, gamma], refreshed: true }));
  assert.ok(page.html().includes('gamma'));
  assert.ok(!page.html().includes('>beta<'));
  assert.ok(page.html().includes('>Reload</button>'));
  assert.ok(page.html().includes('feature/login'), 'Rescanning repositories keeps branches that were already loaded.');
  assert.ok(!page.html().includes('Loading remote branches…'));
  const requestsAfterRescan = page.posted.filter(message => message.type === 'loadBranches');
  assert.equal(requestsAfterRescan.length, requestsBeforeRescan + 1);
  assert.equal(requestsAfterRescan.at(-1).repoId, alpha.id);
  assert.equal(requestsAfterRescan.at(-1).refresh, true);
});

test('should keep selections across repositories, clear them from pane headers and pull every selected target', () => {
  const page = createPullPage();
  const alpha = { id: 'C:\\work\\alpha', name: 'alpha', root: 'C:\\work\\alpha', branch: 'main' };
  const beta = { id: 'C:\\work\\beta', name: 'beta', root: 'C:\\work\\beta', branch: 'main' };
  page.send({ type: 'repos', repos: [alpha, beta] });
  const alphaRequest = page.posted.find(message => message.type === 'loadBranches');
  assert.equal(alphaRequest.repoId, alpha.id);
  page.send({
    type: 'branches', repoId: alpha.id, requestId: alphaRequest.requestId, page: 1, pageSize: 20, total: 3, hasMore: false, query: '', errors: [],
    branches: [
      { remote: 'origin', name: 'main', oid: 'a'.repeat(40), local: true, updatedAt: 1700000000 },
      { remote: 'origin', name: 'feature/login', oid: 'b'.repeat(40), local: false, updatedAt: 1700000100 },
      { remote: 'origin', name: 'feature/logout', oid: 'c'.repeat(40), local: false, updatedAt: 1700000200 }
    ]
  });
  page.click(branchTarget(alpha.id, 'origin', 'feature/login', 1));
  assert.deepEqual(selectedBranches(page.html()), ['feature/login']);

  page.click(repoTarget(beta.id));
  const betaRequest = page.posted.filter(message => message.type === 'loadBranches').at(-1);
  assert.equal(betaRequest.repoId, beta.id);
  assert.equal(betaRequest.refresh, true);
  page.send({
    type: 'branches', repoId: beta.id, requestId: betaRequest.requestId, page: 1, pageSize: 20, total: 3, hasMore: false, query: '', errors: [],
    branches: [
      { remote: 'origin', name: 'main', oid: 'd'.repeat(40), local: true, updatedAt: 1700000000 },
      { remote: 'origin', name: 'beta-one', oid: 'e'.repeat(40), local: false, updatedAt: 1700000100 },
      { remote: 'origin', name: 'beta-two', oid: 'f'.repeat(40), local: false, updatedAt: 1700000200 }
    ]
  });
  page.click(branchTarget(beta.id, 'origin', 'beta-one', 1));
  assert.deepEqual(selectedBranches(page.html()), ['beta-one']);
  assert.ok(page.html().includes('2 branches in 2 repositories'), 'Switching repositories keeps selections made in the previous repository.');
  assert.equal((page.html().match(/<span class="repo-count">/g) || []).length, 2);

  const html = page.html();
  const footer = html.slice(html.indexOf('<footer class="page-footer">'), html.indexOf('</footer>'));
  assert.ok(!footer.includes('Clear'), 'The clear action no longer sits beside Confirm.');
  const reposPane = html.slice(html.indexOf('<aside class="repos-pane">'), html.indexOf('</aside>'));
  const branchesPane = html.slice(html.indexOf('<section class="branches-pane">'), html.indexOf('</section>'));
  const reposTitle = reposPane.slice(0, reposPane.indexOf('<div class="repo-list">'));
  const branchesHeader = branchesPane.slice(0, branchesPane.indexOf('class="branch-list"'));
  assert.match(reposTitle, /data-action="clear-all"/, 'The Local repositories header owns the button that clears every repository selection.');
  assert.match(branchesHeader, /data-action="clear-active"/, 'The Remote branches header owns the button that clears only the current repository selection.');
  assert.ok(!reposPane.includes('data-action="clear-active"') && !branchesPane.includes('data-action="clear-all"'));
  assert.ok(!html.includes('clear-selected'));

  page.click(actionTarget({ action: 'clear-active' }));
  assert.deepEqual(selectedBranches(page.html()), []);
  assert.ok(page.html().includes('1 branch in 1 repository'), 'Clearing the Remote branches header only removes selections in the current repository.');
  assert.equal((page.html().match(/<span class="repo-count">/g) || []).length, 1);
  assert.match(page.html(), /data-action="clear-active"[^>]*disabled/);

  page.click(actionTarget({ action: 'clear-all' }));
  assert.ok(page.html().includes('Select branches to pull.'));
  assert.equal((page.html().match(/<span class="repo-count">/g) || []).length, 0);
  assert.match(page.html(), /class="pull-button"[^>]*disabled[^>]*>Confirm<\/button>/);
  assert.match(page.html(), /data-action="clear-all"[^>]*disabled/);

  page.click(branchTarget(beta.id, 'origin', 'beta-one', 1));
  page.click(repoTarget(alpha.id));
  page.click(branchTarget(alpha.id, 'origin', 'feature/login', 1));
  page.click(branchTarget(alpha.id, 'origin', 'feature/logout', 2), { ctrlKey: true });
  assert.deepEqual(selectedBranches(page.html()), ['feature/login', 'feature/logout']);
  assert.ok(page.html().includes('3 branches in 2 repositories'));

  page.click(actionTarget({ action: 'pull' }));
  const pull = page.posted.filter(message => message.type === 'pull').at(-1);
  assert.ok(pull);
  assert.deepEqual(
    Array.from(pull.targets, target => `${target.repoId}/${target.remote}/${target.name}`).sort(),
    [`${alpha.id}/origin/feature/login`, `${alpha.id}/origin/feature/logout`, `${beta.id}/origin/beta-one`].sort(),
    'Confirm submits every selected branch from every repository.'
  );
  assert.match(page.html(), /class="pull-button"[^>]*disabled[^>]*>Pulling…<\/button>/);
});

test('should keep loaded branches visible and merge newly appeared branches when refreshing a repository', () => {
  const page = createPullPage();
  const alpha = { id: 'C:\\work\\alpha', name: 'alpha', root: 'C:\\work\\alpha', branch: 'main' };
  page.send({ type: 'repos', repos: [alpha] });
  const initial = page.posted.find(message => message.type === 'loadBranches');
  page.send({
    type: 'branches', repoId: alpha.id, requestId: initial.requestId, page: 1, pageSize: 20, total: 3, hasMore: true, query: '', errors: [],
    branches: [
      { remote: 'origin', name: 'feature/logout', oid: 'c'.repeat(40), local: false, updatedAt: 1700000200 },
      { remote: 'origin', name: 'feature/login', oid: 'b'.repeat(40), local: false, updatedAt: 1700000100 },
      { remote: 'origin', name: 'main', oid: 'a'.repeat(40), local: true, updatedAt: 1700000000 }
    ]
  });
  page.click(branchTarget(alpha.id, 'origin', 'feature/login', 1));
  assert.deepEqual(selectedBranches(page.html()), ['feature/login']);

  page.click(repoTarget(alpha.id));
  const refresh = page.posted.filter(message => message.type === 'loadBranches').at(-1);
  assert.notEqual(refresh.requestId, initial.requestId);
  assert.equal(refresh.refresh, true);
  assert.ok(page.html().includes('feature/login'), 'Refreshing an already loaded repository keeps its branches displayed.');
  assert.ok(page.html().includes('feature/logout'));
  assert.ok(!page.html().includes('Loading remote branches…'));
  assert.ok(page.html().includes('class="branch-loading"'), 'Background refresh shows a subtle loading indicator.');
  assert.ok(!page.html().includes('Load more'), 'Pagination waits for the final refreshed result.');
  assert.deepEqual(selectedBranches(page.html()), ['feature/login'], 'Refreshing keeps the current selection.');

  // 宿主依次推送缓存快照、远程探测到的分支列表（含新分支）与补齐元数据后的最终结果。
  page.send({
    type: 'branches', repoId: alpha.id, requestId: refresh.requestId, partial: true, page: 1, pageSize: 20, total: 3, hasMore: false, query: '', errors: [],
    branches: [
      { remote: 'origin', name: 'feature/logout', oid: 'c'.repeat(40), local: false, updatedAt: 1700000200 },
      { remote: 'origin', name: 'feature/login', oid: 'b'.repeat(40), local: false, updatedAt: 1700000100 },
      { remote: 'origin', name: 'main', oid: 'a'.repeat(40), local: true, updatedAt: 1700000000 }
    ]
  });
  page.send({
    type: 'branches', repoId: alpha.id, requestId: refresh.requestId, partial: true, page: 1, pageSize: 20, total: 4, hasMore: false, query: '', errors: [],
    branches: [
      { remote: 'origin', name: 'feature/logout', oid: 'c'.repeat(40), local: false, updatedAt: 1700000200 },
      { remote: 'origin', name: 'feature/login', oid: 'b'.repeat(40), local: false, updatedAt: 1700000100 },
      { remote: 'origin', name: 'main', oid: 'a'.repeat(40), local: true, updatedAt: 1700000000 },
      { remote: 'origin', name: 'feature/new', oid: 'd'.repeat(40), local: false, updatedAt: 0 }
    ]
  });
  assert.ok(page.html().includes('feature/new'), 'Newly appeared branches are shown before their metadata arrives.');
  assert.ok(page.html().includes('class="branch-loading"'));

  page.send({
    type: 'branches', repoId: alpha.id, requestId: refresh.requestId, page: 1, pageSize: 20, total: 4, hasMore: false, query: '', errors: [],
    branches: [
      { remote: 'origin', name: 'feature/new', oid: 'd'.repeat(40), local: false, updatedAt: 1700000300 },
      { remote: 'origin', name: 'feature/logout', oid: 'c'.repeat(40), local: false, updatedAt: 1700000200 },
      { remote: 'origin', name: 'feature/login', oid: 'b'.repeat(40), local: false, updatedAt: 1700000100 },
      { remote: 'origin', name: 'main', oid: 'a'.repeat(40), local: true, updatedAt: 1700000000 }
    ]
  });
  assert.ok(page.html().includes('Remote branches · alpha · 4'));
  assert.ok(page.html().includes('feature/new'));
  assert.ok(!page.html().includes('class="branch-loading"'));
  assert.ok(page.html().indexOf('feature/new') < page.html().indexOf('feature/logout'), 'The final result replaces the temporary ordering.');
  assert.deepEqual(selectedBranches(page.html()), ['feature/login']);
});

test('should right-align the Confirm footer action, unify button geometry and color local and remote tags differently', () => {
  const css = readFileSync(join(__dirname, '..', 'media', 'pull.css'), 'utf8');
  const panelCss = readFileSync(join(__dirname, '..', 'media', 'panel.css'), 'utf8');
  assert.match(panelCss, /\.selection-summary\s*\{[^}]*flex:\s*1;/);
  assert.ok(!/^\.page-footer\s*\{/m.test(css) && !/^\.selection-summary\s*\{/m.test(css), 'Pull remote branch reuses the shared conflict-page footer layout.');
  assert.match(css, /\.pull-button\s*\{[^}]*margin-left:\s*auto;/);
  const shared = /\.secondary,\s*\.reload-button,\s*\.pull-button,\s*\.continue-button,\s*\.stage-button,\s*\.choice-button,\s*\.link-button,\s*\.abort-button,\s*\.danger-button\s*\{([^}]*)\}/.exec(panelCss);
  assert.ok(shared, 'All editor page actions share the Confirm button geometry.');
  assert.match(shared[1], /min-width:\s*76px;/);
  assert.match(shared[1], /height:\s*28px;/);
  assert.match(shared[1], /padding:\s*0 14px;/);
  assert.match(shared[1], /line-height:\s*16px;/);
  assert.ok(!css.includes('min-width: 104px') && !panelCss.includes('min-width: 104px'), 'Reload must no longer use the larger conflicting size.');
  const localRule = /\.pill\.local\s*\{([^}]*)\}/.exec(css);
  const remoteRule = /\.pill\.remote\s*\{([^}]*)\}/.exec(css);
  assert.ok(localRule && remoteRule, 'Both tag variants need explicit color rules.');
  assert.notEqual(localRule[1].replace(/\s+/g, ' ').trim(), remoteRule[1].replace(/\s+/g, ' ').trim());
  assert.match(localRule[1], /color:\s*var\(--vscode-testing-iconPassed/);
  assert.match(remoteRule[1], /color:\s*var\(--vscode-charts-blue/);
  assert.ok(!/\.pill\.local\s*\{[^}]*opacity:\s*0\.75/.test(css), 'Local tags must use their own color instead of fading into the shared badge color.');
});

test('should pull targets from different repositories concurrently while serializing each repository', async () => {
  const messages = [];
  let handler;
  const disposable = () => ({ dispose() {} });
  const panel = {
    webview: {
      cspSource: 'vscode-webview:', options: {}, html: '',
      asWebviewUri: uri => uri,
      postMessage: async message => { messages.push(message); return true; },
      onDidReceiveMessage: callback => { handler = callback; return disposable(); }
    },
    reveal() {},
    onDidDispose: () => disposable(),
    dispose() {}
  };
  const vscode = {
    Uri: { joinPath: (base, ...parts) => ({ fsPath: join(base.fsPath, ...parts) }) },
    ViewColumn: { Active: -1 },
    window: { createWebviewPanel: () => panel }
  };
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'vscode') { return vscode; }
    return originalLoad.call(this, request, parent, isMain);
  };
  const modulePath = require.resolve('../dist/features/pullRemote/pullPage.js');
  delete require.cache[modulePath];
  let host;
  let refreshCalls = 0;
  try {
    const { PullBranchesPanel } = require('../dist/features/pullRemote/pullPage.js');
    const logger = { begin: () => ({ info() {}, warn() {}, end() {}, fail() {} }), debug() {}, info() {}, warn() {}, error() {} };
    host = new PullBranchesPanel({ fsPath: 'extension' }, {
      getRepos: () => [],
      refreshRepos: async () => { refreshCalls++; return []; },
      loadBranches: async () => ({ branches: [], errors: [], page: 1, pageSize: 20, total: 0, hasMore: false, query: '' }),
      pullTarget: async target => {
        active++;
        maxActive = Math.max(maxActive, active);
        const repoActive = (byRepo.get(target.repoId) ?? 0) + 1;
        byRepo.set(target.repoId, repoActive);
        maxRepoActive = Math.max(maxRepoActive, repoActive);
        await new Promise(resolve => setTimeout(resolve, 25));
        byRepo.set(target.repoId, repoActive - 1);
        active--;
        return { ok: true };
      },
      onDispose() {},
      logger
    });
    let active = 0;
    let maxActive = 0;
    let maxRepoActive = 0;
    const byRepo = new Map();
    assert.equal(typeof handler, 'function');
    handler({
      type: 'pull', targets: [
        { repoId: 'alpha', remote: 'origin', name: 'one' },
        { repoId: 'beta', remote: 'origin', name: 'one' },
        { repoId: 'alpha', remote: 'origin', name: 'two' }
      ]
    });
    const deadline = Date.now() + 2000;
    while (!messages.some(message => message.type === 'pullFinished') && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const finished = messages.find(message => message.type === 'pullFinished');
    assert.ok(finished);
    assert.equal(finished.completed.length, 3);
    assert.deepEqual(finished.completed.map(target => `${target.repoId}/${target.name}`), ['alpha/one', 'beta/one', 'alpha/two']);
    assert.equal(maxRepoActive, 1, 'Targets in the same repository must not run concurrently.');
    assert.ok(maxActive >= 2, 'Targets from different repositories should overlap.');

    handler({ type: 'reloadRepos' });
    const reloadDeadline = Date.now() + 2000;
    while (!messages.some(message => message.type === 'repos' && message.refreshed === true) && Date.now() < reloadDeadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const reloaded = messages.find(message => message.type === 'repos' && message.refreshed === true);
    assert.ok(reloaded, 'Reloading must republish the rescanned repositories.');
    assert.equal(refreshCalls, 1);
    assert.deepEqual(reloaded.repos, []);
    assert.ok(messages.findIndex(message => message.type === 'reposLoading') < messages.indexOf(reloaded));
  } finally {
    Module._load = originalLoad;
    host?.dispose();
    delete require.cache[modulePath];
  }
});

test('should forward partial branch snapshots before the final page result', async () => {
  const messages = [];
  let handler;
  const disposable = () => ({ dispose() {} });
  const panel = {
    webview: {
      cspSource: 'vscode-webview:', options: {}, html: '',
      asWebviewUri: uri => uri,
      postMessage: async message => { messages.push(message); return true; },
      onDidReceiveMessage: callback => { handler = callback; return disposable(); }
    },
    reveal() {},
    onDidDispose: () => disposable(),
    dispose() {}
  };
  const vscode = {
    Uri: { joinPath: (base, ...parts) => ({ fsPath: join(base.fsPath, ...parts) }) },
    ViewColumn: { Active: -1 },
    window: { createWebviewPanel: () => panel }
  };
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'vscode') { return vscode; }
    return originalLoad.call(this, request, parent, isMain);
  };
  const modulePath = require.resolve('../dist/features/pullRemote/pullPage.js');
  // 其他面板测试可能缓存了依赖旧 vscode 替身的模块，这里一并重新加载以绑定当前替身。
  for (const cached of [modulePath, require.resolve('../dist/editorPanel.js'), require.resolve('../dist/webviewHtml.js')]) { delete require.cache[cached]; }
  let host;
  try {
    const { PullBranchesPanel } = require('../dist/features/pullRemote/pullPage.js');
    const logger = { begin: () => ({ info() {}, warn() {}, end() {}, fail() {} }), debug() {}, info() {}, warn() {}, error() {} };
    const partial = { branches: [{ remote: 'origin', name: 'fresh', oid: 'a'.repeat(40), updatedAt: 0, local: false }], errors: [], page: 1, pageSize: 20, total: 1, hasMore: false, query: '' };
    const final = { branches: [{ remote: 'origin', name: 'fresh', oid: 'a'.repeat(40), updatedAt: 1700000000, local: false }], errors: [], page: 1, pageSize: 20, total: 1, hasMore: false, query: '' };
    const partialHandlers = [];
    host = new PullBranchesPanel({ fsPath: 'extension' }, {
      getRepos: () => [{ id: 'alpha', name: 'alpha', root: 'alpha' }],
      refreshRepos: async () => [],
      loadBranches: async (repoId, request, onPartial) => {
        assert.equal(repoId, 'alpha');
        partialHandlers.push(onPartial);
        if (onPartial) { onPartial(partial); }
        return final;
      },
      pullTarget: async () => ({ ok: true }),
      onDispose() {},
      logger
    });
    handler({ type: 'loadBranches', repoId: 'alpha', query: '', page: 1, pageSize: 20, refresh: true, requestId: 11 });
    const deadline = Date.now() + 2000;
    while (!messages.some(message => message.type === 'branches' && message.partial !== true) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const partialMessage = messages.find(message => message.type === 'branches' && message.partial === true);
    const finalMessage = messages.find(message => message.type === 'branches' && message.partial !== true);
    assert.ok(partialMessage && finalMessage);
    assert.equal(partialMessage.requestId, 11);
    assert.deepEqual(partialMessage.branches, partial.branches);
    assert.equal(finalMessage.requestId, 11);
    assert.deepEqual(finalMessage.branches, final.branches);
    assert.ok(messages.indexOf(partialMessage) < messages.indexOf(finalMessage), 'The partial snapshot is posted before the final list.');

    handler({ type: 'loadBranches', repoId: 'alpha', query: '', page: 2, pageSize: 20, refresh: false, requestId: 12 });
    while (partialHandlers.length < 2 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(partialHandlers[1], undefined, 'Later pages are appended in one piece and do not publish partial snapshots.');
  } finally {
    Module._load = originalLoad;
    host?.dispose();
    delete require.cache[modulePath];
  }
});
