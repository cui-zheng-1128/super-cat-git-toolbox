// 统一格式化日志：带本地时间、时区偏移、级别、操作编号和耗时，只依赖 appendLine，保持输出通道不主动弹出。

export type LogLevel = 'off' | 'error' | 'warn' | 'info' | 'debug';
export type LogFields = Record<string, unknown>;

export type LogSink = {
  appendLine(line: string): unknown;
};

const levelWeights: Record<LogLevel, number> = { off: 0, error: 1, warn: 2, info: 3, debug: 4 };

export function normalizeLogLevel(value: unknown): LogLevel {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(levelWeights, value) ? value as LogLevel : 'info';
}

export function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, '0');
}

export function formatTimestamp(date: Date): string {
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const absolute = Math.abs(offset);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)} `
    + `${sign}${pad(Math.floor(absolute / 60))}:${pad(absolute % 60)}`;
}

// 远程地址可能内嵌账号或令牌，GitHub 也可能返回访问令牌，写日志前统一脱敏。
export function sanitizeLogText(value: string): string {
  return value
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1***@')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,})\b/g, '***')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, '$1***');
}

function formatValue(value: unknown): string {
  if (value === null) { return 'null'; }
  if (value === undefined) { return 'undefined'; }
  if (typeof value === 'string') {
    const clean = sanitizeLogText(value);
    return /^[^\s"'=]+$/.test(clean) && clean.length <= 200 ? clean : JSON.stringify(clean.length > 400 ? `${clean.slice(0, 397)}...` : clean);
  }
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') { return String(value); }
  if (value instanceof Error) { return JSON.stringify(sanitizeLogText(describe(value))); }
  try {
    const json = JSON.stringify(value) ?? String(value);
    return json.length > 400 ? `${json.slice(0, 397)}...` : json;
  } catch {
    return String(value);
  }
}

export function formatFields(fields?: LogFields): string {
  if (!fields) { return ''; }
  return Object.entries(fields)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}=${formatValue(value)}`)
    .join(' ');
}

export type LoggerOptions = {
  now?: () => Date;
};

export class Logger {
  private sequence = 0;
  private readonly now: () => Date;
  private readonly loggedErrors = new WeakSet<object>();

  constructor(private readonly sink: LogSink, private readonly level: () => LogLevel = () => 'info', options: LoggerOptions = {}) {
    this.now = options.now ?? (() => new Date());
  }

  enabled(level: LogLevel): boolean {
    return levelWeights[level] <= levelWeights[this.level()];
  }

  // 记录已经通过操作跨度写入日志的错误对象，上层统一提示时据此避免重复记录同一次失败。
  markErrorLogged(error: unknown): void {
    if (error && (typeof error === 'object' || typeof error === 'function')) { this.loggedErrors.add(error); }
  }

  wasErrorLogged(error: unknown): boolean {
    return !!error && (typeof error === 'object' || typeof error === 'function') && this.loggedErrors.has(error);
  }

  private stamp(): string {
    return `[${formatTimestamp(this.now())}]`;
  }

  writeLine(level: Exclude<LogLevel, 'off'>, scope: string, message: string, fields?: LogFields): void {
    if (!this.enabled(level)) { return; }
    const suffix = formatFields(fields);
    const line = `${this.stamp()} [${level.toUpperCase().padEnd(5)}] [${scope}] ${sanitizeLogText(message)}${suffix ? ` ${suffix}` : ''}`;
    try { this.sink.appendLine(line); } catch { /* 日志写入失败不能影响主流程。 */ }
  }

  // 原样保留 Git 输出内容，只为每一行加上同一操作编号和时间戳。
  output(scope: string, text: string, level: Exclude<LogLevel, 'off'> = 'info'): void {
    if (!this.enabled(level)) { return; }
    const prefix = `${this.stamp()} [${level.toUpperCase().padEnd(5)}] [${scope}] | `;
    for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
      try { this.sink.appendLine(prefix + sanitizeLogText(line)); } catch { /* 同上。 */ }
    }
  }

  debug(scope: string, message: string, fields?: LogFields): void { this.writeLine('debug', scope, message, fields); }
  info(scope: string, message: string, fields?: LogFields): void { this.writeLine('info', scope, message, fields); }
  warn(scope: string, message: string, fields?: LogFields): void { this.writeLine('warn', scope, message, fields); }
  error(scope: string, message: string, fields?: LogFields): void { this.writeLine('error', scope, message, fields); }

  begin(scope: string, label: string, fields?: LogFields, level: Exclude<LogLevel, 'off'> = 'info'): LogSpan {
    if (!this.enabled(level)) { return LogSpan.disabled(); }
    const span = new LogSpan(this, scope, ++this.sequence, label, level);
    span.logStart(fields);
    return span;
  }
}

export class LogSpan {
  private static readonly disabledSpan = new LogSpan(undefined, '', 0, '', 'debug');
  private startedAt = Date.now();
  private finished = false;

  constructor(private readonly logger: Logger | undefined, readonly scope: string, readonly id: number,
    readonly label: string, private readonly level: Exclude<LogLevel, 'off'>) {}

  static disabled(): LogSpan {
    return LogSpan.disabledSpan;
  }

  get tag(): string {
    return this.id ? `${this.scope}#${this.id}` : this.scope;
  }

  logStart(fields?: LogFields): void {
    this.startedAt = Date.now();
    this.logger?.writeLine(this.level, this.tag, this.label, fields);
  }

  info(message: string, fields?: LogFields): void { this.logger?.writeLine('info', this.tag, message, fields); }
  debug(message: string, fields?: LogFields): void { this.logger?.writeLine('debug', this.tag, message, fields); }
  warn(message: string, fields?: LogFields): void { this.logger?.writeLine('warn', this.tag, message, fields); }
  error(message: string, fields?: LogFields): void { this.logger?.writeLine('error', this.tag, message, fields); }
  output(text: string): void { this.logger?.output(this.tag, text); }

  end(fields?: LogFields): void {
    if (!this.logger || this.finished) { return; }
    this.finished = true;
    this.logger.writeLine(this.level, this.tag, `${this.label} 完成`, { ...fields, elapsedMs: Date.now() - this.startedAt });
  }

  fail(error: unknown, fields?: LogFields): void {
    if (!this.logger || this.finished) { return; }
    this.finished = true;
    const elapsedMs = Date.now() - this.startedAt;
    // 同一错误对象可能依次经过内层操作和外层命令包装，只在首次失败时写错误级别，外层保留调试轨迹。
    if (this.logger.wasErrorLogged(error)) {
      this.logger.writeLine('debug', this.tag, `${this.label} 失败，错误已由更早步骤记录`, { ...fields, error: describe(error), elapsedMs });
      return;
    }
    this.logger.writeLine('error', this.tag, `${this.label} 失败`, { ...fields, error: describe(error), elapsedMs });
    this.logger.markErrorLogged(error);
  }
}

export function createLogger(sink: LogSink, level: () => LogLevel = () => 'info', options: LoggerOptions = {}): Logger {
  return new Logger(sink, level, options);
}
