import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';
import * as vscode from 'vscode';
import { sameFsPath } from './core/repository';

export type FileIconDescriptor =
  | { kind: 'image'; src: string }
  | { kind: 'mask'; src: string }
  | { kind: 'font'; char: string; color?: string; family?: string; fontSize?: string };

export type FileIconFont = {
  id: string;
  family: string;
  src: string;
  format: string;
  weight?: string;
  style?: string;
  size?: string;
};

type IconDefinition = { iconPath?: string; iconMaskPath?: string; fontCharacter?: string; fontColor?: string; fontId?: string; fontSize?: string };
type IconFontSource = { path: string; format?: string };
type IconThemeFont = { id: string; src: IconFontSource[]; weight?: string; style?: string; size?: string };
type IconThemeVariant = {
  iconDefinitions?: Record<string, IconDefinition>;
  file?: string;
  folder?: string;
  folderExpanded?: string;
  fileNames?: Record<string, string>;
  fileExtensions?: Record<string, string>;
  languageIds?: Record<string, string>;
  folderNames?: Record<string, string>;
  folderNamesExpanded?: Record<string, string>;
};
type IconThemeJson = IconThemeVariant & {
  fonts?: IconThemeFont[];
  usesCurrentColor?: boolean;
  light?: IconThemeVariant;
  highContrast?: IconThemeVariant;
  highContrastLight?: IconThemeVariant;
};

type ParsedTheme = {
  id: string;
  baseDir: string;
  data: IconThemeJson;
  fonts: { info: FileIconFont }[];
  primaryFont?: FileIconFont;
};

const extensionLanguages: Record<string, string> = {
  ts: 'typescript', tsx: 'typescriptreact', mts: 'typescript', cts: 'typescript',
  js: 'javascript', jsx: 'javascriptreact', mjs: 'javascript', cjs: 'javascript',
  json: 'json', jsonc: 'jsonc', jsonl: 'jsonl', md: 'markdown', mdx: 'markdown',
  py: 'python', css: 'css', scss: 'scss', less: 'less', html: 'html', htm: 'html',
  xml: 'xml', yml: 'yaml', yaml: 'yaml', sh: 'shellscript', bash: 'shellscript',
  bat: 'bat', cmd: 'bat', ps1: 'powershell', c: 'c', h: 'c', cpp: 'cpp', hpp: 'cpp',
  cs: 'csharp', java: 'java', go: 'go', rs: 'rust', rb: 'ruby', php: 'php',
  sql: 'sql', vue: 'vue', svelte: 'svelte', txt: 'plaintext',
  kt: 'kotlin', kts: 'kotlin', gradle: 'gradle', groovy: 'groovy', gvy: 'groovy',
  scala: 'scala', sc: 'scala', clj: 'clojure', cljs: 'clojure', cljc: 'clojure',
  properties: 'properties', jsp: 'jsp', jspf: 'jsp', jspx: 'jsp', tag: 'jsp',
  swift: 'swift', dart: 'dart', lua: 'lua', r: 'r', pl: 'perl', pm: 'perl',
  ex: 'elixir', exs: 'elixir', erl: 'erlang', hrl: 'erlang', hs: 'haskell',
  fs: 'fsharp', fsx: 'fsharp', vb: 'vb', proto: 'proto', graphql: 'graphql', gql: 'graphql',
  sol: 'solidity', tf: 'terraform', hcl: 'terraform', dockerfile: 'dockerfile',
  toml: 'toml', ini: 'ini', env: 'dotenv', conf: 'ini', cfg: 'ini'
};

const mimeTypes: Record<string, string> = {
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon'
};
const fontTypes: Record<string, string> = { '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf' };
const fontFormats: Record<string, string> = { '.woff': 'woff', '.woff2': 'woff2', '.ttf': 'truetype', '.otf': 'opentype' };

// 与 VS Code 的文件图标字体尺寸规则保持一致，包括把像素值按 13px 基准转换为百分比。
function normalizeFontSize(value: string | undefined): string | undefined {
  if (typeof value !== 'string') { return undefined; }
  const size = value.trim();
  const pixels = /^(\d+(?:\.\d+)?)px$/i.exec(size);
  if (pixels) { return `${Math.round(Number(pixels[1]) / 13 * 100)}%`; }
  return /^\d+(?:\.\d+)?(?:%|em|rem)$/i.test(size) ? size : undefined;
}

// 从当前 VS Code 文件图标主题中解析文件和文件夹图标，支持 SVG、遮罩和字体图标主题。
export class FileIconResolver {
  private theme: ParsedTheme | undefined;
  private readonly assetCache = new Map<string, string>();
  private readonly languageCache = new Map<string, string>();
  private readonly descriptorCache = new Map<string, FileIconDescriptor | undefined>();
  private readonly fileCache = new Map<string, FileIconDescriptor | undefined>();
  private readonly folderCache = new Map<string, FileIconDescriptor | undefined>();
  private fontList: FileIconFont[] = [];
  private cachedView: IconThemeVariant | undefined;
  private cachedThemeKind: vscode.ColorThemeKind | undefined;

  private resetVariantCaches(): void {
    this.cachedView = undefined;
    this.cachedThemeKind = undefined;
    this.descriptorCache.clear();
    this.fileCache.clear();
    this.folderCache.clear();
  }

  // 颜色主题切换只影响浅色、深色和高对比度变体，复用已解析的主题与字体文件，不重复读取磁盘。
  refreshColorTheme(): void {
    this.resetVariantCaches();
  }

  load(): void {
    this.theme = undefined;
    this.fontList = [];
    this.assetCache.clear();
    this.resetVariantCaches();
    const configured = vscode.workspace.getConfiguration('workbench').get<unknown>('iconTheme');
    const configuredId = typeof configured === 'string' ? configured
      : configured && typeof configured === 'object' && typeof (configured as { id?: unknown }).id === 'string'
        ? (configured as { id: string }).id : undefined;
    const ids = [configuredId, 'vs-seti', 'vscode-modern-icons'].filter((id): id is string => !!id);
    for (const id of ids) {
      const found = this.findTheme(id);
      if (!found) { continue; }
      try {
        const data = JSON.parse(readFileSync(found.filePath, 'utf8')) as IconThemeJson;
        const baseDir = dirname(found.filePath);
        const fonts = this.readFonts(data, baseDir, id);
        this.theme = { id, baseDir, data, fonts, primaryFont: fonts[0]?.info };
        this.fontList = fonts.map(font => font.info);
        return;
      } catch {
        // 继续尝试下一个内置主题或打包的兜底图标。
      }
    }
  }

  // 字体列表随主题加载生成一次并保持引用稳定，供 Webview 端直接判断字体是否变化。
  getFonts(): FileIconFont[] { return this.fontList; }

  resetLanguageCache(): void { this.languageCache.clear(); }

  // 使用 VS Code 为现有工作树文件检测出的语言，使扩展贡献的语言也能匹配对应的图标映射。
  async detectLanguageId(root: string, relativePath: string): Promise<string | undefined> {
    const uri = vscode.Uri.file(resolve(root, relativePath));
    const open = vscode.workspace.textDocuments.find(document => document.uri.toString() === uri.toString()
      || sameFsPath(document.uri.fsPath, uri.fsPath));
    if (open) { return open.languageId; }
    const cached = this.languageCache.get(uri.fsPath);
    if (cached !== undefined) { return cached || undefined; }
    try {
      const stats = statSync(uri.fsPath);
      if (!stats.isFile() || stats.size > 2 * 1024 * 1024) { return undefined; }
      const document = await vscode.workspace.openTextDocument(uri);
      this.languageCache.set(uri.fsPath, document.languageId);
      return document.languageId;
    } catch {
      return undefined;
    }
  }

  resolveFile(name: string, languageId?: string): FileIconDescriptor | undefined {
    const cacheKey = `${name.toLowerCase()}\0${languageId ?? ''}`;
    if (this.fileCache.has(cacheKey)) { return this.fileCache.get(cacheKey); }
    const result = this.computeFile(name, languageId);
    this.fileCache.set(cacheKey, result);
    return result;
  }

  private computeFile(name: string, languageId?: string): FileIconDescriptor | undefined {
    const theme = this.theme;
    const view = this.view();
    if (!theme || !view) { return undefined; }
    const lower = name.toLowerCase();
    const exact = view.fileNames?.[lower] ?? view.fileNames?.[name];
    if (exact) { return this.descriptor(exact); }
    const parts = lower.split('.');
    if (parts.length > 1) {
      for (let index = 1; index < parts.length; index++) {
        const ext = parts.slice(index).join('.');
        const id = view.fileExtensions?.[ext];
        if (id) { return this.descriptor(id); }
      }
    }
    const ext = extname(lower).slice(1);
    const language = languageId || extensionLanguages[ext];
    if (language) {
      const id = view.languageIds?.[language] ?? view.languageIds?.[language.toLowerCase()];
      if (id) { return this.descriptor(id); }
    }
    return this.descriptor(view.file ?? '_file') ?? this.descriptor('_file') ?? this.descriptor('_default');
  }

  resolveFolder(name: string, expanded: boolean): FileIconDescriptor | undefined {
    const cacheKey = `${expanded ? '1' : '0'}\0${name.toLowerCase()}`;
    if (this.folderCache.has(cacheKey)) { return this.folderCache.get(cacheKey); }
    const result = this.computeFolder(name, expanded);
    this.folderCache.set(cacheKey, result);
    return result;
  }

  private computeFolder(name: string, expanded: boolean): FileIconDescriptor | undefined {
    const theme = this.theme;
    const view = this.view();
    if (!theme || !view) { return undefined; }
    const key = name.toLowerCase();
    const named = expanded ? view.folderNamesExpanded?.[key] ?? view.folderNames?.[key]
      : view.folderNames?.[key] ?? view.folderNamesExpanded?.[key];
    if (named) { return this.descriptor(named); }
    const fallback = expanded ? view.folderExpanded ?? view.folder : view.folder;
    return fallback ? this.descriptor(fallback) : undefined;
  }

  // 颜色主题只在切换时变化，合并后的变体映射表按主题类型缓存，避免每行图标都重新展开。
  private view(): IconThemeVariant | undefined {
    const data = this.theme?.data;
    if (!data) { return undefined; }
    const kind = vscode.window.activeColorTheme.kind;
    if (this.cachedView && this.cachedThemeKind === kind) { return this.cachedView; }
    const variant = kind === vscode.ColorThemeKind.Light ? data.light
      : kind === vscode.ColorThemeKind.HighContrast ? data.highContrast
        : kind === vscode.ColorThemeKind.HighContrastLight ? data.highContrastLight ?? data.light : undefined;
    const merged = !variant ? data : {
      iconDefinitions: variant.iconDefinitions ? { ...data.iconDefinitions, ...variant.iconDefinitions } : data.iconDefinitions,
      file: variant.file ?? data.file,
      folder: variant.folder ?? data.folder,
      folderExpanded: variant.folderExpanded ?? data.folderExpanded,
      fileNames: variant.fileNames ? { ...data.fileNames, ...variant.fileNames } : data.fileNames,
      fileExtensions: variant.fileExtensions ? { ...data.fileExtensions, ...variant.fileExtensions } : data.fileExtensions,
      languageIds: variant.languageIds ? { ...data.languageIds, ...variant.languageIds } : data.languageIds,
      folderNames: variant.folderNames ? { ...data.folderNames, ...variant.folderNames } : data.folderNames,
      folderNamesExpanded: variant.folderNamesExpanded ? { ...data.folderNamesExpanded, ...variant.folderNamesExpanded } : data.folderNamesExpanded
    };
    this.cachedView = merged;
    this.cachedThemeKind = kind;
    return merged;
  }

  private findTheme(id: string): { filePath: string } | undefined {
    for (const extension of vscode.extensions.all) {
      const themes = extension.packageJSON?.contributes?.iconThemes as { id?: string; path?: string }[] | undefined;
      if (!Array.isArray(themes)) { continue; }
      const entry = themes.find(theme => theme.id === id && typeof theme.path === 'string');
      if (entry?.path) {
        const filePath = resolve(extension.extensionPath, entry.path);
        if (existsSync(filePath)) { return { filePath }; }
      }
    }
    return undefined;
  }

  private readFonts(data: IconThemeJson, baseDir: string, themeId: string): { info: FileIconFont }[] {
    const definitions = data.fonts ?? [];
    const primarySize = normalizeFontSize(definitions[0]?.size) ?? '150%';
    const result: { info: FileIconFont }[] = [];
    definitions.forEach((font, index) => {
      const source = font.src?.find(item => item.path && existsSync(resolve(baseDir, item.path)));
      if (!font.id || !source) { return; }
      const path = resolve(baseDir, source.path);
      const ext = extname(path).toLowerCase();
      const mime = fontTypes[ext] ?? 'application/octet-stream';
      const family = `supercat-file-icons-${themeId.replace(/[^a-z0-9]/gi, '')}-${index}`;
      result.push({ info: {
        id: font.id, family,
        src: `data:${mime};base64,${readFileSync(path).toString('base64')}`,
        format: source.format ?? fontFormats[ext] ?? 'woff',
        weight: font.weight, style: font.style, size: normalizeFontSize(font.size) ?? primarySize
      } });
    });
    return result;
  }

  private asset(filePath: string): string | undefined {
    let data = this.assetCache.get(filePath);
    if (!data) {
      if (!existsSync(filePath)) { return undefined; }
      const mime = mimeTypes[extname(filePath).toLowerCase()] ?? 'application/octet-stream';
      data = `data:${mime};base64,${readFileSync(filePath).toString('base64')}`;
      this.assetCache.set(filePath, data);
    }
    return data;
  }

  private descriptor(id: string | undefined): FileIconDescriptor | undefined {
    if (!id) { return undefined; }
    if (this.descriptorCache.has(id)) { return this.descriptorCache.get(id); }
    const result = this.computeDescriptor(id);
    this.descriptorCache.set(id, result);
    return result;
  }

  private computeDescriptor(id: string): FileIconDescriptor | undefined {
    const theme = this.theme;
    const definition = this.view()?.iconDefinitions?.[id];
    if (!theme || !definition) { return undefined; }
    const imagePath = definition.iconPath ?? definition.iconMaskPath;
    if (imagePath) {
      const src = this.asset(resolve(theme.baseDir, imagePath));
      if (!src) { return undefined; }
      const mask = theme.data.usesCurrentColor === true || !definition.iconPath;
      return mask ? { kind: 'mask', src } : { kind: 'image', src };
    }
    if (definition.fontCharacter) {
      const match = /\\+([0-9a-fA-F]+)/.exec(definition.fontCharacter);
      if (!match) { return undefined; }
      const code = Number.parseInt(match[1], 16);
      if (!Number.isFinite(code)) { return undefined; }
      const font = (definition.fontId ? theme.fonts.find(entry => entry.info.id === definition.fontId)?.info : undefined)
        ?? theme.primaryFont;
      return {
        kind: 'font', char: String.fromCodePoint(code), color: definition.fontColor,
        family: font?.family, fontSize: normalizeFontSize(definition.fontSize) ?? font?.size
      };
    }
    return undefined;
  }
}
