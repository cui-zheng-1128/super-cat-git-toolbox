(function () {
  const { esc, post, loadingState, bannerMarkup, repoErrorMarkup, onHostMessage } = window.SuperCatWebview;
  const root = document.getElementById('app');
  const els = {};

  const state = {
    repos: [],
    activeRepoId: undefined,
    details: {},
    detailLoading: {},
    detailError: {},
    detailRequest: {},
    detailRequestCounter: 0,
    decisions: {},
    wholeDecisions: {},
    editing: undefined,
    drafts: {},
    busyRepo: undefined,
    refreshingRepos: true,
    repoError: undefined,
    banner: undefined,
    diffLayout: 'sideBySide'
  };

  function kindLabel(kind) {
    if (kind === 'cherry-pick') { return 'Cherry-pick'; }
    if (kind === 'merge') { return 'Merge'; }
    if (kind === 'revert') { return 'Revert'; }
    if (kind === 'am') { return 'AM'; }
    if (kind === 'unmerged') { return 'Unresolved index'; }
    return 'Rebase';
  }

  function contextText(repo) {
    const operation = repo.operation || {};
    const parts = [kindLabel(operation.kind)];
    if (operation.branch) { parts.push(operation.branch); }
    if (operation.step && operation.total) { parts.push(`commit ${operation.step} of ${operation.total}`); }
    else if (operation.step) { parts.push(`step ${operation.step}`); }
    if (operation.subject) { parts.push(operation.subject); }
    return parts.join(' · ');
  }

  function activeRepo() {
    return state.repos.find(repo => repo.id === state.activeRepoId);
  }

  function hunkKey(repoId, path, index) {
    return `${repoId}\0h\0${path}\0${index}`;
  }

  function wholeKey(repoId, path) {
    return `${repoId}\0w\0${path}`;
  }

  // 复合键包含 NUL 分隔符，无法在 HTML 属性解析中保留，因此控件只携带普通字段。
  function hunkControl(element) {
    const data = element && element.dataset;
    const repoId = data && data.hunkRepoId;
    const path = data && data.path;
    const index = Number(data && data.hunkIndex);
    if (!repoId || !path || !Number.isInteger(index)) { return undefined; }
    return { repoId, path, index, key: hunkKey(repoId, path, index) };
  }

  function clearRepoLocal(repoId, path) {
    const repoPrefix = `${repoId}\0`;
    const hunkPrefix = path ? `${repoId}\0h\0${path}\0` : repoPrefix;
    const wholePrefix = path ? `${repoId}\0w\0${path}` : `${repoId}\0w\0`;
    for (const key of Object.keys(state.decisions)) { if (key.startsWith(hunkPrefix)) { delete state.decisions[key]; } }
    for (const key of Object.keys(state.wholeDecisions)) {
      if (path ? key === wholePrefix : key.startsWith(wholePrefix)) { delete state.wholeDecisions[key]; }
    }
    for (const key of Object.keys(state.drafts)) { if (key.startsWith(hunkPrefix)) { delete state.drafts[key]; } }
    if (state.editing && state.editing.startsWith(hunkPrefix)) { state.editing = undefined; }
  }

  function forgetRepo(repoId) {
    delete state.details[repoId];
    delete state.detailLoading[repoId];
    delete state.detailError[repoId];
    clearRepoLocal(repoId);
  }

  function syncLocalFileFromDetail(repoId, file) {
    clearRepoLocal(repoId, file.path);
    if (file.mode === 'text') {
      for (const hunk of file.hunks || []) {
        if (hunk.pending) {
          state.decisions[hunkKey(repoId, file.path, hunk.index)] = {
            choice: hunk.pending.choice,
            ...(typeof hunk.pending.text === 'string' ? { text: hunk.pending.text } : {})
          };
        }
      }
    }
    if (file.wholeFileChoice) { state.wholeDecisions[wholeKey(repoId, file.path)] = file.wholeFileChoice; }
  }

  function syncLocalFromDetail(repoId, detail) {
    clearRepoLocal(repoId);
    for (const file of detail.files || []) { syncLocalFileFromDetail(repoId, file); }
  }

  function decisionFor(repoId, file, hunk) {
    return state.decisions[hunkKey(repoId, file.path, hunk.index)] || hunk.pending;
  }

  function wholeChoiceFor(repoId, file) {
    return state.wholeDecisions[wholeKey(repoId, file.path)] || file.wholeFileChoice;
  }

  function progressFor(repoId, detail) {
    let total = 0;
    let decided = 0;
    let resolvedFiles = 0;
    let unresolvedFiles = 0;
    for (const file of detail.files || []) {
      if (file.mode === 'text') {
        const manualResolved = Array.isArray(file.manualResolved) ? file.manualResolved : [];
        const hunks = Array.isArray(file.hunks) ? file.hunks : [];
        if (!hunks.length && !manualResolved.length) {
          if (file.canStage) { resolvedFiles++; } else { unresolvedFiles++; }
          continue;
        }
        total += hunks.length + manualResolved.length;
        decided += manualResolved.length;
        let missing = 0;
        for (const hunk of hunks) {
          if (decisionFor(repoId, file, hunk)) { decided++; } else { missing++; }
        }
        if (missing === 0) { resolvedFiles++; } else { unresolvedFiles++; }
      } else if (file.mode === 'whole-file') {
        if (file.canStage) { resolvedFiles++; continue; }
        total += 1;
        if (wholeChoiceFor(repoId, file)) { decided++; resolvedFiles++; } else { unresolvedFiles++; }
      } else {
        total += 1;
        unresolvedFiles++;
      }
    }
    const staged = (detail.staged || []).length;
    return {
      total, decided, pending: total - decided, resolvedFiles: resolvedFiles + staged, unresolvedFiles,
      fileCount: (detail.files || []).length + staged, stagedCount: staged
    };
  }

  function updateSummaryFromDetail(detail) {
    const progress = progressFor(detail.id, detail);
    const ready = (detail.files || []).length > 0 && progress.pending === 0;
    const summary = {
      id: detail.id, name: detail.name, root: detail.root, operation: detail.operation, version: detail.version,
      pending: progress.pending, total: progress.total, ready, canSubmit: ready,
      canContinue: detail.canContinue, canAbort: detail.canAbort,
      continueLabel: detail.continueLabel, abortLabel: detail.abortLabel, staged: detail.staged || [],
      files: []
    };
    const index = state.repos.findIndex(repo => repo.id === detail.id);
    if (index >= 0) { state.repos[index] = { ...state.repos[index], ...summary }; }
    else { state.repos.push(summary); }
  }

  function refreshDetailAggregates(detail) {
    const progress = progressFor(detail.id, detail);
    const ready = (detail.files || []).length > 0 && progress.pending === 0;
    detail.pending = progress.pending;
    detail.total = progress.total;
    detail.resolvedFiles = progress.resolvedFiles;
    detail.fileCount = progress.fileCount;
    detail.ready = ready;
    detail.canSubmit = ready;
    updateSummaryFromDetail(detail);
  }

  function ensureSkeleton() {
    root.innerHTML = `
      <div class="page">
        <header class="page-header">
          <div>
            <h1>Resolve conflicts</h1>
            <p id="header-context"></p>
          </div>
          <button type="button" class="secondary" id="refresh-button" data-action="refresh">Reload</button>
        </header>
        <div id="banner-host"></div>
        <main class="layout">
          <aside class="repos-pane">
            <div class="pane-title">Repositories in progress <span id="repo-count">0</span></div>
            <div id="repo-error"></div>
            <div class="repo-list" id="repo-list"></div>
          </aside>
          <section class="conflicts-pane">
            <div class="files-header"><div class="pane-title" id="files-title">Conflicted files</div></div>
            <div class="file-detail" id="detail"></div>
          </section>
        </main>
        <footer class="page-footer">
          <span class="selection-summary" id="summary"></span>
          <div class="footer-actions" id="footer-actions"></div>
        </footer>
      </div>`;
    els.header = root.querySelector('#header-context');
    els.refresh = root.querySelector('#refresh-button');
    els.banner = root.querySelector('#banner-host');
    els.repoCount = root.querySelector('#repo-count');
    els.repoError = root.querySelector('#repo-error');
    els.repoList = root.querySelector('#repo-list');
    els.filesTitle = root.querySelector('#files-title');
    els.detail = root.querySelector('#detail');
    els.summary = root.querySelector('#summary');
    els.footerActions = root.querySelector('#footer-actions');
  }

  function renderBanner() {
    if (!els.banner) { return; }
    els.banner.innerHTML = bannerMarkup(state.banner);
  }

  function renderHeader() {
    if (!els.header) { return; }
    const active = activeRepo();
    els.header.textContent = active
      ? `${contextText(active)}. Mark conflicts, then Continue.`
      : 'Resolve any in-progress Git conflicts here. Each repository is handled as one batch.';
    if (els.refresh) {
      els.refresh.disabled = !!state.busyRepo || state.refreshingRepos;
      els.refresh.textContent = state.refreshingRepos ? 'Reloading…' : 'Reload';
    }
  }

  function repoBadge(repo) {
    if (repo.pending > 0) { return `<span class="repo-count">${repo.pending}</span>`; }
    if (repo.ready || repo.total > 0) { return '<span class="pill ready">ready</span>'; }
    if (repo.canContinue || (repo.staged && repo.staged.length)) { return '<span class="pill staged">staged</span>'; }
    return '';
  }

  function renderRepoList() {
    if (!els.repoList) { return; }
    if (els.repoCount) { els.repoCount.textContent = String(state.repos.length); }
    if (els.repoError) {
      els.repoError.innerHTML = repoErrorMarkup(state.repoError);
    }
    if (state.refreshingRepos && !state.repos.length) {
      els.repoList.innerHTML = loadingState('Loading repositories…');
    } else if (!state.repos.length) {
      els.repoList.innerHTML = `<div class="empty-state">${state.repoError ? 'Could not load repositories. Reload to try again.' : 'No conflict operation is in progress.'}</div>`;
    } else {
      els.repoList.innerHTML = state.repos.map(repo => {
        const activeClass = repo.id === state.activeRepoId ? ' active' : '';
        const operation = repo.operation || {};
        const stagedText = repo.staged && repo.staged.length ? ` · ${repo.staged.length} staged` : '';
        return `<button type="button" class="repo-item${activeClass}" data-repo-id="${esc(repo.id)}" title="${esc(repo.root)}" ${state.busyRepo ? 'disabled' : ''}>
          <span class="repo-copy">
            <span class="repo-name">${esc(repo.name)}</span>
            <span class="repo-current">${esc(kindLabel(operation.kind))}${operation.branch ? ` · ${esc(operation.branch)}` : ''}${esc(stagedText)}</span>
          </span>
          ${repoBadge(repo)}
        </button>`;
      }).join('');
    }
  }

  function choiceLabel(choice) {
    if (choice === 'current') { return 'Current'; }
    if (choice === 'incoming') { return 'Incoming'; }
    if (choice === 'both') { return 'Both'; }
    if (choice === 'manual') { return 'Manual edit'; }
    return '';
  }

  function conflictNumber(hunk) {
    return (hunk.displayIndex !== undefined ? hunk.displayIndex : hunk.index) + 1;
  }

  function splitDiffLines(text) {
    if (typeof text !== 'string' || !text) { return []; }
    const lines = text.split(/\r\n|\n|\r/);
    if (lines.length > 1 && lines[lines.length - 1] === '') { lines.pop(); }
    return lines;
  }

  function buildLcsTable(left, right) {
    const table = Array.from({ length: left.length + 1 }, () => new Uint32Array(right.length + 1));
    for (let i = left.length - 1; i >= 0; i--) {
      for (let j = right.length - 1; j >= 0; j--) {
        table[i][j] = left[i] === right[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
      }
    }
    return table;
  }

  function tokenDiff(leftText, rightText) {
    const leftTokens = leftText.match(/[A-Za-z0-9_]+|\s+|[^A-Za-z0-9_\s]+/g) || [];
    const rightTokens = rightText.match(/[A-Za-z0-9_]+|\s+|[^A-Za-z0-9_\s]+/g) || [];
    if (leftTokens.length * rightTokens.length > 40000) {
      return { leftHtml: esc(leftText), rightHtml: esc(rightText) };
    }
    const dp = buildLcsTable(leftTokens, rightTokens);
    const leftParts = [];
    const rightParts = [];
    const push = (parts, text, changed) => {
      const last = parts[parts.length - 1];
      if (last && last.changed === changed) { last.text += text; } else { parts.push({ text, changed }); }
    };
    let i = 0;
    let j = 0;
    while (i < leftTokens.length && j < rightTokens.length) {
      if (leftTokens[i] === rightTokens[j]) {
        push(leftParts, leftTokens[i], false);
        push(rightParts, rightTokens[j], false);
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        push(leftParts, leftTokens[i], true);
        i++;
      } else {
        push(rightParts, rightTokens[j], true);
        j++;
      }
    }
    while (i < leftTokens.length) { push(leftParts, leftTokens[i++], true); }
    while (j < rightTokens.length) { push(rightParts, rightTokens[j++], true); }
    const render = (parts, className) => parts.map(part => part.changed
      ? `<span class="${className}">${esc(part.text)}</span>`
      : esc(part.text)).join('');
    return { leftHtml: render(leftParts, 'diff-word-removed'), rightHtml: render(rightParts, 'diff-word-added') };
  }

  function createDiffRow(left, right) {
    const kind = left && right ? (left.text === right.text ? 'equal' : 'change') : left ? 'delete' : 'insert';
    return { kind, left, right, ...(kind === 'change' ? { wordDiff: tokenDiff(left.text, right.text) } : {}) };
  }

  function computeDiffRows(currentText, incomingText) {
    const oldLines = splitDiffLines(currentText);
    const newLines = splitDiffLines(incomingText);
    const n = oldLines.length;
    const m = newLines.length;
    if (n * m > 250000) {
      const rows = [];
      const count = Math.max(n, m);
      for (let k = 0; k < count; k++) {
        const left = k < n ? { line: k + 1, text: oldLines[k] } : null;
        const right = k < m ? { line: k + 1, text: newLines[k] } : null;
        rows.push(createDiffRow(left, right));
      }
      return rows;
    }
    const dp = buildLcsTable(oldLines, newLines);
    const operations = [];
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (oldLines[i] === newLines[j]) {
        operations.push({ kind: 'equal', left: { line: i + 1, text: oldLines[i] }, right: { line: j + 1, text: newLines[j] } });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        operations.push({ kind: 'delete', left: { line: i + 1, text: oldLines[i] } });
        i++;
      } else {
        operations.push({ kind: 'insert', right: { line: j + 1, text: newLines[j] } });
        j++;
      }
    }
    while (i < n) { operations.push({ kind: 'delete', left: { line: i + 1, text: oldLines[i++] } }); }
    while (j < m) { operations.push({ kind: 'insert', right: { line: j + 1, text: newLines[j++] } }); }

    const rows = [];
    let removed = [];
    let added = [];
    const flush = () => {
      const count = Math.max(removed.length, added.length);
      for (let k = 0; k < count; k++) {
        rows.push(createDiffRow(removed[k] ?? null, added[k] ?? null));
      }
      removed = [];
      added = [];
    };
    for (const operation of operations) {
      if (operation.kind === 'equal') {
        flush();
        rows.push({ kind: 'equal', left: operation.left, right: operation.right });
      } else if (operation.kind === 'delete') {
        removed.push(operation.left);
      } else {
        added.push(operation.right);
      }
    }
    flush();
    return rows;
  }

  function renderDiffSelect() {
    return `<select class="compare-layout" data-role="compare-layout" aria-label="Comparison layout">
      <option value="sideBySide"${state.diffLayout === 'sideBySide' ? ' selected' : ''}>Side by side</option>
      <option value="inline"${state.diffLayout === 'inline' ? ' selected' : ''}>Inline</option>
    </select>`;
  }

  function renderSideDiffLine(line, content, className, sign) {
    return `<div class="diff-line ${className}"><span class="diff-ln">${line ? line.line : ''}</span><span class="diff-sign">${sign}</span><span class="diff-code">${content}</span></div>`;
  }

  function renderInlineDiffLine(oldLine, newLine, content, className, sign) {
    return `<div class="diff-line ${className}"><span class="diff-ln">${oldLine ? oldLine.line : ''}</span><span class="diff-ln">${newLine ? newLine.line : ''}</span><span class="diff-sign">${sign}</span><span class="diff-code">${content}</span></div>`;
  }

  function diffLabels(hunk) {
    return {
      current: hunk.currentLabel ? `Current · ${hunk.currentLabel}` : 'Current',
      incoming: hunk.incomingLabel ? `Incoming · ${hunk.incomingLabel}` : 'Incoming'
    };
  }

  function diffLineContent(row, side) {
    if (row.kind === 'change') { return side === 'left' ? row.wordDiff.leftHtml : row.wordDiff.rightHtml; }
    return esc(row[side].text);
  }

  function renderSideBySideDiff(rows, hunk) {
    const labels = diffLabels(hunk);
    const left = rows.map(row => {
      if (!row.left) { return renderSideDiffLine(null, '', 'diff-filler', ''); }
      if (row.kind === 'equal') { return renderSideDiffLine(row.left, esc(row.left.text), 'diff-equal', ''); }
      return renderSideDiffLine(row.left, diffLineContent(row, 'left'), 'diff-removed', '-');
    }).join('');
    const right = rows.map(row => {
      if (!row.right) { return renderSideDiffLine(null, '', 'diff-filler', ''); }
      if (row.kind === 'equal') { return renderSideDiffLine(row.right, esc(row.right.text), 'diff-equal', ''); }
      return renderSideDiffLine(row.right, diffLineContent(row, 'right'), 'diff-added', '+');
    }).join('');
    return `<div class="diff-columns">
      <div class="diff-pane diff-pane-current">
        <div class="diff-pane-header diff-label-current">${esc(labels.current)}</div>
        <div class="diff-lines">${left}</div>
      </div>
      <div class="diff-pane diff-pane-incoming">
        <div class="diff-pane-header diff-label-incoming">${esc(labels.incoming)}</div>
        <div class="diff-lines">${right}</div>
      </div>
    </div>`;
  }

  function renderInlineDiff(rows, hunk) {
    const labels = diffLabels(hunk);
    const lines = rows.map(row => {
      if (row.kind === 'equal') {
        return renderInlineDiffLine(row.left, row.right, esc(row.left.text), 'diff-equal', '');
      }
      const parts = [];
      if (row.left) { parts.push(renderInlineDiffLine(row.left, null, diffLineContent(row, 'left'), 'diff-removed', '-')); }
      if (row.right) { parts.push(renderInlineDiffLine(null, row.right, diffLineContent(row, 'right'), 'diff-added', '+')); }
      return parts.join('');
    }).join('');
    return `<div class="diff-pane-header diff-inline-legend">
      <span class="diff-label-current"><span class="diff-swatch diff-swatch-removed"></span>${esc(labels.current)}</span>
      <span class="diff-label-incoming"><span class="diff-swatch diff-swatch-added"></span>${esc(labels.incoming)}</span>
    </div>
    <div class="diff-lines">${lines}</div>`;
  }

  function renderConflictDiff(hunk) {
    const rows = computeDiffRows(hunk.current, hunk.incoming);
    const inline = state.diffLayout === 'inline';
    const body = rows.length
      ? (inline ? renderInlineDiff(rows, hunk) : renderSideBySideDiff(rows, hunk))
      : '<div class="diff-empty">No lines on either side.</div>';
    return `<div class="conflict-diff ${inline ? 'diff-inline' : 'diff-side-by-side'}" data-layout="${inline ? 'inline' : 'sideBySide'}">
      <div class="conflict-diff-header">
        <span class="conflict-diff-title">Conflict diff</span>
        ${renderDiffSelect()}
      </div>
      ${body}
    </div>`;
  }

  function renderManualHunk(file, hunk, busy) {
    const disabled = busy ? 'disabled' : '';
    return `<article class="hunk resolved manual-resolved" data-path="${esc(file.path)}" data-manual-index="${hunk.index}">
      <div class="hunk-compact">
        <span class="hunk-compact-title">Conflict ${hunk.index + 1}</span>
        <span class="hunk-state">✓ Resolved in editor</span>
        <button type="button" class="danger-button" data-action="discard-manual" data-path="${esc(file.path)}" data-revision="${esc(file.revision)}" ${disabled}>Discard</button>
      </div>
    </article>`;
  }

  function renderHunk(repoId, file, hunk, busy) {
    const key = hunkKey(repoId, file.path, hunk.index);
    const decision = decisionFor(repoId, file, hunk);
    const disabled = busy ? 'disabled' : '';
    if (decision) {
      return `<article class="hunk resolved" data-path="${esc(file.path)}" data-hunk-index="${hunk.index}">
        <div class="hunk-compact">
          <span class="hunk-compact-title">Conflict ${conflictNumber(hunk)}</span>
          <span class="hunk-state">✓ ${esc(choiceLabel(decision.choice))}</span>
          <button type="button" class="danger-button" data-action="discard-hunk" data-path="${esc(file.path)}" data-hunk-index="${hunk.index}" data-revision="${esc(file.revision)}" ${disabled}>Discard</button>
        </div>
      </article>`;
    }
    const editing = state.editing === key;
    let html = `<article class="hunk" data-path="${esc(file.path)}" data-hunk-index="${hunk.index}">
      <header class="hunk-header">
        <span>Conflict ${conflictNumber(hunk)}</span>
        <span class="hunk-lines">Lines ${hunk.startLine}–${hunk.endLine}</span>
        <span class="hunk-state">Pending</span>
      </header>
      ${renderConflictDiff(hunk)}
      <div class="hunk-actions">
        <button type="button" class="choice-button current" aria-pressed="false" data-action="choose-hunk" data-choice="current" data-path="${esc(file.path)}" data-hunk-index="${hunk.index}" data-revision="${esc(file.revision)}" ${disabled}>Keep current</button>
        <button type="button" class="choice-button incoming" aria-pressed="false" data-action="choose-hunk" data-choice="incoming" data-path="${esc(file.path)}" data-hunk-index="${hunk.index}" data-revision="${esc(file.revision)}" ${disabled}>Keep incoming</button>
        <button type="button" class="choice-button both" aria-pressed="false" data-action="choose-hunk" data-choice="both" data-path="${esc(file.path)}" data-hunk-index="${hunk.index}" data-revision="${esc(file.revision)}" ${disabled}>Keep both</button>
        <button type="button" class="secondary" data-action="edit-hunk" data-hunk-repo-id="${esc(repoId)}" data-path="${esc(file.path)}" data-hunk-index="${hunk.index}" ${disabled}>Edit manually</button>
      </div>`;
    if (editing) {
      const draft = Object.prototype.hasOwnProperty.call(state.drafts, key)
        ? state.drafts[key]
        : [hunk.current, hunk.incoming].filter(Boolean).join('');
      html += `<div class="manual-editor">
        <textarea class="manual-input" data-hunk-repo-id="${esc(repoId)}" data-path="${esc(file.path)}" data-hunk-index="${hunk.index}" data-revision="${esc(file.revision)}" spellcheck="false" aria-label="Manual resolution">
${esc(draft)}</textarea>
        <div class="manual-actions">
          <button type="button" class="stage-button" data-action="save-manual" data-hunk-repo-id="${esc(repoId)}" data-path="${esc(file.path)}" data-hunk-index="${hunk.index}" data-revision="${esc(file.revision)}" ${disabled}>Apply edit</button>
          <button type="button" class="secondary" data-action="cancel-manual" data-hunk-repo-id="${esc(repoId)}" data-path="${esc(file.path)}" data-hunk-index="${hunk.index}" ${disabled}>Cancel</button>
        </div>
      </div>`;
    }
    html += '</article>';
    return html;
  }

  function renderFileCard(repoId, file, busy) {
    const hunks = Array.isArray(file.hunks) ? file.hunks : [];
    const manualResolved = Array.isArray(file.manualResolved) ? file.manualResolved : [];
    let total = 0;
    let decided = 0;
    if (file.mode === 'text') {
      total = hunks.length + manualResolved.length;
      decided = manualResolved.length + hunks.filter(hunk => !!decisionFor(repoId, file, hunk)).length;
    } else if (file.mode === 'whole-file') {
      if (!file.canStage) { total = 1; decided = wholeChoiceFor(repoId, file) ? 1 : 0; }
    }
    const resolved = decided === total;
    const disabled = busy ? 'disabled' : '';
    let badge;
    if (resolved) { badge = '<span class="pill ready">ready</span>'; }
    else if (total > 0) { badge = `<span class="pill open">${total - decided} left</span>`; }
    else { badge = '<span class="pill whole">needs choice</span>'; }
    const showFileDiscard = !busy && (file.mode === 'text'
      ? !manualResolved.length && (file.modifiedOnDisk || file.resolvedOnDisk) && !!file.canStage
      : !!file.modifiedOnDisk);
    const summary = `${esc(file.summary)}${file.modifiedOnDisk ? ' · edited' : ''}`;
    let html = `<section class="file-card${resolved ? ' resolved' : ''}" data-path="${esc(file.path)}">
      <header class="file-card-header">
        <div class="file-card-copy">
          <div class="detail-path">${esc(file.path)}</div>
          <div class="detail-summary">${summary}</div>
        </div>
        <div class="file-card-actions">
          ${badge}
          ${showFileDiscard ? `<button type="button" class="danger-button" data-action="discard-manual" data-path="${esc(file.path)}" data-revision="${esc(file.revision)}">Discard changes</button>` : ''}
          <button type="button" class="secondary" data-action="open-editor" data-path="${esc(file.path)}" ${disabled}>Open in editor</button>
        </div>
      </header>`;
    if (file.error) { html += `<div class="error-box">${esc(file.error)}</div>`; }
    if (file.mode === 'text') {
      if (manualResolved.length) { html += manualResolved.map(hunk => renderManualHunk(file, hunk, busy)).join(''); }
      if (hunks.length) { html += hunks.map(hunk => renderHunk(repoId, file, hunk, busy)).join(''); }
      if (!hunks.length && !manualResolved.length) {
        html += file.canStage
          ? '<div class="resolved-state">Resolved on disk. Continue to stage.</div>'
          : '<div class="empty-state">No conflict blocks found in this file.</div>';
      } else if (!hunks.length && manualResolved.length && file.canStage) {
        html += '<div class="resolved-state">Resolved in the editor. Continue to stage.</div>';
      }
    } else if (file.mode === 'whole-file') {
      if (file.canStage) {
        html += '<div class="resolved-state">Deleted on both sides. Continue to stage.</div>';
      } else {
        const choice = wholeChoiceFor(repoId, file);
        const reason = file.binary
          ? 'Binary conflict. Choose which version to keep.'
          : 'Added or deleted on one side. Choose a version or accept the deletion.';
        html += `<div class="whole-file-state">
          <p>${esc(reason)}</p>
          <div class="whole-actions">
            <button type="button" class="choice-button current${choice === 'current' ? ' selected' : ''}" aria-pressed="${choice === 'current'}" data-action="choose-whole" data-choice="current" data-path="${esc(file.path)}" data-revision="${esc(file.revision)}" ${busy || !file.currentExists ? 'disabled' : ''}>${file.currentExists ? 'Keep current version' : 'Accept deletion on current side'}</button>
            <button type="button" class="choice-button incoming${choice === 'incoming' ? ' selected' : ''}" aria-pressed="${choice === 'incoming'}" data-action="choose-whole" data-choice="incoming" data-path="${esc(file.path)}" data-revision="${esc(file.revision)}" ${busy || !file.incomingExists ? 'disabled' : ''}>${file.incomingExists ? 'Keep incoming version' : 'Accept deletion on incoming side'}</button>
          </div>
        </div>`;
      }
    } else {
      html += `<div class="empty-state">${esc(file.summary || 'This conflict cannot be displayed.')}</div>`;
    }
    html += '</section>';
    return html;
  }

  function renderFileUpdate(repoId, path, detail) {
    if (!els.detail || state.activeRepoId !== repoId) { return; }
    const file = (detail.files || []).find(item => item.path === path);
    if (typeof els.detail.querySelectorAll !== 'function') { renderDetail(); return; }
    const cards = Array.from(els.detail.querySelectorAll('.file-card'));
    const card = cards.find(item => {
      const value = item.dataset ? item.dataset.path : (typeof item.getAttribute === 'function' ? item.getAttribute('data-path') : undefined);
      return value === path;
    });
    if (!file) {
      if (card) { card.remove(); }
      if (!(detail.files || []).length) { renderDetail(); }
      return;
    }
    if (!card) { renderDetail(); return; }
    const scroll = els.detail.scrollTop || 0;
    card.outerHTML = renderFileCard(repoId, file, !!state.busyRepo);
    els.detail.scrollTop = scroll;
  }

  function renderStaged(detail) {
    const staged = detail.staged || [];
    if (!staged.length) { return ''; }
    return `<div class="staged-files">
      <div class="staged-title">Staged files</div>
      ${staged.map(file => `<div class="staged-file"><span class="file-path">${esc(file.path)}</span><span class="pill staged">staged</span></div>`).join('')}
    </div>`;
  }

  function renderDetail() {
    if (!els.detail) { return; }
    const scroll = els.detail.scrollTop || 0;
    const active = activeRepo();
    if (els.filesTitle) { els.filesTitle.textContent = active ? `Conflicted files · ${active.name}` : 'Conflicted files'; }
    if (!active) {
      els.detail.innerHTML = state.refreshingRepos && !state.repos.length
        ? ''
        : '<div class="empty-state">Select a repository to view its conflicts.</div>';
      return;
    }
    const detail = state.details[active.id];
    const loading = !!state.detailLoading[active.id];
    const error = state.detailError[active.id];
    if (!detail) {
      els.detail.innerHTML = loading || !error
        ? loadingState('Loading conflicts…')
        : `<div class="error-box">${esc(error)}</div>`;
      return;
    }
    const busy = !!state.busyRepo;
    let html = '';
    if (detail.files && detail.files.length) {
      html += detail.files.map(file => renderFileCard(active.id, file, busy)).join('');
    } else {
      html += detail.staged && detail.staged.length
        ? '<div class="resolved-state">All conflicted files are staged.</div>'
        : '<div class="empty-state">No unresolved files.</div>';
    }
    html += renderStaged(detail);
    els.detail.innerHTML = html;
    els.detail.scrollTop = scroll;
  }

  function renderFooter() {
    if (!els.summary || !els.footerActions) { return; }
    const active = activeRepo();
    if (!active) {
      els.summary.textContent = '';
      els.footerActions.innerHTML = '';
      return;
    }
    const detail = state.details[active.id];
    const busy = state.busyRepo === active.id;
    const anyBusy = !!state.busyRepo;
    const progress = detail ? progressFor(active.id, detail) : { total: active.total || 0, pending: active.pending || 0, resolvedFiles: 0, fileCount: 0, stagedCount: (active.staged || []).length };
    const stagedCount = detail ? (detail.staged || []).length : (active.staged || []).length;
    let summary;
    if (!detail) {
      summary = 'Loading conflicts…';
    } else if (progress.total > 0) {
      summary = `${progress.decided}/${progress.total} conflicts · ${progress.resolvedFiles}/${progress.fileCount} files resolved`;
    } else if (stagedCount > 0) {
      summary = `${stagedCount} file${stagedCount === 1 ? '' : 's'} staged`;
    } else {
      summary = `${progress.resolvedFiles}/${progress.fileCount} files resolved`;
    }
    // 所有冲突位置都已标记后即可提交：支持继续操作的状态使用 Continue，其余状态使用独立的暂存动作。
    const canSubmit = detail ? (detail.files || []).length > 0 && progress.pending === 0 : false;
    const canContinue = detail ? detail.canContinue === true : false;
    const readyToContinue = canContinue || canSubmit;
    const supportsContinue = detail ? detail.operation.canContinue === true : active.operation.canContinue === true;
    const supportsApply = !!detail && !supportsContinue && detail.operation.kind === 'unmerged';
    const canAbort = detail ? detail.canAbort === true : active.canAbort === true;
    const disabled = anyBusy ? 'disabled' : '';
    let buttons = '';
    if (canAbort) {
      buttons += `<button type="button" class="abort-button" data-action="abort" ${disabled}>Abort</button>`;
    }
    if (supportsContinue) {
      buttons += `<button type="button" class="continue-button" data-action="continue" ${disabled || !readyToContinue ? 'disabled' : ''}>${busy ? 'Working…' : 'Continue'}</button>`;
    } else if (supportsApply) {
      buttons += `<button type="button" class="continue-button" data-action="apply" ${disabled || !canSubmit ? 'disabled' : ''}>${busy ? 'Working…' : 'Apply & Stage'}</button>`;
    }
    els.summary.textContent = summary;
    els.footerActions.innerHTML = buttons;
  }

  function renderChrome({ banner = false, detail = true } = {}) {
    if (banner) { renderBanner(); }
    renderHeader();
    renderRepoList();
    if (detail) { renderDetail(); }
    renderFooter();
  }

  function renderAll() {
    renderChrome({ banner: true });
  }

  function applyLocalDecisionChange(repoId) {
    const detail = state.details[repoId];
    if (detail) { updateSummaryFromDetail(detail); }
    renderRepoList();
    renderDetail();
    renderFooter();
  }

  function requestDetail(repoId, force = false) {
    if (!repoId) { return; }
    const summary = state.repos.find(repo => repo.id === repoId);
    if (!force && state.details[repoId] && summary && state.details[repoId].version === summary.version) { return; }
    state.detailLoading[repoId] = true;
    state.detailError[repoId] = undefined;
    const requestId = ++state.detailRequestCounter;
    state.detailRequest[repoId] = requestId;
    renderDetail();
    renderFooter();
    post({ type: 'openDetail', repoId, requestId });
  }

  function selectRepo(repoId) {
    if (!repoId || state.busyRepo) { return; }
    if (state.activeRepoId !== repoId) {
      state.activeRepoId = repoId;
      renderChrome();
    }
    requestDetail(repoId);
  }

  function activeDetail() {
    const active = activeRepo();
    return active ? state.details[active.id] : undefined;
  }

  root.addEventListener('click', event => {
    const repoButton = event.target.closest('[data-repo-id]');
    if (repoButton) {
      selectRepo(repoButton.dataset.repoId);
      return;
    }
    const actionElement = event.target.closest('[data-action]');
    if (!actionElement || actionElement.disabled) { return; }
    const action = actionElement.dataset.action;
    if (action === 'refresh') {
      if (state.busyRepo || state.refreshingRepos) { return; }
      state.refreshingRepos = true;
      state.repoError = undefined;
      state.banner = undefined;
      renderBanner();
      renderHeader();
      renderRepoList();
      post({ type: 'reloadRepos' });
      return;
    }
    const active = activeRepo();
    if (!active) { return; }
    if (state.busyRepo) { return; }
    const detail = activeDetail();
    if (action === 'apply') {
      if (!detail || detail.operation.kind !== 'unmerged') { return; }
      const progress = progressFor(active.id, detail);
      const canSubmit = (detail.files || []).length > 0 && progress.pending === 0;
      if (!canSubmit) { return; }
      state.busyRepo = active.id;
      state.banner = undefined;
      renderAll();
      post({ type: 'apply', repoId: active.id });
      return;
    }
    if (action === 'continue') {
      if (!detail) { return; }
      const progress = progressFor(active.id, detail);
      const canSubmit = (detail.files || []).length > 0 && progress.pending === 0;
      if (!detail.canContinue && !canSubmit) { return; }
      state.busyRepo = active.id;
      state.banner = undefined;
      renderAll();
      post({ type: 'continue', repoId: active.id });
      return;
    }
    if (action === 'abort') {
      if (!detail || !detail.canAbort) { return; }
      state.busyRepo = active.id;
      state.banner = undefined;
      renderAll();
      post({ type: 'abort', repoId: active.id });
      return;
    }
    if (action === 'open-editor') {
      const path = actionElement.dataset.path;
      if (path) { post({ type: 'openEditor', repoId: active.id, path }); }
      return;
    }
    if (!detail) { return; }
    if (action === 'discard-manual') {
      const path = actionElement.dataset.path;
      const revision = actionElement.dataset.revision;
      if (!path || !revision) { return; }
      post({ type: 'discardFile', repoId: active.id, path });
      return;
    }
    if (action === 'discard-hunk') {
      const path = actionElement.dataset.path;
      const index = Number(actionElement.dataset.hunkIndex);
      const revision = actionElement.dataset.revision;
      if (!path || !Number.isInteger(index) || !revision) { return; }
      const key = hunkKey(active.id, path, index);
      delete state.decisions[key];
      delete state.drafts[key];
      if (state.editing === key) { state.editing = undefined; }
      const file = (detail.files || []).find(item => item.path === path);
      const hunk = file && (file.hunks || []).find(item => item.index === index);
      if (hunk) { delete hunk.pending; }
      applyLocalDecisionChange(active.id);
      post({ type: 'discardHunk', repoId: active.id, path, revision, index });
      return;
    }
    if (action === 'choose-hunk') {
      const path = actionElement.dataset.path;
      const index = Number(actionElement.dataset.hunkIndex);
      const choice = actionElement.dataset.choice;
      const revision = actionElement.dataset.revision;
      if (!path || !Number.isInteger(index) || !revision || !['current', 'incoming', 'both'].includes(choice)) { return; }
      const key = hunkKey(active.id, path, index);
      state.decisions[key] = { choice };
      if (state.editing === key) { state.editing = undefined; delete state.drafts[key]; }
      applyLocalDecisionChange(active.id);
      post({ type: 'chooseHunk', repoId: active.id, path, revision, index, choice });
      return;
    }
    if (action === 'choose-whole') {
      const path = actionElement.dataset.path;
      const choice = actionElement.dataset.choice;
      const revision = actionElement.dataset.revision;
      if (!path || !revision || (choice !== 'current' && choice !== 'incoming')) { return; }
      state.wholeDecisions[wholeKey(active.id, path)] = choice;
      applyLocalDecisionChange(active.id);
      post({ type: 'chooseWholeFile', repoId: active.id, path, revision, choice });
      return;
    }
    if (action === 'edit-hunk') {
      const target = hunkControl(actionElement);
      if (!target || target.repoId !== active.id) { return; }
      const file = (detail.files || []).find(item => item.path === target.path);
      const hunk = file && (file.hunks || []).find(item => item.index === target.index);
      if (!hunk) { return; }
      state.editing = target.key;
      const decision = decisionFor(target.repoId, file, hunk);
      if (!Object.prototype.hasOwnProperty.call(state.drafts, target.key)) {
        state.drafts[target.key] = decision && decision.choice === 'manual' && typeof decision.text === 'string'
          ? decision.text
          : [hunk.current, hunk.incoming].filter(Boolean).join('');
      }
      renderDetail();
      return;
    }
    if (action === 'cancel-manual') {
      const target = hunkControl(actionElement);
      if (!target || target.repoId !== active.id) { return; }
      delete state.drafts[target.key];
      if (state.editing === target.key) { state.editing = undefined; }
      renderDetail();
      return;
    }
    if (action === 'save-manual') {
      const target = hunkControl(actionElement);
      const revision = actionElement.dataset.revision;
      if (!target || target.repoId !== active.id || !revision) { return; }
      let text = Object.prototype.hasOwnProperty.call(state.drafts, target.key) ? state.drafts[target.key] : undefined;
      if (typeof text !== 'string') {
        const input = root.querySelector('textarea.manual-input');
        text = input && typeof input.value === 'string' ? input.value : '';
      }
      state.decisions[target.key] = { choice: 'manual', text };
      state.editing = undefined;
      delete state.drafts[target.key];
      applyLocalDecisionChange(active.id);
      post({ type: 'chooseHunk', repoId: target.repoId, path: target.path, revision, index: target.index, choice: 'manual', text });
    }
  });

  root.addEventListener('input', event => {
    if (!event.target.classList.contains('manual-input')) { return; }
    const target = hunkControl(event.target);
    if (target) { state.drafts[target.key] = event.target.value; }
  });

  root.addEventListener('change', event => {
    const target = event.target;
    if (!target || typeof target.closest !== 'function') { return; }
    const select = target.closest('select.compare-layout');
    if (!select || (select.value !== 'inline' && select.value !== 'sideBySide')) { return; }
    if (state.diffLayout === select.value) { return; }
    state.diffLayout = select.value;
    renderDetail();
  });

  onHostMessage(message => {
    if (message.type === 'reposError') {
      state.refreshingRepos = false;
      state.repoError = typeof message.error === 'string' && message.error ? message.error : 'Could not load repositories in progress.';
      renderChrome({ detail: false });
      return;
    }
    if (message.type === 'repos') {
      state.refreshingRepos = false;
      state.repoError = undefined;
      state.repos = Array.isArray(message.repos) ? message.repos : [];
      if (message.refreshed) {
        state.details = {};
        state.detailLoading = {};
        state.detailError = {};
        state.decisions = {};
        state.wholeDecisions = {};
        state.editing = undefined;
        state.drafts = {};
        state.busyRepo = undefined;
        state.banner = undefined;
      }
      const ids = new Set(state.repos.map(repo => repo.id));
      for (const id of Object.keys(state.details)) {
        if (!ids.has(id)) { forgetRepo(id); }
      }
      if (message.focusRepo && ids.has(message.focusRepo)) { state.activeRepoId = message.focusRepo; }
      if (!ids.has(state.activeRepoId)) { state.activeRepoId = state.repos.length ? state.repos[0].id : undefined; }
      renderAll();
      if (state.activeRepoId) { requestDetail(state.activeRepoId, true); }
      return;
    }
    if (message.type === 'repoUpsert') {
      const repo = message.repo;
      if (!repo || !repo.id) { return; }
      const index = state.repos.findIndex(item => item.id === repo.id);
      if (index >= 0) { state.repos[index] = repo; } else { state.repos.push(repo); }
      if (!state.activeRepoId) {
        state.activeRepoId = repo.id;
        renderAll();
        requestDetail(repo.id);
        return;
      }
      if (repo.id === state.activeRepoId) {
        const detail = state.details[repo.id];
        if (detail && detail.version !== repo.version) {
          delete state.details[repo.id];
          clearRepoLocal(repo.id);
          requestDetail(repo.id, true);
        } else if (!detail && !state.detailLoading[repo.id]) {
          requestDetail(repo.id);
        }
      }
      renderChrome({ detail: false });
      return;
    }
    if (message.type === 'repoFileUpdated') {
      const repoId = message.repoId;
      const path = message.path;
      if (!repoId || !path) { return; }
      const detail = state.details[repoId];
      if (!detail) { return; }
      clearRepoLocal(repoId, path);
      const files = Array.isArray(detail.files) ? detail.files.slice() : [];
      if (message.removed) {
        detail.files = files.filter(file => file.path !== path);
      } else if (message.file) {
        const file = message.file;
        const index = files.findIndex(item => item.path === path);
        if (index >= 0) { files[index] = file; } else { files.push(file); }
        files.sort((a, b) => a.path.localeCompare(b.path));
        detail.files = files;
        syncLocalFileFromDetail(repoId, file);
      } else {
        return;
      }
      if (typeof message.version === 'number') { detail.version = message.version; }
      refreshDetailAggregates(detail);
      renderRepoList();
      if (state.activeRepoId === repoId) {
        renderFileUpdate(repoId, path, detail);
        renderFooter();
      }
      return;
    }
    if (message.type === 'repoRemoved') {
      const id = message.repoId;
      state.repos = state.repos.filter(repo => repo.id !== id);
      forgetRepo(id);
      if (state.activeRepoId === id) {
        state.activeRepoId = state.repos.length ? state.repos[0].id : undefined;
        renderAll();
        if (state.activeRepoId) { requestDetail(state.activeRepoId); }
      } else {
        renderChrome({ detail: false });
      }
      return;
    }
    if (message.type === 'repoDetail') {
      const repoId = message.repoId;
      const detail = message.detail;
      if (!repoId || !detail) { return; }
      if (message.requestId !== undefined && state.detailRequest[repoId] !== undefined && message.requestId !== state.detailRequest[repoId]) { return; }
      if (message.requestId !== undefined && state.detailRequest[repoId] === undefined) { return; }
      state.details[repoId] = detail;
      state.detailLoading[repoId] = false;
      state.detailError[repoId] = undefined;
      syncLocalFromDetail(repoId, detail);
      updateSummaryFromDetail(detail);
      renderHeader();
      renderRepoList();
      if (state.activeRepoId === repoId) { renderDetail(); }
      renderFooter();
      return;
    }
    if (message.type === 'repoDetailError') {
      const repoId = message.repoId;
      if (!repoId || !state.repos.some(repo => repo.id === repoId)) { return; }
      if (message.requestId !== undefined && state.detailRequest[repoId] !== undefined && message.requestId !== state.detailRequest[repoId]) { return; }
      state.detailLoading[repoId] = false;
      state.detailError[repoId] = message.error || 'Could not read the conflict details.';
      state.banner = { kind: 'error', text: state.detailError[repoId] };
      renderBanner();
      if (state.activeRepoId === repoId) { renderDetail(); }
      renderFooter();
      return;
    }
    if (message.type === 'notice') {
      state.banner = { kind: message.kind === 'error' ? 'error' : 'info', text: message.text || '' };
      renderBanner();
      if (message.kind === 'error' && state.activeRepoId && !state.busyRepo) { requestDetail(state.activeRepoId, true); }
      return;
    }
    if (message.type === 'applyFinished') {
      const repoId = message.repoId;
      state.busyRepo = undefined;
      if (message.ok) {
        state.banner = { kind: 'success', text: message.message || 'Resolved files staged.' };
        forgetRepo(repoId);
      } else {
        state.banner = { kind: 'error', text: message.error || 'Could not stage the resolved conflicts.' };
        if (state.activeRepoId === repoId) { requestDetail(repoId, true); }
      }
      renderAll();
      return;
    }
    if (message.type === 'continueFinished') {
      const repoId = message.repoId;
      state.busyRepo = undefined;
      if (message.ok) {
        const kind = message.kind || 'rebase';
        state.banner = message.completed
          ? { kind: 'success', text: message.message || `${kindLabel(kind)} completed.` }
          : { kind: 'partial', text: message.message || 'Stopped at another conflict. Resolve the remaining files.' };
        forgetRepo(repoId);
      } else {
        state.banner = { kind: 'error', text: message.error || 'Could not continue the operation.' };
      }
      renderAll();
      return;
    }
    if (message.type === 'abortFinished') {
      const repoId = message.repoId;
      state.busyRepo = undefined;
      if (message.ok && message.cancelled) {
        state.banner = { kind: 'info', text: 'Abort cancelled.' };
      } else if (message.ok) {
        state.banner = { kind: 'success', text: message.message || 'Operation aborted.' };
        forgetRepo(repoId);
      } else {
        state.banner = { kind: 'error', text: message.error || 'Could not abort the operation.' };
      }
      renderAll();
    }
  });

  ensureSkeleton();
  renderAll();
  post({ type: 'ready' });
})();
