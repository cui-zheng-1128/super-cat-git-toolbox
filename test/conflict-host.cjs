const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { mkdtemp, readFile, realpath, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const vscode = require('vscode');

function git(cwd, ...args) {
  return execFileSync('git', args, {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true
  }).trim();
}

function waitFor(check, message, timeout = 8000) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeout;
    const poll = async () => {
      try {
        const value = await check();
        if (value) { resolve(value); return; }
      } catch (error) {
        reject(error);
        return;
      }
      if (Date.now() >= deadline) { reject(new Error(message)); return; }
      setTimeout(poll, 50);
    };
    void poll();
  });
}

exports.run = async function run() {
  const workspace = vscode.workspace.workspaceFolders?.[0];
  assert.ok(workspace, 'Conflict host smoke requires a workspace folder.');
  const fixture = await realpath(await mkdtemp(join(tmpdir(), 'super-cat-host-conflict-')));
  const originalError = vscode.window.showErrorMessage;
  const originalCreatePanel = vscode.window.createWebviewPanel;
  const errors = [];
  const panelMessages = [];
  const panels = [];
  const handlers = new Set();
  let folderAdded = false;
  try {
    git(fixture, 'init', '-b', 'main');
    git(fixture, 'config', 'user.name', 'Fixture');
    git(fixture, 'config', 'user.email', 'fixture@example.invalid');
    git(fixture, 'config', 'commit.gpgsign', 'false');
    git(fixture, 'config', 'core.autocrlf', 'false');
    await writeFile(join(fixture, 'a.txt'), 'base\n');
    git(fixture, 'add', '.');
    git(fixture, 'commit', '-m', 'base');
    git(fixture, 'switch', '-c', 'topic');
    await writeFile(join(fixture, 'a.txt'), 'topic\n');
    git(fixture, 'commit', '-am', 'topic');
    git(fixture, 'switch', 'main');
    await writeFile(join(fixture, 'a.txt'), 'main\n');
    git(fixture, 'commit', '-am', 'main');
    assert.notEqual(spawnSync('git', ['merge', '--no-edit', 'topic'], { cwd: fixture, windowsHide: true }).status, 0);
    // 模拟 stash pop 或手工合并后只保留未合并索引、没有继续/放弃操作标记的状态。
    await rm(join(fixture, '.git', 'MERGE_HEAD'), { force: true });

    vscode.window.showErrorMessage = async message => { errors.push(String(message)); return undefined; };
    vscode.window.createWebviewPanel = (viewType, title) => {
      const webview = {
        cspSource: 'vscode-webview:', options: {}, html: '',
        asWebviewUri: uri => uri,
        postMessage: async message => { panelMessages.push(message); return true; },
        onDidReceiveMessage: handler => {
          handlers.add(handler);
          return { dispose: () => handlers.delete(handler) };
        }
      };
      let disposeHandler;
      let disposed = false;
      const panel = {
        viewType, title, webview,
        reveal: () => {},
        onDidDispose: handler => { disposeHandler = handler; return { dispose() {} }; },
        dispose: () => {
          if (disposed) { return; }
          disposed = true;
          if (disposeHandler) { disposeHandler(); }
        }
      };
      panels.push(panel);
      return panel;
    };
    const sendPanel = message => { for (const handler of handlers) { handler(message); } };

    const folderCount = vscode.workspace.workspaceFolders?.length ?? 0;
    assert.equal(vscode.workspace.updateWorkspaceFolders(folderCount, 0, { uri: vscode.Uri.file(fixture), name: 'Conflict fixture' }), true);
    folderAdded = true;
    await waitFor(() => vscode.workspace.workspaceFolders?.some(folder => folder.uri.fsPath.toLowerCase() === fixture.toLowerCase()),
      'Conflict fixture folder was not added.');

    const extension = vscode.extensions.all.find(candidate => candidate.packageJSON.name === 'super-cat-git-toolbox');
    assert.ok(extension);
    await extension.activate();
    await vscode.commands.executeCommand('superCat.refresh');
    await vscode.commands.executeCommand('superCat.showConflicts', fixture);
    assert.equal(panels.length, 1, 'Conflict command should open one conflict panel.');
    assert.ok(panels[0].webview.html.includes('conflict.js'));
    assert.ok(panels[0].webview.html.includes('conflict.css'));
    sendPanel({ type: 'ready' });
    const repos = await waitFor(() => panelMessages.find(message => message.type === 'repos'
      && message.repos.some(repo => repo.root.toLowerCase() === fixture.toLowerCase())), 'Conflict panel did not list the fixture repository.');
    const repo = repos.repos.find(entry => entry.root.toLowerCase() === fixture.toLowerCase());
    assert.equal(repo.operation.kind, 'unmerged');
    assert.equal(repo.files.length, 1);

    sendPanel({ type: 'openDetail', repoId: repo.id, requestId: 1 });
    const detailMessage = await waitFor(() => panelMessages.find(message => message.type === 'repoDetail' && message.repoId === repo.id),
      'Conflict panel did not return conflict details.');
    const file = detailMessage.detail.files[0];
    assert.equal(file.path, 'a.txt');
    assert.equal(file.hunks.length, 1);

    sendPanel({ type: 'chooseHunk', repoId: repo.id, path: 'a.txt', revision: file.revision, index: 0, choice: 'incoming' });
    sendPanel({ type: 'apply', repoId: repo.id });
    const applied = await waitFor(() => panelMessages.find(message => message.type === 'applyFinished' && message.repoId === repo.id),
      'Conflict apply did not finish.');
    assert.equal(applied.ok, true, applied.error);
    assert.equal(await readFile(join(fixture, 'a.txt'), 'utf8'), 'topic\n');
    assert.equal(git(fixture, 'ls-files', '-u'), '');
    assert.equal(git(fixture, 'diff', '--cached', '--name-only'), 'a.txt');
    assert.deepEqual(errors, []);
    console.log('Conflict host smoke passed.');
  } finally {
    vscode.window.showErrorMessage = originalError;
    vscode.window.createWebviewPanel = originalCreatePanel;
    if (folderAdded) {
      const folders = vscode.workspace.workspaceFolders ?? [];
      const index = folders.findIndex(folder => folder.uri.fsPath.toLowerCase() === fixture.toLowerCase());
      if (index >= 0) { vscode.workspace.updateWorkspaceFolders(index, 1); }
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    await rm(fixture, { recursive: true, force: true }).catch(() => undefined);
  }
};
