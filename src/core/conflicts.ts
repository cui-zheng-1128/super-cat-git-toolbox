import { createHash } from 'node:crypto';
import { readFile, rm, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { GitCommandError, type OperationKind, headBranchOf, pathExists, readObject, resolveGitDirs, runGit, unmergedEntries } from './git';

export type OperationInfo = {
  kind: OperationKind;
  gitDir: string;
  branch?: string;
  step?: number;
  total?: number;
  subject?: string;
  interactive?: boolean;
  headName?: string;
};

export type OperationCapabilities = {
  canContinue: boolean;
  canAbort: boolean;
  canSkip: boolean;
  continueArgs?: string[];
  abortArgs?: string[];
  skipArgs?: string[];
  continueLabel?: string;
  abortLabel?: string;
};

export type ConflictOperationDto = {
  kind: OperationKind;
  branch?: string;
  step?: number;
  total?: number;
  subject?: string;
  interactive?: boolean;
  canContinue: boolean;
  canAbort: boolean;
  canSkip: boolean;
  continueLabel?: string;
  abortLabel?: string;
};

export type HunkDecisionDto = {
  choice: ConflictHunkChoice;
  text?: string;
};

export type PendingDecisions = {
  hunks: Record<string, Record<number, HunkDecisionDto>>;
  wholeFile: Record<string, 'current' | 'incoming'>;
  revisions: Record<string, string>;
};

export type ConflictHunkDto = {
  index: number;
  // 原始基线编号，用于在编辑器手动解决部分冲突块后保持界面编号稳定。
  displayIndex?: number;
  startLine: number;
  endLine: number;
  current: string;
  incoming: string;
  base?: string;
  currentLabel: string;
  incomingLabel: string;
  baseLabel?: string;
  pending?: HunkDecisionDto;
};

export type ConflictManualHunkDto = {
  index: number;
  currentLabel?: string;
  incomingLabel?: string;
};

export type ConflictFileMode = 'text' | 'whole-file' | 'staged' | 'unsupported';

export type ConflictFileDto = {
  path: string;
  status: string;
  summary: string;
  mode: ConflictFileMode;
  revision: string;
  hunks: ConflictHunkDto[];
  canStage: boolean;
  staged: boolean;
  binary: boolean;
  currentExists: boolean;
  incomingExists: boolean;
  baseExists: boolean;
  wholeFileChoice?: 'current' | 'incoming';
  // 编辑器中直接解决、已从磁盘消失的原始冲突块。
  manualResolved?: ConflictManualHunkDto[];
  modifiedOnDisk?: boolean;
  resolvedOnDisk?: boolean;
  resolved?: boolean;
  error?: string;
};

export type ConflictFileSummaryDto = {
  path: string;
  status: string;
  summary: string;
  unresolved: number | null;
  staged: boolean;
  mode: ConflictFileMode;
};

export type ConflictRepoDto = {
  id: string;
  name: string;
  root: string;
  operation: ConflictOperationDto;
  files: ConflictFileSummaryDto[];
  staged: ConflictFileSummaryDto[];
  version: number;
  pending: number;
  total: number;
  ready: boolean;
  canSubmit: boolean;
  canContinue: boolean;
  canAbort: boolean;
  continueLabel?: string;
  abortLabel?: string;
};

export type ConflictRepoDetailDto = {
  id: string;
  name: string;
  root: string;
  operation: ConflictOperationDto;
  version: number;
  files: ConflictFileDto[];
  staged: ConflictFileSummaryDto[];
  pending: number;
  total: number;
  resolvedFiles: number;
  fileCount: number;
  ready: boolean;
  canSubmit: boolean;
  canContinue: boolean;
  canAbort: boolean;
  continueLabel?: string;
  abortLabel?: string;
};

export type ConflictHunkChoice = 'current' | 'incoming' | 'both' | 'manual';

export type ResolveHunkRequestDto = {
  repoId: string;
  path: string;
  revision: string;
  index: number;
  choice: ConflictHunkChoice;
  text?: string;
};

export type DiscardHunkRequestDto = {
  repoId: string;
  path: string;
  revision: string;
  index: number;
};

export type ResolveWholeFileRequestDto = {
  repoId: string;
  path: string;
  revision: string;
  choice: 'current' | 'incoming';
};

export type DiscardFileRequestDto = {
  repoId: string;
  path: string;
};

export type ConflictFileRequestDto = {
  repoId: string;
  path: string;
};

export type ConflictFileUpdateResult = {
  ok: boolean;
  error?: string;
  file?: ConflictFileDto;
  removed?: boolean;
  changed?: boolean;
  version?: number;
};

export type ConflictListResult = { ok: boolean; repos?: ConflictRepoDto[]; error?: string };
export type ConflictDetailResult = { ok: boolean; detail?: ConflictRepoDetailDto; repos?: ConflictRepoDto[]; error?: string };
export type ConflictDecisionResult = { ok: boolean; error?: string };
export type ConflictContinueResult = { ok: boolean; completed?: boolean; kind?: OperationKind; message?: string; repos?: ConflictRepoDto[]; error?: string };
export type ConflictApplyResult = { ok: boolean; message?: string; repos?: ConflictRepoDto[]; error?: string };
export type ConflictAbortResult = { ok: boolean; cancelled?: boolean; aborted?: boolean; kind?: OperationKind; message?: string; repos?: ConflictRepoDto[]; error?: string };

export type ContinueOutcome = { completed: boolean; kind: OperationKind; stillActive: boolean; output: string };
export type AbortOutcome = { completed: boolean; kind: OperationKind; output: string };

type Stages = { base?: string; ours?: string; theirs?: string };
type Line = { text: string; eol: string };

export type ConflictFileBaseline = {
  revision: string;
  observedRevision: string;
  buffer?: Buffer;
  exactConflictContent: boolean;
  hunks: ConflictHunkDto[];
  signatures: string[];
  // 上一次同步后，当前磁盘冲突块索引到原始基线索引的映射。
  currentToBaseline: number[];
};

export type ConflictBaselines = Map<string, ConflictFileBaseline>;

type RawHunk = {
  start: number;
  end: number;
  topLabel: string;
  baseLabel?: string;
  bottomLabel: string;
  top: Line[];
  base: Line[];
  bottom: Line[];
};

const openerPattern = /^<{7}(?: .*)?$/;
const basePattern = /^\|{7}(?: .*)?$/;
const separatorPattern = /^={7}$/;
const closerPattern = /^>{7}(?: .*)?$/;

async function isDirectory(path: string): Promise<boolean> {
  try { return (await stat(path)).isDirectory(); }
  catch { return false; }
}

async function readOptionalText(path: string): Promise<string | undefined> {
  try { return await readFile(path, 'utf8'); }
  catch { return undefined; }
}

async function readOptionalTrimmed(path: string): Promise<string | undefined> {
  const value = await readOptionalText(path);
  return value === undefined ? undefined : value.trim();
}

function parsePositiveInteger(value: string | undefined): number | undefined {
  if (!value) { return undefined; }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function branchFromHeadName(headName: string | undefined): string | undefined {
  return headName?.startsWith('refs/heads/') ? headName.slice(11) : undefined;
}

function firstLine(value: string | undefined): string | undefined {
  return value?.split(/\r?\n/).find(line => line.trim().length > 0)?.trim();
}

// 读取当前工作树正在进行的 Git 操作；状态文件位于每个 worktree 自己的 gitDir 中。
// probeUnmerged 为 false 时跳过仅有未合并索引时的 git ls-files，用于已确认没有进行中操作的仓库。
export async function readOperationState(root: string, options: { probeUnmerged?: boolean } = {}): Promise<OperationInfo | undefined> {
  const { gitDir } = await resolveGitDirs(root);
  const rebaseMerge = join(gitDir, 'rebase-merge');
  if (await isDirectory(rebaseMerge)) {
    const headName = await readOptionalTrimmed(join(rebaseMerge, 'head-name'));
    return {
      kind: 'rebase', gitDir, branch: branchFromHeadName(headName), headName,
      step: parsePositiveInteger(await readOptionalTrimmed(join(rebaseMerge, 'msgnum'))),
      total: parsePositiveInteger(await readOptionalTrimmed(join(rebaseMerge, 'end'))),
      subject: firstLine(await readOptionalText(join(rebaseMerge, 'message'))),
      interactive: await pathExists(join(rebaseMerge, 'interactive'))
    };
  }
  const rebaseApply = join(gitDir, 'rebase-apply');
  if (await isDirectory(rebaseApply)) {
    const headName = await readOptionalTrimmed(join(rebaseApply, 'head-name'));
    const applying = await pathExists(join(rebaseApply, 'applying'));
    return {
      kind: applying ? 'am' : 'rebase', gitDir, branch: branchFromHeadName(headName) ?? await headBranchOf(gitDir), headName,
      step: parsePositiveInteger(await readOptionalTrimmed(join(rebaseApply, 'next'))),
      total: parsePositiveInteger(await readOptionalTrimmed(join(rebaseApply, 'last'))),
      subject: firstLine(await readOptionalText(join(rebaseApply, 'final-commit')) ?? await readOptionalText(join(rebaseApply, 'msg'))),
      interactive: false
    };
  }
  if (await pathExists(join(gitDir, 'CHERRY_PICK_HEAD'))) {
    return { kind: 'cherry-pick', gitDir, branch: await headBranchOf(gitDir), subject: firstLine(await readOptionalText(join(gitDir, 'MERGE_MSG'))) };
  }
  if (await pathExists(join(gitDir, 'REVERT_HEAD'))) {
    return { kind: 'revert', gitDir, branch: await headBranchOf(gitDir), subject: firstLine(await readOptionalText(join(gitDir, 'MERGE_MSG'))) };
  }
  if (await pathExists(join(gitDir, 'MERGE_HEAD'))) {
    return { kind: 'merge', gitDir, branch: await headBranchOf(gitDir), subject: firstLine(await readOptionalText(join(gitDir, 'MERGE_MSG'))) };
  }
  if (options.probeUnmerged !== false && (await unmergedEntries(root)).length > 0) {
    return { kind: 'unmerged', gitDir, branch: await headBranchOf(gitDir) };
  }
  return undefined;
}

export function operationKey(state: Pick<OperationInfo, 'kind' | 'branch' | 'step' | 'subject'>): string {
  return [state.kind, state.branch ?? '', state.step ?? '', state.subject ?? ''].join('|');
}

export function operationCapabilities(kind: OperationKind): OperationCapabilities {
  switch (kind) {
    case 'rebase':
      return { canContinue: true, canAbort: true, canSkip: true, continueArgs: ['rebase', '--continue'], abortArgs: ['rebase', '--abort'], skipArgs: ['rebase', '--skip'], continueLabel: 'Continue', abortLabel: 'Abort' };
    case 'merge':
      return { canContinue: true, canAbort: true, canSkip: false, continueArgs: ['merge', '--continue'], abortArgs: ['merge', '--abort'], continueLabel: 'Continue', abortLabel: 'Abort' };
    case 'cherry-pick':
      return { canContinue: true, canAbort: true, canSkip: true, continueArgs: ['cherry-pick', '--continue'], abortArgs: ['cherry-pick', '--abort'], skipArgs: ['cherry-pick', '--skip'], continueLabel: 'Continue', abortLabel: 'Abort' };
    case 'revert':
      return { canContinue: true, canAbort: true, canSkip: true, continueArgs: ['revert', '--continue'], abortArgs: ['revert', '--abort'], skipArgs: ['revert', '--skip'], continueLabel: 'Continue', abortLabel: 'Abort' };
    case 'am':
      return { canContinue: true, canAbort: true, canSkip: true, continueArgs: ['am', '--continue'], abortArgs: ['am', '--abort'], skipArgs: ['am', '--skip'], continueLabel: 'Continue', abortLabel: 'Abort' };
    default:
      return { canContinue: false, canAbort: false, canSkip: false };
  }
}

export function operationLabel(kind: OperationKind): string {
  if (kind === 'cherry-pick') { return 'Cherry-pick'; }
  if (kind === 'am') { return 'AM'; }
  if (kind === 'unmerged') { return 'Unmerged index'; }
  return kind.charAt(0).toUpperCase() + kind.slice(1);
}

export function emptyPendingDecisions(): PendingDecisions {
  return { hunks: {}, wholeFile: {}, revisions: {} };
}

function toOperationDto(state: OperationInfo): ConflictOperationDto {
  const capabilities = operationCapabilities(state.kind);
  return {
    kind: state.kind,
    ...(state.branch !== undefined ? { branch: state.branch } : {}),
    ...(state.step !== undefined ? { step: state.step } : {}),
    ...(state.total !== undefined ? { total: state.total } : {}),
    ...(state.subject !== undefined ? { subject: state.subject } : {}),
    ...(state.interactive !== undefined ? { interactive: state.interactive } : {}),
    canContinue: capabilities.canContinue,
    canAbort: capabilities.canAbort,
    canSkip: capabilities.canSkip,
    ...(capabilities.continueLabel ? { continueLabel: capabilities.continueLabel } : {}),
    ...(capabilities.abortLabel ? { abortLabel: capabilities.abortLabel } : {})
  };
}

// Git 索引中 stage 2 是 "ours"，stage 3 是 "theirs"；Current/Incoming 始终按此顺序映射，与 VS Code 冲突界面一致。
export function sideStages(): { current: 2 | 3; incoming: 2 | 3 } {
  return { current: 2, incoming: 3 };
}

async function readStageMap(root: string): Promise<Map<string, Stages>> {
  const map = new Map<string, Stages>();
  for (const entry of await unmergedEntries(root)) {
    const stages = map.get(entry.path) ?? {};
    if (entry.stage === 1) { stages.base = entry.oid; }
    else if (entry.stage === 2) { stages.ours = entry.oid; }
    else { stages.theirs = entry.oid; }
    map.set(entry.path, stages);
  }
  return map;
}

function requirePath(value: unknown): string {
  if (typeof value !== 'string' || !value) { throw new Error('The conflict path is missing.'); }
  return value;
}

function safeWorktreePath(root: string, path: string): string {
  const base = resolve(root);
  const absolute = resolve(base, path);
  const inside = relative(base, absolute);
  if (!inside || isAbsolute(inside) || /^\.\.(?:[\\/]|$)/.test(inside)) {
    throw new Error('The requested file is outside the Git worktree.');
  }
  return absolute;
}

export function resolveWorktreeFile(root: string, path: string): string {
  return safeWorktreePath(root, requirePath(path));
}

async function readWorktreeBuffer(absolute: string): Promise<Buffer | undefined> {
  try { return await readFile(absolute); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return undefined; }
    throw error;
  }
}

function hashBuffer(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

function decodeText(buffer: Buffer): { text: string; bom: boolean } | undefined {
  if (buffer.includes(0)) { return undefined; }
  const bom = buffer.length >= 3 && buffer[0] === 0xEF && buffer[1] === 0xBB && buffer[2] === 0xBF;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bom ? buffer.subarray(3) : buffer);
    return { text, bom };
  } catch { return undefined; }
}

function toLines(text: string): Line[] {
  const lines: Line[] = [];
  let index = 0;
  while (index < text.length) {
    let end = index;
    while (end < text.length && text[end] !== '\n' && text[end] !== '\r') { end++; }
    const content = text.slice(index, end);
    let eol = '';
    if (text[end] === '\r') { eol = text[end + 1] === '\n' ? '\r\n' : '\r'; }
    else if (text[end] === '\n') { eol = '\n'; }
    lines.push({ text: content, eol });
    index = end + eol.length;
  }
  return lines;
}

function joinLines(lines: readonly Line[]): string {
  return lines.map(line => line.text + line.eol).join('');
}

function dominantEol(lines: readonly Line[]): string {
  const counts = new Map<string, number>();
  for (const line of lines) {
    if (line.eol) { counts.set(line.eol, (counts.get(line.eol) ?? 0) + 1); }
  }
  let best = '\n';
  let bestCount = 0;
  for (const [eol, count] of counts) {
    if (count > bestCount) { best = eol; bestCount = count; }
  }
  return best;
}

function scanHunks(lines: readonly Line[]): RawHunk[] {
  const hunks: RawHunk[] = [];
  let index = 0;
  while (index < lines.length) {
    if (!openerPattern.test(lines[index].text)) { index++; continue; }
    const topLabel = lines[index].text.slice(7).trim();
    const top: Line[] = [];
    const base: Line[] = [];
    const bottom: Line[] = [];
    let baseLabel: string | undefined;
    let section: 'top' | 'base' | 'bottom' = 'top';
    let cursor = index + 1;
    let closed = false;
    while (cursor < lines.length) {
      const content = lines[cursor].text;
      if (section === 'top' && basePattern.test(content)) {
        baseLabel = content.slice(7).trim();
        section = 'base';
        cursor++;
        continue;
      }
      if ((section === 'top' || section === 'base') && separatorPattern.test(content)) {
        section = 'bottom';
        cursor++;
        continue;
      }
      if (section === 'bottom' && closerPattern.test(content)) {
        hunks.push({ start: index, end: cursor, topLabel, ...(baseLabel !== undefined ? { baseLabel } : {}), bottomLabel: content.slice(7).trim(), top, base, bottom });
        closed = true;
        index = cursor + 1;
        break;
      }
      if (section === 'bottom' && openerPattern.test(content)) {
        // 未闭合的旧块之后出现了新的开头，丢弃旧块并从新块继续。
        break;
      }
      if (section === 'top') { top.push(lines[cursor]); }
      else if (section === 'base') { base.push(lines[cursor]); }
      else { bottom.push(lines[cursor]); }
      cursor++;
    }
    if (!closed) { index = cursor > index ? cursor : index + 1; }
  }
  return hunks;
}

function semanticHunk(raw: RawHunk, index: number): ConflictHunkDto {
  return {
    index,
    startLine: raw.start + 1,
    endLine: raw.end + 1,
    current: joinLines(raw.top),
    incoming: joinLines(raw.bottom),
    ...(raw.base.length > 0 ? { base: joinLines(raw.base) } : {}),
    currentLabel: raw.topLabel,
    incomingLabel: raw.bottomLabel,
    ...(raw.baseLabel !== undefined ? { baseLabel: raw.baseLabel } : {})
  };
}

function semanticStatus(current: boolean, incoming: boolean, base: boolean): string {
  if (current && incoming) { return base ? 'UU' : 'AA'; }
  if (current) { return 'UD'; }
  if (incoming) { return 'DU'; }
  return 'DD';
}

function semanticSummary(current: boolean, incoming: boolean, base: boolean): string {
  if (current && incoming) { return base ? 'Both modified' : 'Both added'; }
  if (current) { return 'Incoming deleted'; }
  if (incoming) { return 'Current side deleted'; }
  return 'Both deleted';
}

function stagedDto(path: string): ConflictFileDto {
  return {
    path, status: 'staged', summary: 'Staged', mode: 'staged', revision: 'staged',
    hunks: [], canStage: false, staged: true, binary: false,
    currentExists: false, incomingExists: false, baseExists: false
  };
}

function manualResolutionLines(text: string, closerEol: string, fallbackEol: string): Line[] {
  const normalized = text.replace(/\r\n|\r|\n/g, fallbackEol);
  if (!normalized) { return []; }
  const lines = toLines(normalized);
  if (!lines.length) { return []; }
  const endsWithNewline = /(?:\r\n|\n|\r)$/.test(normalized);
  // 中间插入的内容统一使用文件主要换行风格；原关闭标记之后还有下一行时必须补一个换行。
  if (!endsWithNewline && closerEol) { lines[lines.length - 1].eol = fallbackEol; }
  return lines;
}

function hunkSignature(hunk: ConflictHunkDto): string {
  return JSON.stringify([hunk.current, hunk.incoming, hunk.base ?? '', hunk.currentLabel, hunk.incomingLabel, hunk.baseLabel ?? '']);
}

// 通过最长公共子序列按原顺序匹配基线冲突块与当前磁盘冲突块，使未被编辑器改动的待提交决定可以迁移到新索引。
function matchHunkSignatures(baseline: readonly string[], current: readonly string[]): number[] {
  const rows = baseline.length;
  const cols = current.length;
  const lengths = Array.from({ length: rows + 1 }, () => new Array<number>(cols + 1).fill(0));
  for (let row = rows - 1; row >= 0; row--) {
    for (let col = cols - 1; col >= 0; col--) {
      lengths[row][col] = baseline[row] === current[col]
        ? lengths[row + 1][col + 1] + 1
        : Math.max(lengths[row + 1][col], lengths[row][col + 1]);
    }
  }
  const mapping = new Array<number>(cols).fill(-1);
  let row = 0;
  let col = 0;
  while (row < rows && col < cols) {
    if (baseline[row] === current[col]) { mapping[col] = row; row++; col++; }
    else if (lengths[row + 1][col] >= lengths[row][col + 1]) { row++; }
    else { col++; }
  }
  return mapping;
}

function createBaselineFromBuffer(buffer: Buffer | undefined, stages: Stages): ConflictFileBaseline {
  const revision = buffer ? hashBuffer(buffer) : 'missing';
  const decoded = buffer ? decodeText(buffer) : undefined;
  const hunks = decoded ? scanHunks(toLines(decoded.text)).map((raw, index) => semanticHunk(raw, index)) : [];
  let exactConflictContent = false;
  if (buffer && !decoded) { exactConflictContent = true; }
  else if (buffer && hunks.length > 0) { exactConflictContent = true; }
  else if (buffer && (!stages.ours || !stages.theirs)) { exactConflictContent = true; }
  else if (!buffer && !stages.ours && !stages.theirs) { exactConflictContent = true; }
  return {
    revision, observedRevision: revision, buffer, exactConflictContent, hunks,
    signatures: hunks.map(hunkSignature), currentToBaseline: hunks.map((_, index) => index)
  };
}

function reconcileBaseline(path: string, baseline: ConflictFileBaseline, buffer: Buffer | undefined, pending: PendingDecisions): boolean {
  const revision = buffer ? hashBuffer(buffer) : 'missing';
  const decoded = buffer ? decodeText(buffer) : undefined;
  const currentHunks = decoded ? scanHunks(toLines(decoded.text)).map((raw, index) => semanticHunk(raw, index)) : [];
  const mapping = matchHunkSignatures(baseline.signatures, currentHunks.map(hunkSignature));
  const revisionChanged = revision !== baseline.observedRevision;
  let pendingChanged = false;
  if (revisionChanged) {
    // 文件内容变化时只迁移仍能追溯到原始基线块的待提交决定。手动改写后已失去基线身份的块不能借用其他块的编号。
    const oldDecisions = pending.hunks[path];
    if (oldDecisions) {
      const nextDecisions: Record<number, HunkDecisionDto> = {};
      for (const [key, decision] of Object.entries(oldDecisions)) {
        const oldIndex = Number(key);
        const baselineIndex = baseline.currentToBaseline[oldIndex];
        if (baselineIndex === undefined || baselineIndex < 0) { pendingChanged = true; continue; }
        const nextIndex = mapping.indexOf(baselineIndex);
        if (nextIndex < 0) { pendingChanged = true; continue; }
        nextDecisions[nextIndex] = decision;
        if (nextIndex !== oldIndex) { pendingChanged = true; }
      }
      if (Object.keys(nextDecisions).length) { pending.hunks[path] = nextDecisions; }
      else { delete pending.hunks[path]; pendingChanged = true; }
    }
    if (pending.wholeFile[path] !== undefined) {
      delete pending.wholeFile[path];
      pendingChanged = true;
    }
  }
  // 文件未变化时，待提交决定本来就以当前块编号保存，保留在手动改写块上新建的决定，不做重映射。
  const hasHunkDecisions = !!pending.hunks[path] && Object.keys(pending.hunks[path]).length > 0;
  const hasWholeDecision = pending.wholeFile[path] !== undefined;
  if (hasHunkDecisions || hasWholeDecision) {
    if (pending.revisions[path] !== revision) { pending.revisions[path] = revision; pendingChanged = true; }
  } else if (pending.revisions[path] !== undefined) {
    delete pending.revisions[path];
    pendingChanged = true;
  }
  baseline.currentToBaseline = mapping;
  if (revisionChanged) { baseline.observedRevision = revision; }
  return revisionChanged || pendingChanged;
}

// 只同步一个冲突路径，供编辑器保存与 Discard 使用；不会读取或修改同仓库其他文件的状态。
export async function reconcileConflictPath(root: string, path: string, pending: PendingDecisions, baselines: ConflictBaselines): Promise<boolean> {
  const target = requirePath(path);
  const operation = await readOperationState(root).catch(() => undefined);
  if (!operation) { return false; }
  const stages = await readStageMap(root);
  const fileStages = stages.get(target);
  if (!fileStages) { return false; }
  const buffer = await readWorktreeBuffer(safeWorktreePath(root, target));
  const baseline = baselines.get(target);
  if (!baseline) {
    baselines.set(target, createBaselineFromBuffer(buffer, fileStages));
    return false;
  }
  return reconcileBaseline(target, baseline, buffer, pending);
}

// 将磁盘上的手动编辑与原始基线比较：保留仍有效的待提交决定，更新 revision，并让界面能识别已手动解决的冲突块。
export async function reconcileConflictSession(root: string, pending: PendingDecisions, baselines: ConflictBaselines): Promise<boolean> {
  const operation = await readOperationState(root).catch(() => undefined);
  if (!operation) { return false; }
  const stages = await readStageMap(root);
  let changed = false;
  for (const [path, fileStages] of stages) {
    const buffer = await readWorktreeBuffer(safeWorktreePath(root, path));
    const baseline = baselines.get(path);
    if (!baseline) {
      baselines.set(path, createBaselineFromBuffer(buffer, fileStages));
      continue;
    }
    if (reconcileBaseline(path, baseline, buffer, pending)) { changed = true; }
  }
  return changed;
}

function attachBaselineState(file: ConflictFileDto, baseline: ConflictFileBaseline | undefined): ConflictFileDto {
  const resolvedOnDisk = file.mode === 'text' && file.hunks.length === 0 && file.canStage;
  if (!baseline) { return resolvedOnDisk ? { ...file, resolvedOnDisk: true } : file; }
  const mapping = matchHunkSignatures(baseline.signatures, file.hunks.map(hunkSignature));
  const baselineIndexes = baseline.hunks.map((_, index) => index);
  const unmatchedBaseline = baselineIndexes.filter(index => !mapping.includes(index));
  const unmatchedCurrent = mapping.map((value, index) => value < 0 ? index : -1).filter(index => index >= 0);
  // 标记仍在但内容被编辑器改写的块按顺序配对，只有真正消失的基线块才算手动解决。
  const paired = Math.min(unmatchedBaseline.length, unmatchedCurrent.length);
  for (let index = 0; index < paired; index++) { mapping[unmatchedCurrent[index]] = unmatchedBaseline[index]; }
  const hunks = file.hunks.map((hunk, index) => mapping[index] >= 0 ? { ...hunk, displayIndex: mapping[index] } : hunk);
  const manualResolved: ConflictManualHunkDto[] = unmatchedBaseline.slice(paired)
    .map(index => baseline.hunks[index])
    .map(hunk => ({ index: hunk.index, currentLabel: hunk.currentLabel, incomingLabel: hunk.incomingLabel }));
  const modifiedOnDisk = file.revision !== baseline.revision;
  const manualFile = file.mode === 'text' && hunks.length === 0 && (file.canStage || manualResolved.length > 0);
  return {
    ...file, hunks,
    ...(manualResolved.length ? { manualResolved } : {}),
    ...(modifiedOnDisk ? { modifiedOnDisk: true } : {}),
    ...(resolvedOnDisk || manualFile ? { resolvedOnDisk: true } : {})
  };
}

function decorateFileDecision(file: ConflictFileDto, pending: PendingDecisions | undefined): ConflictFileDto {
  if (file.staged) { return { ...file, resolved: true }; }
  if (file.mode === 'text') {
    const decisions = pending?.hunks[file.path];
    const hunks = file.hunks.map(hunk => ({ ...hunk, ...(decisions?.[hunk.index] ? { pending: decisions[hunk.index] } : {}) }));
    const resolved = hunks.length === 0 ? file.canStage : hunks.every(hunk => !!decisions?.[hunk.index]);
    return { ...file, hunks, resolved };
  }
  if (file.mode === 'whole-file') {
    const choice = pending?.wholeFile[file.path];
    return { ...file, ...(choice ? { wholeFileChoice: choice } : {}), resolved: file.canStage || !!choice };
  }
  return { ...file, resolved: false };
}

async function buildFileDto(root: string, path: string, stages: Stages | undefined, pending?: PendingDecisions, baseline?: ConflictFileBaseline): Promise<ConflictFileDto> {
  if (!stages) { return stagedDto(path); }
  const currentOid = stages.ours;
  const incomingOid = stages.theirs;
  const baseOid = stages.base;
  const currentExists = !!currentOid;
  const incomingExists = !!incomingOid;
  const baseExists = !!baseOid;
  const status = semanticStatus(currentExists, incomingExists, baseExists);
  const summary = semanticSummary(currentExists, incomingExists, baseExists);
  const common = {
    path, status, summary, currentExists, incomingExists, baseExists, staged: false, binary: false,
    hunks: [] as ConflictHunkDto[], canStage: false, mode: 'whole-file' as ConflictFileMode, revision: 'missing'
  };
  const finish = (dto: ConflictFileDto) => decorateFileDecision(attachBaselineState(dto, baseline), pending);
  const absolute = safeWorktreePath(root, path);
  const buffer = await readWorktreeBuffer(absolute);
  if (!buffer) {
    return finish({ ...common, mode: 'whole-file', canStage: !currentExists && !incomingExists });
  }
  const revision = hashBuffer(buffer);
  const decoded = decodeText(buffer);
  if (!decoded) {
    return finish({ ...common, mode: 'whole-file', revision, binary: true });
  }
  const lines = toLines(decoded.text);
  const rawHunks = scanHunks(lines);
  const hunks = rawHunks.map((raw, index) => semanticHunk(raw, index));
  if (hunks.length > 0) {
    return finish({ ...common, mode: 'text', revision, hunks });
  }
  if (!currentExists || !incomingExists) {
    return finish({ ...common, mode: 'whole-file', revision });
  }
  return finish({ ...common, mode: 'text', revision, canStage: true });
}

function toSummary(file: ConflictFileDto, pending?: PendingDecisions): ConflictFileSummaryDto {
  let unresolved: number | null;
  if (file.staged) { unresolved = 0; }
  else if (file.mode === 'text') {
    const decisions = pending?.hunks[file.path] ?? {};
    unresolved = file.hunks.filter(hunk => !decisions[hunk.index]).length;
  }
  else if (file.mode === 'whole-file') {
    unresolved = file.canStage || pending?.wholeFile[file.path] ? 0 : null;
  }
  else { unresolved = null; }
  return { path: file.path, status: file.status, summary: file.summary, unresolved, staged: file.staged, mode: file.mode };
}

function progressOf(files: readonly ConflictFileDto[], pending: PendingDecisions): { total: number; pending: number; resolvedFiles: number } {
  let total = 0;
  let pendingCount = 0;
  let resolvedFiles = 0;
  for (const file of files) {
    if (file.staged) { resolvedFiles++; continue; }
    if (file.mode === 'text') {
      const manualCount = file.manualResolved?.length ?? 0;
      if (file.hunks.length === 0 && manualCount === 0) { if (file.canStage) { resolvedFiles++; } continue; }
      const decisions = pending.hunks[file.path] ?? {};
      const missing = file.hunks.filter(hunk => !decisions[hunk.index]).length;
      total += file.hunks.length + manualCount;
      pendingCount += missing;
      if (missing === 0) { resolvedFiles++; }
    } else if (file.mode === 'whole-file') {
      if (file.canStage) { resolvedFiles++; continue; }
      total += 1;
      if (pending.wholeFile[file.path]) { resolvedFiles++; }
      else { pendingCount += 1; }
    } else {
      total += 1;
      pendingCount += 1;
    }
  }
  return { total, pending: pendingCount, resolvedFiles };
}

export async function inspectConflictFile(root: string, path: string, baseline?: ConflictFileBaseline, pending?: PendingDecisions): Promise<ConflictFileDto> {
  const target = requirePath(path);
  const stages = await readStageMap(root);
  return buildFileDto(root, target, stages.get(target), pending, baseline);
}

function summarizeRepo(
  root: string, name: string, operation: OperationInfo, files: ConflictFileDto[], staged: ConflictFileSummaryDto[], pending: PendingDecisions, version: number
): ConflictRepoDto {
  const { progress, capabilities, ready, canContinue } = summarizeRepoProgress(operation, files, pending);
  const combined = [...files.map(file => toSummary(file, pending)), ...staged];
  return {
    id: root, name, root, operation: toOperationDto(operation), files: combined, staged,
    version, pending: progress.pending, total: progress.total, ready, canSubmit: ready,
    canContinue, canAbort: capabilities.canAbort,
    ...(capabilities.continueLabel ? { continueLabel: capabilities.continueLabel } : {}),
    ...(capabilities.abortLabel ? { abortLabel: capabilities.abortLabel } : {})
  };
}

function summarizeRepoProgress(operation: OperationInfo, files: readonly ConflictFileDto[], pending: PendingDecisions) {
  const progress = progressOf(files, pending);
  const capabilities = operationCapabilities(operation.kind);
  const ready = files.length > 0 && progress.pending === 0;
  const canContinue = capabilities.canContinue && files.length === 0;
  return { progress, capabilities, ready, canContinue };
}

async function collectConflictRepoFiles(
  root: string, stagedPaths: readonly string[], pending: PendingDecisions, baselines?: ConflictBaselines
): Promise<{ operation: OperationInfo; files: ConflictFileDto[]; staged: ConflictFileSummaryDto[] } | undefined> {
  const operation = await readOperationState(root);
  if (!operation) { return undefined; }
  const stages = await readStageMap(root);
  const files = (await Promise.all([...stages.entries()].map(async ([path, value]) =>
    buildFileDto(root, path, value, pending, baselines?.get(path))))).sort((a, b) => a.path.localeCompare(b.path));
  const unmerged = new Set(stages.keys());
  const seen = new Set<string>();
  const staged: ConflictFileSummaryDto[] = [];
  for (const path of stagedPaths) {
    if (unmerged.has(path) || seen.has(path)) { continue; }
    seen.add(path);
    staged.push({ path, status: 'staged', summary: 'Staged', unresolved: 0, staged: true, mode: 'staged' });
  }
  return { operation, files, staged };
}

// 左侧仓库页的数据：只返回当前确实处于冲突或等待继续状态的仓库。
export async function inspectConflictRepo(
  root: string, name: string, stagedPaths: readonly string[] = [], pending: PendingDecisions = emptyPendingDecisions(), version = 0, baselines?: ConflictBaselines
): Promise<ConflictRepoDto | undefined> {
  const collected = await collectConflictRepoFiles(root, stagedPaths, pending, baselines);
  if (!collected) { return undefined; }
  return summarizeRepo(root, name, collected.operation, collected.files, collected.staged, pending, version);
}

export async function inspectConflictRepoDetail(
  root: string, name: string, stagedPaths: readonly string[] = [], pending: PendingDecisions = emptyPendingDecisions(), version = 0, baselines?: ConflictBaselines
): Promise<ConflictRepoDetailDto | undefined> {
  const collected = await collectConflictRepoFiles(root, stagedPaths, pending, baselines);
  if (!collected) { return undefined; }
  const { operation, files, staged } = collected;
  const { progress, capabilities, ready, canContinue } = summarizeRepoProgress(operation, files, pending);
  return {
    id: root, name, root, operation: toOperationDto(operation), version,
    files, staged,
    pending: progress.pending, total: progress.total,
    resolvedFiles: progress.resolvedFiles + staged.length, fileCount: files.length + staged.length,
    ready, canSubmit: ready, canContinue, canAbort: capabilities.canAbort,
    ...(capabilities.continueLabel ? { continueLabel: capabilities.continueLabel } : {}),
    ...(capabilities.abortLabel ? { abortLabel: capabilities.abortLabel } : {})
  };
}

// 将编辑器中的手动修改恢复为冲突版本：有基线快照时精确写回，否则根据未合并索引重建工作树，且不改动 index stage。
export async function restoreConflictFile(root: string, path: string, baseline?: ConflictFileBaseline): Promise<ConflictFileDto> {
  const target = requirePath(path);
  const stages = await readStageMap(root);
  const fileStages = stages.get(target);
  if (!fileStages) { throw new Error('This file is no longer unmerged. It may already have been staged.'); }
  const absolute = safeWorktreePath(root, target);
  if (baseline?.exactConflictContent) {
    if (baseline.buffer) { await writeFile(absolute, baseline.buffer); }
    else { await rm(absolute, { force: true }); }
    baseline.observedRevision = baseline.revision;
    baseline.currentToBaseline = baseline.hunks.map((_, index) => index);
    return buildFileDto(root, target, fileStages, undefined, baseline);
  }
  if (fileStages.ours && fileStages.theirs) {
    try { await runGit(root, ['checkout', '-m', '--', target]); }
    catch {
      // checkout -m 无法处理缺少共同基线的二进制冲突，退回当前侧内容。
      await writeFile(absolute, await readObject(root, fileStages.ours));
    }
  } else if (fileStages.ours || fileStages.theirs) {
    await writeFile(absolute, await readObject(root, (fileStages.ours ?? fileStages.theirs)!));
  } else {
    await rm(absolute, { force: true });
  }
  const restored = await buildFileDto(root, target, fileStages, undefined, baseline);
  if (baseline) { baseline.observedRevision = restored.revision; }
  return restored;
}

function replacementLinesForHunk(
  choice: ConflictHunkChoice, raw: RawHunk, lines: readonly Line[], text: string | undefined, missingTextMessage: string
): Line[] {
  if (choice === 'current') { return raw.top; }
  if (choice === 'incoming') { return raw.bottom; }
  if (choice === 'both') { return [...raw.top, ...raw.bottom]; }
  if (typeof text !== 'string') { throw new Error(missingTextMessage); }
  return manualResolutionLines(text, lines[raw.end]?.eol ?? '', dominantEol(lines));
}

export async function continueConflictOperation(root: string, signal?: AbortSignal): Promise<ContinueOutcome> {
  const state = await readOperationState(root);
  if (!state) { throw new Error('There is no Git operation in progress.'); }
  const capabilities = operationCapabilities(state.kind);
  if (!capabilities.canContinue || !capabilities.continueArgs) {
    throw new Error(`${operationLabel(state.kind)} conflicts do not support an automatic continue command.`);
  }
  const stages = await readStageMap(root);
  if (stages.size > 0) {
    throw new Error(`There are still ${stages.size} unresolved file(s). Resolve and stage them before continuing.`);
  }
  try {
    const output = await runGit(root, capabilities.continueArgs, signal, { env: { GIT_EDITOR: 'true' } });
    const remaining = await readOperationState(root).catch(() => undefined);
    return { completed: !remaining, kind: state.kind, stillActive: !!remaining, output };
  } catch (error) {
    if (error instanceof GitCommandError) {
      const remaining = await readOperationState(root).catch(() => undefined);
      const remainingStages = await readStageMap(root).catch(() => new Map<string, Stages>());
      if (remaining && remainingStages.size > 0) {
        // 多提交 rebase、cherry-pick、revert 或 am 继续后遇到下一个冲突是正常流程，不是失败。
        return { completed: false, kind: state.kind, stillActive: true, output: error.output };
      }
    }
    throw error;
  }
}

export async function abortConflictOperation(root: string, signal?: AbortSignal): Promise<AbortOutcome> {
  const state = await readOperationState(root);
  if (!state) { throw new Error('There is no Git operation in progress to abort.'); }
  const capabilities = operationCapabilities(state.kind);
  if (!capabilities.canAbort || !capabilities.abortArgs) {
    throw new Error(`${operationLabel(state.kind)} conflicts do not support a native abort command.`);
  }
  const output = await runGit(root, capabilities.abortArgs, signal, { env: { GIT_EDITOR: 'true' } });
  const remaining = await readOperationState(root).catch(() => undefined);
  return { completed: !remaining, kind: state.kind, output };
}

function resolvedBufferFromDecisions(
  decoded: { text: string; bom: boolean }, lines: Line[], rawHunks: readonly RawHunk[],
  decisions: Record<number, HunkDecisionDto>
): Buffer {
  const edits: { start: number; end: number; replacement: Line[] }[] = [];
  rawHunks.forEach((raw, index) => {
    const decision = decisions[index];
    if (!decision) { throw new Error(`Missing decision for conflict block ${index + 1}.`); }
    const replacement = replacementLinesForHunk(decision.choice, raw, lines, decision.text, `Enter manual text for conflict block ${index + 1}.`);
    edits.push({ start: raw.start, end: raw.end, replacement });
  });
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    lines.splice(edit.start, edit.end - edit.start + 1, ...edit.replacement);
  }
  const output = Buffer.from((decoded.bom ? '\uFEFF' : '') + joinLines(lines), 'utf8');
  const check = decodeText(output);
  if (!check || scanHunks(toLines(check.text)).length > 0) {
    throw new Error('The resolved file still contains conflict markers.');
  }
  return output;
}

// 把整个仓库的全部待提交决定一次性写回工作树，并用一条 git add 暂存所有冲突文件。
export async function submitConflictDecisions(root: string, pending: PendingDecisions): Promise<string[]> {
  const operation = await readOperationState(root);
  if (!operation) { throw new Error('There is no conflict operation in progress.'); }
  const stages = await readStageMap(root);
  if (stages.size === 0) { throw new Error('There are no unresolved conflicts to submit.'); }
  const paths = [...stages.keys()].sort();
  const entries = await Promise.all(paths.map(async path => {
    const stage = stages.get(path)!;
    const buffer = await readWorktreeBuffer(safeWorktreePath(root, path));
    const dto = await buildFileDto(root, path, stage, pending);
    return { path, stages: stage, buffer, dto };
  }));
  const unresolved = entries.filter(entry => !entry.dto.resolved);
  if (unresolved.length > 0) {
    throw new Error(`Resolve all conflicts before submitting: ${unresolved.map(entry => entry.path).join(', ')}.`);
  }
  for (const entry of entries) {
    const expected = pending.revisions[entry.path];
    if (expected && expected !== entry.dto.revision) {
      throw new Error(`${entry.path} changed on disk. Review the updated conflicts and try again.`);
    }
  }
  type Plan = { path: string; absolute: string; original?: Buffer; next?: Buffer; checkout?: '--ours' | '--theirs'; remove?: boolean };
  const plans: Plan[] = [];
  for (const entry of entries) {
    const { path, stages: stage, buffer, dto } = entry;
    const absolute = safeWorktreePath(root, path);
    if (dto.mode === 'text') {
      if (!buffer) { throw new Error(`The conflict file ${path} no longer exists.`); }
      const decoded = decodeText(buffer);
      if (!decoded) { throw new Error(`The conflict file ${path} cannot be resolved as text.`); }
      const lines = toLines(decoded.text);
      const rawHunks = scanHunks(lines);
      if (rawHunks.length > 0) {
        const next = resolvedBufferFromDecisions(decoded, lines, rawHunks, pending.hunks[path] ?? {});
        plans.push({ path, absolute, original: buffer, next });
      }
      continue;
    }
    if (dto.mode === 'whole-file') {
      if (dto.canStage) { continue; }
      const choice = pending.wholeFile[path];
      if (!choice) { throw new Error(`Choose which version to keep for ${path}.`); }
      const mapping = sideStages();
      const stageNumber = mapping[choice];
      const oid = stageNumber === 2 ? stage.ours : stage.theirs;
      if (oid) { plans.push({ path, absolute, original: buffer, checkout: stageNumber === 2 ? '--ours' : '--theirs' }); }
      else { plans.push({ path, absolute, original: buffer, remove: true }); }
      continue;
    }
    throw new Error(`The conflict in ${path} cannot be submitted.`);
  }
  const touched: { absolute: string; original?: Buffer }[] = [];
  try {
    for (const plan of plans) {
      if (plan.next) {
        await writeFile(plan.absolute, plan.next);
        touched.push({ absolute: plan.absolute, original: plan.original });
      } else if (plan.checkout) {
        await runGit(root, ['checkout', plan.checkout, '--', plan.path]);
        touched.push({ absolute: plan.absolute, original: plan.original });
      } else if (plan.remove) {
        await rm(plan.absolute, { force: true });
        touched.push({ absolute: plan.absolute, original: plan.original });
      }
    }
    await runGit(root, ['add', '-A', '--', ...paths]);
    return paths;
  } catch (error) {
    for (const entry of touched.reverse()) {
      try {
        if (entry.original) { await writeFile(entry.absolute, entry.original); }
        else { await rm(entry.absolute, { force: true }); }
      } catch { /* 回滚尽可能恢复工作树，保留原始错误 */ }
    }
    throw error;
  }
}
