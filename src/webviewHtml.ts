import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';

export type WebviewPage = {
  title: string;
  // 共享样式表放在前面，页面专属的覆盖样式放在后面。
  stylesheets: readonly string[];
  // 共享脚本放在前面，便于页面脚本使用公共辅助函数。
  scripts: readonly string[];
  body: string;
};

// 所有 Webview 共用的外壳与内容安全策略；公共资源按声明顺序在页面专属资源之前加载。
export function buildWebviewHtml(webview: vscode.Webview, extensionUri: vscode.Uri, page: WebviewPage): string {
  const nonce = randomBytes(16).toString('base64');
  const asset = (name: string) => webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', name));
  const styles = [asset('codicon.css'), ...page.stylesheets.map(asset)].map(href => `<link rel="stylesheet" href="${href}">`).join('\n  ');
  const scripts = page.scripts.map(name => `<script nonce="${nonce}" src="${asset(name)}"></script>`).join('\n  ');
  const csp = [
    "default-src 'none'",
    `img-src ${webview.cspSource} data:`,
    `style-src ${webview.cspSource} 'unsafe-inline'`,
    `script-src 'nonce-${nonce}'`,
    `font-src ${webview.cspSource} data:`
  ].join('; ');
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  ${styles}
  <title>${page.title}</title>
</head>
<body>
  ${page.body}
  ${scripts}
</body>
</html>`;
}

// 两个编辑器面板共用相同的 Webview 配置、资源根目录与页面外壳。
export function createPageWebviewPanel(extensionUri: vscode.Uri, viewType: string, panelTitle: string, page: WebviewPage): vscode.WebviewPanel {
  const panel = vscode.window.createWebviewPanel(viewType, panelTitle, vscode.ViewColumn.Active, {
    enableScripts: true,
    retainContextWhenHidden: true,
    localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'media')]
  });
  panel.webview.html = buildWebviewHtml(panel.webview, extensionUri, page);
  return panel;
}
