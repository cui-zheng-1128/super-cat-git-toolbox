<a id="english"></a>
# 📘 Super Cat's Git Toolbox User Guide

English | [简体中文](#chinese)

This guide explains installation, daily operations, conflict resolution, safety limits, configuration, troubleshooting, and development and testing by interface and common task.
It focuses on actionable steps and works both as a first-run walkthrough in interface order and as a quick reference for specific issues.

## 🚀 Installation and First Launch

The extension runs in the VS Code extension host. It needs a local Git installation and workspace trust, then discovers and manages repositories automatically.
The extension never opens, focuses, or switches views when activated or reloaded. The interface loads only when you first click the extension entry in the Activity Bar. After it opens, branch groups are expanded by default, repository rows are collapsed by default, and the Pull Requests view stays collapsed.

| Item | Requirement or usage |
|---|---|
| Runtime | VS Code 1.96 or later, with Git available on the extension host's PATH. |
| Workspace | Trusted local folders or multi-root workspaces, including nested repositories and linked worktrees. Virtual workspaces are not supported. |
| Install | Select Install from VSIX in the Extensions view, then open a workspace containing Git repositories. |
| Run from source | Run `npm ci` and `npm run build` in the project directory, then press F5 in VS Code to launch the Extension Development Host. |
| First check | Confirm the extension entry appears in the Activity Bar. Open the Local Branches view to see workspace repositories and default branch groups. |

The extension skips common dependency and build directories and reads snapshots only from discovered Git repositories. After adding or moving repositories, use the Refresh Workspace button in the title bar to rescan.

## 🧭 Interface and Layout

The extension provides two sidebar webview views and two editor panels for branch management, pull request browsing, remote branch pulling, and conflict resolution.
The Local Branches view groups by branch name. Branch groups are expanded by default and repository rows are collapsed by default; both sidebar views remember expansion changes you make manually.
The Pull Requests view stays collapsed when opened for the first time. Clicking a View Pull Requests entry expands repository groups to the pull request level, while individual pull requests stay collapsed.
In narrow windows, repository lists on the remote branch and conflict pages show at most five complete repositories, leaving the remaining height for the main content on the right.
A normal refresh keeps expanded timelines, file trees, and loaded commit lists. Temporary nodes that can no longer be found in the current snapshot are pruned from memory according to fixed rules.

## 🌿 Local Branches View

### 🕒 Loading Timelines and Viewing Changes

Select the extension icon in the Activity Bar to enter the Local Branches view. The title bar offers Refresh Workspace, Resolve Conflicts, New Branch, and Pull Remote Branch entries.
Clicking a repository row loads its five most recent commits; the count is controlled by `superCat.commitCount`. Clicking a commit row or the uncommitted changes row expands its file change tree, and clicking again collapses it.
When the current branch has uncommitted changes, an uncommitted changes row appears at the top of the timeline. Expand it to see untracked, modified, and deleted files.
The changed file tree supports compact folders. File and folder icons come from the active VS Code icon theme, and change states use different colors.
Clicking a file row opens the native diff editor. Added files have an empty left side, deleted files have an empty right side, and uncommitted files show current working tree content on the right.
File rows provide Open File and Revert buttons on the right. Deleted files cannot be opened; untracked files open directly as local files.

### 🖱️ Repository Operations and Context Menus

Repository rows show checkout, commit, rebase, pull, and push buttons when conditions allow. Available buttons update dynamically with the live snapshot.
Commit All stages all changes first, then collects a commit message and commits. If the commit fails, staged changes remain in the staging area.
Interactive rebase opens a branch picker; after choosing a target, an external editor opens to organize commits. Conflicts open the conflict resolution page automatically.
Pull is available only when the branch has no uncommitted changes. The current branch uses conflict-aware pull, and branches not checked out allow fast-forward updates only.
Push reuses upstream branch configuration, or asks for a remote when none exists. New branches set upstream automatically; existing remote branches offer normal push or lease-protected force push.
Force push, hard reset, discarding all changes, reverting files, and deleting branches all show a confirmation dialog first.

| Right-click target | Available actions |
|---|---|
| Branch row | View pull requests, copy branch name, add branch to other repositories, delete this branch from all repositories. |
| Repository row | View pull requests on the current branch, merge another branch into the current branch, delete this branch from the current repository. |
| Commit row | Copy commit message, cherry-pick a commit from another branch into the current branch, soft or hard reset to this commit. |
| Uncommitted row | Commit all changes, discard all uncommitted changes. Ignored files are not discarded. |

Copying a branch name or commit message copies the full content and shows a success notification. Commit messages have line endings normalized and trailing newlines removed.
Context actions such as merge, cherry-pick, reset, and delete are enabled or disabled based on whether the repository already has an operation in progress, whether the branch is checked out, and similar conditions.

### 🌱 Branch Management and Batch Operations

Click New Branch in the title bar, enter a branch name, then choose a base branch and target repositories. The extension creates branches in batch without switching branches.
Branch names are validated against Git ref rules before calling Git. Invalid names, leading or trailing whitespace, and dangerous prefixes are rejected immediately.
Add to Repositories in the branch row context menu probes same-named remote branches in all repositories and lets you pull a remote branch or create from a local base.
Repositories whose remote probe fails show the reason and allow local creation. In batch runs, each repository collects errors independently and summarizes them at the end.

| Deletion mode | Behavior |
|---|---|
| Delete branch in current repository | If the branch is checked out in a worktree, stash uncommitted changes, switch to a safe branch, force-delete, then restore the stash. |
| Delete branch in all repositories | Skips the default branch and repositories with only one local branch. Shows the number of affected repositories and asks for confirmation. |
| Deletion failure protection | If stash restoration fails, keep the temporary stash and prompt for manual handling. If deletion fails, switch back to the original branch and restore the stash when possible. |

Deleting a branch can lose unmerged commits. The default branch and the only local branch are never deleted without protection, and restoration failures explicitly report the retained temporary stash.

### 🔄 Live Refresh and Stopping Tasks

Saving, creating, or deleting files and worktree state changes trigger debounced refreshes that recheck uncommitted status only for affected repositories.
Repository metadata changes trigger lightweight fingerprint checks. Only repositories that actually changed reread full snapshots, avoiding frequent full Git queries.
While the Local Branches view is visible, incremental status is checked every ten seconds, with extra periodic uncommitted checks as a fallback for file watchers.
The Refresh Workspace button in the title bar rescans workspace repositories and refreshes the Pull Requests page and conflict panel together, useful after adding or moving repositories.
While a refresh or background task runs, click Stop Refreshing to cancel the current cancellable task. Stopped loads do not pollute caches.

## 🔀 Pull Requests View

Right-click a branch row or repository row and choose View Pull Requests. The view queries open GitHub pull requests for that branch or repository and groups them by repository.
Only repositories with github.com remotes appear in pull request results. Local repositories without remotes are hidden as a whole instead of showing errors.
The first query requires GitHub sign-in and repository authorization. Later availability checks and active run polling use a silent session when possible.
When a branch has an upstream, it takes precedence and must point to github.com. Without an upstream, the source is inferred from GitHub remotes and existing remote-tracking refs.
The view queries both the current repository and detected parent repositories, merging duplicate results by repository and pull request number so each pull request appears once.

The first click on a pull request row loads its workflow groups, and later clicks expand or collapse it. Workflows are sorted by name, and each workflow shows the latest three runs by default, controlled by `superCat.runCount`.
Clicking a workflow row expands its runs. Clicking a run opens its GitHub run page, and right-clicking a pull request and choosing View in Web Page opens the pull request page.
Expanded pull request rows provide workflow expand/collapse and refresh buttons, and expanded workflow rows provide a refresh button. When collapsed, these buttons and refresh progress are hidden. The title bar provides clear, expand/collapse, and refresh buttons.
Running workflows refresh their state every ten seconds; other completed runs are not polled actively.
Workflow lists are cached per pull request for ten minutes. Refreshing discards prefetched caches and workflow name cache before requerying. The Clear button in the title bar clears current pull request results.
While a query runs, click Stop Loading to cancel it. Cancellation aborts ongoing pull request and run pagination requests.
Failures show problem notices by repository and branch. Partial pagination failures keep fetched runs, and network timeouts and rate limits are retried automatically.

## ☁️ Remote Branch Pull Page

Click Pull Remote Branch in the Local Branches title bar to open the editor page. The left side lists local repositories, and the right side lists remote branches for the selected repository.
Opening the page selects and loads the first repository automatically. Cached results appear first when available, remote heads appear once probing finishes, and sorting updates after commit metadata is filled in.
Click a repository on the left to switch targets. Loaded repositories keep the current list and selection and sync incrementally in the background, probing only remote refs and fetching commit metadata only for new or changed branches. Clicking Reload rescans workspace repositories and keeps loaded branches for repositories that still exist.
Typing in the search box queries with debouncing and matches branches whose names contain the keyword.
The Clear button in the Local repositories header clears selections in all repositories; the Clear button in the Remote branches header clears only the current repository's selection. The footer keeps only the selection summary and the Confirm button.
Branches that already exist locally show a local tag and cannot be selected. Other branches support click, Ctrl+click multi-select, and Shift+click range selection. A plain click or Shift+click range replaces only the current repository's selection, and switching repositories or reloading the list keeps selections in other repositories.
Clicking Load More continues reading later branches at the current page size. The page size defaults to 20 and caps at 200; the total and current progress appear in the button and title.
Clicking Confirm pulls all selected targets across all repositories. Different repositories run in parallel, targets in one repository run serially, and up to four repositories run at once, with progress updated per target.
Successful targets are marked as local branches and deselected; failed targets remain in the summary, and the footer shows completed and failed counts.
Pulling a remote branch only creates a local tracking branch and fetches the required refs. It does not switch the checked-out branch or modify working tree files.
The remote list cache lives for 30 seconds. After expiry, searches and page loads read incrementally; concurrent queries for the same repository share one remote read, and stale results are not cached. Failed remote probes or stopped refreshes keep cached branches and show errors.

## 🛠️ Conflict Resolution Page

### 🔎 Opening and Viewing Conflicts

When pull, rebase, merge, cherry-pick, revert, or patch application stops on conflicts, the extension opens the conflict resolution page automatically. You can also reopen it from the Local Branches title bar.
Repositories with unmerged index entries but no continue or abort operation marker also appear on the conflict page for manual merging, staging, and similar cases.
The left list shows all repositories with conflicts or operations in progress. The right side shows conflict hunks, file summaries, current choices, and staged files grouped by file.
The page header shows the operation type, branch, commit step, and commit subject. A footer fixed at the bottom shows conflict counts, resolved file counts, and action buttons.
Reload rescans workspace repositories. Refresh rereads the current repository list and pushes only changed repositories.

### 🧩 Text Conflicts and Whole-File Choices

Conflict hunks embed a diff view that shows only conflict content, with side-by-side and inline layouts, line backgrounds, word-level highlights, and blank-line alignment.
Each conflict hunk shows source labels at the top, current and incoming content in the middle, and four choices at the bottom: keep current, keep incoming, combine both, and edit manually.
The current side maps to index stage 2 and the incoming side to stage 3. This mapping is consistent across all operation types and matches VS Code's native conflict view.
Choosing an option only marks the hunk locally and does not rewrite the file immediately. Marked hunks collapse to one line showing their number, choice, and delete button.
Manual editing expands a text box where you can enter any resolution and click Apply Edit. The extension writes it back using the file's dominant line ending style.

| Conflict type | Resolution |
|---|---|
| Text conflict | Choose keep current, keep incoming, combine both, or enter text for each hunk. |
| Binary or non-UTF-8 file | Choose to keep the current version or the incoming version. |
| One-sided deletion conflict | Keep the existing side or accept one side's deletion. |
| Deleted on both sides | No choice needed; the file becomes ready to stage. |

### ✍️ Manual Edit Sync and Discard

Click Open File to open the conflicted file in the editor. You can delete or edit conflict markers directly and save.
When the file watcher detects a save, the page rereads only that file and updates its file card without reloading the whole repository detail.
Manually removed hunks appear as resolved in the editor. Remaining hunks keep their original numbers and matching pending decisions.
If a manual edit changes hunk content, the old pending decision becomes invalid and must be chosen again. If the file content is unchanged, existing decisions remain valid.
File cards show an edited state and a Discard Changes button to restore original conflict content. Choices and drafts for other files are unaffected.
When discarding a single manually resolved hunk or a whole file, the extension restores original conflict text from the baseline first; otherwise it asks Git to regenerate conflict markers.
Restoring a file clears its pending decisions and syncs open editor buffers, but does not stage the file automatically.
Discarding on an unresolved hunk only withdraws the local decision and restores the expanded state; it does not modify the file on disk.

### ✅ Write-Back, Stage, Continue, and Abort

After all pending conflict markers are resolved, if the operation supports continue, clicking Continue writes back all files, stages them, then runs the continue command.
If continuing encounters another conflict, the page stays open, refreshes the conflict list, and reports that the operation stopped at the next step.
For unmerged index states that do not support continue or abort, the footer shows a Write Back and Stage button that only writes back and stages conflict results.
Before batch write-back, each file's revision marker is verified. If disk content changed, the write-back is rejected and you are prompted to review the conflict again.
If write-back fails, modified files are restored to their original content as far as possible. The staging step processes all conflict paths in one command.
Operations that support native abort show an Abort button. After confirmation, all resolutions and uncommitted changes from this operation are discarded and the previous branch state is restored.
The page closes automatically when no repository has an operation in progress. In multi-repository cases, it stays on the next repository after one finishes.
The footer progress distinguishes total hunks, decided hunks, resolved files, and staged files. Buttons are disabled based on completion and busy state.

## 🛡️ Safety Confirmations and Operation Limits

The extension requires confirmation for actions that may lose data or rewrite remote history, and explains the impact in the confirmation dialog.
Force push uses a lease and can still overwrite changes made on the remote since the last fetch. It shows a confirmation before running and logs the result.
Hard reset and Discard All overwrite tracked files. Untracked files move to the system recycle bin, and ignored files stay untouched.
Reverting an uncommitted file discards all staged and working tree changes for that file. Reverting a committed file writes the old version to the working tree without changing commit history.
Deleting a branch can lose unmerged commits. Deleting a branch in all repositories shows the number of affected repositories and requires confirmation.
Aborting a conflict discards all resolutions and uncommitted changes from this operation and requires confirmation.
Diff and conflict text reads are limited to 2 MiB per object and support UTF-8 text only. Oversized or binary content uses whole-file choices or shows an error.
GitHub queries support github.com remotes only. Redirects stay on the same API host, and tokens are never written to logs or sent to other domains.
Logs redact remote URL credentials, GitHub tokens, and Authorization headers, and stay in the current VS Code session's output channel only.

## ⚙️ Settings, Logs, and Troubleshooting

| Setting | Default | Description |
|---|---|---|
| `superCat.defaultBranch` | `main` | Default branch name used for branch grouping, sorting, and preferred checkout before branch deletion. |
| `superCat.logLevel` | `info` | Log level: `off`, `error`, `warn`, `info`, or `debug`. |
| `superCat.commitCount` | `5` | Number of recent commits loaded when a repository row is expanded, from 1 to 100. |
| `superCat.runCount` | `3` | Number of newest workflow runs shown under each workflow, from 1 to 50. |
| `superCat.expandBranchesOnStartup` | `true` | Whether branch groups expand when the extension activates. |

Logs include time, time zone offset, level, scope ID, operation fields, and elapsed time. Git command output is forwarded line by line with the same prefix.
If a new repository does not appear in the view, first confirm the workspace is trusted and the directory contains a Git repository, then click Refresh Workspace or reopen the workspace.
If a branch timeline does not load, check that the branch still exists and the worktree is accessible. Error notices appear on the corresponding node and support retry.
If pull requests are empty, check that the remote URL points to github.com, the current GitHub account has repository access, and the branch upstream points to the correct remote repository.
If an unmerged index state only supports per-hunk handling and cannot continue, Git itself has no continue or abort command for that state. Use Write Back and Stage to stage results.
If the extension cannot call the built-in Git API, it falls back to the CLI implementation. If operations still fail, check that Git is available in the VS Code runtime environment.

## ❓ FAQ

| Question | Answer and handling |
|---|---|
| No repositories appear after opening a workspace | Confirm the workspace is trusted and the directory contains Git repositories, then click Refresh Workspace after adding repositories. |
| The Pull button is unavailable | The branch needs upstream configuration, no Git operation in progress, and no uncommitted changes in the worktree. |
| The Pull Requests view shows only some repositories | Only repositories with github.com remotes are queried; others are hidden. |
| The conflict page has no Continue button | Unmerged index states have no native continue or abort command. Use Write Back and Stage instead. |
| Binary files cannot use per-hunk choices | Binary or non-UTF-8 content cannot be parsed as text lines. The extension asks you to choose the whole current or incoming version. |

## 💻 Development and Testing

| Command | Purpose |
|---|---|
| `npm ci` | Install locked dependencies. |
| `npm run build` | Clean and compile the extension to `dist/`. |
| `npm run typecheck` | Run TypeScript type checking. |
| `npm run lint` | Lint source and tests with ESLint. |
| `npm test` | Build, then run all unit tests and simulated webview tests. |
| `npm run test:host` | Build, then run real VS Code extension host smoke tests. Set `VSCODE_EXECUTABLE_PATH` to use a specific VS Code executable. |

Host tests use `@vscode/test-electron` to launch an isolated VS Code and create temporary workspaces, user data directories, and extension directories for each suite.
Temporary directories are cleaned up after tests. Tests do not depend on extensions installed on the developer machine. Running host tests on Linux requires a virtual display tool such as `xvfb`.

## 🤖 Continuous Integration

Continuous integration is defined in `.github/workflows/build-and-test.yml`, with the workflow display name `🏗️ Build and Test`.
The unit test job runs lint, type checking, and unit tests on Ubuntu and Windows.
The host smoke job installs a virtual display tool on Ubuntu, then runs `xvfb-run -a npm run test:host` to verify real VS Code host flows.

---

<a id="chinese"></a>
# 📘 Super Cat's Git Toolbox 使用指南

[English](#english) | 简体中文

本指南按界面和常见任务说明扩展的安装、日常操作、冲突处理、安全限制、配置排错和开发测试方法。
文档以可操作的步骤为主，适合首次安装后按界面顺序阅读，也适合在具体操作遇到问题时快速查阅。

## 🚀 安装与首次启动

扩展运行在 VS Code 的扩展宿主中，需要本地 Git 环境和对工作区的信任授权，然后即可自动发现并管理仓库。
扩展激活或重新加载时不会主动打开、聚焦或切换任何视图，界面仅在用户首次手动点击活动栏扩展入口时加载。打开后本地分支分组默认展开，仓库行默认折叠，拉取请求视图保持折叠。

| 项目 | 要求或方式 |
|---|---|
| 运行环境 | VS Code 1.96 或更高版本，Git 可执行文件位于扩展宿主可访问的路径中。 |
| 工作区 | 受信任的本地文件夹或多根工作区，支持嵌套仓库和链接工作树，不支持虚拟工作区。 |
| 安装扩展 | 在扩展视图中选择从 VSIX 安装，安装完成后打开包含 Git 仓库的工作区。 |
| 源码运行 | 在项目目录执行 `npm ci` 和 `npm run build`，然后在 VS Code 中按 F5 启动扩展开发宿主。 |
| 首次检查 | 确认活动栏出现扩展入口，打开本地分支视图后能看到工作区仓库和默认分支分组。 |

扩展会跳过常见的依赖和构建目录，只在发现 Git 仓库时读取快照，新增或移动仓库后可使用标题栏的刷新工作区按钮重新扫描。

## 🧭 界面与布局

扩展提供两个侧边栏网页视图和两个编辑器面板，分别面向分支管理、拉取请求浏览、远程分支拉取和冲突解决。
本地分支视图按分支名分组，分支分组默认展开，仓库行默认折叠，两个侧边栏视图都会记住用户手动调整的展开状态。
拉取请求视图首次打开时保持折叠，点击查看拉取请求入口后仓库分组展开到拉取请求层，具体拉取请求保持折叠。
窗口较窄时，远程分支页面和冲突解决页面的仓库列表最多完整显示五个仓库，其余高度留给右侧主要内容。
普通刷新会保留已展开的时间线、文件树和已加载提交列表，无法在当前快照中找到的临时节点会按规则清理记忆。

## 🌿 本地分支视图

### 🕒 加载时间线与查看变更

在活动栏选择扩展图标进入本地分支视图，标题栏提供刷新工作区、解决冲突、新建分支和拉取远程分支等入口。
点击仓库行会加载该分支最近的五个提交，数量由 `superCat.commitCount` 控制；点击提交行或未提交更改行可展开对应文件变更树，再次点击可折叠。
当前分支存在未提交修改时，未提交更改行会出现在时间线顶部，展开后可看到未跟踪、已修改和已删除的文件。
变更文件树支持紧凑文件夹展示，文件和文件夹图标来自当前 VS Code 图标主题，修改状态使用不同色调区分。
点击文件行打开原生差异编辑器，新增文件左侧为空，删除文件右侧为空，未提交文件右侧为当前工作树内容。
文件行右侧提供打开文件和还原按钮，已删除文件无法打开文件，未跟踪文件打开时直接打开本地文件。

### 🖱️ 仓库操作与右键菜单

仓库行在满足条件时显示检出、提交、变基、拉取和推送按钮，可用按钮会根据实时快照动态变化。
提交全部修改会先暂存全部变更，再收集提交消息并提交，提交失败时已暂存的变更仍保留在暂存区。
交互式变基会弹出分支选择框，选择目标后打开外部编辑器整理提交，发生冲突时会自动打开冲突解决页面。
拉取仅在分支没有未提交修改时可用，当前分支使用带冲突识别的拉取，未检出分支只允许快进更新。
推送会先沿用上游分支配置，没有上游时询问远程仓库，新分支自动设置上游，已有远端分支可选择普通推送或带租约强制推送。
强制推送、硬重置、丢弃全部修改、还原文件和删除分支等破坏性操作都会先显示确认对话框。

| 右键对象 | 可用操作 |
|---|---|
| 分支行 | 查看拉取请求、复制分支名、添加分支到其他仓库、删除所有仓库中的该分支。 |
| 仓库行 | 在当前分支上查看拉取请求、将其他分支合并到当前分支、删除当前仓库中的该分支。 |
| 提交行 | 复制提交消息、将其他分支的提交拣选到当前分支、软重置或硬重置到该提交。 |
| 未提交行 | 提交全部修改、丢弃全部未提交修改，已忽略文件不会被丢弃。 |

复制分支名和复制提交消息会复制完整内容并弹出成功通知，提交消息会统一换行格式并移除末尾多余换行。
合并、拣选、重置和删除等右键操作会根据当前仓库是否已有操作、分支是否已检出等条件启用或禁用。

### 🌱 分支管理与批量操作

点击标题栏新建分支按钮，输入新分支名称后选择基准分支和目标仓库，扩展会在不切换分支的情况下批量创建。
分支名称在调用 Git 之前会按 Git 引用规则校验，非法名称、首尾空白和危险前缀都会被直接拒绝。
分支行右键菜单中的添加分支到仓库会探测所有仓库的远程同名分支，并让用户选择拉取远程分支或从本地基准创建。
远程探测失败的仓库会显示失败原因并允许选择本地创建，批量执行时每个仓库独立收集错误并在结束时汇总提示。

| 删除方式 | 行为说明 |
|---|---|
| 删除当前仓库分支 | 分支被工作树检出时先暂存未提交修改、切换到安全分支再强制删除，完成后恢复暂存。 |
| 删除所有仓库分支 | 跳过默认分支和只有一个本地分支的仓库，删除前展示受影响仓库数量并要求确认。 |
| 删除失败保护 | 恢复暂存失败时保留临时暂存并提示手动处理，删除失败时尽量切回原分支并恢复暂存。 |

删除分支可能丢失未合并提交，默认分支和唯一分支不会被无保护删除，恢复失败时会明确提示保留的临时暂存。

### 🔄 实时刷新与停止任务

文件保存、创建、删除和工作树状态变化会触发防抖刷新，只重新检查受影响仓库的未提交状态。
仓库元数据变化会触发轻量指纹检查，只有真正变化的仓库才重新读取完整快照，避免频繁执行完整 Git 查询。
本地分支视图可见时每十秒检查增量状态，并定期额外核对未提交状态作为文件监听的兜底。
标题栏的刷新工作区按钮会重新扫描工作区仓库并同步刷新拉取请求页面和冲突面板，适合在新增或移动仓库后使用。
刷新或后台任务运行期间可以点击停止刷新按钮取消当前可取消任务，已停止的加载不会污染缓存。

## 🔀 拉取请求视图

在分支行或仓库行右键选择查看拉取请求，视图会按所选分支或仓库查询 GitHub 开放拉取请求，并按仓库分组展示。
只有配置了 github.com 远程仓库的仓库会出现在拉取请求结果中，未配置远程的本地仓库会被整组隐藏而不是显示错误。
首次查询需要登录 GitHub 并授权仓库访问权限，登录后后续可用性检查和活动运行轮询会尽量使用静默会话。
分支配置了上游时以上游为准，上游必须指向 github.com，没有上游时会根据 GitHub 远程和已有跟踪引用推断来源。
视图会同时查询当前仓库和检测到的父仓库，并按仓库和拉取请求编号合并重复结果，避免同一拉取请求重复出现。

首次点击拉取请求行会加载该分支的工作流分组，之后点击可展开或折叠；工作流按名称排序，每个工作流默认显示最新三条运行记录，数量由 `superCat.runCount` 控制。
点击工作流行展开其运行记录，点击运行记录打开 GitHub 运行页面，右键点击拉取请求并选择 View in Web Page 可打开拉取请求页面。
展开后的拉取请求行提供工作流展开或折叠按钮和刷新按钮，展开后的工作流行提供刷新按钮，折叠时这些按钮和刷新进度均不显示；标题栏提供清空、展开或折叠以及刷新按钮。
运行中的工作流每十秒刷新一次状态，其他已完成运行不会主动轮询。
工作流列表按拉取请求缓存十分钟，点击刷新会丢弃预取缓存和工作流名称缓存并重新查询。标题栏的清空按钮会清空当前拉取请求结果。
查询过程中可以点击停止加载按钮，取消操作会中止正在进行的拉取请求和运行记录分页请求。
查询失败时会按仓库和分支显示问题提示，部分分页失败会保留已取回的运行记录，网络超时和限流会自动重试。

## ☁️ 拉取远程分支页面

点击本地分支视图标题栏的拉取远程分支按钮打开编辑器页面，左侧为本地仓库列表，右侧为所选仓库的远程分支列表。
打开页面后自动选中并加载第一个仓库，已有缓存时先显示缓存列表，远程引用探测完成后先显示分支列表，提交时间等元数据补齐后再更新排序。
点击左侧仓库可切换目标。已加载的仓库会保留现有列表与选择，并在后台增量同步，只重新探测远程引用，仅为新出现或引用变化的分支抓取提交元数据。点击重新加载会重新扫描工作区仓库，并保留仍然存在的仓库已经加载的分支。
搜索框输入名称后会以防抖方式查询，匹配分支名包含关键字的记录。
Local repositories 标题栏的 Clear 按钮清空所有仓库的已选分支，Remote branches 标题栏的 Clear 按钮只清空当前仓库的已选分支，页面底部只保留选择汇总与 Confirm 按钮。
已存在于本地的分支会显示本地标记并禁止选择，其余分支支持单击、按住控制键多选和按住上档键区间选择。普通单击与上档键范围选择只替换当前仓库的选择，切换仓库或重新加载仓库列表后保留其他仓库的已选分支。
点击加载更多按当前分页大小继续读取后续分支，分页大小默认二十且最大二百，总数和当前进度显示在按钮和标题中。
点击 Confirm 后会拉取所有仓库中的全部已选目标，不同仓库并行、同一仓库串行，最多同时处理四个仓库，进度逐项更新。
每个目标成功后会在列表中标记为本地分支并取消选中，失败项保留在汇总信息中，页面底部给出完成和失败数量。
拉取远程分支只会创建本地跟踪分支并抓取所需引用，不会切换当前检出分支，也不会修改工作区文件。
远程列表缓存有效期为三十秒，缓存过期后再次搜索或翻页会增量读取，同一仓库的并发查询共享一次远程读取，过期结果不会写入缓存。远程探测失败或停止刷新时保留缓存分支并显示错误。

## 🛠️ 解决冲突页面

### 🔎 打开与查看冲突

拉取、变基、合并、拣选、还原或补丁应用因冲突停止时，扩展会自动打开冲突解决页面，也可以从本地分支视图标题栏重新打开。
仓库存在未合并索引但没有继续或放弃操作标记时同样会出现在冲突页面，用于手工合并和暂存弹出等场景。
左侧列表展示所有处于冲突或操作中的仓库，右侧按文件展示冲突块、文件摘要、当前选择状态和已暂存文件。
页面顶部会显示当前操作类型、分支、提交步骤和提交主题，带有冲突数、已解决文件数和操作按钮的页脚固定在底部。
点击重新加载会重新扫描工作区仓库，点击刷新会重新读取当前仓库列表并仅推送发生变化的仓库。

### 🧩 文本冲突与整文件选择

文本冲突块内嵌差异对比，仅展示冲突内容，支持并排与内联布局切换，以及行级底色、词级高亮和空行对齐。
文本冲突块上方显示来源标签，中间展示当前侧和传入侧内容，底部提供保留当前侧、保留传入侧、合并双方和手动编辑四个选项。
当前侧对应暂存区第二阶段，传入侧对应第三阶段，这一映射在所有操作类型中保持一致，与 VS Code 原生冲突视图一致。
选择某个选项只在本地标记该冲突块，不会立刻改写磁盘文件，标记后的冲突块折叠为一行并显示编号、选择和删除按钮。
手动编辑选项会展开文本框，可输入任意解决文本并点击应用编辑，扩展会按文件主要换行风格写回。

| 冲突类型 | 解决方式 |
|---|---|
| 文本冲突 | 逐块选择保留当前侧、保留传入侧、合并双方或手动输入。 |
| 二进制或非 UTF-8 文件 | 选择保留当前版本或保留传入版本。 |
| 单侧删除冲突 | 选择保留存在的一侧或接受某一侧删除。 |
| 两侧都删除 | 无需选择即可进入待暂存状态。 |

### ✍️ 手动编辑同步与丢弃

点击打开文件按钮会在编辑器中打开冲突文件，用户可以直接删除或修改冲突标记并保存。
页面通过文件监听器发现保存后，只重新读取该文件并更新对应文件卡片，不会重载整个仓库详情。
被手动消除的冲突块显示为已在编辑器中解决，仍保留的冲突块继续使用原编号并保留匹配的待提交决定。
如果手动修改改变了冲突块内容，原有待提交决定会失效并要求重新选择，文件内容未变时已有决定保持有效。
文件卡片上会显示已编辑状态和丢弃更改按钮，用于恢复原始冲突内容，其余文件的选择和草稿不会受影响。
丢弃单个手动解决块或丢弃整个文件时，扩展会优先从基线恢复原始冲突文本，否则调用 Git 重新生成冲突标记。
恢复文件后会清空该文件对应的待提交决定并同步已打开的编辑器缓冲区，但不会自动暂存该文件。
未解决冲突块上的丢弃只撤回本地决定并恢复展开状态，不会修改磁盘上的冲突文件。

### ✅ 写回、暂存、继续与放弃

所有待处理冲突标记完成后，如果当前操作支持继续命令，点击继续会先统一写回文件、执行暂存，再运行对应的继续命令。
继续执行后如果遇到下一个冲突，页面保持打开并刷新新的冲突列表，提示当前操作停在下一步。
对于仅有未合并索引且不支持继续或放弃命令的状态，页脚显示写回并暂存按钮，点击后只写回并暂存冲突结果。
统一写回前会校验每个文件的修订标识，发现磁盘内容已变化时拒绝提交并提示重新查看冲突。
写回失败时会尽量将已修改的文件恢复到原始内容，暂存步骤使用一次命令处理全部冲突路径。
支持原生放弃的操作会显示放弃按钮，确认后会丢弃本次操作的全部解决结果和未提交修改并恢复之前的分支状态。
当所有仓库都不再存在冲突操作时页面自动关闭，多仓库场景下某个仓库结束后会停留在下一个仓库。
页面底部的进度会区分冲突块总数、已决定数、已解决文件和已暂存文件，按钮会根据完成度和忙碌状态禁用。

## 🛡️ 安全确认与操作限制

扩展对可能造成数据丢失或修改远端历史的操作统一要求确认，并在确认对话框中说明影响范围。
强制推送使用带租约方式，仍然可能覆盖远端在最近一次抓取后发生的变化，执行前会显示确认并记录结果。
硬重置和丢弃全部修改会覆盖已跟踪文件，未跟踪文件移入系统回收站，已忽略文件保持不变。
还原未提交文件会丢弃该文件的所有暂存和工作区修改，还原已提交文件会把旧版本写回工作区且不改动提交历史。
删除分支可能丢失未合并提交，删除所有仓库中的分支前会展示受影响仓库数量并要求确认。
冲突放弃会丢弃本次操作中的所有解决结果和未提交修改，放弃前需要确认。
差异与冲突文本读取限制单对象 2 MiB，只支持 UTF-8 文本，超出限制或二进制内容会使用整文件选择或提示错误。
GitHub 查询只支持 github.com 远程仓库，重定向只允许同一接口主机，令牌不会写入日志或被发送到其他域名。
日志会对远程地址凭据、GitHub 令牌和授权头脱敏，日志只在当前 VS Code 会话的输出通道保留。

## ⚙️ 配置、日志与排错

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `superCat.defaultBranch` | `main` | 默认分支名，用于分支分组、排序和删除分支时的优先切换目标。 |
| `superCat.logLevel` | `info` | 日志级别，可选 `off`、`error`、`warn`、`info` 和 `debug`。 |
| `superCat.commitCount` | `5` | 展开仓库行时加载的最近提交数量，范围 1 至 100。 |
| `superCat.runCount` | `3` | 每个工作流下展示的最新运行记录数量，范围 1 至 50。 |
| `superCat.expandBranchesOnStartup` | `true` | 扩展激活时是否展开本地分支分组。 |

日志包含时间、时区偏移、级别、作用域编号、操作字段和耗时，Git 命令输出会按行附加相同前缀转发到输出通道。
如果新仓库没有出现在视图中，先确认工作区已信任且目录确实包含 Git 仓库，再点击刷新工作区或重新打开工作区。
如果分支时间线没有加载，检查分支是否仍然存在以及工作树是否有权限访问，错误提示会显示在对应节点上并支持重试。
如果拉取请求为空，检查远程地址是否为 github.com、当前 GitHub 账号是否有仓库权限，以及分支上游是否指向正确的远程仓库。
如果从未合并索引状态只能逐块处理而无法继续操作，这是 Git 本身没有继续或放弃命令的表现，可使用写回并暂存按钮完成暂存。
如果扩展无法调用内置 Git 接口，会自动回退到命令行实现，仍无法操作时检查 Git 是否在 VS Code 运行环境中可用。

## ❓ 常见问题

| 问题 | 说明与处理 |
|---|---|
| 打开工作区后没有看到仓库 | 确认工作区处于受信任模式且目录包含 Git 仓库，新增仓库后点击刷新工作区。 |
| 拉取按钮不可用 | 分支需要存在上游配置、当前没有进行中的 Git 操作且工作树没有未提交修改。 |
| 拉取请求视图只显示部分仓库 | 只有配置 github.com 远程仓库的仓库会参与查询，其他仓库会被隐藏。 |
| 冲突页面没有继续按钮 | 仅有未合并索引的状态没有原生继续或放弃命令，请使用写回并暂存按钮。 |
| 二进制文件不能逐块选择 | 二进制或非 UTF-8 内容无法按文本行解析，扩展会要求选择整份当前或传入版本。 |

## 💻 开发与测试

| 命令 | 作用 |
|---|---|
| `npm ci` | 安装锁定依赖。 |
| `npm run build` | 清理并编译扩展到 `dist/` 目录。 |
| `npm run typecheck` | 执行 TypeScript 类型检查。 |
| `npm run lint` | 使用 ESLint 检查源码和测试。 |
| `npm test` | 构建后运行全部单元测试和模拟网页测试。 |
| `npm run test:host` | 构建后运行真实 VS Code 扩展宿主冒烟测试，可设置 `VSCODE_EXECUTABLE_PATH` 指定本机可执行文件。 |

宿主测试通过 `@vscode/test-electron` 启动隔离的 VS Code，并为每个套件创建临时工作区、用户数据目录和扩展目录。
测试结束后临时目录会自动清理，不依赖开发者本机已安装的扩展，Linux 环境运行宿主测试需要先安装虚拟显示工具。

## 🤖 持续集成

持续集成配置位于 `.github/workflows/build-and-test.yml`，工作流显示名称为 `🏗️ Build and Test`。
单元测试任务在 Ubuntu 和 Windows 上执行 lint、类型检查和单元测试。
宿主冒烟任务在 Ubuntu 上安装虚拟显示工具后执行 `xvfb-run -a npm run test:host`，验证真实 VS Code 宿主流程。