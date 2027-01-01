import { execFile } from 'node:child_process';
import { open, readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import type { CompleteOptions } from '../types.js';

const execFileAsync = promisify(execFile);

/** Built-in read-only workspace tools exposed by the agentic `detektive` harness. */
export const DETEKTIVE_READ_ONLY_TOOLS = [
  'read_file',
  'list_files',
  'grep_search',
  'git_show',
] as const;

export type DetektiveToolName = (typeof DETEKTIVE_READ_ONLY_TOOLS)[number];

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '.turbo',
  'dist',
  'build',
  'coverage',
  '.next',
  '.nuxt',
  'target',
  'vendor',
  '__pycache__',
  '.venv',
]);

function isSkippedDirName(name: string): boolean {
  return SKIP_DIRS.has(name) || name === '.codegraph' || name.startsWith('.codegraph-');
}

const MAX_READ_BYTES = 32_768;
const MAX_READ_LINES = 250;
const MAX_GREP_FILE_BYTES = 512 * 1024;
const MAX_GREP_MATCHES = 50;
const MAX_LIST_FILES = 200;
const SAFE_GIT_REF_PATTERN = /^[0-9a-zA-Z._/@~^][0-9a-zA-Z._/@~^-]*$/;

function toPosixPath(value: string): string {
  return value.split(path.sep).join('/');
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '(?:.*/)?')
    .replace(/\*\*/g, '.*')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]');
  return new RegExp(`^${escaped}$`, 'i');
}

function isBinaryBuffer(buf: Buffer): boolean {
  const len = Math.min(buf.length, 4096);
  for (let i = 0; i < len; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

async function resolveSafePath(
  rootReal: string,
  requestedPath: string,
): Promise<{ absPath: string; relPath: string }> {
  const trimmed = requestedPath.trim();
  if (trimmed.length === 0) {
    throw new Error('Path must not be empty.');
  }

  const candidate = path.resolve(rootReal, trimmed);
  const relFromRoot = path.relative(rootReal, candidate);
  if (relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
    throw new Error(`Access denied: "${requestedPath}" escapes workspace root.`);
  }

  const posixRel = toPosixPath(relFromRoot);
  if (posixRel === '.git' || posixRel.startsWith('.git/')) {
    throw new Error('Access denied: reading .git internals is not allowed.');
  }

  const realTarget = await realpath(candidate);
  const realRel = path.relative(rootReal, realTarget);
  if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
    throw new Error(`Access denied: "${requestedPath}" resolves outside workspace root.`);
  }
  const realPosixRel = toPosixPath(realRel);
  if (realPosixRel === '.git' || realPosixRel.startsWith('.git/')) {
    throw new Error('Access denied: reading .git internals is not allowed.');
  }

  return { absPath: realTarget, relPath: realPosixRel };
}

async function readNumberedFileSlice(
  rootReal: string,
  requestedPath: string,
  startLine?: number,
  endLine?: number,
): Promise<string> {
  const { absPath, relPath } = await resolveSafePath(rootReal, requestedPath);
  const info = await stat(absPath);
  if (!info.isFile()) {
    throw new Error(`"${relPath}" is not a regular file.`);
  }

  const fh = await open(absPath, 'r');
  try {
    const readSize = Math.min(info.size, 2 * 1024 * 1024);
    const buf = Buffer.alloc(readSize);
    const { bytesRead } = await fh.read(buf, 0, readSize, 0);
    const slice = buf.subarray(0, bytesRead);
    if (isBinaryBuffer(slice)) {
      return `[binary file: ${relPath} (${info.size} bytes)]`;
    }

    const lines = slice.toString('utf8').split(/\r?\n/);
    const start = Math.max(1, startLine ?? 1);
    const maxEnd = Math.min(lines.length, start + MAX_READ_LINES - 1);
    const end =
      endLine !== undefined ? Math.min(lines.length, Math.max(start, endLine), maxEnd) : maxEnd;

    const out: string[] = [];
    let byteCount = 0;
    let truncated = false;
    for (let lineNo = start; lineNo <= end; lineNo += 1) {
      const formatted = `${lineNo}: ${lines[lineNo - 1] ?? ''}`;
      if (byteCount + formatted.length + 1 > MAX_READ_BYTES) {
        truncated = true;
        break;
      }
      out.push(formatted);
      byteCount += formatted.length + 1;
    }

    const header = `File: ${relPath} (lines ${start}-${start + Math.max(0, out.length - 1)} of ${lines.length}${info.size > readSize ? ', file truncated at 2MB' : ''})`;
    const suffix =
      truncated || end < lines.length
        ? `\n[truncated; pass startLine/endLine to inspect further lines]`
        : '';
    return `${header}\n${out.join('\n')}${suffix}`;
  } finally {
    await fh.close();
  }
}

async function collectRepoFiles(
  rootReal: string,
  startDir: string,
  pattern: string | undefined,
  limit: number,
): Promise<string[]> {
  const matcher = pattern ? globToRegExp(pattern) : undefined;
  const results: string[] = [];
  const cap = Math.min(Math.max(1, limit), MAX_LIST_FILES);

  async function walk(currentAbs: string): Promise<void> {
    if (results.length >= cap) return;
    let entries;
    try {
      entries = await readdir(currentAbs, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (results.length >= cap) return;
      if (entry.isDirectory()) {
        if (isSkippedDirName(entry.name)) continue;
        await walk(path.join(currentAbs, entry.name));
      } else if (entry.isFile()) {
        const rel = toPosixPath(path.relative(rootReal, path.join(currentAbs, entry.name)));
        if (!matcher || matcher.test(rel) || matcher.test(entry.name)) {
          results.push(rel);
        }
      }
    }
  }

  await walk(startDir);
  return results;
}

async function grepWorkspace(
  rootReal: string,
  pattern: string,
  glob: string | undefined,
  literal: boolean,
  limit: number,
): Promise<string> {
  const cap = Math.min(Math.max(1, limit), MAX_GREP_MATCHES);
  const trimmed = pattern.trim();
  if (trimmed.length === 0) {
    return 'Pattern must not be empty.';
  }

  let regex: RegExp;
  try {
    const source = literal ? trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : trimmed;
    regex = new RegExp(source);
  } catch (error) {
    return `Invalid regex pattern: ${error instanceof Error ? error.message : String(error)}`;
  }

  const fileMatcher = glob ? globToRegExp(glob) : undefined;
  const matches: string[] = [];

  async function walk(currentAbs: string): Promise<void> {
    if (matches.length >= cap) return;
    let entries;
    try {
      entries = await readdir(currentAbs, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (matches.length >= cap) return;
      const fullPath = path.join(currentAbs, entry.name);
      if (entry.isDirectory()) {
        if (isSkippedDirName(entry.name)) continue;
        await walk(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;

      const rel = toPosixPath(path.relative(rootReal, fullPath));
      if (fileMatcher && !fileMatcher.test(rel) && !fileMatcher.test(entry.name)) {
        continue;
      }

      let info;
      try {
        info = await stat(fullPath);
      } catch {
        continue;
      }
      if (info.size === 0 || info.size > MAX_GREP_FILE_BYTES) continue;

      let fh;
      try {
        fh = await open(fullPath, 'r');
        const buf = Buffer.alloc(info.size);
        const { bytesRead } = await fh.read(buf, 0, info.size, 0);
        const slice = buf.subarray(0, bytesRead);
        if (isBinaryBuffer(slice)) continue;
        const lines = slice.toString('utf8').split(/\r?\n/);
        for (let i = 0; i < lines.length; i += 1) {
          const line = lines[i] ?? '';
          if (regex.test(line)) {
            matches.push(`${rel}:${i + 1}: ${line.slice(0, 240)}`);
            if (matches.length >= cap) break;
          }
        }
      } catch {
        continue;
      } finally {
        await fh?.close();
      }
    }
  }

  await walk(rootReal);
  if (matches.length === 0) {
    return `No matches for "${trimmed}"${glob ? ` in ${glob}` : ''}.`;
  }
  const suffix = matches.length >= cap ? `\n[capped at ${cap} matches]` : '';
  return `${matches.join('\n')}${suffix}`;
}

async function gitShowFile(
  rootReal: string,
  ref: string,
  requestedPath: string,
  startLine?: number,
  endLine?: number,
): Promise<string> {
  const cleanRef = ref.trim();
  if (!SAFE_GIT_REF_PATTERN.test(cleanRef) || cleanRef.startsWith('-')) {
    throw new Error(`Invalid git ref "${ref}".`);
  }
  const cleanPath = requestedPath.trim().replace(/^\.\/+/, '');
  if (
    cleanPath.length === 0 ||
    cleanPath.startsWith('-') ||
    cleanPath.startsWith('/') ||
    cleanPath.split('/').includes('..')
  ) {
    throw new Error(`Invalid repository path "${requestedPath}".`);
  }

  const { stdout } = await execFileAsync('git', ['show', `${cleanRef}:${cleanPath}`], {
    cwd: rootReal,
    maxBuffer: 2 * 1024 * 1024,
  });

  const lines = stdout.split(/\r?\n/);
  const start = Math.max(1, startLine ?? 1);
  const maxEnd = Math.min(lines.length, start + MAX_READ_LINES - 1);
  const end =
    endLine !== undefined ? Math.min(lines.length, Math.max(start, endLine), maxEnd) : maxEnd;

  const out: string[] = [];
  let byteCount = 0;
  for (let lineNo = start; lineNo <= end; lineNo += 1) {
    const formatted = `${lineNo}: ${lines[lineNo - 1] ?? ''}`;
    if (byteCount + formatted.length + 1 > MAX_READ_BYTES) break;
    out.push(formatted);
    byteCount += formatted.length + 1;
  }

  return `git show ${cleanRef}:${cleanPath} (lines ${start}-${start + Math.max(0, out.length - 1)} of ${lines.length})\n${out.join('\n')}`;
}

export interface CreateWorkspaceToolsOptions {
  readonly cwd: string;
  readonly allowedTools?: readonly string[];
  readonly disallowedTools?: readonly string[];
  readonly onEvent?: CompleteOptions['onEvent'];
}

/**
 * Create a sandboxed, read-only Vercel AI SDK `ToolSet` bound to `cwd` for
 * Detektive's built-in agentic code review loop.
 */
export function createReadOnlyWorkspaceTools(options: CreateWorkspaceToolsOptions): ToolSet {
  const rootPromise = realpath(options.cwd);
  const allowedSet = options.allowedTools !== undefined ? new Set(options.allowedTools) : undefined;
  const disallowedSet = new Set(options.disallowedTools ?? []);

  const isEnabled = (name: DetektiveToolName): boolean => {
    if (disallowedSet.has(name)) return false;
    if (allowedSet !== undefined && !allowedSet.has(name)) return false;
    return true;
  };

  async function runTracked(
    name: DetektiveToolName,
    input: unknown,
    fn: (rootReal: string) => Promise<string>,
  ): Promise<string> {
    options.onEvent?.({ type: 'tool-start', tool: name, input });
    try {
      const rootReal = await rootPromise;
      const result = await fn(rootReal);
      options.onEvent?.({ type: 'tool-end', tool: name });
      return result;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      options.onEvent?.({ type: 'tool-end', tool: name, error: msg });
      return `Tool error (${name}): ${msg}`;
    }
  }

  const tools: ToolSet = {};

  if (isEnabled('read_file')) {
    tools['read_file'] = tool({
      description: 'Read a repository file at HEAD with 1-based line numbers.',
      inputSchema: z.object({
        path: z.string().describe('Repo-relative file path.'),
        startLine: z.number().optional().describe('1-based integer start line.'),
        endLine: z.number().optional().describe('1-based integer end line.'),
      }),
      execute: async (input) =>
        runTracked('read_file', input, (rootReal) =>
          readNumberedFileSlice(
            rootReal,
            input.path,
            input.startLine !== undefined ? Math.round(input.startLine) : undefined,
            input.endLine !== undefined ? Math.round(input.endLine) : undefined,
          ),
        ),
    });
  }

  if (isEnabled('list_files')) {
    tools['list_files'] = tool({
      description: 'List repository files matching an optional glob pattern.',
      inputSchema: z.object({
        dir: z.string().optional().describe('Optional subdirectory.'),
        pattern: z.string().optional().describe('Optional glob filter.'),
        limit: z.number().optional().describe('Max files to return.'),
      }),
      execute: async (input) =>
        runTracked('list_files', input, async (rootReal) => {
          const startAbs =
            input.dir !== undefined && input.dir.trim().length > 0
              ? (await resolveSafePath(rootReal, input.dir)).absPath
              : rootReal;
          const files = await collectRepoFiles(
            rootReal,
            startAbs,
            input.pattern,
            input.limit !== undefined ? Math.round(input.limit) : 100,
          );
          return files.length > 0 ? files.join('\n') : 'No matching files found.';
        }),
    });
  }

  if (isEnabled('grep_search')) {
    tools['grep_search'] = tool({
      description: 'Search repository files for a regex or literal string.',
      inputSchema: z.object({
        pattern: z.string().describe('Regex or literal text to search.'),
        glob: z.string().optional().describe('Optional file glob filter.'),
        literal: z.boolean().optional().describe('Match literally instead of regex.'),
        limit: z.number().optional().describe('Max matches.'),
      }),
      execute: async (input) =>
        runTracked('grep_search', input, (rootReal) =>
          grepWorkspace(
            rootReal,
            input.pattern,
            input.glob,
            input.literal ?? false,
            input.limit !== undefined ? Math.round(input.limit) : 30,
          ),
        ),
    });
  }

  if (isEnabled('git_show')) {
    tools['git_show'] = tool({
      description: 'Read a file at a specific git revision (e.g. base SHA).',
      inputSchema: z.object({
        ref: z.string().describe('Git commit SHA or ref.'),
        path: z.string().describe('Repo-relative file path.'),
        startLine: z.number().optional().describe('1-based integer start line.'),
        endLine: z.number().optional().describe('1-based integer end line.'),
      }),
      execute: async (input) =>
        runTracked('git_show', input, (rootReal) =>
          gitShowFile(
            rootReal,
            input.ref,
            input.path,
            input.startLine !== undefined ? Math.round(input.startLine) : undefined,
            input.endLine !== undefined ? Math.round(input.endLine) : undefined,
          ),
        ),
    });
  }

  return tools;
}
