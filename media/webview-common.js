(function () {
  const vscode = acquireVsCodeApi();

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function post(message) {
    vscode.postMessage(message);
  }

  // 所有界面图标都复用从 @vscode/codicons 打包的官方 VS Code Codicon 字体。
  function codicon(name, className) {
    return '<span class="codicon codicon-' + name + (className ? ' ' + className : '') + '" aria-hidden="true"></span>';
  }

  function iconMarkup(spec) {
    const parts = String(spec || '').split('~');
    return codicon(parts[0], parts[1] === 'spin' ? 'codicon-modifier-spin' : '');
  }

  function iconButton(action, title, icon, extra, className) {
    const classes = 'icon-btn' + (className ? ' ' + className : '');
    return `<button class="${classes}" type="button" data-action="${action}" title="${esc(title)}" aria-label="${esc(title)}" ${extra || ''}>${icon}</button>`;
  }

  const SPINNER = '<span class="spinner codicon codicon-loading codicon-modifier-spin" aria-hidden="true"></span>';

  function spinner() {
    return SPINNER;
  }

  function loadingState(label) {
    return `<div class="loading-state">${SPINNER}${esc(label)}</div>`;
  }

  function bannerMarkup(banner) {
    return banner ? `<div class="banner ${esc(banner.kind)}">${esc(banner.text)}</div>` : '';
  }

  function repoErrorMarkup(error) {
    return error ? `<div class="error-box repo-error">${esc(error)}</div>` : '';
  }

  function createContextMenu() {
    let active;
    const offsetX = 8;
    const offsetY = 4;
    const close = () => {
      if (!active) { return; }
      active.el.remove();
      active = undefined;
    };
    const show = (x, y, items, nodeId) => {
      close();
      if (!items || !items.length) { return; }
      const menu = document.createElement('div');
      menu.className = 'context-menu';
      menu.setAttribute('role', 'menu');
      menu.dataset.nodeId = nodeId;
      for (const item of items) {
        const entry = document.createElement('div');
        entry.className = 'menu-item' + (item.enabled ? '' : ' disabled') + (item.danger ? ' danger' : '');
        entry.setAttribute('role', 'menuitem');
        entry.setAttribute('aria-disabled', item.enabled ? 'false' : 'true');
        entry.dataset.command = item.id;
        entry.textContent = item.label;
        if (item.enabled) {
          entry.addEventListener('click', event => {
            event.stopPropagation();
            post({ type: 'menuAction', command: item.id, id: nodeId });
            close();
          });
        }
        menu.appendChild(entry);
        if (item.separatorAfter) {
          const separator = document.createElement('div');
          separator.className = 'menu-separator';
          separator.setAttribute('role', 'separator');
          menu.appendChild(separator);
        }
      }
      const availableRight = window.innerWidth - (x + offsetX) - 4;
      const widthLimit = Math.max(120, Math.min(340, availableRight));
      menu.style.minWidth = `${Math.min(210, widthLimit)}px`;
      menu.style.maxWidth = `${widthLimit}px`;
      document.body.appendChild(menu);
      const rect = menu.getBoundingClientRect();
      const left = Math.max(4, Math.min(x + offsetX, window.innerWidth - rect.width - 4));
      const top = Math.max(4, Math.min(y + offsetY, window.innerHeight - rect.height - 4));
      menu.style.left = `${left}px`;
      menu.style.top = `${top}px`;
      active = { el: menu, nodeId };
    };
    document.addEventListener('click', event => {
      if (active && !event.target.closest('.context-menu')) { close(); }
    }, true);
    window.addEventListener('keydown', event => { if (event.key === 'Escape') { close(); } });
    window.addEventListener('blur', close);
    window.addEventListener('resize', close);
    return { show, close };
  }

  function onHostMessage(handler) {
    window.addEventListener('message', event => {
      const message = event.data;
      if (!message || typeof message !== 'object') { return; }
      handler(message);
    });
  }

  function renderTree(root, html) {
    const scrollY = window.scrollY;
    root.innerHTML = html;
    if (typeof window.scrollTo === 'function') { window.scrollTo(0, scrollY); }
  }

  function bindRowKeyboardActivation(root) {
    root.addEventListener('keydown', event => {
      if (event.key !== 'Enter' && event.key !== ' ') { return; }
      const row = event.target.closest('[data-node-id]');
      if (!row) { return; }
      event.preventDefault();
      row.click();
    });
  }

  window.SuperCatWebview = Object.freeze({
    esc, post, codicon, iconMarkup, iconButton, spinner, loadingState, bannerMarkup, repoErrorMarkup, createContextMenu,
    onHostMessage, renderTree, bindRowKeyboardActivation
  });
})();
