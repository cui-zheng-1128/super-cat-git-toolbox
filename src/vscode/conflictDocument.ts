import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import * as vscode from 'vscode';
import { resolveWorktreeFile } from '../core/conflicts';
import { sameFsPath } from '../core/repository';

// Discard 恢复磁盘文件后，同步已打开的编辑器缓冲区并保存。
export async function refreshOpenConflictDocument(root: string, path: string): Promise<void> {
  const absolute = resolveWorktreeFile(root, path);
  if (!existsSync(absolute)) { return; }
  const document = vscode.workspace.textDocuments.find(item => sameFsPath(item.uri.fsPath, absolute));
  if (!document) { return; }
  const text = await readFile(absolute, 'utf8');
  const edit = new vscode.WorkspaceEdit();
  edit.replace(document.uri, new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length)), text);
  await vscode.workspace.applyEdit(edit);
  await document.save();
}

export async function openConflictFile(root: string, path: string): Promise<void> {
  const absolute = resolveWorktreeFile(root, path);
  const document = await vscode.workspace.openTextDocument(vscode.Uri.file(absolute));
  await vscode.window.showTextDocument(document, { preview: true });
}
