(function () {
  const {
    esc, post, codicon, iconMarkup, iconButton, spinner, createContextMenu,
    onHostMessage, renderTree, bindRowKeyboardActivation
  } = window.SuperCatWebview;
  const app = document.getElementById('app');
  const menu = createContextMenu();
  // 水平缩进与本地分支视图保持一致：依次对应分支图标、仓库图标、提交圆点和变更文件图标。
  const ROW_PADDING = { repo: 2, pr: 30, workflow: 32, run: 54 };

  const ICONS = {
    folder: codicon('folder'),
    folderOpened: codicon('folder-opened'),
    chevron: codicon('chevron-right'),
    expandAll: codicon('expand-all'),
    collapseAll: codicon('collapse-all'),
    info: codicon('info'),
    refresh: codicon('refresh')
  };

  let state = { rows: [], message: '' };

  function paddingFor(row) {
    if (Object.prototype.hasOwnProperty.call(ROW_PADDING, row.kind)) { return ROW_PADDING[row.kind]; }
    const depth = Math.max(0, Number(row.depth) || 0);
    if (depth <= 1) { return ROW_PADDING.pr; }
    return depth === 2 ? ROW_PADDING.workflow : ROW_PADDING.run;
  }

  function toneClass(tone) {
    return tone ? ' tone-' + tone : '';
  }

  function rowLabel(row) {
    return `<span class="label">${esc(row.label)}</span>${row.description ? `<span class="description">${esc(row.description)}</span>` : ''}`;
  }

  function renderRepo(row) {
    const expanded = !!row.expanded;
    const icon = row.icon === 'folder-opened' ? ICONS.folderOpened : ICONS.folder;
    return `<div class="row repo-row${expanded ? ' expanded' : ''}" role="treeitem" aria-expanded="${expanded}" data-node-id="${esc(row.id)}" data-kind="repo" tabindex="0" title="${esc(row.tooltip || row.label)}">
      <div class="tree-content" style="padding-left:${paddingFor(row)}px">
        <span class="twisty${expanded ? ' open' : ''}">${ICONS.chevron}</span>
        <span class="repo-icon">${icon}</span>
        ${rowLabel(row)}
      </div>
    </div>`;
  }

  function refreshAction(row, action, title) {
    return row.refreshing
      ? `<span class="row-refreshing" aria-label="${esc(title)}">${spinner()}</span>`
      : iconButton(action, title, ICONS.refresh);
  }

  function renderPull(row) {
    const expanded = !!row.expanded;
    const toggleTitle = row.groupsExpanded ? 'Collapse Workflows' : 'Expand Workflows';
    const toggleIcon = row.groupsExpanded ? ICONS.collapseAll : ICONS.expandAll;
    const actions = expanded && row.hasGroups
      ? iconButton('togglePullGroups', toggleTitle, toggleIcon, `data-expand="${row.groupsExpanded ? 'false' : 'true'}"`)
        + refreshAction(row, 'refreshPull', 'Refresh Workflows')
      : '';
    return `<div class="row pr-row${toneClass(row.tone)}${expanded ? ' expanded' : ''}" role="treeitem" aria-expanded="${expanded}" data-node-id="${esc(row.id)}" data-kind="pr" tabindex="0" title="${esc(row.tooltip || row.label)}">
      <div class="tree-content" style="padding-left:${paddingFor(row)}px">
        <span class="pr-icon">${iconMarkup(row.icon || 'git-pull-request')}</span>
        ${rowLabel(row)}
        ${actions ? `<span class="row-actions">${actions}</span>` : ''}
      </div>
    </div>`;
  }

  function renderWorkflow(row) {
    const expanded = !!row.expanded;
    const refresh = expanded ? refreshAction(row, 'refreshWorkflow', 'Refresh Runs') : '';
    return `<div class="row workflow-row${expanded ? ' expanded' : ''}" role="treeitem" aria-expanded="${expanded}" data-node-id="${esc(row.id)}" data-kind="workflow" tabindex="0" title="${esc(row.tooltip || row.label)}">
      <div class="tree-content" style="padding-left:${paddingFor(row)}px">
        <span class="twisty${expanded ? ' open' : ''}">${ICONS.chevron}</span>
        ${rowLabel(row)}
        ${refresh ? `<span class="row-actions">${refresh}</span>` : ''}
      </div>
    </div>`;
  }

  function renderRun(row) {
    return `<div class="row run-row${toneClass(row.tone)}" role="treeitem" data-node-id="${esc(row.id)}" data-kind="run" tabindex="0" title="${esc(row.tooltip || row.label)}">
      <div class="tree-content" style="padding-left:${paddingFor(row)}px">
        <span class="run-icon">${iconMarkup(row.icon || 'circle-slash')}</span>
        ${rowLabel(row)}
      </div>
    </div>`;
  }

  function renderNotice(row) {
    const icon = row.loading
      ? spinner()
      : `<span class="notice-icon">${iconMarkup(row.icon || 'info')}</span>`;
    return `<div class="row notice-row" role="treeitem" data-node-id="${esc(row.id)}" data-kind="notice" title="${esc(row.tooltip || row.label)}">
      <div class="tree-content" style="padding-left:${paddingFor(row)}px">
        ${icon}
        <span class="notice-label">${esc(row.label)}</span>
      </div>
    </div>`;
  }

  function renderRow(row) {
    if (row.kind === 'repo') { return renderRepo(row); }
    if (row.kind === 'pr') { return renderPull(row); }
    if (row.kind === 'workflow') { return renderWorkflow(row); }
    if (row.kind === 'run') { return renderRun(row); }
    return renderNotice(row);
  }

  function render() {
    let html = '';
    if (state.message) { html += `<div class="view-message">${esc(state.message)}</div>`; }
    html += (state.rows || []).map(row => renderRow(row)).join('');
    renderTree(app, html);
  }

  app.addEventListener('click', event => {
    menu.close();
    const actionElement = event.target.closest('[data-action]');
    if (actionElement) {
      event.stopPropagation();
      const row = actionElement.closest('[data-node-id]');
      if (!row) { return; }
      if (actionElement.dataset.action === 'togglePullGroups') {
        post({ type: 'togglePullGroups', id: row.dataset.nodeId, expand: actionElement.dataset.expand === 'true' });
      } else if (actionElement.dataset.action === 'refreshPull') {
        post({ type: 'refreshPull', id: row.dataset.nodeId });
      } else if (actionElement.dataset.action === 'refreshWorkflow') {
        post({ type: 'refreshWorkflow', id: row.dataset.nodeId });
      }
      return;
    }
    const row = event.target.closest('[data-node-id]');
    if (!row) { return; }
    const id = row.dataset.nodeId;
    const kind = row.dataset.kind;
    if (kind === 'repo') {
      post({ type: 'activateRepo', id });
    } else if (kind === 'pr') {
      post({ type: 'activatePull', id });
    } else if (kind === 'workflow') {
      post({ type: 'toggleWorkflow', id });
    } else if (kind === 'run') {
      post({ type: 'openLink', id });
    }
  });

  app.addEventListener('contextmenu', event => {
    event.preventDefault();
    menu.close();
    const row = event.target.closest('[data-node-id]');
    if (!row || row.dataset.kind !== 'pr') { return; }
    menu.show(event.clientX, event.clientY, [
      { id: 'openLink', label: 'View in Web Page', enabled: true }
    ], row.dataset.nodeId);
  });

  bindRowKeyboardActivation(app);

  onHostMessage(message => {
    if (message.type === 'state') {
      state = message.state || state;
      render();
    }
  });

  render();
  post({ type: 'ready' });
})();
