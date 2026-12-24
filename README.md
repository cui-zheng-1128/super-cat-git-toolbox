<a id="english"></a>
# Super Cat's Git Toolbox 🐱

English | [简体中文](#chinese)

A Git productivity extension for multi-repository VS Code workspaces. It brings local branch timelines, file diffs, remote branches, GitHub pull requests, and conflict resolution together in one place.
It prefers VS Code's built-in Git capabilities and falls back to the Git CLI when they are unavailable.

## ✨ Key Features

| Capability | Description |
|---|---|
| Local branch workbench | Groups repositories by full branch name, remembers expansion state, and loads commit timelines and uncommitted files on demand. |
| Complete Git operations | Covers checkout, commit, pull, push, interactive rebase, merge, cherry-pick, reset, revert, and branch deletion. |
| Batch remote branch pull | Searches remote branches across repositories, with pagination, multi-select, and batch creation of local tracking branches. |
| GitHub pull requests | Shows open pull requests, workflow groups, and recent runs, with caching, polling, and cancellation. |
| Batch conflict resolution | Handles conflicts from pull, rebase, merge, cherry-pick, revert, patch application, and unmerged index entries, with per-hunk choices and batch staging. |
| Safety and observability | Destructive actions require confirmation, logs are redacted and timed, and errors are surfaced only when needed. |

## 🚀 Quick Start

The extension works in trusted workspaces with one or more Git repositories, including single-repository folders, multi-root workspaces, nested repositories, and linked worktrees.

| Item | Requirement or usage |
|---|---|
| Runtime | VS Code 1.96 or later, with Git available on the extension host's PATH. |
| Workspace | Trusted local workspace; virtual workspaces are not supported. |
| Install | Install the extension from the VSIX, then open a workspace containing Git repositories. |
| Run from source | Run `npm ci` and `npm run build`, then press F5 to launch the Extension Development Host. |
| Documentation | See `USAGE.md` in the same directory for detailed steps. |

The extension never opens, focuses, or switches views when activated or reloaded. The interface loads only when you first click the extension entry in the Activity Bar. After it opens, branch groups are expanded by default, repository rows are collapsed by default, and the Pull Requests view stays collapsed.

## 🧩 Feature Details

### 🌿 Local Branches and Commit Timelines

The Local Branches view aggregates repositories by full local branch name. The default branch group is always kept and shows repository counts and current branch status.
Branch groups are expanded by default and repository rows are collapsed by default. A normal refresh preserves your expansion choices and remembers temporarily hidden cached nodes.

Repository rows describe uncommitted changes, operations in progress, or presence in another worktree, and show checkout, commit, rebase, pull, and push buttons only when allowed.
Clicking a repository row loads its recent commits on demand; the count is controlled by `superCat.commitCount`. The extension prefers the built-in Git API and falls back to the CLI, caching results by repository, branch, and commit ID.
If a branch changes while loading, the stale timeline is discarded and a retry is offered, so an old commit list never appears under a new branch.

When the current branch has uncommitted changes, an uncommitted changes row appears at the top of the timeline. Clicking a commit or the uncommitted row expands its file tree.
Commit diffs are computed against the first parent, root commits are compared with the empty tree, and uncommitted diffs include staged, unstaged, and untracked files.
File trees use compact folders and icons from the active VS Code icon theme, including image, mask, and font icons matched by language ID.
File status uses added, modified, and deleted colors. Deleted files cannot be opened, and untracked and renamed paths are reflected in tooltips.
File watchers refresh uncommitted status with debouncing, periodic polling acts as a fallback, and write commands refresh only the affected worktrees when finished.

### 🔍 Diffs and File Restoration

Clicking a changed file opens the left and right contents in VS Code's native diff editor, with side-by-side and inline layouts and read-only document URIs from the built-in Git API when available.
The left side shows the parent commit or current file version, and the right side shows the commit version or working tree file. Added files have an empty left side, and deleted files have an empty right side.
Text diffs support only UTF-8 files up to 2 MiB. Binary files produce a clear error instead of garbled output.

| Action | Behavior |
|---|---|
| Open file | Working tree files open directly; committed files open as read-only; deleted files cannot be opened. |
| Revert untracked file | Moves the file to the system recycle bin. |
| Revert added file | Unstages the file, then moves it to the recycle bin; renamed files restore the old path and remove the new one. |
| Revert committed file | Writes the parent version to the working tree as an uncommitted change without rewriting history. |
| Error protection | Preserves the original error when a revert fails, so refresh errors never mask the real outcome. |

### ⚙️ Repository, Branch, and Commit Operations

Repository row buttons offer checkout, commit all, interactive rebase, pull, and push according to repository state. Unavailable actions are hidden.
Commit all stages every working tree change before committing. If the commit fails, staged changes remain in the index so you can continue.
Pull first checks that the worktree is clean. Checked-out branches use the built-in API or a conflict-aware CLI command, while branches not checked out only fast-forward.
Interactive rebase opens an editor to reorder commits, passes wait arguments to the editor, and automatically opens the conflict page on conflicts.
Push reuses upstream settings or asks for a remote. New branches push with upstream configured, and existing branches can use a normal push or a lease-protected force push.
Before pushing, the extension probes the remote branch and falls back to cached remote-tracking refs if probing fails. Force pushes always require confirmation.

| Entry | Available actions |
|---|---|
| Branch row context menu | View pull requests, copy branch name, add branch to repositories, delete the branch from all repositories. |
| Repository row context menu | View pull requests, merge another branch into the current branch, delete the branch from this repository. |
| Commit row context menu | Copy commit message, cherry-pick a commit from another branch into the current branch, soft or hard reset to this commit. |
| Uncommitted row context menu | Commit all changes, discard all uncommitted changes. |

Copying a branch name or commit message copies the full content and shows a success notification. Commit messages have line endings normalized and trailing newlines removed.
New Branch validates the name, asks for a base branch and target repositories, then creates branches in batch without switching the workspace and summarizes failures.
Add to Repositories probes same-named remote branches, lets you pull them as tracking branches or create them from a local base, and supports cancellation and failure summaries.
Delete Branch checks the default branch, single-branch repositories, worktree locations, and uncommitted changes. It stashes, switches, deletes, and restores as needed, rolling back on failure.
Deleting branches and discarding all changes are destructive and require confirmation. Untracked files move to the recycle bin, and ignored files are untouched.

### 🔀 GitHub Pull Requests and Workflow Runs

The Pull Requests view queries only workspace repositories with github.com remotes and lists open pull requests for the selected branch or repository.
Branch sources prefer the configured upstream, which must point to github.com. Without an upstream, the unique source is inferred from GitHub remotes and remote-tracking refs.
Queries cover both the current repository and detected parent repositories, follow GitHub repository redirects only on the same API host, and never send tokens to other domains.
Before the view opens, the extension checks silently in the background whether a branch has open pull requests and uses the result to control menu entries, clearing stale cache when workspace state changes.

Pull requests are grouped by repository and collapsed to the pull request level by default. The first click on a pull request row loads its workflow groups, and later clicks expand or collapse it. Each workflow shows the latest three runs by default, controlled by `superCat.runCount`.
Expanded pull request rows provide workflow expand/collapse and refresh buttons, and expanded workflow rows provide a refresh button. When collapsed, these buttons and refresh progress are hidden. The title bar provides clear, expand/collapse, and refresh buttons.
Run history reads up to five pages. When the response includes a total count, remaining pages load in parallel; otherwise they are probed serially. The first page appears early, and later page failures keep existing results.
Workflow names come from the Actions workflows API and fall back to run record names on failure. Workflows are sorted by name, and runs by creation time, newest first.
Run states use icons and theme colors for success, failure, timed out, waiting, in progress, and other states. Clicking a run opens its GitHub run page, and right-clicking a pull request and choosing View in Web Page opens the pull request page.
Workflow results are cached per pull request for ten minutes. Refreshing discards prefetched results and workflow name cache before requerying. Unfinished runs poll silently every ten seconds while preserving expansion state.
Queries offer a stop button that propagates cancellation to pagination requests. Network errors, timeouts, rate limits, and server errors are retried up to three times, honoring retry and rate-limit wait headers.
Each new pull request query has its own generation and abort controller. Stale queries never overwrite new results or clear workflow caches created by newer queries.

### ☁️ Batch Remote Branch Pull

The remote branch page opens as an editor panel, with deduplicated workspace repositories on the left and remote branches for the selected repository on the right.
Opening the page selects and loads the first repository automatically. Cached results appear first when available, remote heads appear once probing finishes, and final sorting is applied after commit metadata is filled in.
Clicking a loaded repository keeps the current list and selection, then syncs incrementally in the background. Only remote refs are probed again, and commit metadata is fetched only for branches that appeared or changed. Reloading the workspace keeps loaded branches for repositories that still exist, and successful pulls keep the remote branch cache.
Search is debounced and supports Load More and Reload. In narrow windows, the repository list shows at most five rows.
Remote branches are sorted by commit time, newest first, then by branch name and remote name. Branches that already exist locally are marked and cannot be selected.
Remote refs are probed with a timeout. When commit metadata is missing locally, it is fetched per remote in batches of 100 branches, queued serially per repository.
The remote list cache lives for 30 seconds. After expiry, searches and page loads read incrementally, concurrent queries for the same repository share one remote read, and stale results are not cached. Failed probes or stopped refreshes keep cached branches and show the error.
The Clear button in the Local repositories header clears selections in all repositories. The Clear button in the Remote branches header clears only the current repository's selections. The footer keeps only the selection summary and the Confirm button.
Click to select a branch, Ctrl+click to toggle multiple branches, and Shift+click to select a range. A plain click or Shift+click range replaces only the current repository's selection; switching repositories or reloading the list keeps selections in other repositories. Confirm pulls all selected targets across all repositories.
Before pulling, branch names are validated with Git-compatible rules. The extension fetches each selected remote branch into a remote-tracking ref and creates a local tracking branch without checking it out.
Each target shows running, success, or failure progress. Successful targets are marked local and deselected. Different repositories run in parallel, targets in one repository run serially, and up to four repositories run at once. A single failure never stops the rest of the batch, and the batch ends with completed and failed counts.

### 🛠️ Batch Conflict Resolution

When pull, rebase, merge, cherry-pick, revert, or patch application stops on conflicts, the extension opens the conflict page automatically. You can also reopen it from the Local Branches view. Repositories with only unmerged index entries also appear on the page.
The left side lists repositories with conflicts or operations in progress. The right side shows conflict hunks and staged files grouped by file, with repository list refresh and per-repository incremental updates. In narrow windows, the repository list shows at most five rows.
The current side always maps to index stage 2 and the incoming side to stage 3, consistent with VS Code's native conflict view across all operation types.

| Action | Behavior |
|---|---|
| Hunk choice | Keep current, keep incoming, combine both, or edit manually. Choices are recorded only as pending decisions. |
| Whole-file choice | Binary, non-UTF-8, and one-sided deletion conflicts use whole-file selection or accept deletion. |
| Manual edit sync | After saving, only the matching file card updates. Pending decisions that can still be traced migrate by baseline signature. |
| Discard and restore | Restore original conflict text from the baseline first; otherwise ask Git to regenerate conflict markers. |
| Batch write-back | Verify revisions before writing back, write and stage in batch, and roll back modified files as far as possible on failure. |
| Continue or stage | Operations that support continue combine write-back, staging, and continue. Unmerged index states offer a Write Back and Stage button. |
| Abort | After confirmation, discard all resolutions and uncommitted changes from this operation and restore the previous branch state. |

Conflict hunks embed a diff view that shows only conflict content, with side-by-side and inline layouts, line backgrounds, word-level highlights, and blank-line alignment.
Text conflict parsing supports standard two-way markers and three-way markers with an original base, preserving byte order marks and common line ending styles.
Manual edits update only the matching file. Manually removed hunks count as resolved, and outdated decisions are cleared when unmatched content changes, requiring confirmation again.
The panel maintains a session version and incremental file list per repository, closes automatically when all repositories finish, limits text operations to 2 MiB per object, and rejects paths outside the worktree.

### 🧱 Logging, Configuration, and Native Integration

The extension provides five settings. The default branch controls branch grouping and the fallback checkout target before branch deletion, log level has five options, and commit count, run count, and startup branch expansion are configurable.
Logs are written to an output channel and kept only for the current session. Each entry includes local time, time zone offset, level, scope ID, and elapsed time, and Git output is forwarded line by line.
Logs redact credentials in remote URLs, GitHub tokens, and Authorization headers. Error objects are logged at error level only once across nested wrappers.
Destructive actions require confirmation, force push uses a lease, hard reset overwrites tracked changes, and untracked files move to the recycle bin.
The extension runs only in trusted local workspaces and does not support virtual workspaces. Git CLI calls are not shell-escaped, disable interactive prompts, and set timeouts and output limits.
The built-in Git API covers recent commits, object reads, checkout, branch creation, branch deletion, commit, pull, and push. When reading fails or the API is unavailable, the extension falls back to the CLI.

## ⚙️ Settings

| Setting | Default | Description |
|---|---|---|
| `superCat.defaultBranch` | `main` | Default branch name used for branch grouping, sorting, and preferred checkout before branch deletion. |
| `superCat.logLevel` | `info` | Log level: `off`, `error`, `warn`, `info`, or `debug`. |
| `superCat.commitCount` | `5` | Number of recent commits loaded when a repository row is expanded, from 1 to 100. |
| `superCat.runCount` | `3` | Number of newest workflow runs shown under each workflow, from 1 to 50. |
| `superCat.expandBranchesOnStartup` | `true` | Whether branch groups expand when the extension activates. |

## 🧭 Architecture

### 🧩 Layers and Dependencies

The architecture consists of a composition root, command use cases, feature orchestration, domain core, VS Code adapters, and webview front ends. Dependencies generally point inward from outer layers to the core.
The composition root owns workspace state and wires services together. Feature modules reach refresh, cancellation, logging, and UI capabilities through ports, so they can be tested without a real window.
Pure data mapping and state computation live in separate modules, such as the tree model, branch state, pull request presentation, branch policy, and conflict decision coordination, reducing coupling between UI and business rules.

### 🏗️ Module Responsibilities

| Module | Responsibility |
|---|---|
| `src/extension.ts` | Composition root and activation entry for discovery, refresh, timeline cache, tree state publishing, pull queries, message routing, listeners, and cleanup. |
| `src/actions.ts` | Registers Git commands through the `ActionHost` port and orchestrates branch, repository, commit, pull, push, rebase, merge, cherry-pick, reset, and revert use cases. |
| `src/features/git/writeRunner.ts` | Centralizes write log spans, cancellation signals, built-in API preference, conflict detection, and refresh failure semantics. |
| `src/treeModel.ts`, `src/tree.ts` | Define tree models and interfaces, including root management, parent-child links, expansion memory, node pruning, and compact file trees. |
| `src/webview.ts`, `src/webviewHtml.ts`, `src/editorPanel.ts` | Provide webview state management, a shared Content Security Policy, nonces, and common panel lifecycles. |
| `src/diff.ts`, `src/fileIcons.ts` | Provide diff document content, native diff presentation, theme icon resolution, font injection, and language ID detection. |
| `src/vscode/` | Provide VS Code adapters for command registration, dialogs, GitHub sessions, conflict documents, and editor panel hosts. |

### 🧠 Domain Core

| Module | Responsibility |
|---|---|
| `src/core/git.ts` | Git CLI invocation, repository discovery, status and ref parsing, commit and diff reads, object reads, remote ref probing, and fast-forward argument generation. |
| `src/core/repository.ts` | Pure helpers for worktree lookup, dirty state, path containment, cross-platform path comparison, and remote-tracking ref parsing. |
| `src/core/policy.ts` | Capability checks for branch deletion and adding branches to repositories, shared by menus and commands. |
| `src/core/nativeGit.ts` | Adapter for VS Code's built-in Git API v1, wrapping repository opening, commit reads, object buffers, and common write operations. |
| `src/core/github.ts` | Remote URL parsing, branch source resolution, pull request and workflow access, grouping and sorting, retries, same-origin redirects, and request caching. |
| `src/core/conflicts.ts` | Operation detection, conflict marker scanning, file and hunk checks, baseline coordination, decision migration, original content restoration, batch write-back and staging, and continue or abort. |

### 📦 Feature Modules and Front Ends

| Module | Responsibility |
|---|---|
| `src/features/branches/` | Converts branch trees into view data and builds context menu capabilities, including state flattening and menu capability checks. |
| `src/features/pulls/` | Pull queries, availability prefetching, presentation mapping, and workflow services for caching, on-demand loading, and active run polling. |
| `src/features/pullRemote/` | Remote branch reads, caching, paginated search, tracking branch creation, and batch pull orchestration with per-repository serial and cross-repository parallel execution. |
| `src/features/conflicts/` | Conflict sessions and panel control, maintaining repository versions, pending decisions, baselines, and staged sets, and handling messages and incremental state. |
| `media/` | Front-end scripts and styles for the branches, pull requests, remote branches, and conflicts pages, plus shared message escaping, context menus, and tree rendering. |

### 🧪 Logging, Tests, and CI

The logging module lives in `src/logging/` and provides level filtering, field formatting, span timing, secret redaction, and error deduplication, connected to VS Code through an output channel adapter.
Unit tests use `node:test` to cover pure functions, Git integration, the GitHub client, the conflict state machine, and webview scripts. Real host tests live in `test/extension-host.cjs` and `test/conflict-host.cjs`.
`test/run-host-smoke.cjs` uses `@vscode/test-electron` to create isolated workspaces and user directories for each host suite and supports a custom VS Code executable path.
`.github/workflows/build-and-test.yml` defines CI. Ubuntu and Windows run static checks and unit tests, and Ubuntu runs host smoke tests through a virtual display.

## 🛠️ Development and Testing

| Command | Purpose |
|---|---|
| `npm ci` | Install locked dependencies. |
| `npm run typecheck` | Run TypeScript type checking. |
| `npm run lint` | Lint source and tests with ESLint. |
| `npm run build` | Clean and compile the extension to `dist/`. |
| `npm test` | Build, then run all unit tests and simulated webview tests. |
| `npm run test:host` | Build, then run real VS Code host smoke tests. Set `VSCODE_EXECUTABLE_PATH` to use a specific VS Code executable. |

See `USAGE.md` for operation guides, safety notes, and troubleshooting.

## 📝 Changelog

This changelog follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) categories, and versions follow [Semantic Versioning](https://semver.org/). New releases are appended under Added, Changed, Fixed, and Removed.

### v1.0.2 - 2026-12-24

#### ✨ Added

- Progressive loading for the remote branch pull page. Opening the page selects and loads the first repository automatically, shows cached results or detected heads before commit metadata is complete, and updates to the final sort order once metadata arrives.
- Incremental remote branch refresh. Loaded repositories keep existing lists and caches, only remote refs are probed again, and commit metadata is fetched only for branches that appeared or changed.
- Clear buttons in the Local repositories and Remote branches headers of the remote branch pull page. The first clears selections in all repositories; the second clears only the current repository's selection.

#### 🔄 Changed

- The remote branch pull page keeps selections in other repositories after switching repositories or reloading the repository list. A plain click or Shift+click range replaces only the current repository's selection, and Confirm submits and pulls every selected target across all repositories.
- Clicking a loaded remote repository keeps the current list and selection while syncing newly appeared branches in the background with a header loading indicator. Reloading the workspace keeps loaded branches for repositories that still exist, and successful pulls no longer clear the remote branch cache.
- The footer of the remote branch pull page no longer has a clear selection button; only the selection summary and Confirm remain.
- Pull request and workflow rows in the Pull Requests view no longer render inline action buttons, empty action containers, or refresh progress when collapsed. The workflow expand/collapse, Refresh Workflows, and Refresh Runs buttons appear only when expanded.

#### 🐛 Fixed

- Fixed selections in other repositories being cleared after switching remote branch repositories, which caused Confirm to pull only the current repository's targets.
- Fixed loaded remote branches being cleared and fully reloaded on refresh, and loaded lists being lost when remote probing failed or refresh stopped. Cached branches are now kept and errors are shown.
- Fixed the extension forcing a jump to the Local Branches view on activation or reload. The view-opening command was removed from activation, and the interface loads only when the user first clicks the extension entry.

### v1.0.1 - 2026-12-23

#### ✨ Added

- Operation result feedback in the Local Branches view. Successful Git operations show a green check and failures show a red cross, replacing the folder icon for about 2 seconds and appearing only on repository rows under the branch that actually ran the operation.
- New `superCat.commitCount` setting, defaulting to 5, to control how many recent commits load when a repository is expanded.
- New `superCat.runCount` setting, defaulting to 3, to control how many latest runs appear under each workflow.
- New `superCat.expandBranchesOnStartup` setting, enabled by default, to control whether local branch groups expand on activation.
- Clear button in the Pull Requests title bar; refresh button on pull request rows that refreshes all workflows and picks up newly appeared workflows; refresh button on workflow rows that refreshes only that workflow's runs.
- Context menu on pull request rows with a View in Web Page option; other rows have no context menu.
- Native-style embedded diff for each unresolved text conflict hunk, showing only conflict content, with side-by-side and inline layouts, line backgrounds, word-level highlights, and blank-line alignment.

#### 🔄 Changed

- The default branch row context menu replaces View Pull Requests with Fetch All from Remote to fetch remote commits for the default branch across repositories in parallel. Repository rows under the default branch replace View Pull Request with View Remote Workflow, opening that repository's GitHub Actions page directly.
- Viewing pull requests repeatedly from different branches or repository entries now accumulates and preserves existing results, always grouped by repository.
- The Pull Requests view title is fixed to Pull Requests without a branch name. Title bar buttons, from right to left, are refresh, expand/collapse, and clear.
- Refreshing from the title bar queries again and syncs closed or merged pull request states. Pull request icons are green for open and gray for draft.
- The globe icon on pull request rows was removed. Runs under each workflow start collapsed on first load and are limited by `superCat.runCount`.
- View context menus use a fixed width based on the longest option, with single-line labels that no longer shrink when panel space is tight.
- Restored collapsing the Pull Requests view on activation. Whether local branch groups expand is controlled by `superCat.expandBranchesOnStartup`.

#### 🐛 Fixed

- Fixed the Resolve Conflicts entry appearing when only an operation was in progress but no real conflicts existed; it now appears only when conflicts are present.
- Fixed refreshing a single workflow or pull request row incorrectly triggering the Pull Requests title bar refresh animation.
- Fixed the diff layout command running before the diff tab became active when switching side-by-side or inline layout, and added a clear error when switching fails.

---

<a id="chinese"></a>
# Super Cat's Git Toolbox 🐱

[English](#english) | 简体中文

面向多仓库 VS Code 工作区的 Git 效率扩展，集中管理本地分支时间线、文件差异、远程分支、GitHub 拉取请求与冲突解决流程。
它优先复用 VS Code 内置 Git 能力，并在不可用时自动回退到 Git 命令行实现。

## ✨ 核心特性

| 能力 | 说明 |
|---|---|
| 本地分支工作台 | 按完整分支名聚合多个仓库，保留展开记忆，并按需加载提交时间线和未提交文件。 |
| 完整 Git 操作 | 覆盖检出、提交、拉取、推送、交互式变基、合并、拣选、重置、还原和删除分支。 |
| 远程分支批量拉取 | 跨仓库搜索远程分支，支持分页、多选和批量创建本地跟踪分支。 |
| GitHub 拉取请求 | 查看开放拉取请求、工作流分组和最新运行记录，支持缓存、轮询和停止加载。 |
| 冲突批量解决 | 处理变基、合并、拣选、还原、补丁应用及未合并索引冲突，支持逐块选择和整批暂存。 |
| 安全与可观测 | 破坏性操作先确认，日志统一脱敏并记录耗时，错误只在需要时提示用户。 |

## 🚀 快速开始

扩展适用于包含一个或多个 Git 仓库的受信任工作区，支持单仓库文件夹、多根工作区、嵌套仓库和链接工作树。

| 项目 | 要求或方式 |
|---|---|
| 运行环境 | VS Code 1.96 或更高版本，Git 可执行文件位于扩展宿主可访问的路径中。 |
| 工作区 | 受信任的本地工作区，不支持虚拟工作区。 |
| 安装扩展 | 从 VSIX 安装扩展，然后打开包含 Git 仓库的工作区。 |
| 源码运行 | 执行 `npm ci`、`npm run build`，按 F5 启动扩展开发宿主。 |
| 使用文档 | 详细步骤见同目录的 `USAGE.md`。 |

扩展激活或重新加载时不会主动打开、聚焦或切换任何视图，界面仅在用户首次手动点击活动栏扩展入口时加载。打开后本地分支分组默认展开，仓库行默认折叠，拉取请求视图保持折叠。

## 🧩 功能详解

### 🌿 本地分支与提交时间线

本地分支视图按完整本地分支名跨仓库聚合，默认分支分组始终保留，并显示仓库数量和当前分支状态。
分支分组默认展开，仓库行默认折叠，普通刷新会保留用户的展开选择，临时隐藏的缓存节点也保留记忆。

仓库行根据状态显示未提交修改、进行中操作或位于其他工作树等说明，并只在允许时显示检出、提交、变基、拉取和推送按钮。
点击仓库行会按需读取最近五个提交，数量由 `superCat.commitCount` 控制；优先使用内置 Git 接口，否则调用命令行，结果按仓库、分支和提交标识缓存。
分支在加载期间发生变化时会丢弃过期时间线并提示重试，不会把旧提交列表显示在新分支下。

当前分支存在未提交内容时，时间线顶部显示未提交更改行，点击提交行或未提交行可展开文件变更树。
提交差异相对第一个父提交计算，根提交与空树比较，未提交差异同时包含暂存、未暂存和未跟踪文件。
文件树支持紧凑文件夹，图标来自当前 VS Code 图标主题，支持图片、遮罩和字体图标，并按语言标识匹配图标。
文件状态使用新增、修改、删除三种色调，删除文件不可打开，未跟踪和重命名路径会在提示中体现。
文件监听器在文件变化后以防抖方式刷新未提交状态，定时轮询兜底，写入命令完成后只刷新受影响的工作树。

### 🔍 差异查看与文件还原

点击变更文件会使用 VS Code 原生差异编辑器打开左右内容，支持并排和内联布局，并尽量使用内置 Git 的只读文档地址。
左侧显示父提交或当前文件版本，右侧显示提交版本或工作树文件，新增文件左侧为空，删除文件右侧为空。
文本差异仅支持 UTF-8 编码且不超过 2 MiB 的文件，二进制文件会给出明确错误，避免误展示乱码。

| 操作 | 行为 |
|---|---|
| 打开文件 | 工作树文件直接打开本地文件，提交文件打开只读版本，删除文件不可打开。 |
| 还原未跟踪文件 | 将文件移入系统回收站。 |
| 还原新增文件 | 取消暂存后移入回收站，重命名文件会恢复旧路径并清理新路径。 |
| 还原已提交文件 | 将父提交版本写回工作区作为未提交修改，不改动提交历史。 |
| 错误保护 | 还原失败时保留原始错误，不会因为刷新异常覆盖真正的操作结果。 |

### ⚙️ 仓库、分支与提交操作

仓库行的行内按钮根据状态提供检出、提交全部修改、交互式变基、拉取和推送，不可用操作不会显示。
提交全部修改会先暂存工作树所有变化再提交，提交失败时已暂存内容保留在索引中，方便继续处理。
拉取前会检查工作区是否干净，已检出分支优先使用内置接口或可识别冲突的命令行执行，未检出分支持续只做快进更新。
交互式变基会打开编辑器整理提交顺序，支持指定编辑器等待参数，并能在冲突时自动进入冲突解决页面。
推送优先沿用上游配置，否则询问远程仓库，新分支使用设置上游推送，已有分支可选择普通推送或带租约的强制推送。
推送前会探测远端分支，探测失败时回退到缓存的远程跟踪引用，强制推送前必须二次确认。

| 入口 | 可用操作 |
|---|---|
| 分支行右键 | 查看拉取请求、复制分支名、添加分支到仓库、删除所有仓库中的分支。 |
| 仓库行右键 | 查看拉取请求、合并其他分支到当前分支、删除当前仓库中的分支。 |
| 提交行右键 | 复制提交消息、拣选其他分支提交到当前分支、软重置或硬重置到该提交。 |
| 未提交行右键 | 提交全部修改、丢弃全部未提交修改。 |

复制分支名和提交消息会复制完整内容并显示成功通知，提交消息会统一换行格式并移除末尾多余换行。
新建分支会先校验名称并选择基准分支，再选择目标仓库，在不切换工作区的情况下批量创建并汇总失败原因。
添加分支到仓库会探测各远程同名分支，可拉取为跟踪分支或从本地基准创建，支持取消和失败汇总。
删除分支会检查默认分支、唯一分支、工作树位置和未提交修改，必要时自动暂存、切换分支、删除后恢复暂存，并在失败时回滚。
删除分支和丢弃所有更改属于破坏性操作，执行前需要确认，未跟踪文件移入回收站，已忽略文件不受影响。

### 🔀 GitHub 拉取请求与自动化运行

拉取请求视图只查询配置了 github.com 远程仓库的工作区仓库，按选定分支或仓库展示开放拉取请求。
分支来源优先使用已配置的上游，上游必须指向 github.com，没有上游时根据 GitHub 远程和跟踪引用选择唯一来源。
查询同时覆盖当前仓库和检测到的父仓库，遵循 GitHub 仓库重定向但只允许访问同一接口主机，令牌不会发送到其他域名。
打开视图前会在后台静默检查分支是否存在开放拉取请求，结果用于控制菜单入口，工作区状态变化时清空失效缓存。

拉取请求按仓库分组并默认折叠到拉取请求层，首次点击拉取请求行会加载其工作流分组，之后点击可展开或折叠；每个工作流默认展示最新三条运行记录，数量由 `superCat.runCount` 控制。
展开后的拉取请求行提供工作流展开或折叠按钮和刷新按钮，展开后的工作流行提供刷新按钮，折叠时这些按钮和刷新进度均不显示；标题栏提供清空、展开或折叠以及刷新按钮。
运行记录最多读取五页，响应包含总数时并行读取剩余页，缺少总数时串行探测，首页可先行展示，后续分页失败只保留已有结果。
工作流名称来自自动化工作流接口，读取失败时回退到运行记录名称，工作流按名称排序，运行记录按创建时间从新到旧排列。
运行状态使用成功、失败、超时、等待处理、运行中和其他等图标与主题色表示，点击运行记录可打开 GitHub 运行页面，右键点击拉取请求并选择 View in Web Page 可打开拉取请求页面。
工作流结果按拉取请求缓存十分钟，点击刷新会丢弃预取和名称缓存并重新查询，存在未完成运行时每十秒静默轮询并保留展开状态。
查询支持停止按钮，取消信号会传播到分页请求，网络错误、超时、限流和服务端错误最多尝试三次，并遵循重试与限流等待头。
每次新的拉取请求查询都有独立代际和取消控制器，旧查询不会覆盖新结果，也不会清理新查询创建的工作流缓存。

### ☁️ 远程分支批量拉取

远程分支页面以编辑器面板打开，左侧显示去重后的本地工作区仓库，右侧显示所选仓库的远程分支列表。
打开页面后自动选中并加载第一个仓库，已有缓存时先显示缓存列表，远程引用探测完成后先显示分支列表，提交时间等元数据补齐后再更新为最终排序结果。
点击已加载的仓库时保留现有列表与选择，并在后台增量同步，只重新探测远程引用，仅为新出现或引用变化的分支抓取提交元数据。重新加载工作区后保留仍然存在的仓库已经加载的分支，拉取成功后不清空远程分支缓存。
搜索输入以防抖方式发起查询，支持分页加载更多和重新加载仓库列表，窄窗口下仓库列表最多显示五行。
远程分支列表按提交时间从新到旧排序，时间相同再按分支名和远程名排序，并标记本地已存在的分支且禁止再次选择。
读取远程引用使用带超时的探测命令，本地缺少提交信息时按远程和每批一百个分支抓取元数据，同一仓库的元数据抓取串行排队。
远程列表缓存有效期为三十秒，缓存过期后再次搜索或翻页会增量读取，同一仓库的并发查询共享一次远程读取，过期结果不会写入缓存。远程探测失败或停止刷新时保留缓存分支并显示错误。
Local repositories 标题栏的 Clear 按钮清空所有仓库的已选分支，Remote branches 标题栏的 Clear 按钮只清空当前仓库的已选分支，页面底部只保留选择汇总与 Confirm 按钮。
支持单击、按住控制键多选和按住上档键区间选择，普通单击与上档键范围选择只替换当前仓库的选择，切换仓库或重新加载仓库列表后保留其他仓库的已选分支。点击 Confirm 后会拉取所有仓库中的全部已选目标。
拉取前使用与 Git 一致的规则校验分支名，随后抓取指定远程分支到远程跟踪引用并创建跟踪分支，不切换当前分支。
每个目标显示运行中、成功或失败进度，成功后标记为本地分支并取消选中。不同仓库并行拉取，同一仓库串行执行，最多同时处理四个仓库；单项目失败不会中断同批次其他仓库，批次结束时给出完成和失败数量汇总。

### 🛠️ 冲突批量解决

拉取、变基、合并、拣选、还原或补丁应用因冲突停止时，扩展会自动打开冲突页面，也可从本地分支视图重新打开。仅有未合并索引的仓库同样会出现在页面中。
左侧列出当前存在冲突或进行中操作的仓库，右侧按文件展示冲突块和已暂存文件，支持刷新仓库列表和按仓库增量更新，窄窗口下仓库列表最多完整显示五个仓库。
当前侧始终映射到暂存区第二阶段，传入侧映射到第三阶段，与 VS Code 原生冲突视图保持一致。

| 操作 | 行为 |
|---|---|
| 文本块选择 | 保留当前侧、保留传入侧、合并双方或手动输入，选择只记录为待提交决定。 |
| 整文件选择 | 二进制、非 UTF-8 和单侧删除冲突使用整文件选择或接受删除。 |
| 手动编辑同步 | 保存后只更新对应文件卡片，仍可追溯的待提交决定按基线签名迁移。 |
| 丢弃恢复 | 优先从基线恢复原始冲突文本，否则调用 Git 重新生成冲突标记。 |
| 统一提交 | 写回前校验修订，批量写回并暂存，失败时尽量回滚已修改文件。 |
| 继续或暂存 | 支持继续的操作合并写回、暂存和继续命令，未合并索引状态提供写回并暂存按钮。 |
| 放弃操作 | 确认后丢弃本次操作的全部解决结果和未提交修改并恢复之前的分支状态。 |

文本冲突块内嵌差异对比，仅展示冲突内容，支持并排与内联布局切换，以及行级底色、词级高亮和空行对齐。
文本冲突解析支持标准双段标记和包含原始基线的三段标记，保留字节顺序标记与主流换行风格。
同步手动编辑时，手动消除的冲突块计为已解决，未匹配内容变化后旧决定会清除并要求重新确认。
面板按仓库维护会话版本和文件列表增量，所有仓库结束后自动关闭，文本操作限制单对象 2 MiB，并拒绝越出工作树的路径访问。

### 🧱 日志、配置与原生集成

扩展提供五个配置项：默认分支决定分支分组和删除分支时的切换目标，日志级别支持五档，提交数量、运行记录数量和启动时是否展开分支分组均可调整。
日志写入输出通道并只在当前会话保留，每条记录包含本地时间、时区偏移、级别、作用域编号和耗时，Git 输出按行转发。
日志会对远程地址中的账号密码、GitHub 令牌和授权头进行脱敏，错误对象在多层包装间只记录一次错误级别。
破坏性操作先确认，强制推送使用带租约方式，硬重置会覆盖已跟踪修改，未跟踪文件进入回收站。
扩展只在受信任的本地工作区启用，不支持虚拟工作区，Git 命令行调用不经过终端转义，统一关闭交互提示并设置超时和输出限制。
内置 Git 接口覆盖最近提交、对象读取、检出、建分支、删分支、提交、拉取和推送，读取失败或接口不可用时自动回退到命令行。

## ⚙️ 配置项

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `superCat.defaultBranch` | `main` | 默认分支名，用于分支分组、排序和删除分支时的优先切换目标。 |
| `superCat.logLevel` | `info` | 日志级别，可选 `off`、`error`、`warn`、`info` 和 `debug`。 |
| `superCat.commitCount` | `5` | 展开仓库行时加载的最近提交数量，范围 1 至 100。 |
| `superCat.runCount` | `3` | 每个工作流下展示的最新运行记录数量，范围 1 至 50。 |
| `superCat.expandBranchesOnStartup` | `true` | 扩展激活时是否展开本地分支分组。 |

## 🧭 代码架构

### 🧩 分层与依赖方向

架构由组合根、命令用例、功能编排、领域核心、VS Code 适配层和网页前端组成，依赖方向总体从外层指向核心。
组合根持有工作区状态并连接各服务，功能模块通过端口接口调用刷新、取消、日志和界面能力，便于在没有真实窗口的单元测试中验证。
纯数据映射和状态计算拆成独立模块，例如树模型、分支状态、拉取请求展示、分支策略和冲突决策协调，降低界面与业务规则耦合。

### 🏗️ 模块职责

| 模块 | 职责 |
|---|---|
| `src/extension.ts` | 组合根与激活入口，负责发现、刷新、时间线缓存、树状态发布、拉取查询、消息路由、监听和清理。 |
| `src/actions.ts` | 通过 `ActionHost` 端口注册 Git 命令，编排分支、仓库、提交、拉取、推送、变基、合并、拣选、重置和还原用例。 |
| `src/features/git/writeRunner.ts` | 统一写操作日志跨度、取消信号、内置接口优先策略、冲突识别和刷新失败保留语义。 |
| `src/treeModel.ts`、`src/tree.ts` | 定义树模型与树接口，实现树根管理、父子关系、展开记忆、节点清理和文件树压缩。 |
| `src/webview.ts`、`src/webviewHtml.ts`、`src/editorPanel.ts` | 提供网页视图状态管理、统一内容安全策略、随机数和通用面板生命周期。 |
| `src/diff.ts`、`src/fileIcons.ts` | 提供差异文档内容、原生差异展示、主题图标解析、字体注入和语言标识检测。 |
| `src/vscode/` | 提供命令注册、对话框、GitHub 会话、冲突文档和编辑器面板宿主等 VS Code 适配能力。 |

### 🧠 领域核心

| 模块 | 职责 |
|---|---|
| `src/core/git.ts` | Git 命令行调用、仓库发现、状态和引用解析、提交与差异读取、对象读取、远程引用探测和快进参数生成。 |
| `src/core/repository.ts` | 工作树定位、脏状态查询、路径包含判断、跨平台路径比较和远程跟踪引用拆分等纯函数。 |
| `src/core/policy.ts` | 删除分支和添加分支到仓库的能力判断，供菜单显示和命令执行共享。 |
| `src/core/nativeGit.ts` | 适配 VS Code 内置 Git 接口版本一，封装仓库打开、提交读取、对象缓冲区和常用写操作。 |
| `src/core/github.ts` | 远程地址解析、分支来源解析、拉取请求与工作流访问、分组排序、重试、同源重定向和请求缓存。 |
| `src/core/conflicts.ts` | 操作状态识别、冲突标记扫描、文件和块检查、基线协调、决策迁移、恢复原文、批量写回暂存以及继续或放弃。 |

### 📦 功能模块与前端

| 模块 | 职责 |
|---|---|
| `src/features/branches/` | 将分支树转换为视图数据并构建右键菜单能力，包含状态扁平化和菜单能力判定。 |
| `src/features/pulls/` | 拉取查询、可用性预取、展示映射和工作流服务，负责缓存、按需加载和活跃运行轮询。 |
| `src/features/pullRemote/` | 远程分支读取、缓存、分页搜索、跟踪分支创建和批量拉取，负责仓库级串行与跨仓库并行编排。 |
| `src/features/conflicts/` | 冲突会话与面板控制，维护仓库版本、待提交决定、基线和已暂存集合，处理消息与增量状态。 |
| `media/` | 分支、拉取请求、远程分支和冲突页面的前端脚本与样式，以及共用消息转义、上下文菜单和树渲染工具。 |

### 🧪 日志、测试与持续集成

日志模块位于 `src/logging/`，提供级别过滤、字段格式化、跨度计时、敏感信息脱敏和错误去重，并通过输出通道适配器连接 VS Code。
单元测试使用 `node:test` 覆盖纯函数、Git 集成、GitHub 客户端、冲突状态机和网页脚本，真实宿主测试位于 `test/extension-host.cjs` 与 `test/conflict-host.cjs`。
`test/run-host-smoke.cjs` 使用 `@vscode/test-electron` 为每个宿主套件创建隔离工作区和用户目录，支持指定本机 VS Code 可执行文件。
`.github/workflows/build-and-test.yml` 定义持续集成，Ubuntu 与 Windows 运行静态检查和单元测试，Ubuntu 通过虚拟显示执行宿主冒烟。

## 🛠️ 开发与测试

| 命令 | 作用 |
|---|---|
| `npm ci` | 安装锁定依赖。 |
| `npm run typecheck` | 执行 TypeScript 类型检查。 |
| `npm run lint` | 使用 ESLint 检查源码和测试。 |
| `npm run build` | 清理并编译扩展到 `dist/`。 |
| `npm test` | 构建后运行全部单元测试和模拟网页测试。 |
| `npm run test:host` | 构建后运行真实 VS Code 扩展宿主冒烟测试，可设置 `VSCODE_EXECUTABLE_PATH` 指定本机可执行文件。 |

更多操作指引、安全说明和排错方法请阅读 `USAGE.md`。

## 📝 更新日志

本项目更新日志参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 的分类方式，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。后续版本按“新增 / 变更 / 修复 / 移除”分类追加到对应版本下。

### v1.0.2 - 2026-12-24

#### ✨ 新增

- 拉取远程分支页面支持渐进加载：打开页面后自动选中并加载第一个仓库，已有缓存时先显示缓存列表，远程引用探测完成后先显示分支列表，提交时间等元数据补齐后再更新为最终排序结果，无需等待全部读取完成。
- 远程分支支持增量刷新：已加载的仓库保留现有列表和缓存，只重新探测远程引用，并仅为新出现或引用发生变化的分支抓取提交元数据。
- 拉取远程分支页面的 Local repositories 与 Remote branches 标题栏右侧分别新增清除按钮，前者清空所有仓库的已选分支，后者只清空当前仓库的已选分支。

#### 🔄 变更

- 拉取远程分支页面在切换仓库或重新加载仓库列表后保留其他仓库的已选分支，普通单击与上档键范围选择只替换当前仓库的选择；点击 Confirm 后提交并拉取所有仓库中的全部已选目标。
- 点击已加载的远程仓库时保留当前列表与选择，仅在后台同步期间新出现的分支并在标题栏显示加载指示；重新加载工作区后保留仍然存在的仓库已经加载的分支；拉取成功后不再清空远程分支缓存。
- 拉取远程分支页面底部移除清除选择按钮，仅保留选择汇总与 Confirm 按钮。
- 拉取请求视图的拉取请求行和工作流行在折叠状态下不再渲染行内操作按钮、空操作容器及刷新进度，仅在展开时显示工作流展开或折叠、刷新工作流和刷新运行记录按钮。

#### 🐛 修复

- 修复切换远程分支仓库后其他仓库的已选分支被清除、点击 Confirm 只拉取当前仓库目标的问题。
- 修复已加载的远程分支在刷新时被清空并全盘重载的问题，以及远程引用探测失败或停止刷新时已加载列表丢失的问题，改为保留缓存分支并展示错误信息。
- 修复扩展激活或重新加载时强制跳转到 Local Branches 视图的问题，移除激活阶段主动打开视图的命令，界面仅在用户首次手动点击扩展入口时加载。

### v1.0.1 - 2026-12-23

#### ✨ 新增

- 本地分支视图支持操作结果提示：Git 操作成功后显示绿色对号，操作失败后显示红色叉号，均替代文件夹图标并停留约 2 秒，且只作用于实际执行操作的分支下的仓库行。
- 新增 `superCat.commitCount` 配置项，默认值为 5，用于控制展开仓库时加载的最近提交数量。
- 新增 `superCat.runCount` 配置项，默认值为 3，用于控制每个工作流下展示的最新运行记录数量。
- 新增 `superCat.expandBranchesOnStartup` 配置项，默认开启，用于控制扩展激活时是否展开本地分支分组。
- 拉取请求视图标题栏新增清空按钮；拉取请求行新增刷新按钮，可刷新该拉取请求下的全部工作流并纳入新出现的工作流；工作流行新增刷新按钮，仅刷新当前工作流的运行记录。
- 拉取请求行支持右键菜单，提供“View in Web Page”选项，其他行不显示右键菜单。
- 冲突页面为每个未解决的文本冲突块内嵌原生风格差异对比，仅展示冲突内容，支持并排与内联布局切换，并支持行级底色、词级差异高亮和空行对齐。

#### 🔄 变更

- 默认分支行右键菜单将“View Pull Requests”替换为“Fetch All from Remote”，用于并发获取各仓库默认分支的远程提交；默认分支下的仓库行将“View Pull Request”替换为“View Remote Workflow”，可直接打开对应仓库的 GitHub Actions 页面。
- 从不同分支或仓库入口多次查看拉取请求时，改为累加并保留已有结果，拉取请求视图始终按仓库分组。
- 拉取请求视图标题固定为“Pull Requests”，不再显示分支名；标题栏按钮从右到左依次为刷新、展开或折叠、清空。
- 标题栏刷新会重新查询并同步已关闭或已合并的拉取请求状态；拉取请求图标使用绿色表示开放状态、灰色表示草稿状态。
- 移除拉取请求行的地球图标；工作流首次加载时默认折叠运行记录，并按 `superCat.runCount` 限制展示数量。
- 视图右键菜单改为按最长选项确定的固定宽度，选项文字保持单行显示，不再因面板剩余空间不足而压缩宽度。
- 恢复扩展启动时强制折叠拉取请求视图的逻辑；本地分支分组是否展开由 `superCat.expandBranchesOnStartup` 控制。

#### 🐛 修复

- 修复“解决冲突”入口在仅存在进行中操作、但没有真实冲突时仍出现的问题，改为仅在存在实际冲突时显示。
- 修复刷新单个工作流或拉取请求行时错误触发拉取请求视图标题栏刷新动画的问题。
- 修复普通差异视图切换并排或内联布局时，布局命令可能在差异标签页激活前执行而未生效的问题，并在切换失败时给出明确错误提示。
