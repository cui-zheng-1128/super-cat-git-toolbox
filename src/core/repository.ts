import { isAbsolute, relative, resolve } from 'node:path';
import type { Repository } from './git';

// 仓库状态相关的纯函数集中在这里，菜单上下文、Git 操作和刷新链路共用同一套判定。

export function worktreeOf(repo: Repository, branch: string): string | undefined {
  return repo.branch === branch ? repo.root : repo.otherWorktrees[branch];
}

export function dirtyAt(repo: Repository, branch: string): boolean {
  const worktree = repo.otherWorktrees[branch];
  return repo.branch === branch ? repo.dirty : worktree ? !!repo.otherWorktreeDirty[worktree] : false;
}

export function sameFsPath(a: string, b: string): boolean {
  const left = resolve(a);
  const right = resolve(b);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

export function isPathInside(parent: string, child: string): boolean {
  const from = resolve(parent);
  const to = resolve(child);
  const inside = relative(from, to);
  if (!inside) { return true; }
  if (isAbsolute(inside) || /^\.\.(?:[\\/]|$)/.test(inside)) { return false; }
  return true;
}

// 按最长远程名把 refs/remotes/<remote>/<branch> 拆成远程名和远程分支名。
export function parseRemoteTrackingRef(repo: Pick<Repository, 'remotes'>, fullName: string | undefined): { remote: string; branch: string } | undefined {
  const prefix = 'refs/remotes/';
  if (!fullName?.startsWith(prefix)) { return undefined; }
  const remote = repo.remotes.map(entry => entry.name).sort((a, b) => b.length - a.length)
    .find(name => fullName.startsWith(`${prefix}${name}/`));
  return remote ? { remote, branch: fullName.slice(prefix.length + remote.length + 1) } : undefined;
}
