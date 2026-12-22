import * as vscode from 'vscode';

// 命令层和功能服务只通过这个适配器请求 VS Code 的模态交互。
export async function confirm(message: string, detail: string, action: string): Promise<boolean> {
  return await vscode.window.showWarningMessage(message, { modal: true, detail }, action) === action;
}

export function pickOne<T extends vscode.QuickPickItem>(items: readonly T[], options?: vscode.QuickPickOptions): Thenable<T | undefined>;
export function pickOne(items: readonly string[], options?: vscode.QuickPickOptions): Thenable<string | undefined>;
export function pickOne(items: readonly (vscode.QuickPickItem | string)[], options?: vscode.QuickPickOptions): Thenable<vscode.QuickPickItem | string | undefined> {
  return vscode.window.showQuickPick(items as any, options) as Thenable<vscode.QuickPickItem | string | undefined>;
}

export function pickMany<T extends vscode.QuickPickItem>(items: readonly T[], options: vscode.QuickPickOptions & { canPickMany: true }): Thenable<T[] | undefined> {
  return vscode.window.showQuickPick(items as any, options) as Thenable<T[] | undefined>;
}

export function input(options: vscode.InputBoxOptions): Thenable<string | undefined> {
  return vscode.window.showInputBox(options);
}

export function notify(message: string): void {
  void vscode.window.showInformationMessage(message);
}

export function showError(message: string): void {
  void vscode.window.showErrorMessage(message);
}
