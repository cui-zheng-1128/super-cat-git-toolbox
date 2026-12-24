(function () {
  const { esc, post, codicon, spinner, loadingState, bannerMarkup, repoErrorMarkup, onHostMessage } = window.SuperCatWebview;
  const root = document.getElementById('app');
  const BRANCH_ICON = codicon('git-branch');

  let requestCounter = 0;
  const state = {
    repos: [],
    activeRepoId: undefined,
    cache: {},
    selected: new Map(),
    anchorKey: undefined,
    progress: new Map(),
    query: '',
    pulling: false,
    refreshingRepos: true,
    repoError: undefined,
    banner: undefined
  };

  function keyOf(repoId, remote, name) {
    return JSON.stringify([repoId, remote, name]);
  }

  function findBranch(repoId, key) {
    const entry = state.cache[repoId];
    if (!entry) { return undefined; }
    return (entry.branches || []).find(branch => keyOf(repoId, branch.remote, branch.name) === key);
  }

  function selectedFor(repoId) {
    let count = 0;
    for (const target of state.selected.values()) {
      if (target.repoId === repoId) { count++; }
    }
    return count;
  }

  function clearSelectedFor(repoId) {
    let changed = false;
    for (const [key, target] of [...state.selected.entries()]) {
      if (target.repoId === repoId) { state.selected.delete(key); changed = true; }
    }
    return changed;
  }

  function markPulledBranches(repoId, branches) {
    for (const branch of branches) {
      const progress = state.progress.get(keyOf(repoId, branch.remote, branch.name));
      if (progress && progress.status === 'done') { branch.local = true; }
    }
    return branches;
  }

  function ensureEntry(repoId) {
    if (!state.cache[repoId]) {
      state.cache[repoId] = {
        branches: [], errors: [], total: 0, page: 0, pageSize: 20, hasMore: false, query: '',
        loaded: false, loading: false, refreshing: false, loadingMore: false, pendingRequestId: 0
      };
    }
    return state.cache[repoId];
  }

  function nextRequestId(entry) {
    entry.pendingRequestId = ++requestCounter;
    return entry.pendingRequestId;
  }

  function sendBranchesRequest(repoId, query, page, refresh, requestId) {
    const entry = ensureEntry(repoId);
    post({ type: 'loadBranches', repoId, query, page, pageSize: entry.pageSize, refresh: !!refresh, requestId });
  }

  function loadBranches(repoId, query, page, refresh) {
    const entry = ensureEntry(repoId);
    const requestId = nextRequestId(entry);
    if (page === 1) {
      const keepVisible = entry.loaded && entry.query === query && entry.branches.length > 0;
      if (keepVisible) {
        // 已加载的分支继续显示，只向宿主同步期间新出现的分支。
        entry.refreshing = true;
        entry.loading = false;
      } else {
        state.anchorKey = undefined;
        entry.loading = true;
        entry.refreshing = false;
        entry.branches = [];
        entry.errors = [];
        entry.total = 0;
        entry.page = 0;
        entry.hasMore = false;
        entry.loaded = false;
      }
      entry.loadingMore = false;
      entry.query = query;
    } else {
      entry.loadingMore = true;
      entry.errors = [];
    }
    render();
    sendBranchesRequest(repoId, query, page, refresh, requestId);
  }

  function scheduleSearch(repoId, query) {
    const entry = ensureEntry(repoId);
    const requestId = nextRequestId(entry);
    entry.loading = true;
    entry.refreshing = false;
    entry.loadingMore = false;
    entry.branches = [];
    entry.errors = [];
    entry.total = 0;
    entry.page = 0;
    entry.hasMore = false;
    entry.query = query;
    entry.loaded = false;
    render(true);
    clearTimeout(state.searchTimer);
    state.searchTimer = setTimeout(() => {
      const current = state.cache[repoId];
      if (!current || current.pendingRequestId !== requestId) { return; }
      sendBranchesRequest(repoId, query, 1, false, requestId);
    }, 300);
  }

  function render(focusSearch) {
    const repos = state.repos || [];
    const active = repos.find(repo => repo.id === state.activeRepoId);
    const entry = active ? state.cache[active.id] : undefined;
    const branches = entry ? (entry.branches || []) : [];
    const queryText = state.query.trim().toLowerCase();

    const repoHtml = repos.map(repo => {
      const count = selectedFor(repo.id);
      const activeClass = repo.id === state.activeRepoId ? ' active' : '';
      return `<button type="button" class="repo-item${activeClass}" data-repo-id="${esc(repo.id)}" title="${esc(repo.root)}">
        <span class="repo-copy">
          <span class="repo-name">${esc(repo.name)}</span>
          ${repo.branch ? `<span class="repo-current">${esc(repo.branch)}</span>` : ''}
        </span>
        ${count ? `<span class="repo-count">${count}</span>` : ''}
      </button>`;
    }).join('');

    let branchHtml = '';
    if (!active) {
      branchHtml = '<div class="empty-state">Select a repository to view its remote branches.</div>';
    } else if (!entry || (!entry.loaded && !entry.loading && !entry.refreshing)) {
      branchHtml = '<div class="empty-state">Select a repository to view its remote branches.</div>';
    } else if (!entry.loaded) {
      branchHtml = loadingState('Loading remote branches…');
    } else if (!branches.length) {
      branchHtml = `<div class="empty-state">${queryText ? 'No branches match your search.' : 'No remote branches found.'}</div>`;
    } else {
      branchHtml = branches.map((branch, index) => {
        const key = keyOf(active.id, branch.remote, branch.name);
        const selected = state.selected.has(key);
        const progress = state.progress.get(key);
        const unavailable = branch.local || state.pulling;
        const progressHtml = progress
          ? `<span class="progress ${esc(progress.status)}">${progress.status === 'running' ? 'Pulling…' : progress.status === 'done' ? 'Pulled' : esc(progress.error || 'Failed')}</span>`
          : '';
        const updated = branch.updatedAt ? new Date(branch.updatedAt * 1000).toLocaleString() : '';
        const tip = branch.local ? 'Already exists locally.'
          : `Pull ${branch.remote}/${branch.name}${updated ? `\nLast updated: ${updated}` : ''}`;
        return `<div class="branch-item${selected ? ' selected' : ''}${branch.local ? ' local' : ''}${progress ? ` ${esc(progress.status)}` : ''}" role="option" aria-selected="${selected ? 'true' : 'false'}" tabindex="${unavailable ? '-1' : '0'}" data-branch-key="${esc(key)}" data-branch-index="${index}" title="${esc(tip)}">
          <span class="branch-icon" aria-hidden="true">${BRANCH_ICON}</span>
          <span class="branch-name">${esc(branch.name)}</span>
          ${progressHtml}
          ${branch.local ? '<span class="pill local">local</span>' : ''}
          <span class="pill remote">${esc(branch.remote)}</span>
        </div>`;
      }).join('');
    }

    const moreHtml = active && entry && entry.loaded && !entry.loading && !entry.refreshing && entry.hasMore
      ? `<div class="branch-more"><button type="button" class="secondary" data-action="load-more" ${state.pulling || entry.loadingMore ? 'disabled' : ''}>${entry.loadingMore ? 'Loading…' : `Load more (${entry.branches.length} of ${entry.total})`}</button></div>`
      : '';
    const countText = active && entry && entry.loaded ? ` · ${entry.total}` : '';
    const errorsHtml = entry && entry.errors && entry.errors.length
      ? `<div class="error-box">${entry.errors.map(error => `<div>${esc(error)}</div>`).join('')}</div>` : '';
    const selectedRepos = new Set([...state.selected.values()].map(target => target.repoId));
    const summary = state.selected.size
      ? `${state.selected.size} branch${state.selected.size === 1 ? '' : 'es'} in ${selectedRepos.size} repositor${selectedRepos.size === 1 ? 'y' : 'ies'}`
      : 'Select branches to pull.';
    const repoHtmlOrState = state.refreshingRepos && !repos.length
      ? loadingState('Loading local repositories…')
      : repoHtml || `<div class="empty-state">${state.repoError ? 'Could not load local repositories. Reload to retry.' : 'No Git worktrees found. Reload to rescan.'}</div>`;
    const repoErrorHtml = repoErrorMarkup(state.repoError);
    const busy = !!(entry && (entry.loading || entry.refreshing));
    const clearAllDisabled = state.pulling || !state.selected.size;
    const clearActiveDisabled = state.pulling || !active || !selectedFor(active.id);

    root.innerHTML = `
      <div class="page">
        <header class="page-header">
          <div>
            <h1>Pull remote branch</h1>
            <p>Pull branches into local tracking branches without checkout.</p>
          </div>
          <button type="button" class="secondary reload-button" data-action="reload" ${state.pulling || state.refreshingRepos ? 'disabled' : ''}>${state.refreshingRepos ? 'Reloading…' : 'Reload'}</button>
        </header>
        ${bannerMarkup(state.banner)}
        <main class="layout">
          <aside class="repos-pane">
            <div class="pane-title">
              <span class="pane-heading">Local repositories <span class="pane-count">${repos.length}</span></span>
              <button type="button" class="link-button pane-clear" data-action="clear-all" title="Clear selections in all repositories" aria-label="Clear selections in all repositories" ${clearAllDisabled ? 'disabled' : ''}>Clear</button>
            </div>
            ${repoErrorHtml}
            <div class="repo-list">${repoHtmlOrState}</div>
          </aside>
          <section class="branches-pane">
            <div class="branches-header">
              <div class="pane-title">
                <span class="pane-heading">${active ? `Remote branches · ${esc(active.name)}${countText}` : 'Remote branches'}</span>
                <span class="pane-actions">${busy ? `<span class="branch-loading" title="Loading remote branches">${spinner()}</span>` : ''}<button type="button" class="link-button pane-clear" data-action="clear-active" title="Clear selections in this repository" aria-label="Clear selections in this repository" ${clearActiveDisabled ? 'disabled' : ''}>Clear</button></span>
              </div>
              <input class="search-input pull-search" type="search" spellcheck="false" placeholder="Search branch names" aria-label="Search remote branch names" value="${esc(state.query)}" ${active ? '' : 'disabled'}>
            </div>
            ${errorsHtml}
            <div class="branch-list" role="listbox" aria-multiselectable="true">${branchHtml}</div>
            ${moreHtml}
          </section>
        </main>
        <footer class="page-footer">
          <span class="selection-summary">${esc(summary)}</span>
          <button type="button" class="pull-button" data-action="pull" ${state.pulling || !state.selected.size ? 'disabled' : ''}>${state.pulling ? 'Pulling…' : 'Confirm'}</button>
        </footer>
      </div>`;

    if (focusSearch) {
      const input = root.querySelector('.pull-search');
      if (input) { input.focus(); input.setSelectionRange(input.value.length, input.value.length); }
    }
  }

  function selectBranchItem(repoId, key, index, ctrlKey, metaKey, shiftKey) {
    const entry = state.cache[repoId];
    const branch = findBranch(repoId, key);
    if (!entry || !branch || branch.local || state.pulling || !Number.isInteger(index)) { return false; }
    const select = targetKey => {
      const target = findBranch(repoId, targetKey);
      if (target && !target.local) { state.selected.set(targetKey, { repoId, remote: target.remote, name: target.name }); }
    };
    const additive = ctrlKey || metaKey;
    if (shiftKey && state.anchorKey) {
      const anchorIndex = entry.branches.findIndex(item => keyOf(repoId, item.remote, item.name) === state.anchorKey);
      if (anchorIndex >= 0) {
        if (!additive) { clearSelectedFor(repoId); }
        const start = Math.min(anchorIndex, index);
        const end = Math.max(anchorIndex, index);
        for (let position = start; position <= end; position++) {
          const item = entry.branches[position];
          if (item && !item.local) { select(keyOf(repoId, item.remote, item.name)); }
        }
      }
    } else if (additive) {
      if (state.selected.has(key)) { state.selected.delete(key); }
      else { select(key); }
      state.anchorKey = key;
    } else {
      clearSelectedFor(repoId);
      select(key);
      state.anchorKey = key;
    }
    return true;
  }

  root.addEventListener('click', event => {
    const repoButton = event.target.closest('[data-repo-id]');
    if (repoButton) {
      const repoId = repoButton.dataset.repoId;
      if (state.pulling) { return; }
      if (state.activeRepoId !== repoId) {
        state.activeRepoId = repoId;
        state.query = '';
        state.anchorKey = undefined;
        clearTimeout(state.searchTimer);
      }
      const query = state.query.trim();
      const entry = state.cache[repoId];
      if (!entry || (!entry.loaded && !entry.loading) || entry.query !== query) {
        loadBranches(repoId, query, 1, true);
      } else {
        render();
        if (entry.loaded && !entry.loading && !entry.refreshing && !entry.loadingMore) {
          // 已经加载过的仓库保留现有列表，只在后台同步期间新出现的分支。
          loadBranches(repoId, query, 1, true);
        }
      }
      return;
    }
    const branchButton = event.target.closest('.branch-item');
    if (branchButton) {
      const repoId = state.activeRepoId;
      if (repoId && selectBranchItem(repoId, branchButton.dataset.branchKey, Number(branchButton.dataset.branchIndex), event.ctrlKey, event.metaKey, event.shiftKey)) {
        render();
      }
      return;
    }
    const action = event.target.closest('[data-action]');
    if (!action || action.disabled) { return; }
    const name = action.dataset.action;
    if (name === 'clear-all' && !state.pulling) {
      if (state.selected.size) {
        state.selected.clear();
        state.anchorKey = undefined;
        render();
      }
    } else if (name === 'clear-active' && !state.pulling) {
      const repoId = state.activeRepoId;
      if (repoId && clearSelectedFor(repoId)) {
        state.anchorKey = undefined;
        render();
      }
    } else if (name === 'reload' && !state.pulling && !state.refreshingRepos) {
      clearTimeout(state.searchTimer);
      state.banner = undefined;
      state.repoError = undefined;
      state.refreshingRepos = true;
      render();
      post({ type: 'reloadRepos' });
    } else if (name === 'load-more' && !state.pulling) {
      const repoId = state.activeRepoId;
      const entry = repoId ? state.cache[repoId] : undefined;
      if (repoId && entry && entry.loaded && entry.hasMore && !entry.loading && !entry.refreshing && !entry.loadingMore) {
        loadBranches(repoId, entry.query, entry.page + 1, false);
      }
    } else if (name === 'pull' && !state.pulling && state.selected.size) {
      state.pulling = true;
      state.banner = undefined;
      state.progress.clear();
      render();
      post({ type: 'pull', targets: [...state.selected.values()] });
    }
  });

  root.addEventListener('input', event => {
    if (!event.target.classList.contains('pull-search')) { return; }
    state.query = event.target.value;
    const repoId = state.activeRepoId;
    if (repoId) { scheduleSearch(repoId, state.query.trim()); }
    else { render(true); }
  });

  root.addEventListener('keydown', event => {
    const item = event.target.closest && event.target.closest('.branch-item');
    if (!item || (event.key !== ' ' && event.key !== 'Enter' && event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) { return; }
    const repoId = state.activeRepoId;
    if (!repoId) { return; }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const items = [...root.querySelectorAll('.branch-item')].filter(element => element.tabIndex === 0);
      const current = items.indexOf(item);
      const next = items[Math.max(0, Math.min(items.length - 1, current + (event.key === 'ArrowDown' ? 1 : -1)))];
      if (next) { next.focus(); }
      return;
    }
    event.preventDefault();
    if (selectBranchItem(repoId, item.dataset.branchKey, Number(item.dataset.branchIndex), event.ctrlKey || event.metaKey, false, event.shiftKey)) {
      render();
    }
  });

  onHostMessage(message => {
    if (message.type === 'reposLoading') {
      state.refreshingRepos = true;
      state.repoError = undefined;
      render();
    } else if (message.type === 'reposError') {
      state.refreshingRepos = false;
      state.repoError = typeof message.error === 'string' && message.error ? message.error : 'Could not load local repositories.';
      render();
    } else if (message.type === 'repos') {
      state.refreshingRepos = false;
      state.repoError = undefined;
      state.repos = Array.isArray(message.repos) ? message.repos : [];
      const ids = new Set(state.repos.map(repo => repo.id));
      for (const key of Object.keys(state.cache)) { if (!ids.has(key)) { delete state.cache[key]; } }
      for (const [key, target] of [...state.selected.entries()]) { if (!ids.has(target.repoId)) { state.selected.delete(key); } }
      if (message.refreshed) {
        clearTimeout(state.searchTimer);
        for (const key of [...state.progress.keys()]) {
          const target = JSON.parse(key);
          if (!ids.has(target[0])) { state.progress.delete(key); }
        }
        state.anchorKey = undefined;
      }
      if (!ids.has(state.activeRepoId)) {
        state.activeRepoId = undefined;
        state.query = '';
      }
      if (!state.activeRepoId && state.repos.length) {
        // 打开页面或重新扫描后自动选中第一个仓库，立即开始加载远程分支。
        state.activeRepoId = state.repos[0].id;
        state.query = '';
        state.anchorKey = undefined;
        clearTimeout(state.searchTimer);
        loadBranches(state.activeRepoId, '', 1, true);
        return;
      }
      render();
      if (message.refreshed && state.activeRepoId && !state.pulling) {
        const entry = state.cache[state.activeRepoId];
        if (!entry || !entry.loadingMore) {
          loadBranches(state.activeRepoId, state.query.trim(), 1, true);
        }
      }
    } else if (message.type === 'branches') {
      const repoId = message.repoId;
      const entry = state.cache[repoId];
      if (!entry) { return; }
      if (message.requestId !== undefined && entry.pendingRequestId !== message.requestId) { return; }
      const incoming = markPulledBranches(repoId, Array.isArray(message.branches) ? message.branches : []);
      const errors = Array.isArray(message.errors) ? message.errors : [];
      const partial = message.partial === true;
      const isAppend = !partial && typeof message.page === 'number' && message.page > 1 && entry.branches.length > 0 && entry.query === (message.query || entry.query);
      if (!partial) {
        entry.loading = false;
        entry.refreshing = false;
        entry.loadingMore = false;
      }
      entry.errors = errors;
      if (typeof message.query === 'string') { entry.query = message.query; }
      if (isAppend) {
        const existing = new Set(entry.branches.map(branch => keyOf(repoId, branch.remote, branch.name)));
        entry.branches = entry.branches.concat(incoming.filter(branch => !existing.has(keyOf(repoId, branch.remote, branch.name))));
        entry.loaded = true;
        if (incoming.length || !errors.length) {
          entry.page = typeof message.page === 'number' ? message.page : entry.page;
          entry.total = typeof message.total === 'number' ? message.total : entry.total;
          entry.hasMore = !!message.hasMore;
        }
      } else if (partial) {
        // 中间结果先把已探测到的分支显示出来，提交元数据补齐后由最终结果替换并重新排序。
        entry.hasMore = false;
        if (incoming.length) {
          entry.branches = incoming;
          entry.page = typeof message.page === 'number' ? message.page : 1;
          entry.total = typeof message.total === 'number' ? message.total : incoming.length;
          entry.loaded = true;
        }
      } else {
        entry.branches = incoming;
        entry.page = typeof message.page === 'number' ? message.page : 1;
        entry.total = typeof message.total === 'number' ? message.total : incoming.length;
        entry.hasMore = !!message.hasMore;
        entry.loaded = true;
      }
      if (typeof message.pageSize === 'number') { entry.pageSize = message.pageSize; }
      if (state.anchorKey && !entry.branches.some(branch => keyOf(repoId, branch.remote, branch.name) === state.anchorKey)) { state.anchorKey = undefined; }
      for (const [key, target] of [...state.selected.entries()]) {
        if (target.repoId !== repoId) { continue; }
        const branch = incoming.find(item => item.remote === target.remote && item.name === target.name);
        if (branch && branch.local) { state.selected.delete(key); }
      }
      render();
    } else if (message.type === 'pullProgress') {
      const key = keyOf(message.repoId, message.remote, message.name);
      state.progress.set(key, { status: message.status, error: message.error });
      if (message.status === 'done') {
        state.selected.delete(key);
        const entry = state.cache[message.repoId];
        const branch = entry && entry.branches.find(item => item.remote === message.remote && item.name === message.name);
        if (branch) { branch.local = true; }
      }
      render();
    } else if (message.type === 'pullFinished') {
      state.pulling = false;
      const completed = Array.isArray(message.completed) ? message.completed : [];
      const failed = Array.isArray(message.failed) ? message.failed : [];
      state.banner = failed.length
        ? { kind: completed.length ? 'partial' : 'error', text: `Pulled ${completed.length}, ${failed.length} failed: ${failed.map(item => `${item.name} (${item.error})`).join('; ')}` }
        : { kind: 'success', text: `Pulled ${completed.length} branch${completed.length === 1 ? '' : 'es'}.` };
      render();
    }
  });

  render();
  post({ type: 'ready' });
})();
