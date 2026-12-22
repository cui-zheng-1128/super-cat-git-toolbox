const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Logger, createLogger, describe, formatFields, formatTimestamp, normalizeLogLevel, sanitizeLogText } = require('../dist/logging/log');

function capture(level = () => 'info') {
  const lines = [];
  const logger = new Logger({ appendLine: line => lines.push(line) }, level, { now: () => new Date(2026, 11, 21, 18, 17, 43, 656) });
  return { lines, logger };
}

test('should format timestamp with milliseconds and local timezone offset', () => {
  const stamp = formatTimestamp(new Date(2026, 11, 21, 18, 17, 43, 5));
  assert.match(stamp, /^2026-12-21 18:17:43\.005 [+-]\d{2}:\d{2}$/);
});

test('should write timestamped lines with level, operation tag, fields and elapsed time', () => {
  const { lines, logger } = capture();
  logger.info('refresh', '开始扫描', { rescan: true, roots: 3, note: 'hello world' });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3} [+-]\d{2}:\d{2}\] \[INFO \] \[refresh\] 开始扫描 rescan=true roots=3 note="hello world"$/);
  const span = logger.begin('git', '执行 git status', { cwd: 'repo' });
  assert.match(span.tag, /^git#\d+$/);
  span.end({ exit: 0 });
  assert.match(lines[1], new RegExp(`\\[INFO \\] \\[${span.tag}\\] 执行 git status cwd=repo$`));
  assert.match(lines[2], new RegExp(`\\[INFO \\] \\[${span.tag}\\] 执行 git status 完成 exit=0 elapsedMs=\\d+$`));
  span.end({ exit: 1 });
  assert.equal(lines.length, 3, '结束后的跨度不应重复输出。');
});

test('should filter by level and respect runtime level changes', () => {
  let level = 'info';
  const { lines, logger } = capture(() => level);
  logger.debug('refresh', '隐藏的调试信息');
  const debugSpan = logger.begin('git', 'git status', undefined, 'debug');
  assert.equal(lines.length, 0);
  assert.equal(debugSpan.tag, '');
  debugSpan.end();
  assert.equal(lines.length, 0, '禁用的跨度结束时不输出。');
  level = 'debug';
  logger.debug('refresh', '可见的调试信息');
  const visibleSpan = logger.begin('git', 'git status', undefined, 'debug');
  visibleSpan.end();
  assert.equal(lines.length, 3);
  assert.match(lines[0], /\[DEBUG\] \[refresh\] 可见的调试信息$/);
  assert.match(lines[1], /\[DEBUG\] \[git#\d+\] git status$/);
  assert.match(lines[2], /\[DEBUG\] \[git#\d+\] git status 完成 elapsedMs=\d+$/);
  level = 'off';
  logger.error('refresh', '关闭后不输出');
  assert.equal(lines.length, 3);
  assert.equal(normalizeLogLevel('verbose'), 'info');
  assert.equal(normalizeLogLevel('debug'), 'debug');
  assert.equal(normalizeLogLevel(undefined), 'info');
});

test('should report failure with error text and elapsed time only once', () => {
  const { lines, logger } = capture();
  const span = logger.begin('changes', '加载提交更改');
  span.fail(new Error('boom'), { repo: 'demo' });
  span.fail(new Error('again'));
  span.end();
  assert.equal(lines.length, 2);
  assert.match(lines[1], /\[ERROR\] \[changes#\d+\] 加载提交更改 失败 repo=demo error=boom elapsedMs=\d+$/);
  assert.equal(describe(new Error('x')), 'x');
  assert.equal(describe('plain'), 'plain');
});

test('should write the error level only once when the same error passes through nested spans', () => {
  const { lines, logger } = capture(() => 'debug');
  const failure = new Error('boom');
  const inner = logger.begin('git-write', '执行命令', undefined, 'debug');
  inner.fail(failure);
  assert.equal(logger.wasErrorLogged(failure), true);
  const outer = logger.begin('command', '执行命令 superCat.demo');
  outer.fail(failure);
  const errorLines = lines.filter(line => line.includes('[ERROR]'));
  assert.equal(errorLines.length, 1);
  assert.match(errorLines[0], /\[git-write#\d+\] 执行命令 失败 error=boom/);
  assert.ok(lines.some(line => /\[DEBUG\] \[command#\d+\] 执行命令 superCat\.demo 失败，错误已由更早步骤记录/.test(line)));
  assert.ok(!lines.some(line => /\[ERROR\] \[command#\d+\]/.test(line)));

  const { lines: hidden, logger: infoLogger } = capture(() => 'info');
  const skipped = new Error('hidden debug span');
  infoLogger.begin('git', '读取状态', undefined, 'debug').fail(skipped);
  assert.equal(infoLogger.wasErrorLogged(skipped), false);
  assert.equal(hidden.length, 0);
  assert.equal(logger.wasErrorLogged('plain text error'), false);
  assert.doesNotThrow(() => logger.markErrorLogged('plain text error'));
});

test('should mask credentials and tokens in messages, fields and raw output', () => {
  assert.equal(sanitizeLogText('fetch https://user:secret@example.com/repo.git'), 'fetch https://***@example.com/repo.git');
  assert.equal(sanitizeLogText('token ghp_abcdefghijklmnopqrstuvwxyz0123456789'), 'token ***');
  assert.equal(sanitizeLogText('Authorization: Bearer eyJhbGciOi.abc-123'), 'Authorization: Bearer ***');
  assert.equal(sanitizeLogText('plain text stays'), 'plain text stays');
  const { lines, logger } = capture();
  logger.info('http', '请求 https://alice:pass@example.com/x', { note: 'github_pat_abcdefghijklmnopqrstuv' });
  logger.output('git#1', 'remote: https://bob:token@example.com/repo\r\nsecond ghp_abcdefghijklmnopqrstuvwxyz0123456789\r\n');
  assert.ok(!lines.join('\n').includes('alice:pass'));
  assert.ok(!lines.join('\n').includes('github_pat_'));
  assert.ok(!lines.join('\n').includes('bob:token'));
  assert.ok(!lines.join('\n').includes('ghp_'));
  assert.equal(lines.length, 4, '原始输出每个换行行都应带有同一操作编号前缀。');
  assert.match(lines[1], /\[INFO \] \[git#1\] \| remote: https:\/\/\*\*\*@example.com\/repo$/);
  assert.match(lines[2], /\[INFO \] \[git#1\] \| second \*\*\*$/);
});

test('should never throw when the sink fails or fields are not serializable', () => {
  const logger = new Logger({ appendLine: () => { throw new Error('sink broken'); } });
  assert.doesNotThrow(() => logger.info('log', 'message'));
  assert.doesNotThrow(() => logger.output('log', 'raw'));
  const circular = {};
  circular.self = circular;
  assert.equal(formatFields({ circular, missing: undefined, list: [1, 2] }), 'circular=[object Object] list=[1,2]');
  const { lines, logger: quiet } = capture(() => 'off');
  createLogger({ appendLine: line => lines.push(line) }, () => 'off').info('log', 'hidden');
  quiet.error('log', 'hidden');
  assert.equal(lines.length, 0);
});
