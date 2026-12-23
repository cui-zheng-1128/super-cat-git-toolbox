import { execFile } from 'node:child_process';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { describe, type Logger } from '../logging/log';
import { parseRemoteTrackingRef, sameFsPath } from './repository';

let gitLogger: Logger | undefined;

// 扩展激活时注入统一日志器，直接调用这些函数的单元测试保持静默。
export function setGitLogger(logger: Logger | undefined): void {
  gitLogger = logger;
}

// upstreamRemote 和 upstreamMerge 分别来自 branch.<name>.remote 与 branch.<name>.merge。
export type OperationKind = 'rebase' | 'merge' | 'cherry-pick' | 'revert' | 'am' | 'unmerged';
export type RepositoryOperation = { kind: OperationKind; branch?: string };
// 以该前缀命名的内部临时分支只供操作过程使用，不进入 Local Branches 和分支选择列表。
export const TEMPORARY_BRANCH_PREFIX = 'super-cat-tmp/';
export function isTemporaryBranchName(name: string): boolean {
  return name.startsWith(TEMPORARY_BRANCH_PREFIX);
}
export type Ref = { name: string; fullName: string; oid: string; upstream?: string; upstreamRemote?: string; upstreamMerge?: string };
export type Remote = { name: string; url: string };
export type Change = { status: string; path: string; oldPath?: string; uncommitted?: boolean; untracked?: boolean };
export type Repository = {
  root: string;
  commonDir: string;
  name: string;
  head?: string;
  branch?: string;
  operation?: RepositoryOperation;
  // 索引中仍有未合并条目时才算存在真实冲突，仅进行中的操作标记不代表有冲突。
  conflicted?: boolean;
  dirty: boolean;
  otherWorktreeDirty: Record<string, boolean>;
  local: Ref[];
  tracking: Ref[];
  remotes: Remote[];
  otherWorktrees: Record<string, string>;
};
// worktree 表示源码检出的目录；其文件（包括未提交修改）用于替换右侧提交内容。
export type Span = { left: string; right: string; worktree?: string };
export type Commit = { oid: string; shortOid: string; author: string; date: string; subject: string; message: string; parents: string[] };

const excluded = new Set(['.git', 'node_modules', '.venv', 'vendor', 'dist', 'build', 'target']);
const oidPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export class GitError extends Error {
  constructor(operation: string, readonly exitCode: number | string | null | undefined) {
    super(`Git ${operation} failed (${exitCode ?? 'process terminated'}).`);
  }
}

async function git(root: string, args: string[], signal?: AbortSignal, maxBuffer = 16 * 1024 * 1024): Promise<Buffer> {
  const span = gitLogger?.begin('git', `git ${args.join(' ')}`, { cwd: root }, 'debug');
  return new Promise((resolve, reject) => {
    execFile('git', ['-c', 'core.fsmonitor=false', '-c', 'core.quotepath=false', ...args], {
      cwd: root,
      encoding: 'buffer',
      signal,
      timeout: 60_000,
      maxBuffer,
      windowsHide: true,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' }
    }, (error, stdout) => {
      if (error) {
        const reason = signal?.aborted ? signal.reason : new GitError(args[0], error.code);
        if (signal?.aborted) { span?.warn('Git 读取已取消', { cwd: root }); }
        span?.fail(reason, { cwd: root, exitCode: error.code });
        reject(reason);
      } else {
        span?.end({ cwd: root, bytes: stdout.length });
        resolve(stdout);
      }
    });
  });
}

async function text(root: string, args: string[], signal?: AbortSignal): Promise<string> {
  return (await git(root, args, signal)).toString('utf8');
}

export async function mapLimited<T, R>(values: readonly T[], limit: number, run: (value: T) => Promise<R>): Promise<R[]> {
  const result: R[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(values.length, limit) }, async () => {
    while (next < values.length) {
      const index = next++;
      result[index] = await run(values[index]);
    }
  }));
  return result;
}

export async function discover(folders: readonly string[], signal?: AbortSignal) {
  const roots = new Map<string, string>();
  const visited = new Set<string>();
  const errors: { path: string; error: string }[] = [];
  const queue = await mapLimited(folders, 4, async folder => {
    try { return await realpath(folder); }
    catch (error) { errors.push({ path: folder, error: describe(error) }); }
    return undefined;
  });
  const pathKey = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path;
  for (let index = 0; index < queue.length;) {
    signal?.throwIfAborted();
    const batch = queue.slice(index, index + 8);
    index += batch.length;
    await Promise.all(batch.map(async folder => {
      if (!folder || visited.has(pathKey(folder))) { return; }
      visited.add(pathKey(folder));
      try {
        const entries = await readdir(folder, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isDirectory() && !excluded.has(entry.name.toLowerCase())) {
            queue.push(join(folder, entry.name));
          }
        }
        if (entries.some(entry => entry.name === '.git' && (entry.isDirectory() || entry.isFile()))) {
          const top = await text(folder, ['rev-parse', '--show-toplevel'], signal);
          const root = await realpath(top.replace(/\r?\n$/, ''));
          roots.set(pathKey(root), root);
        }
      } catch (error) {
        signal?.throwIfAborted();
        errors.push({ path: folder, error: describe(error) });
      }
    }));
  }
  return { roots: [...roots.values()].sort(), errors };
}

function splitNul(text: string): string[] {
  if (!text) { return []; }
  if (!text.endsWith('\0')) { throw new Error('Git returned an incomplete record.'); }
  return text.slice(0, -1).split('\0');
}

export function parseStatus(output: string): Pick<Repository, 'head' | 'branch' | 'dirty'> & { unmerged?: boolean } {
  const result: Pick<Repository, 'head' | 'branch' | 'dirty'> & { unmerged?: boolean } = { dirty: false };
  for (const record of splitNul(output)) {
    if (record.startsWith('# branch.oid ')) {
      const oid = record.slice('# branch.oid '.length);
      if (oidPattern.test(oid)) { result.head = oid; }
    } else if (record.startsWith('# branch.head ')) {
      const branch = record.slice('# branch.head '.length);
      if (branch !== '(detached)') { result.branch = branch; }
    } else if (!record.startsWith('#')) {
      result.dirty = true;
      if (record.startsWith('u ')) { result.unmerged = true; }
    }
  }
  return result;
}

export async function statusDirty(root: string, signal?: AbortSignal): Promise<boolean> {
  const output = await text(root, ['status', '--porcelain=v2', '-z', '--untracked-files=normal'], signal);
  return parseStatus(output).dirty;
}

// 只读取当前 HEAD 与所在分支，用于展开未提交更改前确认工作树，比完整快照少执行引用、远程和工作树查询。
export async function readHead(root: string, signal?: AbortSignal): Promise<Pick<Repository, 'head' | 'branch'>> {
  const output = await text(root, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=no'], signal);
  const { head, branch } = parseStatus(output);
  return { head, branch };
}

function parseRefs(output: string): Pick<Repository, 'local' | 'tracking'> {
  const local: Ref[] = [];
  const tracking: Ref[] = [];
  for (const line of output.split(/\r?\n/).filter(Boolean)) {
    const [fullName, oid, upstream, symbolic, upstreamRemote, upstreamMerge] = line.split('\0');
    if (symbolic) { continue; }
    if (!oidPattern.test(oid)) { throw new Error('Git returned an invalid object ID.'); }
    if (fullName.startsWith('refs/heads/')) {
      const name = fullName.slice(11);
      if (!isTemporaryBranchName(name)) {
        local.push({
          fullName, name, oid, upstream: upstream || undefined,
          upstreamRemote: upstreamRemote || undefined, upstreamMerge: upstreamMerge || undefined
        });
      }
    } else if (fullName.startsWith('refs/remotes/')) {
      tracking.push({ fullName, name: fullName.slice(13), oid });
    }
  }
  return { local, tracking };
}

// 将同一仓库中在其他工作树检出的分支映射到对应的工作树路径。
export function parseWorktrees(output: string, root: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const block of output.split(/\r?\n\r?\n/)) {
    const path = /^worktree (.+)$/m.exec(block)?.[1];
    const branch = /^branch refs\/heads\/(.+)$/m.exec(block)?.[1];
    if (path && branch && !sameFsPath(path, root)) { result[branch] = resolve(path); }
  }
  return result;
}

export async function resolveGitDirs(root: string): Promise<{ gitDir: string; commonDir: string }> {
  const dotGit = join(root, '.git');
  let gitDir = dotGit;
  if ((await stat(dotGit)).isFile()) {
    const match = /^gitdir:\s*(.+)$/m.exec(await readFile(dotGit, 'utf8'));
    if (!match) { throw new Error(`${dotGit} does not point to a Git directory.`); }
    gitDir = resolve(root, match[1].trim());
  }
  const commonDir = await readFile(join(gitDir, 'commondir'), 'utf8')
    .then(path => resolve(gitDir, path.trim()), () => gitDir);
  return { gitDir, commonDir };
}

export async function pathExists(path: string): Promise<boolean> {
  try { await stat(path); return true; }
  catch { return false; }
}

export async function headBranchOf(gitDir: string): Promise<string | undefined> {
  try {
    const match = /^ref:\s*refs\/heads\/(.+)$/m.exec((await readFile(join(gitDir, 'HEAD'), 'utf8')).trim());
    return match?.[1];
  } catch { return undefined; }
}

// 只读取操作标记，不解析未合并文件，供仓库快照和刷新指纹共用。
export async function readOperationMarker(gitDir: string): Promise<RepositoryOperation | undefined> {
  for (const directory of ['rebase-merge', 'rebase-apply']) {
    const path = join(gitDir, directory);
    if (!(await pathExists(path))) { continue; }
    let branch: string | undefined;
    try {
      const headName = (await readFile(join(path, 'head-name'), 'utf8')).trim();
      if (headName.startsWith('refs/heads/')) { branch = headName.slice(11); }
    } catch { /* 操作进行到只差提交信息时 head-name 仍存在，读取失败按未知分支处理 */ }
    if (directory === 'rebase-apply' && await pathExists(join(path, 'applying'))) {
      return { kind: 'am', branch: branch ?? await headBranchOf(gitDir) };
    }
    return { kind: 'rebase', branch };
  }
  if (await pathExists(join(gitDir, 'CHERRY_PICK_HEAD'))) { return { kind: 'cherry-pick', branch: await headBranchOf(gitDir) }; }
  if (await pathExists(join(gitDir, 'REVERT_HEAD'))) { return { kind: 'revert', branch: await headBranchOf(gitDir) }; }
  if (await pathExists(join(gitDir, 'MERGE_HEAD'))) { return { kind: 'merge', branch: await headBranchOf(gitDir) }; }
  return undefined;
}

// 仅通过文件状态为分支视图背后的文件生成指纹，因此轮询不会启动 Git 进程。
export async function readGitState(root: string): Promise<string> {
  const { gitDir, commonDir } = await resolveGitDirs(root);
  const parts: string[] = [];
  const add = async (path: string) => {
    try {
      const info = await stat(path);
      parts.push(`${path}:${info.mtimeMs}:${info.size}`);
    } catch { parts.push(`${path}:-`); }
  };
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    await Promise.all(entries.map(entry => entry.isDirectory() ? walk(join(dir, entry.name)) : add(join(dir, entry.name))));
  };
  const worktrees = await readdir(join(commonDir, 'worktrees'), { withFileTypes: true }).catch(() => []);
  await Promise.all([
    add(join(gitDir, 'HEAD')), add(join(gitDir, 'index')),
    add(join(gitDir, 'MERGE_HEAD')), add(join(gitDir, 'MERGE_MSG')),
    add(join(gitDir, 'CHERRY_PICK_HEAD')), add(join(gitDir, 'REVERT_HEAD')), add(join(gitDir, 'ORIG_HEAD')),
    walk(join(gitDir, 'rebase-merge')), walk(join(gitDir, 'rebase-apply')), walk(join(gitDir, 'sequencer')),
    add(join(commonDir, 'packed-refs')), add(join(commonDir, 'config')),
    walk(join(commonDir, 'refs', 'heads')), walk(join(commonDir, 'refs', 'remotes')),
    ...worktrees.filter(entry => entry.isDirectory()).flatMap(entry => [
      add(join(commonDir, 'worktrees', entry.name, 'HEAD')),
      add(join(commonDir, 'worktrees', entry.name, 'index')),
      add(join(commonDir, 'worktrees', entry.name, 'MERGE_HEAD')),
      add(join(commonDir, 'worktrees', entry.name, 'MERGE_MSG')),
      add(join(commonDir, 'worktrees', entry.name, 'CHERRY_PICK_HEAD')),
      add(join(commonDir, 'worktrees', entry.name, 'REVERT_HEAD')),
      walk(join(commonDir, 'worktrees', entry.name, 'rebase-merge')),
      walk(join(commonDir, 'worktrees', entry.name, 'rebase-apply')),
      walk(join(commonDir, 'worktrees', entry.name, 'sequencer'))
    ])
  ]);
  return parts.sort().join('\n');
}

export async function snapshot(root: string, signal?: AbortSignal): Promise<Repository> {
  const [status, refs, remotes, worktrees] = await Promise.all([
    text(root, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=normal'], signal),
    text(root, ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(upstream)%00%(symref)%00%(upstream:remotename)%00%(upstream:remoteref)',
      'refs/heads', 'refs/remotes'], signal),
    text(root, ['remote', '-v'], signal),
    text(root, ['worktree', 'list', '--porcelain'], signal).catch(() => '')
  ]);
  const fetchRemotes = remotes.split(/\r?\n/).flatMap(line => {
    const match = /^([^\t]+)\t(.+) \(fetch\)$/.exec(line);
    return match ? [{ name: match[1], url: match[2] }] : [];
  });
  const { local, tracking } = parseRefs(refs);
  const { gitDir, commonDir } = await resolveGitDirs(root);
  const parsedStatus = parseStatus(status);
  const { unmerged, ...statusInfo } = parsedStatus;
  const operation = await readOperationMarker(gitDir) ?? (unmerged ? { kind: 'unmerged' as const, branch: parsedStatus.branch } : undefined);
  const otherWorktrees = parseWorktrees(worktrees, root);
  const paths = [...new Set(Object.values(otherWorktrees))];
  const dirty = await mapLimited(paths, 4, async path => {
    const output = await text(path, ['status', '--porcelain=v2', '-z', '--untracked-files=normal'], signal);
    return parseStatus(output).dirty;
  });
  return {
    root, commonDir, name: basename(root), ...statusInfo, conflicted: !!unmerged, ...(operation ? { operation } : {}),
    local, tracking, remotes: fetchRemotes,
    otherWorktrees, otherWorktreeDirty: Object.fromEntries(paths.map((path, index) => [path, dirty[index]]))
  };
}

export function parseDifferences(output: string): Change[] {
  const tokens = splitNul(output);
  const result: Change[] = [];
  for (let i = 0; i < tokens.length;) {
    const status = tokens[i++];
    const first = tokens[i++];
    const renamed = status.startsWith('R') || status.startsWith('C');
    const path = renamed ? tokens[i++] : first;
    if (!first || !path) { throw new Error('Git returned an incomplete file difference.'); }
    result.push({ status, path, oldPath: renamed ? first : undefined });
  }
  return result;
}

export function parseCommits(output: string): Commit[] {
  if (!output) { return []; }
  if (!output.endsWith('\x1e\n')) { throw new Error('Git returned an incomplete commit list.'); }
  return output.slice(0, -2).split('\x1e\n').map(record => {
    const [oid, shortOid, author, date, subject, message, parentLine] = record.split('\0');
    if (!oidPattern.test(oid) || shortOid === undefined || author === undefined || date === undefined || subject === undefined || message === undefined) {
      throw new Error('Git returned an incomplete commit record.');
    }
    return {
      oid, shortOid, author, date, subject,
      message: message.replace(/\r\n?/g, '\n').replace(/\n+$/, ''),
      parents: parentLine ? parentLine.split(' ').filter(Boolean) : []
    };
  });
}

export async function recentCommits(root: string, branchOid: string, limit = 5, signal?: AbortSignal): Promise<Commit[]> {
  if (!oidPattern.test(branchOid)) { throw new Error('Expected a commit object ID.'); }
  if (!Number.isInteger(limit) || limit < 1) { throw new Error('Commit limit must be a positive integer.'); }
  const output = await text(root, [
    'log', '-n', String(limit), '--format=%H%x00%h%x00%an%x00%aI%x00%s%x00%B%x00%P%x1e', branchOid, '--'
  ], signal);
  return parseCommits(output);
}

// 查找资源管理器式目录压缩可以合并的文件夹：其实际快照只有一个子节点，且该子节点也是文件夹。
export async function compactableDirectories(root: string, span: Span, changes: readonly Change[], signal?: AbortSignal): Promise<Set<string>> {
  const directories = new Set<string>();
  for (const change of changes) {
    const parts = change.path.split('/');
    parts.pop();
    let path = '';
    for (const part of parts) {
      path = path ? `${path}/${part}` : part;
      directories.add(path);
    }
  }
  const compactable = new Set<string>();
  if (!directories.size) { return compactable; }
  if (!span.worktree && span.right) {
    // 一次列出涉及的顶层目录，再在内存中判断每个被改动目录是否只有一个子目录。
    const roots = [...directories].filter(directory => {
      const slash = directory.lastIndexOf('/');
      return slash < 0 || !directories.has(directory.slice(0, slash));
    });
    try {
      const output = (await git(root, ['ls-tree', '-r', '-t', '-z', span.right, '--', ...roots.map(directory => `:(literal)${directory}`)], signal, 64 * 1024 * 1024)).toString('utf8');
      const children = new Map<string, { count: number; onlyTree: boolean }>();
      for (const record of splitNul(output)) {
        const tab = record.indexOf('\t');
        if (tab < 0) { continue; }
        const type = record.slice(0, tab).split(' ')[1];
        const path = record.slice(tab + 1);
        const slash = path.lastIndexOf('/');
        if (slash <= 0) { continue; }
        const parent = path.slice(0, slash);
        if (!directories.has(parent)) { continue; }
        const current = children.get(parent) ?? { count: 0, onlyTree: true };
        current.count++;
        if (type !== 'tree') { current.onlyTree = false; }
        children.set(parent, current);
      }
      for (const [directory, info] of children) {
        if (info.count === 1 && info.onlyTree) { compactable.add(directory); }
      }
      return compactable;
    } catch (error) {
      if (signal?.aborted) { throw error; }
      // 批量读取失败时退回逐目录查询，保持原有可用性。
    }
  }
  await mapLimited([...directories], 8, async directory => {
    try {
      if (span.worktree) {
        const entries = await readdir(join(span.worktree, directory));
        if (entries.length !== 1) { return; }
        if ((await stat(join(span.worktree, directory, entries[0]))).isDirectory()) { compactable.add(directory); }
        return;
      }
      if (!span.right) { return; }
      const output = await text(root, ['ls-tree', '-z', `${span.right}:${directory}`], signal);
      const entries = splitNul(output).filter(Boolean);
      if (entries.length === 1 && entries[0].split('\t')[0]?.split(' ')[1] === 'tree') { compactable.add(directory); }
    } catch {
      // 缺失或无法读取的快照文件夹保持不压缩。
    }
  });
  return compactable;
}

// 列出提交相对第一个父提交变更的所有路径；根提交与空树比较。
export async function commitChanges(root: string, oid: string, signal?: AbortSignal, knownParent?: string) {
  if (!oidPattern.test(oid)) { throw new Error('Invalid commit object ID.'); }
  const parent = knownParent !== undefined && (knownParent === '' || oidPattern.test(knownParent))
    ? knownParent
    : (await text(root, ['rev-list', '--parents', '-n', '1', oid], signal)).trim().split(' ')[1] ?? '';
  if (!parent) {
    const changes = parseDifferences(await text(root, [
      'diff-tree', '--root', '--no-commit-id', '--name-status', '-r', '-z', '-M', oid, '--'
    ], signal));
    return { changes, span: { left: '', right: oid } };
  }
  const changes = parseDifferences(await text(root, [
    'diff', '--name-status', '-z', '-M', '--no-ext-diff', '--no-textconv', parent, oid, '--'
  ], signal));
  return { changes, span: { left: parent, right: oid } };
}

// 包含已暂存、未暂存和未跟踪文件，右侧显示当前检出的文件内容。
export async function worktreeChanges(worktree: string, head: string, signal?: AbortSignal) {
  if (!oidPattern.test(head)) { throw new Error('The current branch has no commit available.'); }
  const [differences, untracked] = await Promise.all([
    text(worktree, ['diff', '--name-status', '-z', '-M', '--no-ext-diff', '--no-textconv', head, '--'], signal),
    text(worktree, ['ls-files', '--others', '--exclude-standard', '-z'], signal)
  ]);
  const changes = parseDifferences(differences);
  const listed = new Set(changes.map(change => change.path));
  for (const path of splitNul(untracked)) {
    if (!listed.has(path)) { changes.push({ status: 'A', path, untracked: true }); }
  }
  for (const change of changes) { change.uncommitted = true; }
  return { changes, span: { left: head, right: head, worktree } };
}

export async function readBlob(root: string, ref: string, path: string): Promise<Buffer> {
  if (!oidPattern.test(ref)) { throw new Error('Invalid diff revision.'); }
  const object = `${ref}:${path}`;
  const type = (await text(root, ['cat-file', '-t', object])).trim();
  if (type !== 'blob') { throw new Error('The selected path is not a regular Git blob.'); }
  try { return await git(root, ['cat-file', 'blob', object], undefined, 2 * 1024 * 1024); }
  catch (error) {
    if (error instanceof GitError && error.exitCode === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      throw new Error('The Git version exceeds the 2 MiB text diff limit.', { cause: error });
    }
    throw error;
  }
}

export class GitCommandError extends Error {
  constructor(readonly output: string, operation: string) {
    super(`git ${operation} failed: ${output.trim().split(/\r?\n/).slice(-4).join(' ') || 'no output'}`);
  }
}

export type RunGitOptions = {
  env?: Record<string, string | undefined>;
  // 0 表示不设超时，交互式 rebase 等需要用户先完成编辑器操作的命令使用。
  timeout?: number;
  maxBuffer?: number;
};

// 执行用户请求的 Git 命令并返回合并后的输出；参数不会经过 shell。
export async function runGit(root: string, args: string[], signal?: AbortSignal, options: RunGitOptions = {}): Promise<string> {
  const span = gitLogger?.begin('git-write', `git ${args.join(' ')}`, { cwd: root }, 'debug');
  return new Promise((resolve, reject) => {
    execFile('git', args, {
      cwd: root, encoding: 'utf8', signal, windowsHide: true,
      timeout: options.timeout ?? 300_000, maxBuffer: options.maxBuffer ?? 8 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...options.env }
    }, (error, stdout, stderr) => {
      const output = [stdout, stderr].filter(Boolean).join('\n');
      if (error) {
        const reason = signal?.aborted ? signal.reason : new GitCommandError(output, args[0]);
        span?.fail(reason, { cwd: root, exitCode: error.code, outputBytes: output.length });
        reject(reason);
      } else {
        span?.end({ cwd: root, outputBytes: output.length });
        resolve(output);
      }
    });
  });
}

export async function readObject(root: string, oid: string, signal?: AbortSignal, maxBytes = 2 * 1024 * 1024): Promise<Buffer> {
  if (!oidPattern.test(oid)) { throw new Error('Invalid Git object ID.'); }
  try { return await git(root, ['cat-file', 'blob', oid], signal, maxBytes); }
  catch (error) {
    if (error instanceof GitError && (error.exitCode === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || error.exitCode === 'ENOBUFS')) {
      throw new Error('The Git object exceeds the 2 MiB conflict text limit.', { cause: error });
    }
    throw error;
  }
}

export type UnmergedEntry = { mode: string; oid: string; stage: 1 | 2 | 3; path: string };

// 读取索引中的未合并阶段，每个路径最多有 base、ours、theirs 三条记录。
export async function unmergedEntries(root: string, signal?: AbortSignal): Promise<UnmergedEntry[]> {
  const output = await text(root, ['ls-files', '-u', '-z'], signal);
  return splitNul(output).map(record => {
    const tab = record.indexOf('\t');
    if (tab < 0) { throw new Error('Git returned an incomplete unmerged entry.'); }
    const [mode, oid, stage] = record.slice(0, tab).split(' ');
    if (!mode || !oid || !oidPattern.test(oid) || (stage !== '1' && stage !== '2' && stage !== '3')) {
      throw new Error('Git returned an invalid unmerged entry.');
    }
    return { mode, oid, stage: Number(stage) as 1 | 2 | 3, path: record.slice(tab + 1) };
  });
}

export async function untrackedFiles(root: string, signal?: AbortSignal): Promise<string[]> {
  return splitNul(await text(root, ['ls-files', '--others', '--exclude-standard', '-z'], signal));
}

// 只读取本地分支名，供远程分支页面标记已存在分支，避免每次搜索和翻页都执行完整仓库快照。
export async function localBranchNames(root: string, signal?: AbortSignal): Promise<string[]> {
  const output = await text(root, ['for-each-ref', '--format=%(refname)', 'refs/heads'], signal);
  return output.split(/\r?\n/).filter(Boolean).map(name => name.startsWith('refs/heads/') ? name.slice(11) : name)
    .filter(name => !isTemporaryBranchName(name));
}

export type RemoteHead = { remote: string; name: string; oid: string; updatedAt?: number };

export async function listRemoteHeads(root: string, remote: string, signal?: AbortSignal, branch?: string): Promise<RemoteHead[]> {
  const args = ['ls-remote', '--heads', '--', remote];
  if (branch) { args.push(`refs/heads/${branch}`); }
  const output = await runGit(root, args, signal);
  const seen = new Set<string>();
  const heads: RemoteHead[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = /^([0-9a-f]{40,64})\trefs\/heads\/(.+)$/.exec(line);
    if (!match || seen.has(match[2])) { continue; }
    seen.add(match[2]);
    heads.push({ remote, name: match[2], oid: match[1] });
  }
  return heads;
}

// 读取已抓取引用的提交者时间，使远程分支在对象已存在于本地时无需再次抓取即可排序。
export async function readRefCommitDates(root: string, signal?: AbortSignal): Promise<Map<string, number>> {
  const output = await text(root, ['for-each-ref', '--format=%(objectname)%00%(committerdate:unix)'], signal);
  const dates = new Map<string, number>();
  for (const line of output.split(/\r?\n/)) {
    if (!line) { continue; }
    const separator = line.indexOf('\0');
    if (separator <= 0) { continue; }
    const oid = line.slice(0, separator);
    const timestamp = Number.parseInt(line.slice(separator + 1), 10);
    if (Number.isFinite(timestamp) && timestamp > 0) { dates.set(oid, timestamp); }
  }
  return dates;
}

// 只抓取本地缺少提交元数据的指定分支头，避免为了日期排序而完整下载远程对象。
export async function fetchRemoteHeads(root: string, remote: string, branches: readonly string[], signal?: AbortSignal): Promise<void> {
  if (!branches.length) { return; }
  await runGit(root, [
    'fetch', '--no-tags', '--no-recurse-submodules', '--', remote,
    ...branches.map(branch => `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`)
  ], signal);
}

// 快进一个没有被任何工作树检出的分支；如果不是快进更新，Git 会拒绝修改。
export function fastForwardArguments(repo: Repository, ref: Ref): string[] {
  const upstream = ref.upstream;
  if (!upstream) { throw new Error(`${ref.name} has no upstream branch.`); }
  if (ref.upstreamRemote && ref.upstreamMerge?.startsWith('refs/heads/')) {
    return ['fetch', '--no-recurse-submodules', '--', ref.upstreamRemote, `${ref.upstreamMerge}:refs/heads/${ref.name}`];
  }
  let remote = '.';
  let branch = upstream.replace(/^refs\/heads\//, '');
  if (upstream.startsWith('refs/remotes/')) {
    const parsed = parseRemoteTrackingRef(repo, upstream);
    if (!parsed) { throw new Error(`The remote of ${upstream} is not configured.`); }
    remote = parsed.remote;
    branch = parsed.branch;
  }
  return ['fetch', '--no-recurse-submodules', '--', remote, `refs/heads/${branch}:refs/heads/${ref.name}`];
}
