const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

// 在最小 DOM 替身中执行真实页面脚本，验证分区渲染、增量仓库更新和本地冲突决定消息。
function createConflictPage() {
  const common = readFileSync(join(__dirname, '..', 'media', 'webview-common.js'), 'utf8');
  const source = readFileSync(join(__dirname, '..', 'media', 'conflict.js'), 'utf8');
  const posted = [];
  const windowListeners = new Map();
  const appListeners = new Map();
  const elements = new Map();
  const makeElement = () => ({ innerHTML: '', textContent: '', disabled: false, scrollTop: 0, value: '' });
  const app = {
    innerHTML: '',
    addEventListener(type, listener) { appListeners.set(type, [...(appListeners.get(type) ?? []), listener]); },
    querySelector(selector) {
      if (!selector.startsWith('#')) { return null; }
      if (!elements.has(selector)) { elements.set(selector, makeElement()); }
      return elements.get(selector);
    }
  };
  const sandbox = {
    acquireVsCodeApi: () => ({ postMessage: message => posted.push(message), getState: () => undefined, setState() {} }),
    document: { getElementById: id => id === 'app' ? app : null, addEventListener() {} },
    window: { addEventListener(type, listener) { windowListeners.set(type, [...(windowListeners.get(type) ?? []), listener]); } },
    setTimeout,
    clearTimeout
  };
  vm.createContext(sandbox);
  vm.runInContext(common, sandbox);
  vm.runInContext(source, sandbox);
  return {
    html: () => app.innerHTML,
    el: selector => app.querySelector(selector),
    posted,
    send(message) { for (const listener of windowListeners.get('message') ?? []) { listener({ data: message }); } },
    click(target) { for (const listener of appListeners.get('click') ?? []) { listener({ target }); } },
    input(target) { for (const listener of appListeners.get('input') ?? []) { listener({ target }); } },
    change(target) { for (const listener of appListeners.get('change') ?? []) { listener({ target }); } }
  };
}

function actionTarget(dataset, disabled = false) {
  const target = {
    dataset, disabled,
    closest(selector) {
      if (selector === '[data-action]') { return Object.prototype.hasOwnProperty.call(dataset, 'action') ? target : null; }
      if (selector === '[data-repo-id]') { return Object.prototype.hasOwnProperty.call(dataset, 'repoId') ? target : null; }
      return null;
    }
  };
  return target;
}

// 模拟浏览器读取渲染后的标记属性，包括属性值中 NUL 被替换的行为。
function renderedDataset(tag) {
  const dataset = {};
  for (const match of tag.matchAll(/data-([a-z-]+)="([^"]*)"/g)) {
    const name = match[1].replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    dataset[name] = match[2]
      .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
      .replaceAll('\u0000', '\uFFFD');
  }
  return dataset;
}

function repoTarget(repoId) {
  const target = { dataset: { repoId }, closest(selector) { return selector === '[data-repo-id]' ? target : null; } };
  return target;
}

function lastMessage(page, type) {
  return page.posted.slice().reverse().find(message => message.type === type);
}

function buttonTag(html, action) {
  const match = new RegExp(`<button[^>]*data-action="${action}"[^>]*>`).exec(html);
  return match ? match[0] : '';
}

function operation(kind, extra = {}) {
  return { kind, branch: 'feature', canContinue: true, canAbort: true, canSkip: true, ...extra };
}

function summary(id, name, op, extra = {}) {
  return {
    id, name, root: id, operation: op, version: 1, pending: 0, total: 0, ready: false, canSubmit: false,
    canContinue: false, canAbort: true, files: [], staged: [], ...extra
  };
}

test('should list all conflicts per repository, mark decisions locally and submit the repository as one batch', () => {
  const page = createConflictPage();
  assert.deepEqual(page.posted.map(message => message.type), ['ready']);
  assert.ok(page.el('#repo-list').innerHTML.includes('Loading repositories'));

  const op = operation('rebase', { step: 1, total: 2, subject: 'add login' });
  const repo = summary('C:\\work\\alpha', 'alpha', op, { pending: 2, total: 2 });
  page.send({ type: 'repos', repos: [repo] });
  assert.ok(page.el('#repo-list').innerHTML.includes('alpha'));
  assert.ok(page.el('#header-context').textContent.includes('Rebase · feature · commit 1 of 2 · add login'));
  const detailRequest = lastMessage(page, 'openDetail');
  assert.ok(detailRequest);
  assert.equal(detailRequest.repoId, repo.id);
  assert.ok(page.el('#detail').innerHTML.includes('Loading conflicts'));

  const fileA = {
    path: 'src/a.ts', status: 'UU', summary: 'Both modified', mode: 'text', revision: 'revA',
    hunks: [{ index: 0, startLine: 2, endLine: 7, current: 'mainA\n', incoming: 'featureA\n', currentLabel: 'HEAD', incomingLabel: 'abc123 (feature)' }],
    canStage: false, staged: false, binary: false, currentExists: true, incomingExists: true, baseExists: true
  };
  const fileB = {
    path: 'src/b.ts', status: 'UU', summary: 'Both modified', mode: 'text', revision: 'revB',
    hunks: [{ index: 0, startLine: 1, endLine: 5, current: 'mainB\n', incoming: 'featureB\n', currentLabel: 'HEAD', incomingLabel: 'abc123 (feature)' }],
    canStage: false, staged: false, binary: false, currentExists: true, incomingExists: true, baseExists: true
  };
  const detail = {
    id: repo.id, name: 'alpha', root: repo.root, operation: op, version: 1, files: [fileA, fileB], staged: [],
    pending: 2, total: 2, resolvedFiles: 0, fileCount: 2, ready: false, canSubmit: false,
    canContinue: false, canAbort: true
  };
  page.send({ type: 'repoDetail', repoId: repo.id, detail, requestId: detailRequest.requestId });
  const initialDetail = page.el('#detail').innerHTML;
  assert.ok(initialDetail.includes('src/a.ts'));
  assert.ok(initialDetail.includes('src/b.ts'));
  assert.ok(initialDetail.includes('Lines 2–7'));
  assert.ok(initialDetail.includes('data-layout="sideBySide"') && initialDetail.includes('diff-side-by-side'));
  assert.ok(initialDetail.includes('diff-pane-current') && initialDetail.includes('diff-pane-incoming'));
  assert.ok(initialDetail.includes('Current · HEAD') && initialDetail.includes('Incoming · abc123 (feature)'));
  assert.ok(initialDetail.includes('mainA') && initialDetail.includes('featureA'), 'Pending conflict blocks render their current and incoming content inside the page.');
  assert.ok(initialDetail.includes('diff-word-removed') && initialDetail.includes('diff-word-added'));
  assert.ok(!initialDetail.includes('data-action="compare-file"') && !initialDetail.includes('Compare in VS Code'));
  assert.match(initialDetail, /<option value="sideBySide" selected>Side by side<\/option>/, 'The embedded comparison defaults to side by side.');
  assert.ok(page.el('#summary').textContent.includes('0/2 conflicts'));
  const footer = page.el('#footer-actions').innerHTML;
  assert.ok(!footer.includes('Submit all'), 'Submit all must be merged into Continue.');
  assert.ok(footer.includes('>Abort</button>'));
  assert.ok(footer.includes('>Continue</button>'));
  assert.ok(/class="abort-button"/.test(footer));
  assert.ok(buttonTag(footer, 'continue').includes('disabled'));

  const openDetailsBefore = page.posted.filter(message => message.type === 'openDetail').length;
  page.click(actionTarget({ action: 'choose-hunk', choice: 'current', path: 'src/a.ts', hunkIndex: '0', revision: 'revA' }));
  const firstDecision = lastMessage(page, 'chooseHunk');
  assert.ok(firstDecision);
  assert.equal(firstDecision.path, 'src/a.ts');
  assert.equal(firstDecision.choice, 'current');
  assert.equal(firstDecision.revision, 'revA');
  assert.equal(page.posted.filter(message => message.type === 'openDetail').length, openDetailsBefore, 'Marking a conflict must not reload repository details.');
  const afterFirstChoice = page.el('#detail').innerHTML;
  assert.ok(afterFirstChoice.includes('✓ Current'));
  assert.ok(page.el('#summary').textContent.includes('1/2 conflicts'));
  assert.ok(afterFirstChoice.includes('src/b.ts'));
  assert.ok(buttonTag(page.el('#footer-actions').innerHTML, 'continue').includes('disabled'));
  const markedHunk = /<article[^>]*data-path="src\/a\.ts"[^>]*>[\s\S]*?<\/article>/.exec(afterFirstChoice)[0];
  assert.ok(markedHunk.includes('class="hunk-compact"'), 'A marked conflict collapses into one compact row.');
  assert.ok(markedHunk.includes('data-action="discard-hunk"'));
  assert.ok(markedHunk.includes('class="danger-button"'));
  assert.ok(!markedHunk.includes('conflict-diff') && !markedHunk.includes('Compare in VS Code'), 'A marked conflict hides comparison and decision controls.');
  assert.ok(!markedHunk.includes('mainA') && !markedHunk.includes('featureA'), 'A marked conflict no longer repeats the original side contents.');
  assert.ok(!markedHunk.includes('choose-hunk'), 'A marked conflict must hide its four choice buttons.');
  assert.ok(!markedHunk.includes('edit-hunk'));
  const pendingHunk = /<article[^>]*data-path="src\/b\.ts"[^>]*>[\s\S]*?<\/article>/.exec(afterFirstChoice)[0];
  assert.ok(pendingHunk.includes('Keep current') && pendingHunk.includes('data-action="choose-hunk"'), 'Unmarked conflicts keep their decision actions.');
  assert.ok(pendingHunk.includes('conflict-diff') && pendingHunk.includes('diff-side-by-side') && pendingHunk.includes('mainB') && pendingHunk.includes('featureB'), 'Unmarked conflicts keep their embedded comparison.');
  assert.ok(!pendingHunk.includes('data-action="compare-file"') && !pendingHunk.includes('Compare in VS Code'));
  assert.equal((afterFirstChoice.match(/data-action="choose-hunk"/g) || []).length, 3, 'Only the remaining unmarked conflict keeps its choice buttons.');
  assert.equal((afterFirstChoice.match(/data-action="discard-hunk"/g) || []).length, 1);

  page.click(actionTarget({ action: 'choose-hunk', choice: 'both', path: 'src/b.ts', hunkIndex: '0', revision: 'revB' }));
  assert.equal(lastMessage(page, 'chooseHunk').choice, 'both');
  assert.ok(page.el('#summary').textContent.includes('2/2 conflicts'));
  assert.ok(!buttonTag(page.el('#footer-actions').innerHTML, 'continue').includes('disabled'), 'Continue becomes available once all conflicts are marked.');
  assert.equal(lastMessage(page, 'continue'), undefined);
  const allMarked = page.el('#detail').innerHTML;
  assert.equal((allMarked.match(/data-action="choose-hunk"/g) || []).length, 0);
  assert.equal((allMarked.match(/data-action="discard-hunk"/g) || []).length, 2);
  assert.equal((allMarked.match(/class="hunk-compact"/g) || []).length, 2, 'Every marked conflict uses the compact row.');
  assert.ok(!allMarked.includes('conflict-diff') && !allMarked.includes('Compare in VS Code'), 'No resolved conflict keeps comparison controls.');

  page.click(actionTarget({ action: 'discard-hunk', path: 'src/a.ts', hunkIndex: '0', revision: 'revA' }));
  const discarded = lastMessage(page, 'discardHunk');
  assert.ok(discarded);
  assert.equal(discarded.repoId, repo.id);
  assert.equal(discarded.path, 'src/a.ts');
  assert.equal(discarded.revision, 'revA');
  assert.equal(discarded.index, 0);
  assert.ok(page.el('#summary').textContent.includes('1/2 conflicts'));
  assert.ok(buttonTag(page.el('#footer-actions').innerHTML, 'continue').includes('disabled'), 'Discarding a decision withdraws its readiness to continue.');
  const afterDiscard = page.el('#detail').innerHTML;
  assert.equal((afterDiscard.match(/data-action="choose-hunk"/g) || []).length, 3);
  assert.equal((afterDiscard.match(/data-action="discard-hunk"/g) || []).length, 1);
  const reopenedHunk = /<article[^>]*data-path="src\/a\.ts"[^>]*>[\s\S]*?<\/article>/.exec(afterDiscard)[0];
  assert.ok(reopenedHunk.includes('choose-hunk'));
  assert.ok(reopenedHunk.includes('conflict-diff') && reopenedHunk.includes('mainA') && reopenedHunk.includes('featureA'), 'Discard restores the embedded comparison as well as the decision actions.');
  assert.ok(!reopenedHunk.includes('data-action="compare-file"') && !reopenedHunk.includes('Compare in VS Code'));
  assert.ok(!reopenedHunk.includes('hunk-compact'));
  assert.ok(!reopenedHunk.includes('discard-hunk'));
  assert.ok(!/choice-button[^"]*selected/.test(reopenedHunk), 'No choice button is marked selected after discarding.');

  page.click(actionTarget({ action: 'choose-hunk', choice: 'current', path: 'src/a.ts', hunkIndex: '0', revision: 'revA' }));
  assert.ok(!buttonTag(page.el('#footer-actions').innerHTML, 'continue').includes('disabled'));

  // 点击唯一的 Continue 按钮：宿主会先统一写回并暂存，再执行 --continue。
  page.click(actionTarget({ action: 'continue' }));
  const continueMessage = lastMessage(page, 'continue');
  assert.ok(continueMessage);
  assert.equal(continueMessage.repoId, repo.id);
  assert.equal(lastMessage(page, 'submitRepo'), undefined);
  assert.ok(page.el('#footer-actions').innerHTML.includes('Working…'));

  // 继续过程中停在下一个冲突：宿主推送新版本，页面清空本轮本地标记并重新读取详情。
  page.send({ type: 'continueFinished', repoId: repo.id, ok: true, completed: false, kind: 'rebase', message: 'Continue stopped; the operation is still in progress.' });
  page.send({ type: 'repoUpsert', repo: summary(repo.id, 'alpha', op, { version: 3, pending: 1, total: 1 }) });
  assert.ok(page.el('#banner-host').innerHTML.includes('Continue stopped'));
  const reopened = lastMessage(page, 'openDetail');
  assert.ok(reopened);
  assert.equal(reopened.repoId, repo.id);
  const nextRound = {
    ...detail, version: 3, files: [{ ...fileA, revision: 'revA2', hunks: [{ ...fileA.hunks[0], current: 'mainA2\n', incoming: 'featureA2\n' }] }],
    pending: 1, total: 1, resolvedFiles: 0, fileCount: 1
  };
  page.send({ type: 'repoDetail', repoId: repo.id, detail: nextRound, requestId: reopened.requestId });
  const nextRoundHtml = page.el('#detail').innerHTML;
  assert.ok(nextRoundHtml.includes('conflict-diff') && nextRoundHtml.includes('mainA2') && nextRoundHtml.includes('featureA2'));
  assert.ok(!nextRoundHtml.includes('data-action="compare-file"') && !nextRoundHtml.includes('Compare in VS Code'));
  assert.ok(!nextRoundHtml.includes('✓ Current'), 'Local marks reset for the new conflict round.');
  assert.ok(buttonTag(page.el('#footer-actions').innerHTML, 'continue').includes('disabled'));

  // 已全部暂存的仓库仍可直接 Continue。
  page.click(actionTarget({ action: 'choose-hunk', choice: 'current', path: 'src/a.ts', hunkIndex: '0', revision: 'revA2' }));
  page.click(actionTarget({ action: 'continue' }));
  page.send({ type: 'continueFinished', repoId: repo.id, ok: true, completed: true, kind: 'rebase', message: 'Rebase completed.' });
  page.send({ type: 'repoRemoved', repoId: repo.id });
  assert.ok(page.el('#banner-host').innerHTML.includes('Rebase completed.'));
  assert.ok(page.el('#repo-list').innerHTML.includes('No conflict operation is in progress'));
});

test('should keep Continue available for a repository whose files are already staged', () => {
  const page = createConflictPage();
  const op = operation('merge');
  const repo = summary('C:\\work\\alpha', 'alpha', op, { version: 2, canContinue: true, staged: [{ path: 'a.txt', status: 'staged', summary: 'Staged', unresolved: 0, staged: true, mode: 'staged' }] });
  page.send({ type: 'repos', repos: [repo] });
  const open = lastMessage(page, 'openDetail');
  page.send({ type: 'repoDetail', repoId: repo.id, requestId: open.requestId, detail: { id: repo.id, name: 'alpha', root: repo.root, operation: op, version: 2, files: [], staged: repo.staged, pending: 0, total: 0, resolvedFiles: 1, fileCount: 1, ready: false, canSubmit: false, canContinue: true, canAbort: true } });
  assert.ok(page.el('#detail').innerHTML.includes('All conflicted files are staged'));
  assert.ok(!buttonTag(page.el('#footer-actions').innerHTML, 'continue').includes('disabled'));
  assert.ok(page.el('#footer-actions').innerHTML.includes('>Continue</button>'));
  page.click(actionTarget({ action: 'continue' }));
  assert.equal(lastMessage(page, 'continue').repoId, repo.id);
});

test('should add a newly conflicted repository incrementally without reloading the active repository detail', () => {
  const page = createConflictPage();
  const alphaOp = operation('merge');
  const alpha = summary('C:\\work\\alpha', 'alpha', alphaOp, { pending: 1, total: 1 });
  page.send({ type: 'repos', repos: [alpha] });
  const openAlpha = lastMessage(page, 'openDetail');
  const alphaDetail = {
    id: alpha.id, name: 'alpha', root: alpha.root, operation: alphaOp, version: 1,
    files: [{
      path: 'alpha.txt', status: 'UU', summary: 'Both modified', mode: 'text', revision: 'a1',
      hunks: [{ index: 0, startLine: 1, endLine: 5, current: 'alpha current\n', incoming: 'alpha incoming\n', currentLabel: 'HEAD', incomingLabel: 'main' }],
      canStage: false, staged: false, binary: false, currentExists: true, incomingExists: true, baseExists: true
    }],
    staged: [], pending: 1, total: 1, resolvedFiles: 0, fileCount: 1, ready: false, canSubmit: false,
    canContinue: false, canAbort: true
  };
  page.send({ type: 'repoDetail', repoId: alpha.id, detail: alphaDetail, requestId: openAlpha.requestId });
  const beforeHtml = page.el('#detail').innerHTML;
  const openBefore = page.posted.filter(message => message.type === 'openDetail').length;

  const betaOp = operation('cherry-pick');
  const beta = summary('C:\\work\\beta', 'beta', betaOp, { pending: 1, total: 1, canAbort: true });
  page.send({ type: 'repoUpsert', repo: beta });
  assert.ok(page.el('#repo-list').innerHTML.includes('beta'));
  assert.ok(page.el('#repo-list').innerHTML.includes('alpha'));
  assert.equal(page.el('#detail').innerHTML, beforeHtml, 'Active repository DOM must stay untouched when another repository gains a conflict.');
  assert.equal(page.el('#header-context').textContent.includes('Merge · feature'), true);
  assert.equal(page.posted.filter(message => message.type === 'openDetail').length, openBefore, 'No detail reload should be requested for a new repository.');

  page.click(repoTarget(beta.id));
  const openBeta = lastMessage(page, 'openDetail');
  assert.ok(openBeta);
  assert.equal(openBeta.repoId, beta.id);
  assert.ok(page.el('#detail').innerHTML.includes('Loading conflicts'));
});

test('should keep pending edits in place across repositories and support abort, whole-file and manual choices', () => {
  const page = createConflictPage();
  const alphaOp = operation('merge');
  const betaOp = operation('revert');
  const alpha = summary('C:\\work\\alpha', 'alpha', alphaOp, { pending: 1, total: 1, staged: [] });
  const beta = summary('C:\\work\\beta', 'beta', betaOp, { pending: 2, total: 2 });
  page.send({ type: 'repos', repos: [alpha, beta] });
  const openAlpha = lastMessage(page, 'openDetail');
  const alphaDetail = {
    id: alpha.id, name: 'alpha', root: alpha.root, operation: alphaOp, version: 1,
    files: [{ path: 'alpha.txt', status: 'UU', summary: 'Both modified', mode: 'text', revision: 'a1', hunks: [{ index: 0, startLine: 1, endLine: 3, current: 'a\n', incoming: 'b\n', currentLabel: 'HEAD', incomingLabel: 'side' }], canStage: false, staged: false, binary: false, currentExists: true, incomingExists: true, baseExists: true }],
    staged: [], pending: 1, total: 1, resolvedFiles: 0, fileCount: 1, ready: false, canSubmit: false, canContinue: false, canAbort: true
  };
  page.send({ type: 'repoDetail', repoId: alpha.id, detail: alphaDetail, requestId: openAlpha.requestId });
  page.click(actionTarget({ action: 'choose-hunk', choice: 'both', path: 'alpha.txt', hunkIndex: '0', revision: 'a1' }));

  // 切到另一个仓库再切回，本地尚未提交的决定仍保留。
  page.click(repoTarget(beta.id));
  const openBeta = lastMessage(page, 'openDetail');
  assert.equal(openBeta.repoId, beta.id);
  const betaDetail = {
    id: beta.id, name: 'beta', root: beta.root, operation: betaOp, version: 1,
    files: [
      { path: 'logo.png', status: 'UU', summary: 'Both modified', mode: 'whole-file', revision: 'bin1', hunks: [], canStage: false, staged: false, binary: true, currentExists: true, incomingExists: true, baseExists: true },
      { path: 'notes.txt', status: 'UU', summary: 'Both modified', mode: 'text', revision: 'txt1', hunks: [{ index: 0, startLine: 1, endLine: 5, current: 'ours\n', incoming: 'theirs\n', currentLabel: 'HEAD', incomingLabel: 'parent' }], canStage: false, staged: false, binary: false, currentExists: true, incomingExists: true, baseExists: true }
    ],
    staged: [], pending: 2, total: 2, resolvedFiles: 0, fileCount: 2, ready: false, canSubmit: false, canContinue: false, canAbort: true
  };
  page.send({ type: 'repoDetail', repoId: beta.id, detail: betaDetail, requestId: openBeta.requestId });
  assert.ok(page.el('#detail').innerHTML.includes('Binary conflict. Choose which version to keep.'));
  page.click(actionTarget({ action: 'choose-whole', choice: 'incoming', path: 'logo.png', revision: 'bin1' }));
  const wholeMessage = lastMessage(page, 'chooseWholeFile');
  assert.ok(wholeMessage);
  assert.equal(wholeMessage.choice, 'incoming');
  assert.ok(page.el('#summary').textContent.includes('1/2 conflicts'));

  const beforeEdit = page.el('#detail').innerHTML;
  assert.ok(!beforeEdit.includes('\u0000'), 'Composite hunk keys must never be serialized into HTML attributes.');
  assert.ok(!beforeEdit.includes('data-key=') && !beforeEdit.includes('data-draft-key='), 'Manual edit controls carry plain repository, path and index fields.');
  page.click(actionTarget({ action: 'edit-hunk', hunkRepoId: beta.id, path: 'notes.txt', hunkIndex: '0' }));
  const editingHtml = page.el('#detail').innerHTML;
  assert.ok(editingHtml.includes('<textarea class="manual-input"'), 'Clicking Edit manually opens the editor for the active conflict.');
  assert.ok(editingHtml.includes(`data-hunk-repo-id="${beta.id}"`) && editingHtml.includes('data-path="notes.txt"') && editingHtml.includes('data-hunk-index="0"'));
  assert.ok(!editingHtml.includes('\u0000'));
  page.input({ classList: { contains: name => name === 'manual-input' }, dataset: { hunkRepoId: beta.id, path: 'notes.txt', hunkIndex: '0' }, value: 'custom resolution\n' });
  page.click(actionTarget({ action: 'save-manual', hunkRepoId: beta.id, path: 'notes.txt', hunkIndex: '0', revision: 'txt1' }));
  const manualMessage = lastMessage(page, 'chooseHunk');
  assert.ok(manualMessage);
  assert.equal(manualMessage.choice, 'manual');
  assert.equal(manualMessage.text, 'custom resolution\n');
  const manualDetail = page.el('#detail').innerHTML;
  assert.ok(manualDetail.includes('✓ Manual edit'));
  assert.ok(manualDetail.includes('class="hunk-compact"'));
  assert.ok(!manualDetail.includes('conflict-diff') && !manualDetail.includes('class="manual-input"'), 'A manually resolved conflict collapses and keeps only Discard.');
  assert.ok(manualDetail.includes('data-action="discard-hunk"'));
  assert.ok(page.el('#summary').textContent.includes('2/2 conflicts'));

  page.click(repoTarget(alpha.id));
  assert.ok(page.el('#detail').innerHTML.includes('✓ Both'), 'Pending decision survives switching repositories.');
  assert.ok(!page.el('#detail').innerHTML.includes('Loading conflicts'));

  page.click(actionTarget({ action: 'abort' }));
  const abort = lastMessage(page, 'abort');
  assert.ok(abort);
  assert.equal(abort.repoId, alpha.id);
  page.send({ type: 'abortFinished', repoId: alpha.id, ok: true, aborted: true, kind: 'merge', message: 'Merge aborted.' });
  page.send({ type: 'repoRemoved', repoId: alpha.id });
  assert.ok(page.el('#banner-host').innerHTML.includes('Merge aborted.'));
  assert.ok(page.el('#repo-list').innerHTML.includes('beta'));
  const nextOpen = lastMessage(page, 'openDetail');
  assert.equal(nextOpen.repoId, beta.id);
});

test('should open and cancel manual conflict editing using only fields that survive HTML attribute parsing', () => {
  const page = createConflictPage();
  const op = operation('merge');
  const repo = summary('C:\\work\\alpha', 'alpha', op, { pending: 1, total: 1 });
  page.send({ type: 'repos', repos: [repo] });
  const open = lastMessage(page, 'openDetail');
  const detail = {
    id: repo.id, name: 'alpha', root: repo.root, operation: op, version: 1,
    files: [{
      path: 'notes.txt', status: 'UU', summary: 'Both modified', mode: 'text', revision: 'txt1',
      hunks: [{ index: 0, startLine: 1, endLine: 5, current: 'ours\n', incoming: 'theirs\n', currentLabel: 'HEAD', incomingLabel: 'parent' }],
      canStage: false, staged: false, binary: false, currentExists: true, incomingExists: true, baseExists: true
    }],
    staged: [], pending: 1, total: 1, resolvedFiles: 0, fileCount: 1, ready: false, canSubmit: false, canContinue: false, canAbort: true
  };
  page.send({ type: 'repoDetail', repoId: repo.id, detail, requestId: open.requestId });

  const rendered = page.el('#detail').innerHTML;
  assert.ok(!rendered.includes('\u0000'), 'Rendered markup must not contain NUL characters from internal state keys.');
  const editTag = /<button[^>]*data-action="edit-hunk"[^>]*>/.exec(rendered);
  assert.ok(editTag, 'Edit manually button is rendered.');
  page.click(actionTarget(renderedDataset(editTag[0])));
  const editing = page.el('#detail').innerHTML;
  assert.ok(editing.includes('<textarea class="manual-input"'), 'Browser-parsed attributes still open the manual editor.');
  assert.ok(!editing.includes('\u0000'), 'Manual editor markup must not contain NUL characters.');

  const inputTag = /<textarea[^>]*>/.exec(editing);
  assert.ok(inputTag, 'Manual editor textarea is rendered.');
  page.input({ classList: { contains: name => name === 'manual-input' }, dataset: renderedDataset(inputTag[0]), value: 'cancelled draft\n' });
  const cancelTag = /<button[^>]*data-action="cancel-manual"[^>]*>/.exec(editing);
  assert.ok(cancelTag, 'Cancel button is rendered.');
  page.click(actionTarget(renderedDataset(cancelTag[0])));
  assert.ok(!page.el('#detail').innerHTML.includes('<textarea class="manual-input"'), 'Cancel closes the manual editor.');
  assert.ok(!page.posted.some(message => message.type === 'chooseHunk'), 'Cancelling never records a conflict decision.');
  assert.ok(page.el('#summary').textContent.includes('0/1 conflicts'), `Cancelling must not mark the conflict: ${page.el('#summary').textContent}`);

  const reopenedTag = /<button[^>]*data-action="edit-hunk"[^>]*>/.exec(page.el('#detail').innerHTML);
  assert.ok(reopenedTag);
  page.click(actionTarget(renderedDataset(reopenedTag[0])));
  const reopened = page.el('#detail').innerHTML;
  assert.ok(reopened.includes('ours\ntheirs\n'), 'Reopening the editor restores the original combined draft.');
  assert.ok(!reopened.includes('cancelled draft'), 'A cancelled draft is discarded.');
});

test('should keep the page on the next repository when one of several repositories finishes', () => {
  const page = createConflictPage();
  const alphaOp = operation('merge');
  const betaOp = operation('rebase', { step: 1, total: 2 });
  const alpha = summary('C:\\work\\alpha', 'alpha', alphaOp, { canContinue: true, staged: [{ path: 'alpha.txt', status: 'staged', summary: 'Staged', unresolved: 0, staged: true, mode: 'staged' }] });
  const beta = summary('C:\\work\\beta', 'beta', betaOp, { pending: 1, total: 1 });
  page.send({ type: 'repos', repos: [alpha, beta] });
  const openAlpha = lastMessage(page, 'openDetail');
  page.send({ type: 'repoDetail', repoId: alpha.id, requestId: openAlpha.requestId, detail: { id: alpha.id, name: 'alpha', root: alpha.root, operation: alphaOp, version: 1, files: [], staged: alpha.staged, pending: 0, total: 0, resolvedFiles: 1, fileCount: 1, ready: false, canSubmit: false, canContinue: true, canAbort: true } });
  assert.ok(!buttonTag(page.el('#footer-actions').innerHTML, 'continue').includes('disabled'));
  page.click(actionTarget({ action: 'continue' }));
  assert.equal(lastMessage(page, 'continue').repoId, alpha.id);
  page.send({ type: 'continueFinished', repoId: alpha.id, ok: true, completed: true, kind: 'merge', message: 'Merge completed.' });
  page.send({ type: 'repoRemoved', repoId: alpha.id });
  const openBeta = lastMessage(page, 'openDetail');
  assert.ok(openBeta);
  assert.equal(openBeta.repoId, beta.id);
  assert.ok(page.el('#header-context').textContent.includes('Rebase · feature · commit 1 of 2'));
  assert.ok(page.el('#banner-host').innerHTML.includes('Merge completed.'));
});

test('should reload repositories through the header Reload button and restore it after errors', () => {
  const page = createConflictPage();
  const op = operation('merge');
  const repo = summary('C:\\work\\alpha', 'alpha', op, { pending: 1, total: 1 });
  page.send({ type: 'repos', repos: [repo] });
  const open = lastMessage(page, 'openDetail');
  assert.ok(open);
  assert.equal(page.el('#refresh-button').textContent, 'Reload');
  assert.equal(page.el('#refresh-button').disabled, false);

  page.click(actionTarget({ action: 'refresh' }));
  assert.equal(lastMessage(page, 'reloadRepos').type, 'reloadRepos');
  assert.equal(page.el('#refresh-button').disabled, true);
  assert.equal(page.el('#refresh-button').textContent, 'Reloading…');

  page.send({ type: 'reposError', error: 'scan failed' });
  assert.equal(page.el('#refresh-button').disabled, false, 'A failed reload must re-enable Reload.');
  assert.equal(page.el('#refresh-button').textContent, 'Reload');
  assert.ok(page.el('#repo-error').innerHTML.includes('scan failed'));

  page.click(actionTarget({ action: 'refresh' }));
  assert.equal(page.posted.filter(message => message.type === 'reloadRepos').length, 2);
  page.send({ type: 'repos', repos: [{ ...repo, version: 2 }], refreshed: true });
  assert.equal(page.el('#refresh-button').disabled, false);
  assert.equal(page.el('#refresh-button').textContent, 'Reload');
  const reopened = lastMessage(page, 'openDetail');
  assert.ok(reopened);
  assert.equal(reopened.repoId, repo.id);
  assert.equal(page.posted.filter(message => message.type === 'openDetail').length, 2, 'A completed reload requests fresh conflict details.');
});

test('should show conflicts resolved in the editor and request restoring the file from discard', () => {
  const page = createConflictPage();
  const op = operation('merge');
  const repo = summary('C:\\work\\alpha', 'alpha', op, { pending: 0, total: 1, ready: true });
  page.send({ type: 'repos', repos: [repo] });
  const open = lastMessage(page, 'openDetail');
  const file = {
    path: 'src/a.ts', status: 'UU', summary: 'Both modified', mode: 'text', revision: 'revManual', hunks: [],
    manualResolved: [{ index: 0, currentLabel: 'HEAD', incomingLabel: 'abc123 (feature)' }],
    canStage: true, staged: false, binary: false, currentExists: true, incomingExists: true, baseExists: true,
    modifiedOnDisk: true, resolvedOnDisk: true
  };
  page.send({
    type: 'repoDetail', repoId: repo.id, requestId: open.requestId,
    detail: {
      id: repo.id, name: 'alpha', root: repo.root, operation: op, version: 1, files: [file], staged: [],
      pending: 0, total: 1, resolvedFiles: 1, fileCount: 1, ready: true, canSubmit: true, canContinue: false, canAbort: true
    }
  });
  const detail = page.el('#detail').innerHTML;
  assert.match(detail, /class="hunk resolved manual-resolved"/);
  assert.ok(detail.includes('Resolved in editor'));
  assert.ok(detail.includes('Both modified · edited'), 'Files edited in the editor are marked as modified on disk.');
  assert.ok(detail.includes('Resolved in the editor. Continue to stage.'));
  const discardTag = /<button[^>]*data-action="discard-manual"[^>]*>/.exec(detail);
  assert.ok(discardTag, 'A manually resolved conflict keeps a Discard button.');
  assert.equal((detail.match(/data-action="discard-manual"/g) || []).length, 1);
  assert.ok(page.el('#summary').textContent.includes('1/1 conflicts'));
  assert.ok(!buttonTag(page.el('#footer-actions').innerHTML, 'continue').includes('disabled'));
  page.click(actionTarget(renderedDataset(discardTag[0])));
  const discard = lastMessage(page, 'discardFile');
  assert.ok(discard);
  assert.equal(discard.repoId, repo.id);
  assert.equal(discard.path, 'src/a.ts');
});

test('should stage unmerged-index resolutions through the apply action', () => {
  const page = createConflictPage();
  const op = { kind: 'unmerged', branch: 'main', canContinue: false, canAbort: false, canSkip: false };
  const repo = summary('C:\\work\\unmerged', 'unmerged', op, { pending: 1, total: 1, canContinue: false, canAbort: false });
  page.send({ type: 'repos', repos: [repo] });
  const open = lastMessage(page, 'openDetail');
  const file = {
    path: 'src/a.ts', status: 'UU', summary: 'Both modified', mode: 'text', revision: 'revA',
    hunks: [{ index: 0, startLine: 1, endLine: 5, current: 'main\n', incoming: 'topic\n', currentLabel: 'HEAD', incomingLabel: 'topic' }],
    canStage: false, staged: false, binary: false, currentExists: true, incomingExists: true, baseExists: true
  };
  page.send({
    type: 'repoDetail', repoId: repo.id, requestId: open.requestId,
    detail: {
      id: repo.id, name: 'unmerged', root: repo.root, operation: op, version: 1, files: [file], staged: [],
      pending: 1, total: 1, resolvedFiles: 0, fileCount: 1, ready: false, canSubmit: false, canContinue: false, canAbort: false
    }
  });
  let footer = page.el('#footer-actions').innerHTML;
  assert.ok(!footer.includes('data-action="continue"'));
  assert.ok(!footer.includes('data-action="abort"'));
  assert.ok(buttonTag(footer, 'apply').includes('disabled'));
  page.click(actionTarget({ action: 'choose-hunk', choice: 'current', path: 'src/a.ts', hunkIndex: '0', revision: 'revA' }));
  footer = page.el('#footer-actions').innerHTML;
  assert.ok(footer.includes('data-action="apply"'));
  assert.ok(!buttonTag(footer, 'apply').includes('disabled'));
  page.click(actionTarget({ action: 'apply' }));
  const apply = lastMessage(page, 'apply');
  assert.ok(apply);
  assert.equal(apply.repoId, repo.id);
  assert.equal(page.el('#refresh-button').disabled, true);
  page.send({ type: 'applyFinished', repoId: repo.id, ok: true, message: 'Resolved 1 file and staged the result.' });
  assert.ok(page.el('#banner-host').innerHTML.includes('Resolved 1 file and staged the result.'));
  assert.equal(page.el('#refresh-button').disabled, false);
});

test('should update only the changed conflict file while preserving local edits in other files', () => {
  const page = createConflictPage();
  const op = operation('merge');
  const repo = summary('C:\\work\\alpha', 'alpha', op, { version: 1, pending: 3, total: 3 });
  page.send({ type: 'repos', repos: [repo] });
  const open = lastMessage(page, 'openDetail');
  const fileA = {
    path: 'src/a.ts', status: 'UU', summary: 'Both modified', mode: 'text', revision: 'revA',
    hunks: [
      { index: 0, startLine: 1, endLine: 5, current: 'mainA1\n', incoming: 'featureA1\n', currentLabel: 'HEAD', incomingLabel: 'feature' },
      { index: 1, startLine: 8, endLine: 12, current: 'mainA2\n', incoming: 'featureA2\n', currentLabel: 'HEAD', incomingLabel: 'feature' }
    ],
    canStage: false, staged: false, binary: false, currentExists: true, incomingExists: true, baseExists: true
  };
  const fileB = {
    path: 'src/b.ts', status: 'UU', summary: 'Both modified', mode: 'text', revision: 'revB',
    hunks: [{ index: 0, startLine: 1, endLine: 4, current: 'mainB\n', incoming: 'featureB\n', currentLabel: 'HEAD', incomingLabel: 'feature' }],
    canStage: false, staged: false, binary: false, currentExists: true, incomingExists: true, baseExists: true
  };
  const detail = {
    id: repo.id, name: 'alpha', root: repo.root, operation: op, version: 1, files: [fileA, fileB], staged: [],
    pending: 3, total: 3, resolvedFiles: 0, fileCount: 2, ready: false, canSubmit: false, canContinue: false, canAbort: true
  };
  page.send({ type: 'repoDetail', repoId: repo.id, detail, requestId: open.requestId });
  const openBefore = page.posted.filter(message => message.type === 'openDetail').length;

  // 用户在第二个文件里做了尚未提交的本地选择；随后另一个文件在编辑器中被部分手动解决。
  page.click(actionTarget({ action: 'choose-hunk', choice: 'current', path: 'src/b.ts', hunkIndex: '0', revision: 'revB' }));
  const updatedFileA = {
    ...fileA, revision: 'revA-manual', modifiedOnDisk: true,
    manualResolved: [{ index: 0, currentLabel: 'HEAD', incomingLabel: 'feature' }],
    hunks: [{ ...fileA.hunks[1], index: 0, displayIndex: 1, pending: { choice: 'incoming' } }]
  };
  page.send({ type: 'repoFileUpdated', repoId: repo.id, path: 'src/a.ts', file: updatedFileA, version: 4 });

  assert.equal(page.posted.filter(message => message.type === 'openDetail').length, openBefore, 'A targeted file update must not reload the repository detail.');
  const updated = page.el('#detail').innerHTML;
  assert.ok(updated.includes('src/a.ts') && updated.includes('src/b.ts'));
  assert.ok(updated.includes('Resolved in editor'), 'The manually resolved block remains visible in the updated file.');
  assert.ok(updated.includes('Conflict 1') && updated.includes('Conflict 2'), 'The surviving conflict keeps its original conflict number.');
  assert.ok(updated.includes('✓ Incoming'), 'Pending decisions returned for the target file are restored from the host snapshot.');
  assert.ok(updated.includes('✓ Current'), 'Local decisions in another file survive a targeted update.');
  assert.ok(page.el('#summary').textContent.includes('3/3 conflicts · 2/2 files resolved'), `Footer aggregates must be recalculated: ${page.el('#summary').textContent}`);
  assert.ok(page.el('#repo-list').innerHTML.includes('ready'), 'Repository summary badge is refreshed from the updated file state.');
  assert.ok(!buttonTag(page.el('#footer-actions').innerHTML, 'continue').includes('disabled'));

  // 已同步版本的仓库摘要推送只更新仓库行，不应让当前文件详情失效或覆盖本地状态。
  page.send({ type: 'repoUpsert', repo: summary(repo.id, 'alpha', op, { version: 4, pending: 0, total: 3, ready: true }) });
  assert.equal(page.posted.filter(message => message.type === 'openDetail').length, openBefore);
  assert.ok(page.el('#detail').innerHTML.includes('Resolved in editor'));
  assert.ok(page.el('#detail').innerHTML.includes('✓ Current'));

  // 目标文件被暂存后只移除对应文件卡片，其他文件及其本地选择保持不变。
  page.send({ type: 'repoFileUpdated', repoId: repo.id, path: 'src/a.ts', removed: true, version: 5 });
  assert.equal(page.posted.filter(message => message.type === 'openDetail').length, openBefore);
  const afterRemoval = page.el('#detail').innerHTML;
  assert.ok(!afterRemoval.includes('src/a.ts'));
  assert.ok(afterRemoval.includes('src/b.ts') && afterRemoval.includes('✓ Current'));
  assert.ok(page.el('#summary').textContent.includes('1/1 conflicts'));
});

test('should render an embedded native-style conflict diff per pending hunk and switch layouts without leaving the page', () => {
  const page = createConflictPage();
  const op = operation('rebase');
  const repo = summary('C:\\work\\alpha', 'alpha', op, { pending: 2, total: 2 });
  page.send({ type: 'repos', repos: [repo] });
  const detailRequest = lastMessage(page, 'openDetail');
  const file = {
    path: 'src/a.ts', status: 'UU', summary: 'Both modified', mode: 'text', revision: 'revA',
    hunks: [
      {
        index: 0, startLine: 2, endLine: 12,
        current: 'same line\nold value\nunsafe <tag>\nextra current\n',
        incoming: 'same line\nnew value\n',
        currentLabel: 'HEAD', incomingLabel: 'feature'
      },
      { index: 1, startLine: 20, endLine: 24, current: 'only current\n', incoming: 'only incoming\n', currentLabel: 'HEAD', incomingLabel: 'feature' }
    ],
    canStage: false, staged: false, binary: false, currentExists: true, incomingExists: true, baseExists: true
  };
  page.send({ type: 'repoDetail', repoId: repo.id, requestId: detailRequest.requestId, detail: {
    id: repo.id, name: 'alpha', root: repo.root, operation: op, version: 1, files: [file], staged: [],
    pending: 2, total: 2, resolvedFiles: 0, fileCount: 1, ready: false, canSubmit: false, canContinue: false, canAbort: true
  } });
  let html = page.el('#detail').innerHTML;
  assert.ok(!html.includes('data-action="compare-file"') && !html.includes('Compare in VS Code'), 'Conflict comparison lives inside the page and has no external compare buttons.');
  assert.ok(html.includes('conflict-diff') && html.includes('diff-side-by-side') && html.includes('data-layout="sideBySide"'));
  assert.ok(html.includes('diff-pane-current') && html.includes('diff-pane-incoming'));
  assert.ok(html.includes('Current · HEAD') && html.includes('Incoming · feature'));
  assert.ok(html.includes('same line') && html.includes('extra current'));
  assert.ok(html.includes('<span class="diff-word-removed">old</span> value'));
  assert.ok(html.includes('<span class="diff-word-added">new</span> value'));
  assert.ok(html.includes('unsafe &lt;tag&gt;') && !html.includes('<tag>'), 'Conflict text is escaped before rendering.');
  assert.ok(html.includes('diff-line diff-removed') && html.includes('diff-line diff-added') && html.includes('diff-line diff-filler'), 'Side-by-side rows align removed lines, added lines and empty fillers.');
  assert.ok(html.includes('diff-word-removed') && html.includes('diff-word-added'), 'Paired changed lines highlight the differing tokens.');
  assert.match(html, /<option value="sideBySide" selected>Side by side<\/option>/, 'Pending hunks expose the side-by-side/inline selector directly.');
  assert.equal((html.match(/<select class="compare-layout"/g) || []).length, 2, 'Each pending conflict owns its layout selector.');

  page.click(actionTarget({ action: 'choose-hunk', choice: 'incoming', path: 'src/a.ts', hunkIndex: '1', revision: 'revA' }));
  assert.ok(page.el('#detail').innerHTML.includes('✓ Incoming'));

  const select = { value: 'inline', closest(selector) { return selector === 'select.compare-layout' ? select : null; } };
  page.change(select);
  html = page.el('#detail').innerHTML;
  assert.ok(html.includes('data-layout="inline"') && html.includes('diff-inline') && !html.includes('diff-side-by-side'));
  assert.ok(html.includes('diff-line diff-removed') && html.includes('diff-line diff-added'));
  assert.ok(html.includes('diff-word-removed') && html.includes('diff-word-added'));
  assert.ok(html.includes('<span class="diff-word-removed">old</span> value'));
  assert.ok(html.includes('<span class="diff-word-added">new</span> value'));
  assert.ok(html.includes('extra current'));
  assert.match(html, /<option value="inline" selected>Inline<\/option>/);
  assert.equal((html.match(/<select class="compare-layout"/g) || []).length, 1, 'Resolved conflicts stay compact after switching layout.');
  assert.ok(html.includes('✓ Incoming'), 'Switching layout preserves local conflict decisions.');
  assert.ok(!page.posted.some(message => message.type === 'compareFile'), 'Layout switching is local and never asks the host to open another tab.');

  const binaryFile = { ...file, path: 'logo.png', mode: 'whole-file', binary: true, hunks: [] };
  page.send({ type: 'repoDetail', repoId: repo.id, requestId: detailRequest.requestId, detail: {
    id: repo.id, name: 'alpha', root: repo.root, operation: op, version: 2, files: [binaryFile], staged: [],
    pending: 1, total: 1, resolvedFiles: 0, fileCount: 1, ready: false, canSubmit: false, canContinue: false, canAbort: true
  } });
  const withBinary = page.el('#detail').innerHTML;
  assert.ok(withBinary.includes('logo.png'));
  assert.ok(!withBinary.includes('conflict-diff'), 'Binary and whole-file conflicts do not render a text diff box.');
  assert.ok(!withBinary.includes('data-action="compare-file"'));
});
