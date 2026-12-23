import { isAbsolute, relative, resolve } from 'node:path';
import * as vscode from 'vscode';
import { readBlob } from './core/git';
import { getNativeGit, type NativeGit } from './core/nativeGit';
import type { FileDiff } from './treeModel';

type Version = { root: string; revision?: string; path: string };
const scheme = 'super-cat-git';

function decode(data: Buffer): string {
  if (data.includes(0)) { throw new Error('Binary files cannot be opened in the text diff.'); }
  try { return new TextDecoder('utf-8', { fatal: true }).decode(data); }
  catch (error) {
    if (!(error instanceof TypeError)) { throw error; }
    throw new Error('This diff only supports UTF-8 text.', { cause: error });
  }
}

function safePath(root: string, path: string): string {
  const local = resolve(root, path);
  const inside = relative(root, local);
  if (!inside || /^\.\.(?:[\\/]|$)/.test(inside) || isAbsolute(inside)) {
    throw new Error('The requested file is outside the Git worktree.');
  }
  return local;
}

function versionUri(root: string, path: string, revision?: string, native?: NativeGit): vscode.Uri {
  const local = safePath(root, path);
  if (revision && native) {
    const gitUri = native.toGitUri(root, path, revision);
    if (gitUri) { return gitUri; }
  }
  const { path: uriPath } = vscode.Uri.file(local);
  const version: Version = { root, path, revision };
  return vscode.Uri.from({ scheme, path: uriPath, query: JSON.stringify(version) });
}

export class GitDocuments implements vscode.TextDocumentContentProvider {
  constructor(private readonly knownRoot: (root: string) => boolean) {}

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const version = JSON.parse(uri.query) as Partial<Version> | null;
    if (!version || typeof version.root !== 'string' || typeof version.path !== 'string'
      || (version.revision !== undefined && typeof version.revision !== 'string') || !this.knownRoot(version.root)) {
      throw new Error('The diff does not refer to a known worktree.');
    }
    safePath(version.root, version.path);
    if (!version.revision) { return ''; }
    const native = await getNativeGit();
    if (native) {
      try {
        const buffer = await native.buffer(version.root, version.revision, version.path);
        if (buffer) { return decode(buffer); }
      } catch { /* 内置 Git 扩展不可用时回退到独立读取。 */ }
    }
    return decode(await readBlob(version.root, version.revision, version.path));
  }
}

export function registerDiffDocuments(isKnownRoot: (root: string) => boolean) {
  return vscode.workspace.registerTextDocumentContentProvider(scheme, new GitDocuments(isKnownRoot));
}

export type DiffLayout = 'sideBySide' | 'inline';

async function waitForActiveDiff(right: vscode.Uri): Promise<boolean> {
  if (!vscode.window.tabGroups || typeof vscode.TabInputTextDiff !== 'function') { return false; }
  for (let attempt = 0; attempt < 20; attempt++) {
    const input = vscode.window.tabGroups.activeTabGroup?.activeTab?.input;
    if (input instanceof vscode.TabInputTextDiff && input.modified.toString() === right.toString()) { return true; }
    await new Promise<void>(resolve => setTimeout(resolve, 25));
  }
  return false;
}

export async function openNativeDiff(left: vscode.Uri, right: vscode.Uri, title: string, layout: DiffLayout = 'sideBySide'): Promise<void> {
  await Promise.all([vscode.workspace.openTextDocument(left), vscode.workspace.openTextDocument(right)]);
  await vscode.commands.executeCommand('vscode.diff', left, right, title, { preview: true });
  const command = layout === 'inline' ? 'diffEditor.setViewMode.inline' : 'diffEditor.setViewMode.sideBySide';
  try {
    // 无参数命令只作用于当前活动差异编辑器，需等它真正成为活动编辑器后再执行；
    // 否则按修改侧资源定位目标，避免误改其他已打开的差异编辑器。
    if (await waitForActiveDiff(right)) {
      await vscode.commands.executeCommand(command);
    } else {
      await vscode.commands.executeCommand(command, right);
    }
  } catch (error) {
    throw new Error(`Could not switch the diff editor to ${layout} view.`, { cause: error });
  }
}

export async function showDiff({ repo, change, span }: FileDiff, layout: DiffLayout = 'sideBySide', native?: NativeGit): Promise<void> {
  const left = versionUri(repo.root, change.oldPath ?? change.path, change.status.startsWith('A') ? undefined : span.left, native);
  const deleted = change.status.startsWith('D');
  const right = span.worktree && !deleted ? vscode.Uri.file(safePath(span.worktree, change.path))
    : versionUri(repo.root, change.path, deleted ? undefined : span.right, native);
  await openNativeDiff(left, right, `${repo.name}: ${change.path}`, layout);
}

// 源码已检出时打开工作树文件，否则打开只读的源码版本。
export async function showFile({ repo, change, span }: FileDiff, native?: NativeGit): Promise<void> {
  if (change.status.startsWith('D')) { throw new Error('The file does not exist in the source branch.'); }
  const uri = span.worktree ? vscode.Uri.file(safePath(span.worktree, change.path)) : versionUri(repo.root, change.path, span.right, native);
  await vscode.window.showTextDocument(uri, { preview: true });
}
