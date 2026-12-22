import * as vscode from 'vscode';
import type { Logger } from '../logging/log';

export async function getGithubSession(logger: Logger): Promise<vscode.AuthenticationSession> {
  const existing = await vscode.authentication.getSession('github', ['repo'], { silent: true });
  logger.info('github', '检查 GitHub 登录会话', { reused: !!existing });
  const session = existing ?? await vscode.authentication.getSession('github', ['repo'], { createIfNone: true });
  if (!session) {
    logger.warn('github', '没有可用的 GitHub 登录会话');
    throw new Error('Sign in to GitHub to load pull requests.');
  }
  return session;
}

export async function getSilentGithubSession(): Promise<vscode.AuthenticationSession | undefined> {
  return await vscode.authentication.getSession('github', ['repo'], { silent: true });
}
