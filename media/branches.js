(function () {
  const {
    esc, post, codicon, iconButton, spinner, createContextMenu,
    onHostMessage, renderTree, bindRowKeyboardActivation
  } = window.SuperCatWebview;
  const app = document.getElementById('app');
  const TREE_BASE = 22;
  const INDENT_STEP = 16;

  const ICONS = {
    chevron: codicon('chevron-right'),
    branch: codicon('git-branch'),
    repo: codicon('folder'),
    folderOpened: codicon('folder-opened'),
    commit: codicon('git-commit'),
    rebase: codicon('versions'),
    pull: codicon('repo-pull'),
    push: codicon('repo-push'),
    checkout: codicon('sign-in'),
    expandAll: codicon('expand-all'),
    collapseAll: codicon('collapse-all'),
    openFile: codicon('go-to-file'),
    revert: codicon('discard'),
    file: codicon('file'),
    info: codicon('info'),
    check: codicon('check'),
    close: codicon('close')
  };
  let state = {
    defaultBranch: 'main',
    branches: [],
    issues: [],
    selectedId: undefined,
    emptyMessage: undefined
  };
  const menu = createContextMenu();

  function renderIconDescriptor(icon, fallback) {
    if (!icon) { return fallback; }
    if (icon.kind === 'image') { return `<img class="file-icon-img" src="${icon.src}" alt="">`; }
    if (icon.kind === 'mask') {
      return `<span class="file-icon-mask" style="-webkit-mask-image:url('${icon.src}');mask-image:url('${icon.src}')"></span>`;
    }
    if (icon.kind === 'font') {
      const color = icon.color ? `color:${esc(icon.color)};` : '';
      const family = icon.family && /^[a-z0-9-]+$/i.test(icon.family) ? `font-family:'${icon.family}';` : '';
      const size = icon.fontSize && /^\d+(?:\.\d+)?(?:%|em|rem|px)$/i.test(icon.fontSize) ? `font-size:${icon.fontSize};` : '';
      return `<span class="file-icon-font" style="${color}${family}${size}">${esc(icon.char)}</span>`;
    }
    return fallback;
  }

  function renderBranch(branch) {
    const expanded = !!branch.expanded;
    const hasCurrent = !!branch.hasCurrent || (branch.repos || []).some(repo => repo.current);
    const selected = state.selectedId === branch.id ? ' selected' : '';
    let html = `<div class="branch-group" role="treeitem" aria-expanded="${expanded}">
      <div class="row branch-row${hasCurrent ? ' has-current' : ''}${selected}" data-node-id="${esc(branch.id)}" data-kind="branch" tabindex="0">
        <span class="twisty${expanded ? ' open' : ''}">${ICONS.chevron}</span>
        <span class="branch-icon">${ICONS.branch}</span>
        <span class="label">${esc(branch.name)}</span>
        <span class="description">${esc(branch.description)}</span>
      </div>`;
    if (expanded) {
      html += branch.repos.map(repo => renderRepo(repo)).join('');
    }
    html += '</div>';
    return html;
  }

  function renderRepo(repo) {
    const selected = state.selectedId === repo.id ? ' selected' : '';
    let actions = '';
    if (repo.canPull) {
      actions += iconButton('repoAction', 'git pull', ICONS.pull, 'data-command="git.pull"');
    }
    if (repo.current) {
      actions += iconButton('repoAction', 'git commit', ICONS.commit, 'data-command="git.commit"');
      actions += iconButton('repoAction', 'git rebase', ICONS.rebase, 'data-command="git.rebase"');
      actions += iconButton('repoAction', 'git push', ICONS.push, 'data-command="git.pushMenu"');
    } else if (repo.canCheckout) {
      actions += iconButton('repoAction', 'git checkout', ICONS.checkout, 'data-command="git.checkout"');
    }
    let repoIcon;
    if (repo.outcome === 'success') {
      repoIcon = `<span class="repo-icon repo-success" title="Git operation succeeded" aria-label="Git operation succeeded">${ICONS.check}</span>`;
    } else if (repo.outcome === 'failure') {
      repoIcon = `<span class="repo-icon repo-failure" title="Git operation failed" aria-label="Git operation failed">${ICONS.close}</span>`;
    } else {
      repoIcon = `<span class="repo-icon">${renderIconDescriptor(repo.folderIcon, repo.expanded ? (ICONS.folderOpened || ICONS.repo) : ICONS.repo)}</span>`;
    }
    let html = `<div class="repo-block">
      <div class="row repo-row${repo.current ? ' current' : ''}${selected}" data-node-id="${esc(repo.id)}" data-kind="repo" tabindex="0" title="${esc(repo.root)}">
        ${repoIcon}
        <span class="label">${esc(repo.name)}</span>
        ${repo.description ? `<span class="description">${esc(repo.description)}</span>` : ''}
        <span class="repo-actions">${actions}</span>
      </div>`;
    if (repo.loading) {
      html += `<div class="timeline"><div class="timeline-row notice-row"><div class="timeline-main">${spinner()}Loading recent commits…</div></div></div>`;
    } else if (repo.expanded) {
      html += renderTimeline(repo);
    }
    html += '</div>';
    return html;
  }

  function renderTimeline(repo) {
    const rows = repo.rows || [];
    if (!rows.length) {
      return '<div class="timeline"><div class="timeline-row notice-row"><div class="timeline-main">No commits</div></div></div>';
    }
    let html = '<div class="timeline" role="group">';
    rows.forEach((row, index) => {
      const railFirst = index === 0 ? ' rail-first' : '';
      const railLast = index === rows.length - 1 && row.kind === 'commit' && !row.expanded ? ' rail-last' : '';
      const selected = state.selectedId === row.id ? ' selected' : '';
      const rail = `<span class="timeline-rail"></span>`;
      if (row.kind === 'commit') {
        const ring = row.latest || row.uncommitted;
        const dot = `<span class="timeline-dot${ring ? ' ring' : ''}${row.uncommitted ? ' uncommitted' : ''}"></span>`;
        const author = row.description ? `<span class="commit-author">${esc(row.description)}</span>` : '';
        const fullyExpanded = !!row.fullyExpanded;
        const toggleTitle = fullyExpanded ? 'Collapse Changed Files' : 'Expand All Changed Files';
        const toggleButton = row.expanded
          ? iconButton('toggleCommitTree', toggleTitle, fullyExpanded ? ICONS.collapseAll : ICONS.expandAll, '', 'commit-toggle')
          : '';
        html += `<div class="timeline-row commit-row${railFirst}${railLast}${row.expanded ? ' expanded' : ''}${row.uncommitted ? ' uncommitted-row' : ''}${selected}" data-node-id="${esc(row.id)}" data-kind="commit" tabindex="0" title="${esc(row.tooltip || row.label)}">
          ${rail}${dot}
          <div class="timeline-main">
            <div class="commit-text">
              <span class="commit-subject">${esc(row.label)}</span>
              ${author}
            </div>
            ${toggleButton}
          </div>
        </div>`;
        return;
      }
      if (row.kind === 'folder') {
        const { guides, paddingLeft } = rowIndent(row);
        html += `<div class="timeline-row folder-row${selected}" data-node-id="${esc(row.id)}" data-kind="folder" data-owner-id="${esc(row.ownerId || repo.id)}" tabindex="0">
          ${rail}${guides}
          <div class="tree-content" style="padding-left:${paddingLeft}px">
            <span class="twisty${row.expanded ? ' open' : ''}">${ICONS.chevron}</span>
            <span class="file-icon folder-icon">${renderIconDescriptor(row.folderIcon, row.expanded ? (ICONS.folderOpened || ICONS.repo) : ICONS.repo)}</span>
            <span class="label">${esc(row.label)}</span>
          </div>
        </div>`;
        return;
      }
      if (row.kind === 'file') {
        const { guides, paddingLeft } = rowIndent(row);
        const code = (row.status || 'M').charAt(0);
        const tone = ['added', 'modified', 'deleted'].includes(row.tone) ? row.tone : '';
        // 修改文件行只保留 Open File 和 Revert 两个行内图标；不可用的动作以禁用外观呈现。
        const actions = iconButton('openFile', 'Open File', ICONS.openFile, row.canOpen ? '' : 'disabled')
          + iconButton('revertFile', 'Revert', ICONS.revert, row.canRevert ? '' : 'disabled');
        html += `<div class="timeline-row file-row${tone ? ` tone-${tone}` : ''}${selected}" data-node-id="${esc(row.id)}" data-kind="file" tabindex="0" title="${esc(row.tooltip || row.label)}">
          ${rail}${guides}
          <div class="tree-content" style="padding-left:${paddingLeft}px">
            <span class="file-icon">${renderIconDescriptor(row.fileIcon, ICONS.file)}</span>
            <span class="label">${esc(row.label)}</span>
            <span class="file-actions">${actions}</span>
            <span class="status status-${esc(code)}">${esc(code)}</span>
          </div>
        </div>`;
        return;
      }
      const { paddingLeft } = rowIndent(row);
      html += `<div class="timeline-row notice-row">
        ${rail}
        <div class="timeline-main" style="padding-left:${Math.max(0, paddingLeft - 22)}px">
          ${row.loading ? spinner() : ''}${esc(row.label)}
        </div>
      </div>`;
    });
    html += '</div>';
    return html;
  }

  function treeGuides(depth) {
    let html = '';
    for (let level = 1; level < depth; level++) {
      const x = TREE_BASE + (level - 1) * INDENT_STEP + 8;
      html += `<span class="tree-guide" style="left:${x}px"></span>`;
    }
    return html;
  }

  function rowIndent(row) {
    const depth = row.indent || 1;
    return { guides: treeGuides(depth), paddingLeft: TREE_BASE + (depth - 1) * INDENT_STEP };
  }

  function render() {
    let html = '';
    const hasRepos = state.branches.some(branch => branch.repos && branch.repos.length);
    if (state.emptyMessage && !hasRepos && !(state.issues && state.issues.length)) {
      html += `<div class="empty-state">${esc(state.emptyMessage)}</div>`;
    } else {
      html += (state.branches || []).map(branch => renderBranch(branch)).join('');
      html += (state.issues || []).map(issue =>
        `<div class="issue-row"><span class="issue-icon">${ICONS.info}</span><span>${esc(issue.label)}</span></div>`).join('');
    }
    renderTree(app, html);
  }

  function rowNodeId(element) {
    const row = element.closest('[data-node-id]');
    return row ? row.dataset.nodeId : undefined;
  }

  app.addEventListener('click', event => {
    menu.close();
    const actionElement = event.target.closest('[data-action]');
    if (actionElement) {
      event.stopPropagation();
      const action = actionElement.dataset.action;
      const nodeId = rowNodeId(actionElement);
      if (!nodeId) { return; }
      if (action === 'toggleCommitTree') {
        post({ type: 'select', id: nodeId });
        post({ type: 'toggleCommitTree', id: nodeId });
      } else if (action === 'openFile') {
        post({ type: 'openFile', id: nodeId });
      } else if (action === 'revertFile') {
        post({ type: 'revertFile', id: nodeId });
      } else if (action === 'repoAction') {
        post({ type: 'repoAction', command: actionElement.dataset.command, id: nodeId });
      }
      return;
    }
    const row = event.target.closest('[data-node-id]');
    if (!row) { return; }
    const id = row.dataset.nodeId;
    const kind = row.dataset.kind;
    if (kind === 'branch') {
      post({ type: 'toggleBranch', id });
    } else if (kind === 'repo') {
      post({ type: 'activateRepo', id });
    } else if (kind === 'commit') {
      post({ type: 'select', id });
      post({ type: 'toggleCommit', id });
    } else if (kind === 'folder') {
      post({ type: 'toggleFolder', folderId: id, ownerId: row.dataset.ownerId });
    } else if (kind === 'file') {
      post({ type: 'openDiff', id, layout: 'sideBySide' });
    } else {
      post({ type: 'select', id });
    }
  });

  app.addEventListener('contextmenu', event => {
    const row = event.target.closest('[data-node-id]');
    if (!row) { return; }
    event.preventDefault();
    menu.close();
    // 修改文件行不提供任何右键菜单，同时阻止 Webview 默认的剪切、复制、粘贴菜单。
    if (row.dataset.kind === 'file') { return; }
    const id = row.dataset.nodeId;
    post({ type: 'contextMenu', id, x: event.clientX, y: event.clientY });
  });

  bindRowKeyboardActivation(app);

  onHostMessage(message => {
    if (message.type === 'state') {
      state = message.state || state;
      render();
    } else if (message.type === 'contextMenu') {
      if (message.nodeId) { menu.show(message.x, message.y, message.items, message.nodeId); }
    } else if (message.type === 'iconFonts') {
      let style = document.getElementById('file-icon-font');
      const fonts = Array.isArray(message.fonts) ? message.fonts.filter(font => font && /^[a-z0-9-]+$/i.test(font.family || '')) : [];
      if (!fonts.length) {
        if (style) { style.remove(); }
        document.documentElement.style.removeProperty('--file-icon-font');
        document.documentElement.style.removeProperty('--file-icon-font-size');
        return;
      }
      if (!style) {
        style = document.createElement('style');
        style.id = 'file-icon-font';
        document.head.appendChild(style);
      }
      style.textContent = fonts.map(font =>
        `@font-face{font-family:'${font.family}';src:url("${font.src}") format("${font.format}");font-weight:${font.weight || 'normal'};font-style:${font.style || 'normal'};font-display:block;}`).join('');
      const primary = fonts[0];
      const themeSize = typeof primary.size === 'string' && /^\d+(?:\.\d+)?(?:%|em|rem|px)$/i.test(primary.size.trim()) ? primary.size.trim() : '150%';
      document.documentElement.style.setProperty('--file-icon-font', `'${primary.family}'`);
      document.documentElement.style.setProperty('--file-icon-font-size', themeSize);
    }
  });

  render();
  post({ type: 'ready' });
})();
