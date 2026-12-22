import type { Repository } from './git';

export function uniqueRepositories(repositories: readonly Repository[]): Repository[] {
  return [...new Map(repositories.map(repo => [repo.commonDir, repo])).values()];
}

export function canDeleteRepositoryBranch(repo: Repository, branch: string, _defaultBranch: string): boolean {
  return repo.local.length > 1 && repo.local.some(ref => ref.name === branch);
}

export function canDeleteBranchEverywhere(repositories: readonly Repository[], branch: string, defaultBranch: string): boolean {
  const names = new Set(repositories.flatMap(repo => repo.local.map(ref => ref.name)));
  return branch !== defaultBranch && names.has(branch) && names.size > 1;
}

export function canAddBranchToRepository(repositories: readonly Repository[], branch: string): boolean {
  return uniqueRepositories(repositories).some(repo => repo.local.length > 0 && !repo.local.some(ref => ref.name === branch));
}
