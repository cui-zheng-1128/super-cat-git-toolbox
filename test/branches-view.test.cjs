const assert = require('node:assert/strict');
const { existsSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

function createBranchesPage() {
  const common = readFileSync(join(__dirname, '..', 'media', 'webview-common.js'), 'utf8');
  const source = readFileSync(join(__dirname, '..', 'media', 'branches.js'), 'utf8');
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
      createElement: () => ({ addEventListener() {}, style: {}, setAttribute() {} }),
      body: { appendChild() {} },
      documentElement: { style: { setProperty() {}, removeProperty() {} } },
      head: { appendChild() {} }
    },
    window: {
      addEventListener(type, listener) { windowListeners.set(type, [...(windowListeners.get(type) ?? []), listener]); },
      scrollY: 0, scrollTo() {}, innerWidth: 1200, innerHeight: 800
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
    click(target) { for (const listener of appListeners.get('click') ?? []) { listener({ target, stopPropagation() {}, preventDefault() {} }); } },
    keydown(target, key) {
      const event = { key, target, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      for (const listener of appListeners.get('keydown') ?? []) { listener(event); }
      return event;
    },
    contextmenu(target) {
      const event = { target, clientX: 12, clientY: 18, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      for (const listener of appListeners.get('contextmenu') ?? []) { listener(event); }
      return event;
    }
  };
}

function demoState() {
  return {
    defaultBranch: 'main',
    branches: [{
      id: 'branch:main', name: 'main', description: 'default · 1 repo', default: true, hasCurrent: true,
      deletable: false, addable: true, expanded: true,
      repos: [{
        id: 'branch:main:C:/repo', root: 'C:/repo', name: 'demo', description: 'uncommitted changes', current: true,
        dirty: true, upstream: true, deletable: false, canCheckout: false, canPull: true, expanded: true, loading: false,
        rows: [
          { id: 'r:uncommitted', kind: 'commit', label: 'Uncommitted changes', description: 'uncommitted', uncommitted: true, current: true, latest: false, expanded: true, fullyExpanded: true },
          { id: 'r:dirty-file', kind: 'file', label: 'a.txt', indent: 1, status: 'M', tone: 'modified', canOpen: true, canRevert: true },
          { id: 'r:head', kind: 'commit', label: 'Head change', description: 'Author', latest: true, current: true, expanded: true, fullyExpanded: false },
          { id: 'r:folder', kind: 'folder', label: 'src', indent: 1, expanded: true },
          { id: 'r:committed-file', kind: 'file', label: 'b.ts', indent: 2, status: 'M', tone: 'modified', canOpen: true, canRevert: true },
          { id: 'r:older', kind: 'commit', label: 'Older change', description: 'Author', latest: false, current: true, expanded: false }
        ]
      }]
    }],
    issues: []
  };
}

test('should render the source-control timeline rail, hollow rings and two file actions', () => {
  const page = createBranchesPage();
  assert.deepEqual(page.posted.map(message => message.type), ['ready']);
  page.send({ type: 'state', state: demoState() });
  const html = page.html();

  const rows = [...html.matchAll(/<div class="timeline-row ([^"]+)" data-node-id="([^"]+)"/g)].map(match => ({ classes: match[1], id: match[2] }));
  assert.deepEqual(rows.map(row => row.id), ['r:uncommitted', 'r:dirty-file', 'r:head', 'r:folder', 'r:committed-file', 'r:older']);
  assert.match(rows[0].classes, /commit-row rail-first expanded uncommitted-row/);
  assert.match(rows[1].classes, /file-row tone-modified/);
  assert.match(rows[2].classes, /commit-row expanded/);
  assert.match(rows[5].classes, /commit-row rail-last/);
  const railCount = (html.match(/<span class="timeline-rail"><\/span>/g) || []).length;
  assert.equal(railCount, rows.length, 'Every timeline row, including nested files, must paint a segment of the shared rail.');
  assert.ok(html.includes('timeline-dot ring uncommitted'), 'Uncommitted changes uses its outlined ring on the rail.');
  assert.equal((html.match(/timeline-dot ring"/g) || []).length, 1, 'Only the current/top commit uses a hollow blue ring.');
  assert.equal((html.match(/class="timeline-dot"/g) || []).length, 1, 'Older commits use a solid dot.');
  assert.equal((html.match(/<span class="timeline-dot/g) || []).length, 3, 'Every commit or uncommitted row carries exactly one node on the rail.');

  const openButtons = [...html.matchAll(/<button[^>]*data-action="openFile"[^>]*>/g)].map(match => match[0]);
  const revertButtons = [...html.matchAll(/<button[^>]*data-action="revertFile"[^>]*>/g)].map(match => match[0]);
  assert.equal(openButtons.length, 2, 'Both modified file rows keep Open File.');
  assert.equal(revertButtons.length, 2, 'Both modified file rows keep Revert.');
  assert.match(openButtons[0], /title="Open File"/);
  assert.match(revertButtons[0], /title="Revert"/);
  assert.ok(!openButtons[0].includes('disabled') && !revertButtons[0].includes('disabled'), 'Uncommitted modified files can use both actions.');
  assert.ok(!openButtons[1].includes('disabled'), 'Committed files can still be opened.');
  assert.ok(!revertButtons[1].includes('disabled'), 'Revert must be enabled for files under committed changes.');

  const actions = [...html.matchAll(/<button[^>]*data-action="repoAction"[^>]*data-command="([^"]+)"/g)].map(match => match[1]);
  assert.deepEqual(actions, ['git.pull', 'git.commit', 'git.rebase', 'git.pushMenu'], 'Pull stays the first repository hover action.');
  for (const icon of ['git-branch', 'folder', 'folder-opened', 'git-commit', 'versions', 'repo-pull', 'repo-push', 'expand-all', 'collapse-all', 'go-to-file', 'discard', 'file']) {
    assert.ok(html.includes(`codicon-${icon}`), `Expected official Codicon ${icon}.`);
  }
  assert.ok(html.includes('codicon codicon-chevron-right'), 'Tree chevrons use the native Codicon chevron.');
  assert.ok(!html.includes('<svg'), 'Local Branches must not draw custom SVG icons.');
});

test('should reuse official Codicons across Webview pages and badge both branding icons', () => {
  const root = join(__dirname, '..');
  const media = join(root, 'media');
  const branchesJs = readFileSync(join(media, 'branches.js'), 'utf8');
  const pullJs = readFileSync(join(media, 'pull.js'), 'utf8');
  const conflictJs = readFileSync(join(media, 'conflict.js'), 'utf8');
  for (const [name, source] of [['branches.js', branchesJs], ['pull.js', pullJs], ['conflict.js', conflictJs]]) {
    assert.ok(!source.includes('<svg'), `${name} must not draw custom SVG icons.`);
  }
  assert.ok(pullJs.includes("codicon('git-branch')"), 'Remote branch rows reuse the native git-branch Codicon.');
  const commonJs = readFileSync(join(media, 'webview-common.js'), 'utf8');
  assert.ok(commonJs.includes('codicon codicon-loading codicon-modifier-spin'), 'The shared Webview helper uses the native loading spinner.');
  assert.ok(branchesJs.includes('spinner()'), 'Local Branches uses the shared loading spinner.');
  assert.ok(pullJs.includes('loadingState('), 'Pull from Remote uses the shared loading state.');
  assert.ok(conflictJs.includes('loadingState('), 'Resolve Conflicts uses the shared loading state.');
  assert.ok(!branchesJs.includes('0.9s linear infinite'), 'Custom spinner animation must not remain.');
  const codiconCss = readFileSync(join(media, 'codicon.css'), 'utf8');
  assert.ok(codiconCss.includes('url("./codicon.ttf?'));
  assert.ok(readFileSync(join(media, 'codicon.ttf')).length > 100000, 'Official Codicon font must be packaged.');
  const webviewHtml = readFileSync(join(root, 'src', 'webviewHtml.ts'), 'utf8');
  assert.ok(webviewHtml.includes("asset('codicon.css')"), 'Every Webview loads the bundled native Codicon stylesheet.');
  const manifest = require('../package.json');
  assert.equal(manifest.contributes.viewsContainers.activitybar.find(item => item.id === 'superCat').icon, 'media/activitybar.png');
  const activitybarIcon = readFileSync(join(media, 'activitybar.png'));
  assert.ok(activitybarIcon.subarray(1, 4).toString('ascii') === 'PNG', 'The activity bar icon must remain a PNG.');
  assert.equal(activitybarIcon.readUInt32BE(16), 48);
  assert.equal(activitybarIcon.readUInt32BE(20), 48);
  assert.ok(activitybarIcon.length > 1267, 'The activity bar PNG must contain the Source Control badge over the original 1,267-byte cat artwork.');
  assert.ok(!existsSync(join(media, 'activitybar.svg')), 'The activity bar must not replace the artwork with a standalone SVG.');
  assert.equal(manifest.icon, 'media/icon.png');
  const extensionIcon = readFileSync(join(media, 'icon.png'));
  assert.ok(extensionIcon.subarray(1, 4).toString('ascii') === 'PNG', 'The extension icon must remain a PNG.');
  assert.equal(extensionIcon.readUInt32BE(16), 128);
  assert.equal(extensionIcon.readUInt32BE(20), 128);
  assert.ok(extensionIcon.length > 4030, 'The extension icon PNG must contain the Source Control badge over the original 4,030-byte artwork.');
  for (const name of ['branches.css', 'pulls.css', 'pull.css', 'conflict.css', 'webview-common.css', 'tree-view.css', 'panel.css']) {
    assert.ok(!/\bsvg\b/.test(readFileSync(join(media, name), 'utf8')), `${name} must not target custom SVG icon nodes.`);
  }
});

test('should post file actions and file diff messages from the Webview', () => {
  const page = createBranchesPage();
  page.send({ type: 'state', state: demoState() });
  const rowTarget = (id, dataAction) => {
    const row = { dataset: { nodeId: id, kind: 'file' } };
    const action = dataAction
      ? { dataset: { action: dataAction }, disabled: false, closest: selector => selector === '[data-node-id]' ? row : null }
      : undefined;
    return {
      closest(selector) {
        if (selector === '[data-action]' && action) { return action; }
        if (selector === '[data-node-id]') { return row; }
        return null;
      }
    };
  };
  const last = () => JSON.parse(JSON.stringify(page.posted.at(-1)));
  page.click(rowTarget('r:dirty-file', 'openFile'));
  assert.deepEqual(last(), { type: 'openFile', id: 'r:dirty-file' });
  page.click(rowTarget('r:dirty-file', 'revertFile'));
  assert.deepEqual(last(), { type: 'revertFile', id: 'r:dirty-file' });
  page.click(rowTarget('r:committed-file'));
  assert.deepEqual(last(), { type: 'openDiff', id: 'r:committed-file', layout: 'sideBySide' });
  page.click(rowTarget('r:committed-file', 'revertFile'));
  assert.deepEqual(last(), { type: 'revertFile', id: 'r:committed-file' });
});

test('should suppress every context menu for modified file rows', () => {
  const page = createBranchesPage();
  page.send({ type: 'state', state: demoState() });
  const before = page.posted.length;
  const target = kind => ({ closest: selector => selector === '[data-node-id]' ? { dataset: { nodeId: `r:${kind}`, kind } } : null });

  const fileEvent = page.contextmenu(target('file'));
  assert.equal(fileEvent.defaultPrevented, true, 'File rows must also suppress the Webview default Cut/Copy/Paste menu.');
  assert.equal(page.posted.length, before, 'Right-clicking a modified file must not request a custom menu.');

  const commitEvent = page.contextmenu(target('commit'));
  assert.equal(commitEvent.defaultPrevented, true);
  assert.deepEqual(JSON.parse(JSON.stringify(page.posted.at(-1))), { type: 'contextMenu', id: 'r:commit', x: 12, y: 18 });
});

test('should place the shared context menu below and to the right of the pointer', () => {
  const common = readFileSync(join(__dirname, '..', 'media', 'webview-common.js'), 'utf8');
  let menu;
  const windowListeners = new Map();
  const documentListeners = new Map();
  const makeNode = () => ({ style: {}, dataset: {}, setAttribute() {}, addEventListener() {}, appendChild() {}, remove() {} });
  const sandbox = {
    acquireVsCodeApi: () => ({ postMessage() {}, getState: () => undefined, setState() {} }),
    document: {
      createElement() {
        const node = makeNode();
        if (!menu) {
          menu = node;
          node.getBoundingClientRect = () => ({ width: 210, height: 120 });
        }
        return node;
      },
      body: { appendChild() {} },
      addEventListener(type, listener) { documentListeners.set(type, listener); }
    },
    window: {
      innerWidth: 1200, innerHeight: 800,
      addEventListener(type, listener) { windowListeners.set(type, listener); }
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(common, sandbox);
  const contextMenu = sandbox.window.SuperCatWebview.createContextMenu();
  contextMenu.show(40, 60, [{ id: 'copy', label: 'Copy', enabled: true }], 'node');
  assert.ok(menu, 'Context menu should be appended to the document.');
  assert.equal(menu.style.left, '48px', 'The menu opens to the right of the pointer.');
  assert.equal(menu.style.top, '64px', 'The menu opens slightly below the pointer.');
  assert.equal(menu.className, 'context-menu');
});

test('should activate focused tree rows with Enter and Space through the shared keyboard helper', () => {
  const page = createBranchesPage();
  let activated = 0;
  const row = { click() { activated += 1; } };
  const target = { closest: selector => selector === '[data-node-id]' ? row : null };
  assert.equal(page.keydown(target, 'Enter').defaultPrevented, true);
  assert.equal(page.keydown(target, ' ').defaultPrevented, true);
  assert.equal(activated, 2);
  const tabEvent = page.keydown(target, 'Tab');
  assert.equal(tabEvent.defaultPrevented, false);
  assert.equal(activated, 2);
});

test('should share Webview styles, helpers and host lifecycle without per-page duplicates', () => {
  const root = join(__dirname, '..');
  const media = join(root, 'media');
  const htmlSource = readFileSync(join(root, 'src', 'webviewHtml.ts'), 'utf8');
  assert.ok(htmlSource.includes("const styles = [asset('codicon.css'), ...page.stylesheets.map(asset)]"), 'Shared stylesheets load after Codicons and before page overrides.');
  assert.ok(htmlSource.includes('page.scripts.map(name =>'), 'The shared helper script loads before each page script.');
  const hostSource = ['webview.ts', join('features', 'pullRemote', 'pullPage.ts'), join('features', 'conflicts', 'conflictPage.ts')]
    .map(file => readFileSync(join(root, 'src', file), 'utf8')).join('\n');
  for (const assets of [
    "stylesheets: ['webview-common.css', 'tree-view.css', 'branches.css']",
    "stylesheets: ['webview-common.css', 'tree-view.css', 'pulls.css']",
    "stylesheets: ['webview-common.css', 'panel.css', 'pull.css']",
    "stylesheets: ['webview-common.css', 'panel.css', 'conflict.css']"
  ]) {
    assert.ok(hostSource.includes(assets), `Expected shared stylesheet order: ${assets}`);
  }
  for (const script of ['branches.js', 'pulls.js', 'pull.js', 'conflict.js']) {
    const source = readFileSync(join(media, script), 'utf8');
    assert.ok(source.includes('window.SuperCatWebview'), `${script} consumes shared helpers.`);
    assert.ok(!source.includes('acquireVsCodeApi('), `${script} must not acquire a second VS Code API instance.`);
    assert.ok(!source.includes("window.addEventListener('message'"), `${script} reuses the shared host message guard.`);
  }
  for (const script of ['branches.js', 'pulls.js']) {
    const source = readFileSync(join(media, script), 'utf8');
    assert.ok(source.includes('renderTree(') && source.includes('bindRowKeyboardActivation('), `${script} reuses shared tree interaction helpers.`);
  }
  const commonJs = readFileSync(join(media, 'webview-common.js'), 'utf8');
  assert.equal((commonJs.match(/acquireVsCodeApi\(/g) || []).length, 1, 'The shared helper owns the single VS Code API acquisition.');
  const panelCss = readFileSync(join(media, 'panel.css'), 'utf8');
  assert.match(panelCss, /\.page\s*\{[^}]*max-width:\s*1320px;/, 'Both editor pages share one maximum page width.');
  assert.match(panelCss, /\.layout\s*\{[^}]*min-height:\s*360px;/, 'Both editor pages share the conflict-page layout height.');
  assert.match(panelCss, /\.repo-list,\s*\.branch-list\s*\{[^}]*max-height:\s*calc\(100vh - 270px\);/, 'Both editor pages share the conflict-page list height.');
  assert.match(panelCss, /\.error-box\s*\{[^}]*margin:\s*0 0 10px 0;/);
  assert.match(panelCss, /\.repo-error\s*\{[^}]*margin:\s*0 8px 8px 8px;/);
  assert.match(panelCss, /\.loading-state,\s*\.empty-state\s*\{[^}]*line-height:\s*1\.45;/);
  assert.match(panelCss, /\.selection-summary\s*\{[^}]*flex:\s*1;/);
  const stackedCss = panelCss.slice(panelCss.indexOf('@media (max-width: 760px)'));
  assert.match(stackedCss, /\.layout\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\);[^}]*grid-template-rows:\s*auto minmax\(0, 1fr\);/, 'Stacked layout reserves auto height for repositories and gives the rest to the second pane.');
  assert.match(stackedCss, /\.repos-pane\s*\{[^}]*--stacked-repo-row-height:\s*46px;/, 'Both stacked editor pages share one repository row height.');
  assert.ok(!/\.repos-pane\s*\{[^}]*max-height:\s*200px/.test(stackedCss), 'The repository pane no longer leaves unused grid height below a fixed cap.');
  assert.match(stackedCss, /\.repo-list\s*\{[^}]*max-height:\s*calc\(var\(--stacked-repo-row-height\) \* 5 \+ 8px\);/, 'Both stacked editor pages show at most five repository rows.');
  assert.match(stackedCss, /\.repo-item\s*\{[^}]*height:\s*var\(--stacked-repo-row-height\);/, 'Repository rows keep a consistent height so the five-row cap is stable.');
  assert.match(stackedCss, /\.branch-list\s*\{[^}]*max-height:\s*none;/, 'The remote branch list fills the remaining stacked layout height.');
  const conflictCss = readFileSync(join(media, 'conflict.css'), 'utf8');
  assert.match(conflictCss, /\.file-detail\s*\{[^}]*flex:\s*1;[^}]*min-height:\s*0;[^}]*overflow-y:\s*auto;/, 'The conflict file pane fills the remaining stacked layout height.');
  for (const pageCss of ['pull.css', 'conflict.css']) {
    const css = readFileSync(join(media, pageCss), 'utf8');
    for (const shell of ['page', 'layout', 'repo-list', 'branch-list', 'error-box', 'repo-error', 'loading-state', 'empty-state', 'page-footer', 'selection-summary']) {
      assert.ok(!new RegExp(`^\\.${shell}\\s*\\{`, 'm').test(css), `${pageCss} must not override the shared ${shell} layout.`);
    }
  }
  const commonCss = readFileSync(join(media, 'webview-common.css'), 'utf8');
  assert.match(commonCss, /\.icon-btn\s*\{[^}]*width:\s*20px;[^}]*height:\s*20px;/);
  assert.match(commonCss, /\.context-menu\s*\{/);
  for (const pageCss of ['branches.css', 'pulls.css', 'pull.css', 'conflict.css']) {
    const css = readFileSync(join(media, pageCss), 'utf8');
    assert.ok(!/^\.context-menu\s*\{/m.test(css), `${pageCss} must not redefine shared context menus.`);
    assert.ok(!/^\.menu-item\s*\{/m.test(css), `${pageCss} must not redefine shared menu items.`);
    assert.ok(!/^\.icon-btn\s*\{/m.test(css), `${pageCss} must not redefine global icon buttons.`);
  }
});

test('should replace the folder icon with a green success check only while a repository reports success', () => {
  const page = createBranchesPage();
  const state = demoState();
  state.branches[0].repos[0].outcome = 'success';
  page.send({ type: 'state', state });
  const html = page.html();
  const rowStart = html.indexOf('data-node-id="branch:main:C:/repo"');
  const row = html.slice(html.lastIndexOf('<div class="row repo-row', rowStart), html.indexOf('</div>', rowStart));
  assert.ok(row.includes('class="repo-icon repo-success"'), 'The success check occupies the folder icon slot.');
  assert.ok(row.includes('codicon-check'), 'The marker reuses the official Codicon check glyph.');
  assert.equal((row.match(/class="repo-icon/g) || []).length, 1, 'Only one icon slot is rendered during the success flash.');
  assert.ok(!row.includes('codicon-folder'), 'The folder icon is replaced rather than kept beside the check.');
  assert.ok(row.indexOf('repo-success') < row.indexOf('<span class="label">'), 'The check stays before the repository name.');
  const css = readFileSync(join(__dirname, '..', 'media', 'branches.css'), 'utf8');
  assert.match(css, /\.repo-row \.repo-icon\.repo-success\s*\{[^}]*color:\s*var\(--timeline-green\)/);
  assert.ok(!/\.repo-row \.repo-success\s*\{/.test(css), 'The success icon must not add extra width or margins.');

  page.send({ type: 'state', state: demoState() });
  assert.ok(!page.html().includes('repo-success'), 'The marker disappears as soon as the host clears the success state.');
  assert.ok(page.html().includes('codicon-folder'), 'The folder icon returns once the success state clears.');
});

test('should replace the folder icon with a red failure cross for failed repository operations', () => {
  const page = createBranchesPage();
  const state = demoState();
  state.branches[0].repos[0].outcome = 'failure';
  page.send({ type: 'state', state });
  const html = page.html();
  const rowStart = html.indexOf('data-node-id="branch:main:C:/repo"');
  const row = html.slice(html.lastIndexOf('<div class="row repo-row', rowStart), html.indexOf('</div>', rowStart));
  assert.ok(row.includes('class="repo-icon repo-failure"'), 'The failure cross occupies the folder icon slot.');
  assert.ok(row.includes('codicon-close'), 'The failure marker reuses the official Codicon close glyph.');
  assert.ok(row.includes('title="Git operation failed"') && row.includes('aria-label="Git operation failed"'));
  assert.equal((row.match(/class="repo-icon/g) || []).length, 1, 'Only one icon slot is rendered during the failure flash.');
  assert.ok(!row.includes('codicon-folder'), 'The folder icon is replaced rather than kept beside the cross.');
  assert.ok(row.indexOf('repo-failure') < row.indexOf('<span class="label">'), 'The cross stays before the repository name.');
  const css = readFileSync(join(__dirname, '..', 'media', 'branches.css'), 'utf8');
  assert.match(css, /\.repo-row \.repo-icon\.repo-failure,\s*\.repo-row\.current \.repo-icon\.repo-failure\s*\{[^}]*color:\s*var\(--vscode-errorForeground/);
  const currentRule = css.indexOf('.repo-row.current .repo-icon {');
  const failureRule = css.indexOf('.repo-row .repo-icon.repo-failure');
  assert.ok(currentRule >= 0 && failureRule > currentRule, 'The failure color must override the green current-branch folder rule.');
  assert.ok(!/\.repo-row \.repo-failure\s*\{/.test(css), 'The failure icon must not add extra width or margins.');

  page.send({ type: 'state', state: demoState() });
  assert.ok(!page.html().includes('repo-failure'), 'The marker disappears as soon as the host clears the failure state.');
  assert.ok(page.html().includes('codicon-folder'), 'The folder icon returns once the failure state clears.');
});
