import { open, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import type { DiffFile } from '../git/diff.js';

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '.turbo',
  'dist',
  'build',
  'coverage',
  '.next',
  'target',
  'vendor',
  '__pycache__',
  '.venv',
]);

const SYMBOL_DECL_PATTERNS: readonly RegExp[] = [
  /\b(?:function|class|interface|type|enum|def|func|struct|trait|fn)\s+([A-Za-z_][A-Za-z0-9_]{3,})\b/g,
  /\b(?:const|let|var|export)\s+([A-Za-z_][A-Za-z0-9_]{3,})\s*=/g,
];

const IGNORED_SYMBOLS = new Set([
  'return',
  'import',
  'export',
  'default',
  'const',
  'async',
  'await',
  'result',
  'value',
  'error',
  'index',
  'items',
  'props',
  'state',
  'config',
  'options',
  'params',
  'data',
  'true',
  'false',
  'null',
  'undefined',
  'string',
  'number',
  'boolean',
]);

export interface FileContextExcerpt {
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly content: string;
}

export interface SymbolReferenceExcerpt {
  readonly symbol: string;
  readonly path: string;
  readonly line: number;
  readonly snippet: string;
}

export interface DeterministicContextPack {
  readonly fileExcerpts: readonly FileContextExcerpt[];
  readonly symbolReferences: readonly SymbolReferenceExcerpt[];
}

export interface BuildContextPackOptions {
  readonly paddingLines?: number;
  readonly maxFileContextChars?: number;
  readonly maxSymbolRefs?: number;
  readonly maxSymbolsToSearch?: number;
}

function mergeRanges(
  ranges: readonly (readonly [number, number])[],
  padding: number,
  maxLine: number,
): (readonly [number, number])[] {
  if (ranges.length === 0) return [];
  const expanded = ranges
    .map(([s, e]) => [Math.max(1, s - padding), Math.min(maxLine, e + padding)] as const)
    .sort((a, b) => a[0] - b[0]);

  const merged: [number, number][] = [];
  for (const [start, end] of expanded) {
    const prev = merged[merged.length - 1];
    if (prev && start <= prev[1] + 5) {
      prev[1] = Math.max(prev[1], end);
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
}

function extractModifiedSymbols(files: readonly DiffFile[], maxSymbols: number): string[] {
  const symbols = new Set<string>();
  for (const file of files) {
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (line.kind !== 'add' && line.kind !== 'del') continue;
        for (const pattern of SYMBOL_DECL_PATTERNS) {
          pattern.lastIndex = 0;
          let match: RegExpExecArray | null;
          while ((match = pattern.exec(line.content)) !== null) {
            const sym = match[1];
            if (sym && !IGNORED_SYMBOLS.has(sym.toLowerCase())) {
              symbols.add(sym);
              if (symbols.size >= maxSymbols) {
                return [...symbols];
              }
            }
          }
        }
      }
    }
  }
  return [...symbols];
}

function isBinaryBuffer(buf: Buffer): boolean {
  const len = Math.min(buf.length, 2048);
  for (let i = 0; i < len; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

async function readHeadLines(reviewCwd: string, relPath: string): Promise<string[] | undefined> {
  const fullPath = path.resolve(reviewCwd, relPath);
  const relCheck = path.relative(reviewCwd, fullPath);
  if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    return undefined;
  }

  let fh;
  try {
    const info = await stat(fullPath);
    if (!info.isFile() || info.size > 2 * 1024 * 1024) return undefined;
    fh = await open(fullPath, 'r');
    const buf = Buffer.alloc(info.size);
    const { bytesRead } = await fh.read(buf, 0, info.size, 0);
    const slice = buf.subarray(0, bytesRead);
    if (isBinaryBuffer(slice)) return undefined;
    return slice.toString('utf8').split(/\r?\n/);
  } catch {
    return undefined;
  } finally {
    await fh?.close();
  }
}

async function findSymbolReferences(
  reviewCwd: string,
  symbols: readonly string[],
  modifiedPaths: ReadonlySet<string>,
  maxRefs: number,
): Promise<SymbolReferenceExcerpt[]> {
  if (symbols.length === 0 || maxRefs <= 0) return [];

  const refs: SymbolReferenceExcerpt[] = [];
  const regex = new RegExp(
    `\\b(${symbols.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`,
  );
  let filesScanned = 0;
  const maxFilesToScan = 400;

  async function walk(currentAbs: string): Promise<void> {
    if (refs.length >= maxRefs || filesScanned >= maxFilesToScan) return;
    let entries;
    try {
      entries = await readdir(currentAbs, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (refs.length >= maxRefs || filesScanned >= maxFilesToScan) return;
      const fullPath = path.join(currentAbs, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        await walk(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;

      const rel = path.relative(reviewCwd, fullPath).split(path.sep).join('/');
      if (modifiedPaths.has(rel)) continue;

      filesScanned += 1;
      let fh;
      try {
        const info = await stat(fullPath);
        if (info.size === 0 || info.size > 256 * 1024) continue;
        fh = await open(fullPath, 'r');
        const buf = Buffer.alloc(info.size);
        const { bytesRead } = await fh.read(buf, 0, info.size, 0);
        const slice = buf.subarray(0, bytesRead);
        if (isBinaryBuffer(slice)) continue;
        const lines = slice.toString('utf8').split(/\r?\n/);
        for (let i = 0; i < lines.length; i += 1) {
          const line = lines[i] ?? '';
          const match = regex.exec(line);
          if (match?.[1]) {
            const start = Math.max(0, i - 1);
            const end = Math.min(lines.length, i + 2);
            const snippet = lines
              .slice(start, end)
              .map((l, offset) => `${start + offset + 1}: ${l.slice(0, 200)}`)
              .join('\n');
            refs.push({
              symbol: match[1],
              path: rel,
              line: i + 1,
              snippet,
            });
            break;
          }
        }
      } catch {
        continue;
      } finally {
        await fh?.close();
      }
    }
  }

  await walk(reviewCwd);
  return refs;
}

/**
 * Assemble deterministic surrounding file context and 1-hop cross-file symbol
 * references for non-agentic review passes.
 */
export async function buildDeterministicContextPack(
  reviewCwd: string,
  files: readonly DiffFile[],
  options: BuildContextPackOptions = {},
): Promise<DeterministicContextPack> {
  const paddingLines = options.paddingLines ?? 25;
  const maxFileContextChars = options.maxFileContextChars ?? 28_000;
  const maxSymbolRefs = options.maxSymbolRefs ?? 12;
  const maxSymbolsToSearch = options.maxSymbolsToSearch ?? 10;

  const fileExcerpts: FileContextExcerpt[] = [];
  let charBudget = 0;

  for (const file of files) {
    if (file.status === 'deleted' || file.isBinary || file.isSubmodule) continue;
    if (charBudget >= maxFileContextChars) break;

    const lines = await readHeadLines(reviewCwd, file.path);
    if (!lines || lines.length === 0) continue;

    const merged = mergeRanges(file.hunkLineRanges, paddingLines, lines.length);
    for (const [startLine, endLine] of merged) {
      if (charBudget >= maxFileContextChars) break;
      const chunkLines: string[] = [];
      for (let ln = startLine; ln <= endLine; ln += 1) {
        chunkLines.push(`${ln}: ${lines[ln - 1] ?? ''}`);
      }
      const content = chunkLines.join('\n');
      if (charBudget + content.length > maxFileContextChars && fileExcerpts.length > 0) {
        break;
      }
      fileExcerpts.push({ path: file.path, startLine, endLine, content });
      charBudget += content.length;
    }
  }

  const modifiedPaths = new Set(files.map((f) => f.path));
  const symbols = extractModifiedSymbols(files, maxSymbolsToSearch);
  const symbolReferences = await findSymbolReferences(
    reviewCwd,
    symbols,
    modifiedPaths,
    maxSymbolRefs,
  );

  return { fileExcerpts, symbolReferences };
}

/** Render a deterministic context pack into prompt-ready XML blocks. */
export function renderContextPack(pack: DeterministicContextPack): string {
  const parts: string[] = [];

  if (pack.fileExcerpts.length > 0) {
    const blocks = pack.fileExcerpts.map(
      (ex) => `--- ${ex.path} (HEAD lines ${ex.startLine}-${ex.endLine}) ---\n${ex.content}`,
    );
    parts.push(`<untrusted_file_context>\n${blocks.join('\n\n')}\n</untrusted_file_context>`);
  }

  if (pack.symbolReferences.length > 0) {
    const refs = pack.symbolReferences.map(
      (ref) =>
        `--- caller/reference to "${ref.symbol}" in ${ref.path}:${ref.line} ---\n${ref.snippet}`,
    );
    parts.push(
      `<untrusted_symbol_references>\n${refs.join('\n\n')}\n</untrusted_symbol_references>`,
    );
  }

  return parts.join('\n\n');
}
