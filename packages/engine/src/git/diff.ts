import { open } from 'node:fs/promises';
import path from 'node:path';
import { simpleGit } from 'simple-git';
import {
  classifyOmittedFile,
  filterDiffFiles,
  loadDetektiveIgnore,
  type OmittedFile,
} from './filter.js';
import type { ReviewWorkspace } from './workspace.js';

export type FileStatus = 'added' | 'modified' | 'deleted' | 'renamed' | 'copied';

export type DiffLineKind = 'context' | 'add' | 'del';

export interface DiffLine {
  readonly kind: DiffLineKind;
  readonly oldLine: number | null;
  readonly newLine: number | null;
  readonly content: string;
}

export interface DiffHunk {
  readonly oldStart: number;
  readonly oldCount: number;
  readonly newStart: number;
  readonly newCount: number;
  readonly header: string;
  readonly functionContext: string;
  readonly lines: readonly DiffLine[];
}

export interface DiffFile {
  readonly path: string;
  readonly oldPath?: string;
  readonly status: FileStatus;
  readonly similarity?: number;
  readonly additions: number;
  readonly deletions: number;
  readonly isBinary: boolean;
  readonly isSubmodule: boolean;
  readonly hunks: readonly DiffHunk[];
  readonly changedNewLines: ReadonlySet<number>;
  readonly hunkLineRanges: readonly (readonly [number, number])[];
}

export interface CollectedDiff {
  readonly files: readonly DiffFile[];
  readonly omittedFiles: readonly OmittedFile[];
  readonly totalAdditions: number;
  readonly totalDeletions: number;
}

export interface CollectDiffOptions {
  readonly contextLines?: number;
  readonly ignorePatterns?: readonly string[];
}

const HUNK_HEADER_PATTERN = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: ?(.*))?$/;
const SIMILARITY_PATTERN = /^similarity index (\d+)%$/;
const SUBMODULE_MODE_PATTERN = /^(?:new file mode|deleted file mode|old mode|new mode) 160000$/;
const INDEX_SUBMODULE_PATTERN = /^index [0-9a-f]+\.\.[0-9a-f]+ 160000$/i;

const DEFAULT_CONTEXT_LINES = 5;
const DELETED_FILE_OMIT_LINE_THRESHOLD = 40;
const HEADER_SNIPPET_BYTES = 1024;

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('"') || !trimmed.endsWith('"') || trimmed.length < 2) {
    return trimmed;
  }

  const inner = trimmed.slice(1, -1);
  const bytes: number[] = [];

  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch !== '\\' || i + 1 >= inner.length) {
      for (const byte of Buffer.from(ch ?? '', 'utf8')) {
        bytes.push(byte);
      }
      continue;
    }

    const next = inner[i + 1];
    if (next !== undefined && next >= '0' && next <= '7') {
      const octal = inner.slice(i + 1, i + 4);
      if (/^[0-7]{3}$/.test(octal)) {
        bytes.push(Number.parseInt(octal, 8));
        i += 3;
        continue;
      }
    }

    i += 1;
    switch (next) {
      case 'n':
        bytes.push(0x0a);
        break;
      case 'r':
        bytes.push(0x0d);
        break;
      case 't':
        bytes.push(0x09);
        break;
      case 'b':
        bytes.push(0x08);
        break;
      case 'f':
        bytes.push(0x0c);
        break;
      case '\\':
        bytes.push(0x5c);
        break;
      case '"':
        bytes.push(0x22);
        break;
      default:
        for (const byte of Buffer.from(next ?? '', 'utf8')) {
          bytes.push(byte);
        }
        break;
    }
  }

  return Buffer.from(bytes).toString('utf8');
}

function stripDiffPrefix(rawPath: string, prefix: 'a/' | 'b/'): string {
  const unquoted = unquoteGitPath(rawPath);
  if (unquoted.startsWith(prefix)) {
    return unquoted.slice(prefix.length);
  }
  return unquoted;
}

function parseQuotedPair(rest: string): readonly [string, string] | undefined {
  let idx = 0;

  const readToken = (): string | undefined => {
    while (idx < rest.length && rest[idx] === ' ') {
      idx += 1;
    }
    if (idx >= rest.length) {
      return undefined;
    }
    if (rest[idx] === '"') {
      const start = idx;
      idx += 1;
      while (idx < rest.length) {
        if (rest[idx] === '\\') {
          idx += 2;
          continue;
        }
        if (rest[idx] === '"') {
          idx += 1;
          return rest.slice(start, idx);
        }
        idx += 1;
      }
      return rest.slice(start);
    }
    const nextSpace = rest.indexOf(' ', idx);
    if (nextSpace === -1) {
      const token = rest.slice(idx);
      idx = rest.length;
      return token;
    }
    const token = rest.slice(idx, nextSpace);
    idx = nextSpace;
    return token;
  };

  const first = readToken();
  const second = readToken();
  if (first === undefined || second === undefined) {
    return undefined;
  }
  return [stripDiffPrefix(first, 'a/'), stripDiffPrefix(second, 'b/')];
}

function parseDiffGitHeader(line: string): readonly [string, string] {
  const rest = line.slice('diff --git '.length);

  if (rest.startsWith('"') || rest.includes(' "b/')) {
    const pair = parseQuotedPair(rest);
    if (pair !== undefined) {
      return pair;
    }
  }

  // Fast path for identical unquoted paths (including paths containing spaces).
  if (rest.length >= 5 && rest.length % 2 === 1) {
    const mid = (rest.length - 1) / 2;
    if (rest[mid] === ' ' && rest.startsWith('a/') && rest.slice(mid + 1).startsWith('b/')) {
      const left = rest.slice(2, mid);
      const right = rest.slice(mid + 3);
      if (left === right) {
        return [left, right];
      }
    }
  }

  const splitIndex = rest.lastIndexOf(' b/');
  if (splitIndex !== -1) {
    const left = rest.slice(0, splitIndex);
    const right = rest.slice(splitIndex + 1);
    return [stripDiffPrefix(left, 'a/'), stripDiffPrefix(right, 'b/')];
  }

  return [stripDiffPrefix(rest, 'a/'), stripDiffPrefix(rest, 'b/')];
}

interface MutableHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  header: string;
  functionContext: string;
  lines: DiffLine[];
  oldCursor: number;
  newCursor: number;
  oldRemaining: number;
  newRemaining: number;
}

interface MutableFile {
  headerOldPath: string;
  headerNewPath: string;
  fromPath?: string;
  toPath?: string;
  renameFrom?: string;
  renameTo?: string;
  status: FileStatus;
  similarity?: number;
  additions: number;
  deletions: number;
  isBinary: boolean;
  isSubmodule: boolean;
  hunks: MutableHunk[];
  changedNewLines: Set<number>;
}

function finalizeMutableFile(draft: MutableFile): DiffFile {
  const resolvedPath =
    draft.renameTo ??
    (draft.toPath !== undefined && draft.toPath !== '/dev/null'
      ? draft.toPath
      : draft.status === 'deleted' && draft.fromPath !== undefined && draft.fromPath !== '/dev/null'
        ? draft.fromPath
        : draft.headerNewPath);

  const resolvedOldPath =
    draft.renameFrom ??
    (draft.status === 'renamed' || draft.status === 'copied'
      ? (draft.fromPath ?? draft.headerOldPath)
      : undefined);

  const hunks: DiffHunk[] = [];
  const hunkLineRanges: (readonly [number, number])[] = [];

  for (const h of draft.hunks) {
    hunks.push({
      oldStart: h.oldStart,
      oldCount: h.oldCount,
      newStart: h.newStart,
      newCount: h.newCount,
      header: h.header,
      functionContext: h.functionContext,
      lines: h.lines,
    });

    if (h.newCount > 0) {
      hunkLineRanges.push([h.newStart, h.newStart + h.newCount - 1]);
    } else if (h.newStart > 0 && draft.status !== 'deleted') {
      hunkLineRanges.push([h.newStart, h.newStart]);
    }
  }

  return {
    path: resolvedPath,
    ...(resolvedOldPath !== undefined && resolvedOldPath !== resolvedPath
      ? { oldPath: resolvedOldPath }
      : {}),
    status: draft.status,
    ...(draft.similarity !== undefined ? { similarity: draft.similarity } : {}),
    additions: draft.additions,
    deletions: draft.deletions,
    isBinary: draft.isBinary,
    isSubmodule: draft.isSubmodule,
    hunks,
    changedNewLines: draft.changedNewLines,
    hunkLineRanges,
  };
}

/**
 * Pure parser for git unified diff output (`git diff --unified=N --find-renames`).
 */
export function parseUnifiedDiff(rawPatch: string): DiffFile[] {
  if (rawPatch.trim().length === 0) {
    return [];
  }

  const lines = rawPatch.split(/\r?\n/);
  const files: MutableFile[] = [];
  let currentFile: MutableFile | undefined;
  let currentHunk: MutableHunk | undefined;

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      const [headerOldPath, headerNewPath] = parseDiffGitHeader(line);
      currentFile = {
        headerOldPath,
        headerNewPath,
        status: 'modified',
        additions: 0,
        deletions: 0,
        isBinary: false,
        isSubmodule: false,
        hunks: [],
        changedNewLines: new Set<number>(),
      };
      files.push(currentFile);
      currentHunk = undefined;
      continue;
    }

    if (currentFile === undefined) {
      continue;
    }

    if (currentHunk === undefined) {
      if (line.startsWith('new file mode ')) {
        currentFile.status = 'added';
        if (SUBMODULE_MODE_PATTERN.test(line)) {
          currentFile.isSubmodule = true;
        }
        continue;
      }
      if (line.startsWith('deleted file mode ')) {
        currentFile.status = 'deleted';
        if (SUBMODULE_MODE_PATTERN.test(line)) {
          currentFile.isSubmodule = true;
        }
        continue;
      }
      if (SUBMODULE_MODE_PATTERN.test(line) || INDEX_SUBMODULE_PATTERN.test(line)) {
        currentFile.isSubmodule = true;
        continue;
      }
      const simMatch = SIMILARITY_PATTERN.exec(line);
      if (simMatch?.[1] !== undefined) {
        currentFile.similarity = Number.parseInt(simMatch[1], 10);
        continue;
      }
      if (line.startsWith('rename from ')) {
        currentFile.status = 'renamed';
        currentFile.renameFrom = unquoteGitPath(line.slice('rename from '.length));
        continue;
      }
      if (line.startsWith('rename to ')) {
        currentFile.status = 'renamed';
        currentFile.renameTo = unquoteGitPath(line.slice('rename to '.length));
        continue;
      }
      if (line.startsWith('copy from ')) {
        currentFile.status = 'copied';
        currentFile.renameFrom = unquoteGitPath(line.slice('copy from '.length));
        continue;
      }
      if (line.startsWith('copy to ')) {
        currentFile.status = 'copied';
        currentFile.renameTo = unquoteGitPath(line.slice('copy to '.length));
        continue;
      }
      if (line.startsWith('Binary files ') || line === 'GIT binary patch') {
        currentFile.isBinary = true;
        continue;
      }
      if (line.startsWith('--- ')) {
        const rawFrom = line.slice(4);
        currentFile.fromPath =
          rawFrom === '/dev/null' ? '/dev/null' : stripDiffPrefix(rawFrom, 'a/');
        continue;
      }
      if (line.startsWith('+++ ')) {
        const rawTo = line.slice(4);
        currentFile.toPath = rawTo === '/dev/null' ? '/dev/null' : stripDiffPrefix(rawTo, 'b/');
        continue;
      }
    }

    const hunkMatch = HUNK_HEADER_PATTERN.exec(line);
    if (hunkMatch?.[1] !== undefined && hunkMatch[3] !== undefined) {
      const oldStart = Number.parseInt(hunkMatch[1], 10);
      const oldCount = hunkMatch[2] !== undefined ? Number.parseInt(hunkMatch[2], 10) : 1;
      const newStart = Number.parseInt(hunkMatch[3], 10);
      const newCount = hunkMatch[4] !== undefined ? Number.parseInt(hunkMatch[4], 10) : 1;
      const functionContext = (hunkMatch[5] ?? '').trim();

      currentHunk = {
        oldStart,
        oldCount,
        newStart,
        newCount,
        header: line,
        functionContext,
        lines: [],
        oldCursor: oldStart,
        newCursor: newStart,
        oldRemaining: oldCount,
        newRemaining: newCount,
      };
      currentFile.hunks.push(currentHunk);
      continue;
    }

    if (currentHunk === undefined) {
      continue;
    }

    if (line.startsWith('\\')) {
      // "\ No newline at end of file"
      continue;
    }

    if (line.startsWith('+')) {
      const content = line.slice(1);
      if (content.startsWith('Subproject commit ')) {
        currentFile.isSubmodule = true;
      }
      currentHunk.lines.push({
        kind: 'add',
        oldLine: null,
        newLine: currentHunk.newCursor,
        content,
      });
      currentFile.changedNewLines.add(currentHunk.newCursor);
      currentHunk.newCursor += 1;
      currentHunk.newRemaining = Math.max(0, currentHunk.newRemaining - 1);
      currentFile.additions += 1;
      continue;
    }

    if (line.startsWith('-')) {
      const content = line.slice(1);
      if (content.startsWith('Subproject commit ')) {
        currentFile.isSubmodule = true;
      }
      currentHunk.lines.push({
        kind: 'del',
        oldLine: currentHunk.oldCursor,
        newLine: null,
        content,
      });
      currentHunk.oldCursor += 1;
      currentHunk.oldRemaining = Math.max(0, currentHunk.oldRemaining - 1);
      currentFile.deletions += 1;
      continue;
    }

    if (line.startsWith(' ')) {
      currentHunk.lines.push({
        kind: 'context',
        oldLine: currentHunk.oldCursor,
        newLine: currentHunk.newCursor,
        content: line.slice(1),
      });
      currentHunk.oldCursor += 1;
      currentHunk.newCursor += 1;
      currentHunk.oldRemaining = Math.max(0, currentHunk.oldRemaining - 1);
      currentHunk.newRemaining = Math.max(0, currentHunk.newRemaining - 1);
      continue;
    }

    if (line === '' && currentHunk.oldRemaining > 0 && currentHunk.newRemaining > 0) {
      // Tolerate blank context lines that had their single leading space stripped.
      currentHunk.lines.push({
        kind: 'context',
        oldLine: currentHunk.oldCursor,
        newLine: currentHunk.newCursor,
        content: '',
      });
      currentHunk.oldCursor += 1;
      currentHunk.newCursor += 1;
      currentHunk.oldRemaining -= 1;
      currentHunk.newRemaining -= 1;
    }
  }

  return files.map(finalizeMutableFile);
}

interface NameStatusEntry {
  readonly status: FileStatus;
  readonly path: string;
  readonly oldPath?: string;
  readonly similarity?: number;
}

function mapGitStatusCode(code: string): FileStatus {
  switch (code) {
    case 'A':
      return 'added';
    case 'D':
      return 'deleted';
    case 'R':
      return 'renamed';
    case 'C':
      return 'copied';
    default:
      return 'modified';
  }
}

function parseNameStatusZ(raw: string): readonly NameStatusEntry[] {
  if (raw.length === 0) {
    return [];
  }

  const tokens = raw.split('\0');
  const entries: NameStatusEntry[] = [];
  let i = 0;

  while (i < tokens.length) {
    const statusToken = tokens[i];
    i += 1;
    if (statusToken === undefined || statusToken.length === 0) {
      continue;
    }

    const code = statusToken[0] ?? 'M';
    const status = mapGitStatusCode(code);

    if (code === 'R' || code === 'C') {
      const oldPath = tokens[i];
      const newPath = tokens[i + 1];
      i += 2;
      if (oldPath === undefined || newPath === undefined) {
        break;
      }
      const simStr = statusToken.slice(1);
      const similarity = simStr.length > 0 ? Number.parseInt(simStr, 10) : undefined;
      entries.push({
        status,
        path: newPath,
        oldPath,
        ...(similarity !== undefined && !Number.isNaN(similarity) ? { similarity } : {}),
      });
    } else {
      const filePath = tokens[i];
      i += 1;
      if (filePath === undefined) {
        break;
      }
      entries.push({
        status,
        path: filePath,
      });
    }
  }

  return entries;
}

interface NumstatEntry {
  readonly path: string;
  readonly oldPath?: string;
  readonly additions: number;
  readonly deletions: number;
  readonly isBinary: boolean;
}

function parseNumstatZ(raw: string): ReadonlyMap<string, NumstatEntry> {
  const result = new Map<string, NumstatEntry>();
  if (raw.length === 0) {
    return result;
  }

  const tokens = raw.split('\0');
  let i = 0;

  while (i < tokens.length) {
    const token = tokens[i];
    i += 1;
    if (token === undefined || token.length === 0) {
      continue;
    }

    const parts = token.split('\t');
    const addStr = parts[0];
    const delStr = parts[1];
    const pathPart = parts[2];

    if (addStr === undefined || delStr === undefined || pathPart === undefined) {
      continue;
    }

    let filePath: string;
    let oldPath: string | undefined;

    if (pathPart === '') {
      // Rename / copy entry: `<add>\t<del>\t\0<oldPath>\0<newPath>\0`.
      const parsedOld = tokens[i];
      const parsedNew = tokens[i + 1];
      i += 2;
      if (parsedOld === undefined || parsedNew === undefined) {
        break;
      }
      oldPath = parsedOld;
      filePath = parsedNew;
    } else {
      filePath = pathPart;
    }

    const isBinary = addStr === '-' && delStr === '-';
    const additions = isBinary ? 0 : Number.parseInt(addStr, 10) || 0;
    const deletions = isBinary ? 0 : Number.parseInt(delStr, 10) || 0;

    result.set(filePath, {
      path: filePath,
      ...(oldPath !== undefined ? { oldPath } : {}),
      additions,
      deletions,
      isBinary,
    });
  }

  return result;
}

async function readHeaderSnippet(filePath: string): Promise<string | undefined> {
  let handle;
  try {
    handle = await open(filePath, 'r');
    const buffer = Buffer.alloc(HEADER_SNIPPET_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, HEADER_SNIPPET_BYTES, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } catch {
    return undefined;
  } finally {
    await handle?.close();
  }
}

/**
 * Collect, parse, and noise-filter the three-dot diff (`mergeBase..headSha`)
 * for a prepared `ReviewWorkspace`.
 */
export async function collectDiff(
  workspace: ReviewWorkspace,
  options?: CollectDiffOptions,
): Promise<CollectedDiff> {
  const contextLines = options?.contextLines ?? DEFAULT_CONTEXT_LINES;
  const git = simpleGit({ baseDir: workspace.repoRoot });

  const [nameStatusRaw, numstatRaw, patchRaw, detektiveIgnorePatterns] = await Promise.all([
    git.raw([
      'diff',
      '--name-status',
      '--find-renames',
      '-z',
      workspace.mergeBase,
      workspace.headSha,
    ]),
    git.raw(['diff', '--numstat', '--find-renames', '-z', workspace.mergeBase, workspace.headSha]),
    git.raw([
      'diff',
      `--unified=${contextLines}`,
      '--find-renames',
      '--no-color',
      '--no-ext-diff',
      workspace.mergeBase,
      workspace.headSha,
    ]),
    loadDetektiveIgnore(workspace.reviewCwd),
  ]);

  const ignorePatterns =
    options?.ignorePatterns !== undefined
      ? [...detektiveIgnorePatterns, ...options.ignorePatterns]
      : detektiveIgnorePatterns;

  const nameStatusEntries = parseNameStatusZ(nameStatusRaw);
  const numstatByPath = parseNumstatZ(numstatRaw);
  const parsedPatchFiles = parseUnifiedDiff(patchRaw);
  const parsedByPath = new Map<string, DiffFile>();

  for (const parsed of parsedPatchFiles) {
    parsedByPath.set(parsed.path, parsed);
  }

  const orderedEntries: readonly NameStatusEntry[] =
    nameStatusEntries.length > 0
      ? nameStatusEntries
      : parsedPatchFiles.map((file) => ({
          status: file.status,
          path: file.path,
          ...(file.oldPath !== undefined ? { oldPath: file.oldPath } : {}),
          ...(file.similarity !== undefined ? { similarity: file.similarity } : {}),
        }));

  interface FilterableWrapper {
    readonly file: DiffFile;
    readonly path: string;
    readonly additions: number;
    readonly deletions: number;
    readonly isBinary: boolean;
    readonly isSubmodule: boolean;
    readonly isPureRename: boolean;
  }

  const mergedEntries: FilterableWrapper[] = [];

  for (const entry of orderedEntries) {
    const numstat = numstatByPath.get(entry.path);
    const parsed = parsedByPath.get(entry.path);

    const isBinary = (numstat?.isBinary ?? false) || (parsed?.isBinary ?? false);
    const isSubmodule = parsed?.isSubmodule ?? false;
    const additions = numstat?.additions ?? parsed?.additions ?? 0;
    const deletions = numstat?.deletions ?? parsed?.deletions ?? 0;
    const oldPath = entry.oldPath ?? numstat?.oldPath ?? parsed?.oldPath;
    const similarity = entry.similarity ?? parsed?.similarity;
    const hunks = parsed?.hunks ?? [];
    const changedNewLines = parsed?.changedNewLines ?? new Set<number>();
    const hunkLineRanges = parsed?.hunkLineRanges ?? [];
    const isPureRename =
      entry.status === 'renamed' && additions === 0 && deletions === 0 && hunks.length === 0;

    const file: DiffFile = {
      path: entry.path,
      ...(oldPath !== undefined && oldPath !== entry.path ? { oldPath } : {}),
      status: entry.status,
      ...(similarity !== undefined ? { similarity } : {}),
      additions,
      deletions,
      isBinary,
      isSubmodule,
      hunks,
      changedNewLines,
      hunkLineRanges,
    };

    mergedEntries.push({
      file,
      path: file.path,
      additions: file.additions,
      deletions: file.deletions,
      isBinary: file.isBinary,
      isSubmodule: file.isSubmodule,
      isPureRename,
    });
  }

  // Read header snippets only for candidate non-deleted files not already omitted by path/metadata.
  const fileHeaders = new Map<string, string>();
  await Promise.all(
    mergedEntries.map(async (entry) => {
      if (entry.file.status === 'deleted') {
        return;
      }

      const preReason = classifyOmittedFile({
        path: entry.path,
        isBinary: entry.isBinary,
        isSubmodule: entry.isSubmodule,
        isPureRename: entry.isPureRename,
        ignorePatterns,
      });
      if (preReason !== undefined) {
        return;
      }

      const snippet = await readHeaderSnippet(path.join(workspace.reviewCwd, entry.path));
      if (snippet !== undefined) {
        fileHeaders.set(entry.path, snippet);
      }
    }),
  );

  const { kept, omitted } = filterDiffFiles(mergedEntries, {
    ignorePatterns,
    fileHeaders,
  });

  const files: DiffFile[] = kept.map((entry) => entry.file);

  let totalAdditions = 0;
  let totalDeletions = 0;
  for (const file of files) {
    totalAdditions += file.additions;
    totalDeletions += file.deletions;
  }

  return {
    files,
    omittedFiles: omitted,
    totalAdditions,
    totalDeletions,
  };
}

function formatFileHeader(file: DiffFile): string {
  const statusDetail =
    file.oldPath !== undefined && (file.status === 'renamed' || file.status === 'copied')
      ? `${file.status} from ${file.oldPath}`
      : file.status;

  return `=== FILE: ${file.path} (${statusDetail}, +${file.additions} -${file.deletions}) ===`;
}

function countDeletedLines(file: DiffFile): number {
  if (file.deletions > 0) {
    return file.deletions;
  }
  let count = 0;
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if (line.kind === 'del') {
        count += 1;
      }
    }
  }
  return count;
}

/**
 * Render a single `DiffFile` with explicit line-numbered hunks.
 * Deleted-only files with more than 40 deleted lines are condensed to an omission notice.
 */
export function renderNumberedFileDiff(file: DiffFile): string {
  const header = formatFileHeader(file);

  if (file.status === 'deleted') {
    const deletedLines = countDeletedLines(file);
    if (deletedLines > DELETED_FILE_OMIT_LINE_THRESHOLD) {
      return `${header}\n[deleted file: ${deletedLines} lines omitted; inspect callers with grep]`;
    }
  }

  if (file.hunks.length === 0) {
    return header;
  }

  let maxLineNo = 1;
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if (line.oldLine !== null && line.oldLine > maxLineNo) {
        maxLineNo = line.oldLine;
      }
      if (line.newLine !== null && line.newLine > maxLineNo) {
        maxLineNo = line.newLine;
      }
    }
  }

  const lineWidth = Math.max(4, String(maxLineNo).length);
  const out: string[] = [header];

  for (const hunk of file.hunks) {
    const oldEnd = hunk.oldCount > 0 ? hunk.oldStart + hunk.oldCount - 1 : hunk.oldStart;
    const newEnd = hunk.newCount > 0 ? hunk.newStart + hunk.newCount - 1 : hunk.newStart;
    const fnSuffix = hunk.functionContext.length > 0 ? ` ${hunk.functionContext}` : '';
    out.push(`@@ old:${hunk.oldStart}..${oldEnd} new:${hunk.newStart}..${newEnd} @@${fnSuffix}`);

    for (const line of hunk.lines) {
      if (line.kind === 'add') {
        const num = String(line.newLine ?? '').padStart(lineWidth, ' ');
        out.push(`${num} | + ${line.content}`);
      } else if (line.kind === 'del') {
        const num = String(line.oldLine ?? '').padStart(lineWidth, ' ');
        out.push(`${num} | - ${line.content}`);
      } else {
        const num = String(line.newLine ?? line.oldLine ?? '').padStart(lineWidth, ' ');
        out.push(`${num} |   ${line.content}`);
      }
    }
  }

  return out.join('\n');
}

/**
 * Render an array of `DiffFile`s into explicit line-numbered unified diff blocks.
 */
export function renderNumberedDiff(files: readonly DiffFile[]): string {
  if (files.length === 0) {
    return '';
  }
  return files.map((file) => renderNumberedFileDiff(file)).join('\n\n');
}
