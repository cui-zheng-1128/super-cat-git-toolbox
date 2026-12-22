import { join } from 'node:path';
import * as vscode from 'vscode';
import type { Commit } from './git';
import { sameFsPath } from './repository';

// 内置 vscode.git 扩展 API 版本 1 的最小结构化类型定义。
export type NativeCommit = {
  hash: string; message: string; parents: string[]; authorDate?: Date; authorName?: string;
};
export type NativeRepository = {
  rootUri: vscode.Uri;
  state?: { HEAD?: { commit?: string } };
  log(options?: { maxEntries?: number; range?: string }): Promise<NativeCommit[]>;
  buffer(ref: string, path: string): Promise<Buffer>;
  checkout(treeish: string): Promise<void>;
  createBranch(name: string, checkout: boolean, ref?: string): Promise<void>;
  deleteBranch(name: string, force?: boolean): Promise<void>;
  pull(): Promise<void>;
  push(remoteName?: string, branchName?: string, setUpstream?: boolean, forcePushMode?: number): Promise<void>;
  commit(message: string, opts?: { postCommitCommand?: string | null }): Promise<void>;
};
export type NativeGitApi = {
  state?: 'uninitialized' | 'initialized';
  repositories: NativeRepository[];
  getRepository(uri: vscode.Uri): NativeRepository | null;
  openRepository(root: vscode.Uri): Promise<NativeRepository | null>;
  toGitUri(uri: vscode.Uri, ref: string): vscode.Uri;
};
type NativeGitExtension = {
  isActive: boolean;
  exports?: { getAPI?(version: number): NativeGitApi };
  activate(): Promise<{ getAPI?(version: number): NativeGitApi }>;
};

const forceWithLease = 1;

type NativeLogger = { info(scope: string, message: string, fields?: Record<string, unknown>): void; warn(scope: string, message: string, fields?: Record<string, unknown>): void };

let pending: Promise<NativeGit | undefined> | undefined;

export function resetNativeGitForTests(): void {
  pending = undefined;
}

export function getNativeGit(logger?: NativeLogger): Promise<NativeGit | undefined> {
  if (!pending) {
    pending = (async () => {
      try {
        const extensions = vscode.extensions as typeof vscode.extensions & { getExtension?: (id: string) => NativeGitExtension | undefined };
        const extension = typeof extensions.getExtension === 'function' ? extensions.getExtension('vscode.git') : undefined;
        if (!extension) { return undefined; }
        const exports = extension.isActive ? extension.exports : await extension.activate();
        if (!exports || typeof exports.getAPI !== 'function') { return undefined; }
        const api = exports.getAPI(1);
        if (!api) { return undefined; }
        logger?.info('native-git', '已接入内置 Git 扩展 API v1');
        return new NativeGit(api);
      } catch (error) {
        logger?.warn('native-git', '内置 Git 扩展不可用，继续使用独立 Git 调用', { error: error instanceof Error ? error.message : String(error) });
        return undefined;
      }
    })();
  }
  return pending;
}

export class NativeGit {
  constructor(private readonly api: NativeGitApi) {}

  private find(root: string): NativeRepository | undefined {
    const direct = this.api.getRepository(vscode.Uri.file(root));
    if (direct) { return direct; }
    return this.api.repositories.find(repo => sameFsPath(repo.rootUri.fsPath, root));
  }

  async ensureRepository(root: string): Promise<NativeRepository | undefined> {
    return this.find(root) ?? await this.api.openRepository(vscode.Uri.file(root)) ?? undefined;
  }

  toGitUri(root: string, path: string, revision: string): vscode.Uri | undefined {
    const repo = this.find(root);
    if (!repo) { return undefined; }
    try { return this.api.toGitUri(vscode.Uri.file(join(root, path)), revision); }
    catch { return undefined; }
  }

  async buffer(root: string, revision: string, path: string): Promise<Buffer | undefined> {
    const repo = this.find(root);
    if (!repo) { return undefined; }
    return await repo.buffer(revision, path);
  }

  async recentCommits(root: string, branchOid: string, limit = 5): Promise<Commit[] | undefined> {
    const repo = this.find(root);
    if (!repo) { return undefined; }
    // 内置 Git API 在传入范围时会忽略 maxEntries。只在查询当前检出的 HEAD 时使用不带范围的调用，
    // 其他分支回退到支持数量限制的独立读取实现。
    if (!repo.state?.HEAD?.commit || repo.state.HEAD.commit !== branchOid) { return undefined; }
    const commits = (await repo.log({ maxEntries: limit })).slice(0, limit);
    return commits.map(commit => ({
      oid: commit.hash, shortOid: commit.hash.slice(0, 7), author: commit.authorName ?? '',
      date: (commit.authorDate ?? new Date(0)).toISOString(),
      subject: commit.message.split(/\r?\n/)[0] ?? '',
      message: commit.message.replace(/\r\n?/g, '\n').replace(/\n+$/, ''),
      parents: commit.parents ?? []
    }));
  }

  async checkout(root: string, branch: string): Promise<boolean> {
    const repo = await this.ensureRepository(root);
    if (!repo) { return false; }
    await repo.checkout(branch);
    return true;
  }

  async createBranch(root: string, name: string, baseOid: string): Promise<boolean> {
    const repo = await this.ensureRepository(root);
    if (!repo) { return false; }
    await repo.createBranch(name, false, baseOid);
    return true;
  }

  async deleteBranch(root: string, name: string): Promise<boolean> {
    const repo = await this.ensureRepository(root);
    if (!repo) { return false; }
    await repo.deleteBranch(name, true);
    return true;
  }

  async pull(root: string): Promise<boolean> {
    const repo = await this.ensureRepository(root);
    if (!repo) { return false; }
    await repo.pull();
    return true;
  }

  async push(root: string, remote: string | undefined, branch: string | undefined, upstream: boolean, force: boolean): Promise<boolean> {
    const repo = await this.ensureRepository(root);
    if (!repo) { return false; }
    await repo.push(remote, branch, upstream, force ? forceWithLease : undefined);
    return true;
  }

  async commit(root: string, message: string): Promise<boolean> {
    const repo = await this.ensureRepository(root);
    if (!repo) { return false; }
    await repo.commit(message, { postCommitCommand: null });
    return true;
  }
}