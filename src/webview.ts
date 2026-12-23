import * as vscode from 'vscode';
import type { FileIconDescriptor, FileIconFont } from './fileIcons';
import { buildWebviewHtml, type WebviewPage } from './webviewHtml';
export type { FileIconDescriptor, FileIconFont } from './fileIcons';

export type BranchMenuItem = { id: string; label: string; enabled: boolean; danger?: boolean; separatorAfter?: boolean };
export type NoticeDto = { id: string; label: string; tooltip?: string };

export type TimelineRowDto = {
  id: string;
  kind: 'commit' | 'folder' | 'file' | 'notice';
  label: string;
  description?: string;
  tooltip?: string;
  indent?: number;
  ownerId?: string;
  expanded?: boolean;
  fullyExpanded?: boolean;
  tone?: 'added' | 'modified' | 'deleted';
  commitOid?: string;
  latest?: boolean;
  uncommitted?: boolean;
  current?: boolean;
  status?: string;
  path?: string;
  oldPath?: string;
  untracked?: boolean;
  canOpen?: boolean;
  canRevert?: boolean;
  loading?: boolean;
  fileIcon?: FileIconDescriptor;
  folderIcon?: FileIconDescriptor;
};

export type RepoOutcome = 'success' | 'failure';

export type RepoDto = {
  id: string;
  root: string;
  name: string;
  description?: string;
  current: boolean;
  dirty: boolean;
  upstream: boolean;
  deletable: boolean;
  canCheckout: boolean;
  canPull: boolean;
  expanded: boolean;
  loading: boolean;
  outcome?: RepoOutcome;
  timelineKey?: string;
  folderIcon?: FileIconDescriptor;
  rows: TimelineRowDto[];
};

export type BranchDto = {
  id: string;
  name: string;
  description: string;
  default: boolean;
  hasCurrent: boolean;
  deletable: boolean;
  addable: boolean;
  expanded: boolean;
  repos: RepoDto[];
};

export type BranchesState = {
  defaultBranch: string;
  branches: BranchDto[];
  issues: NoticeDto[];
  selectedId?: string;
  emptyMessage?: string;
};

export type BranchesClientMessage =
  | { type: 'ready' }
  | { type: 'select'; id?: string }
  | { type: 'toggleBranch'; id: string }
  | { type: 'activateRepo'; id: string }
  | { type: 'toggleCommit'; id: string }
  | { type: 'toggleCommitTree'; id: string }
  | { type: 'toggleFolder'; folderId: string; ownerId: string }
  | { type: 'openDiff'; id: string; layout?: 'sideBySide' | 'inline' }
  | { type: 'openFile'; id: string }
  | { type: 'revertFile'; id: string }
  | { type: 'repoAction'; command: 'git.checkout' | 'git.commit' | 'git.rebase' | 'git.pushMenu'; id: string }
  | { type: 'contextMenu'; id: string; x: number; y: number }
  | { type: 'menuAction'; command: string; id: string };

export type BranchesHostMessage =
  | { type: 'state'; state: BranchesState }
  | { type: 'contextMenu'; nodeId: string; x: number; y: number; items: BranchMenuItem[] }
  | { type: 'iconFonts'; fonts: FileIconFont[] };

export type PullRowTone = 'green' | 'red' | 'purple' | 'yellow' | 'muted';

export type PullRowDto = {
  id: string;
  kind: 'repo' | 'pr' | 'workflow' | 'run' | 'notice';
  label: string;
  description?: string;
  tooltip?: string;
  depth: number;
  expanded?: boolean;
  loading?: boolean;
  refreshing?: boolean;
  icon?: string;
  tone?: PullRowTone;
  hasGroups?: boolean;
  groupsExpanded?: boolean;
  loaded?: boolean;
};

export type PullRequestsState = {
  rows: PullRowDto[];
  message?: string;
};

export type PullRequestsClientMessage =
  | { type: 'ready' }
  | { type: 'activateRepo'; id: string }
  | { type: 'activatePull'; id: string }
  | { type: 'toggleWorkflow'; id: string }
  | { type: 'togglePullGroups'; id: string; expand: boolean }
  | { type: 'refreshPull'; id: string }
  | { type: 'refreshWorkflow'; id: string }
  | { type: 'menuAction'; command: string; id: string }
  | { type: 'openLink'; id: string };

export type PullRequestsHostMessage = { type: 'state'; state: PullRequestsState };

// 每个 VS Code 窗口解析各自的 WebviewView；共用的生命周期、状态发送和销毁逻辑集中放在这里。
abstract class StatefulWebviewViewProvider<TState, TClientMessage extends { type: string }> implements vscode.WebviewViewProvider, vscode.Disposable {
  protected view: vscode.WebviewView | undefined;
  private state: TState | undefined;
  private readonly subscriptions = new Set<vscode.Disposable>();

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly messageHandler: (message: TClientMessage) => void,
    private readonly page: WebviewPage
  ) {}

  get visible(): boolean {
    return !!this.view?.visible;
  }

  protected configureView(_view: vscode.WebviewView): void {}
  protected handleReady(): void { this.sendState(); }
  protected onViewDisposed(): void {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    this.configureView(view);
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'media')]
    };
    view.webview.html = buildWebviewHtml(view.webview, this.extensionUri, this.page);
    const receive = view.webview.onDidReceiveMessage((raw: unknown) => {
      if (!raw || typeof raw !== 'object') { return; }
      const message = raw as { type?: unknown };
      if (typeof message.type !== 'string') { return; }
      if (message.type === 'ready') {
        this.handleReady();
        return;
      }
      this.messageHandler(raw as TClientMessage);
    });
    const dispose = view.onDidDispose(() => {
      receive.dispose();
      dispose.dispose();
      this.subscriptions.delete(receive);
      this.subscriptions.delete(dispose);
      if (this.view === view) {
        this.view = undefined;
        this.onViewDisposed();
      }
    });
    this.subscriptions.add(receive);
    this.subscriptions.add(dispose);
  }

  setState(state: TState): void {
    this.state = state;
    this.sendState();
  }

  protected sendState(): void {
    if (!this.view || this.state === undefined) { return; }
    void this.view.webview.postMessage({ type: 'state', state: this.state });
  }

  dispose(): void {
    for (const subscription of this.subscriptions) { subscription.dispose(); }
    this.subscriptions.clear();
    this.view = undefined;
  }
}

export class BranchesWebviewProvider extends StatefulWebviewViewProvider<BranchesState, BranchesClientMessage> {
  private iconFonts: FileIconFont[] = [];
  private iconFontsKey = '';
  private sentFontKey: string | undefined;

  constructor(extensionUri: vscode.Uri, messageHandler: (message: BranchesClientMessage) => void) {
    super(extensionUri, messageHandler, {
      title: 'Local Branches', stylesheets: ['webview-common.css', 'tree-view.css', 'branches.css'],
      scripts: ['webview-common.js', 'branches.js'],
      body: '<div id="app" role="tree" aria-label="Local Branches"></div>'
    });
  }

  protected override handleReady(): void {
    this.sendState();
    this.sendFont(true);
  }

  protected override onViewDisposed(): void {
    this.sentFontKey = undefined;
  }

  setIconFonts(fonts: FileIconFont[]): void {
    // 图标主题未重新加载时字体数组引用不变，无需反复拼接包含 Base64 字体的比较键。
    if (fonts !== this.iconFonts) {
      this.iconFonts = fonts;
      this.iconFontsKey = fonts.map(font => `${font.family}\n${font.src}`).join('\n');
    }
    this.sendFont(false);
  }

  private sendFont(force: boolean): void {
    if (!this.view) { return; }
    if (!force && this.iconFontsKey === this.sentFontKey) { return; }
    this.sentFontKey = this.iconFontsKey;
    void this.view.webview.postMessage({ type: 'iconFonts', fonts: this.iconFonts } satisfies BranchesHostMessage);
  }

  sendContextMenu(nodeId: string, x: number, y: number, items: BranchMenuItem[]): void {
    if (!this.view) { return; }
    void this.view.webview.postMessage({ type: 'contextMenu', nodeId, x, y, items } satisfies BranchesHostMessage);
  }
}

export class PullRequestsWebviewProvider extends StatefulWebviewViewProvider<PullRequestsState, PullRequestsClientMessage> {
  private title = 'Pull Requests';

  constructor(extensionUri: vscode.Uri, messageHandler: (message: PullRequestsClientMessage) => void) {
    super(extensionUri, messageHandler, {
      title: 'Pull Requests', stylesheets: ['webview-common.css', 'tree-view.css', 'pulls.css'],
      scripts: ['webview-common.js', 'pulls.js'],
      body: '<div id="app" role="tree" aria-label="Pull Requests"></div>'
    });
  }

  protected override configureView(view: vscode.WebviewView): void {
    view.title = this.title;
  }

  setTitle(title: string): void {
    this.title = title;
    if (this.view) { this.view.title = title; }
  }
}
