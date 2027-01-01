import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { promisify } from 'node:util';
import type { CodeGraph as CodeGraphInstance, Edge, Node, Subgraph } from '@colbymchenry/codegraph';
import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import type { CompleteOptions, PrepareStepHook } from '../types.js';

const execFileAsync = promisify(execFile);

/** Read-only structural analysis tools backed by `@colbymchenry/codegraph`. */
export const CODEGRAPH_TOOL_NAMES = ['cg_explore', 'cg_impact', 'cg_query', 'cg_search'] as const;

export type CodeGraphToolName = (typeof CODEGRAPH_TOOL_NAMES)[number];

/** Pipeline phase governing CodeGraph-first tool gating. */
export type CodeGraphToolPhase = 'finder' | 'verifier';

/** Default per-checkout CodeGraph data directory name (never collides with user `.codegraph`). */
export const DEFAULT_CODEGRAPH_DIR_NAME = '.codegraph-detektive';

const SAFE_GIT_REF_PATTERN = /^[0-9a-zA-Z._/@~^][0-9a-zA-Z._/@~^-]*$/;
const SAFE_DIR_NAME_PATTERN = /^\.codegraph-[a-zA-Z0-9._-]+$/;
const MAX_EXPLORE_OUTPUT_CHARS = 10_000;
const MAX_TOOL_OUTPUT_CHARS = 8_000;
const DEFAULT_CLI_TIMEOUT_MS = 30_000;

interface CodeGraphStatic {
  init(projectRoot: string): Promise<CodeGraphInstance>;
}

interface CodeGraphModuleLike {
  readonly CodeGraph?: CodeGraphStatic;
  readonly default?: CodeGraphStatic;
}

export interface CodeGraphSessionOptions {
  /** Repository checkout directory to index (e.g. detached review worktree root). */
  readonly cwd: string;
  /** Optional safe base git ref used to compute changed files when `changedFiles` is omitted. */
  readonly baseSha?: string;
  /** Optional precomputed repo-relative changed file paths for `cg_impact`. */
  readonly changedFiles?: readonly string[];
  /** Ephemeral data directory name created inside `cwd` (must match `/^\.codegraph-[a-zA-Z0-9._-]+$/`). */
  readonly dirName?: string;
  /** Timeout in ms for `codegraph` CLI subcommands (`explore` / `affected`). Defaults to 30000. */
  readonly cliTimeoutMs?: number;
}

export interface CreateCodeGraphToolsOptions {
  /** Optional progress/telemetry callback for `tool-start` and `tool-end` events. */
  readonly onEvent?: CompleteOptions['onEvent'];
  /** Optional allowlist of tool names. */
  readonly allowedTools?: readonly string[];
  /** Optional denylist of tool names. */
  readonly disallowedTools?: readonly string[];
}

// Ref-counted process.env guard so concurrent sessions share CODEGRAPH_DIR cleanly
// and original env values are restored once the last session is disposed.
let activeEnvSessions = 0;
let savedCodeGraphDir: string | undefined;
let savedCodeGraphTelemetry: string | undefined;

function acquireCodeGraphEnv(dirName: string): void {
  if (activeEnvSessions === 0) {
    savedCodeGraphDir = process.env['CODEGRAPH_DIR'];
    savedCodeGraphTelemetry = process.env['CODEGRAPH_TELEMETRY'];
  }
  activeEnvSessions += 1;
  process.env['CODEGRAPH_DIR'] = dirName;
  process.env['CODEGRAPH_TELEMETRY'] = '0';
}

function releaseCodeGraphEnv(): void {
  if (activeEnvSessions <= 0) return;
  activeEnvSessions -= 1;
  if (activeEnvSessions === 0) {
    if (savedCodeGraphDir === undefined) {
      delete process.env['CODEGRAPH_DIR'];
    } else {
      process.env['CODEGRAPH_DIR'] = savedCodeGraphDir;
    }
    if (savedCodeGraphTelemetry === undefined) {
      delete process.env['CODEGRAPH_TELEMETRY'];
    } else {
      process.env['CODEGRAPH_TELEMETRY'] = savedCodeGraphTelemetry;
    }
  }
}

function validateDirName(raw: string): string {
  const clean = raw.trim();
  if (!SAFE_DIR_NAME_PATTERN.test(clean)) {
    throw new Error(
      `Invalid CodeGraph dirName "${raw}". Expected a single segment matching ${SAFE_DIR_NAME_PATTERN.source}.`,
    );
  }
  return clean;
}

function assertSafeGitRef(ref: string): string {
  const clean = ref.trim();
  if (!SAFE_GIT_REF_PATTERN.test(clean) || clean.startsWith('-')) {
    throw new Error(`Invalid git ref "${ref}".`);
  }
  return clean;
}

function toPosixPath(value: string): string {
  return value.split(path.sep).join('/');
}

function isBlockedInternalPath(posixRel: string): boolean {
  return (
    posixRel === '.git' ||
    posixRel.startsWith('.git/') ||
    posixRel === '.codegraph' ||
    posixRel.startsWith('.codegraph/') ||
    posixRel.startsWith('.codegraph-')
  );
}

async function resolveSafeRelPath(rootReal: string, requestedPath: string): Promise<string> {
  const trimmed = requestedPath
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '');
  if (
    trimmed.length === 0 ||
    trimmed.startsWith('-') ||
    trimmed.startsWith('/') ||
    trimmed.includes('\0')
  ) {
    throw new Error(`Invalid repo-relative path "${requestedPath}".`);
  }

  const candidate = path.resolve(rootReal, trimmed);
  const relFromRoot = path.relative(rootReal, candidate);
  if (relFromRoot.length === 0 || relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
    throw new Error(`Access denied: "${requestedPath}" escapes workspace root.`);
  }

  const posixRel = toPosixPath(relFromRoot);
  if (isBlockedInternalPath(posixRel)) {
    throw new Error(`Access denied: reading internal directory "${posixRel}" is not allowed.`);
  }

  if (existsSync(candidate)) {
    const realTarget = await realpath(candidate);
    const realRel = path.relative(rootReal, realTarget);
    if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
      throw new Error(`Access denied: "${requestedPath}" resolves outside workspace root.`);
    }
    const realPosixRel = toPosixPath(realRel);
    if (isBlockedInternalPath(realPosixRel)) {
      throw new Error(
        `Access denied: reading internal directory "${realPosixRel}" is not allowed.`,
      );
    }
    return realPosixRel;
  }

  return posixRel;
}

function sanitizeSymbolOrQuery(value: string): string {
  const clean = value.trim();
  if (clean.length === 0 || clean.startsWith('-') || clean.includes('\0')) {
    throw new Error(`Invalid target "${value}".`);
  }
  return clean;
}

function stripRepoPrefix(text: string, rootReal: string): string {
  const normalizedRoot = rootReal.replace(/\\/g, '/').replace(/\/+$/, '');
  return text.split(`${normalizedRoot}/`).join('');
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    const first = text.indexOf('{');
    const last = text.lastIndexOf('}');
    if (first >= 0 && last > first) {
      try {
        return JSON.parse(text.slice(first, last + 1)) as unknown;
      } catch {
        return null;
      }
    }
    return null;
  }
}

function formatNode(n: Node): string {
  const loc = n.filePath
    ? `${n.filePath}:${n.startLine}${n.endLine > n.startLine ? `-${n.endLine}` : ''}`
    : '';
  const sig = n.signature ? ` ${n.signature.slice(0, 120)}` : '';
  const label = n.qualifiedName || n.name;
  return `${n.kind} ${label}${loc ? ` (${loc})` : ''}${sig}`;
}

function formatSubgraph(subgraph: Subgraph, limit: number): string {
  const nodes = [...subgraph.nodes.values()];
  const nodeLines = nodes.slice(0, limit).map((n) => `- ${formatNode(n)}`);
  const edgeLines = subgraph.edges.slice(0, limit).map((e: Edge) => {
    const src = subgraph.nodes.get(e.source);
    const dst = subgraph.nodes.get(e.target);
    const srcLabel = src ? `${src.name} (${src.filePath}:${src.startLine})` : e.source;
    const dstLabel = dst ? `${dst.name} (${dst.filePath}:${dst.startLine})` : e.target;
    const lineNote = e.line !== undefined ? ` @line ${e.line}` : '';
    return `- ${srcLabel} --[${e.kind}${lineNote}]--> ${dstLabel}`;
  });

  const sections: string[] = [];
  if (nodeLines.length > 0) {
    sections.push(
      `Nodes (${nodes.length}):\n${nodeLines.join('\n')}${nodes.length > limit ? `\n(+${nodes.length - limit} more)` : ''}`,
    );
  }
  if (edgeLines.length > 0) {
    sections.push(
      `Edges (${subgraph.edges.length}):\n${edgeLines.join('\n')}${subgraph.edges.length > limit ? `\n(+${subgraph.edges.length - limit} more)` : ''}`,
    );
  }
  return sections.join('\n\n') || '(empty)';
}

function loadCodeGraphStatic(): CodeGraphStatic {
  const req = createRequire(import.meta.url);
  const mod = req('@colbymchenry/codegraph') as CodeGraphModuleLike;
  const ctor = mod.CodeGraph ?? mod.default;
  if (!ctor || typeof ctor.init !== 'function') {
    throw new Error('Failed to load CodeGraph constructor from @colbymchenry/codegraph.');
  }
  return ctor;
}

function resolveCodeGraphShimPath(): string {
  const req = createRequire(import.meta.url);
  const pkgJsonPath = req.resolve('@colbymchenry/codegraph/package.json');
  const shimPath = path.join(path.dirname(pkgJsonPath), 'npm-shim.js');
  if (!existsSync(shimPath)) {
    throw new Error(`CodeGraph CLI shim not found at "${shimPath}".`);
  }
  return shimPath;
}

/**
 * Ephemeral in-process `@colbymchenry/codegraph` session bound to a review checkout.
 *
 * Indexes the target working tree into an isolated `.codegraph-detektive` directory,
 * exposes read-only structural analysis tools (`cg_explore`, `cg_impact`, `cg_query`,
 * `cg_search`), and deterministically closes the database and deletes its temporary
 * index directory in `dispose()`.
 */
export class CodeGraphSession implements AsyncDisposable {
  readonly cwd: string;
  readonly dirName: string;
  private readonly baseSha: string | undefined;
  private readonly cliTimeoutMs: number;
  private changedFilesCache: readonly string[] | undefined;
  private rootReal: string | undefined;
  private cg: CodeGraphInstance | undefined;
  private buildPromise: Promise<CodeGraphInstance> | undefined;
  private envAcquired = false;
  private disposed = false;

  buildMs = 0;
  graphToolCalls = 0;

  constructor(options: CodeGraphSessionOptions) {
    this.cwd = options.cwd;
    this.dirName = validateDirName(options.dirName ?? DEFAULT_CODEGRAPH_DIR_NAME);
    this.baseSha = options.baseSha !== undefined ? assertSafeGitRef(options.baseSha) : undefined;
    this.cliTimeoutMs = Math.max(5_000, Math.round(options.cliTimeoutMs ?? DEFAULT_CLI_TIMEOUT_MS));
    if (options.changedFiles !== undefined) {
      this.changedFilesCache = [...options.changedFiles];
    }
  }

  get isIndexed(): boolean {
    return this.cg !== undefined;
  }

  /**
   * Ensure the repository checkout has been indexed. Safe to call concurrently;
   * subsequent calls return immediately once indexed.
   */
  async ensureIndexed(signal?: AbortSignal): Promise<void> {
    await this.ensureGraph(signal);
  }

  private async ensureGraph(signal?: AbortSignal): Promise<CodeGraphInstance> {
    if (this.disposed) {
      throw new Error('CodeGraphSession has already been disposed.');
    }
    if (this.cg) {
      return this.cg;
    }
    if (this.buildPromise) {
      return this.buildPromise;
    }

    this.buildPromise = (async () => {
      const rootReal = await realpath(this.cwd);
      this.rootReal = rootReal;

      acquireCodeGraphEnv(this.dirName);
      this.envAcquired = true;

      const cgDir = path.join(rootReal, this.dirName);
      await rm(cgDir, { recursive: true, force: true });

      const CodeGraphCtor = loadCodeGraphStatic();
      const started = performance.now();
      let instance: CodeGraphInstance | undefined;
      try {
        instance = await CodeGraphCtor.init(rootReal);
        await instance.indexAll(signal !== undefined ? { signal } : undefined);
      } catch (error) {
        try {
          instance?.close();
        } catch {
          // ignore close errors on failed init
        }
        await rm(cgDir, { recursive: true, force: true }).catch(() => undefined);
        this.releaseEnv();
        throw error;
      }

      this.buildMs += Math.round(performance.now() - started);
      this.cg = instance;
      return instance;
    })();

    try {
      return await this.buildPromise;
    } finally {
      this.buildPromise = undefined;
    }
  }

  private async getRootReal(): Promise<string> {
    if (this.rootReal !== undefined) {
      return this.rootReal;
    }
    this.rootReal = await realpath(this.cwd);
    return this.rootReal;
  }

  private async getChangedFiles(rootReal: string): Promise<readonly string[]> {
    if (this.changedFilesCache !== undefined) {
      return this.changedFilesCache;
    }
    if (this.baseSha === undefined) {
      this.changedFilesCache = [];
      return this.changedFilesCache;
    }
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['diff', '--name-only', '--diff-filter=ACMRT', `${this.baseSha}...HEAD`],
        {
          cwd: rootReal,
          maxBuffer: 4 * 1024 * 1024,
          timeout: this.cliTimeoutMs,
        },
      );
      this.changedFilesCache = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
    } catch {
      this.changedFilesCache = [];
    }
    return this.changedFilesCache;
  }

  private async runCli(rootReal: string, args: readonly string[]): Promise<string> {
    const shimPath = resolveCodeGraphShimPath();
    const { stdout } = await execFileAsync(process.execPath, [shimPath, ...args], {
      cwd: rootReal,
      maxBuffer: 16 * 1024 * 1024,
      timeout: this.cliTimeoutMs,
      env: {
        ...process.env,
        CODEGRAPH_TELEMETRY: '0',
        CODEGRAPH_DIR: this.dirName,
        CODEGRAPH_NO_DOWNLOAD: '1',
      },
    });
    return stdout.trim();
  }

  private resolveSymbolNode(cg: CodeGraphInstance, target: string): Node | null {
    const clean = target.trim();
    const byName = cg.getNodesByName(clean)[0];
    if (byName !== undefined) return byName;
    const byQual = cg.getNodesByQualifiedName(clean)[0];
    if (byQual !== undefined) return byQual;
    const hits = cg.searchNodes(clean, { limit: 5 });
    return hits[0]?.node ?? null;
  }

  /**
   * Build the sandboxed read-only `cg_*` Vercel AI SDK `ToolSet` bound to this session.
   *
   * Note: all tool `inputSchema`s intentionally omit `.int()`, `.min()`, and `.max()`
   * constraints to stay compact for Gemini structured-output / function-calling grammars;
   * numeric inputs are clamped deterministically inside `execute`.
   */
  createTools(options: CreateCodeGraphToolsOptions = {}): ToolSet {
    const allowedSet =
      options.allowedTools !== undefined ? new Set(options.allowedTools) : undefined;
    const disallowedSet = new Set(options.disallowedTools ?? []);

    const isEnabled = (name: CodeGraphToolName): boolean => {
      if (disallowedSet.has(name)) return false;
      if (allowedSet !== undefined && !allowedSet.has(name)) return false;
      return true;
    };

    const runTracked = async (
      name: CodeGraphToolName,
      input: unknown,
      fn: (cg: CodeGraphInstance, rootReal: string) => Promise<string>,
    ): Promise<string> => {
      this.graphToolCalls += 1;
      options.onEvent?.({ type: 'tool-start', tool: name, input });
      try {
        const cg = await this.ensureGraph();
        const rootReal = await this.getRootReal();
        const result = await fn(cg, rootReal);
        options.onEvent?.({ type: 'tool-end', tool: name });
        return result;
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        options.onEvent?.({ type: 'tool-end', tool: name, error: msg });
        return `Tool error (${name}): ${msg}`;
      }
    };

    const tools: ToolSet = {};

    if (isEnabled('cg_explore')) {
      tools['cg_explore'] = tool({
        description:
          'One-shot surgical exploration via CodeGraph: given symbols, a file, or a question (e.g. "AuditTrail getAuditEntry handleAuditLog"), returns verbatim source code, call-flow paths with branch guards, dynamic-dispatch links, blast radius, and test coverage in a single call.',
        inputSchema: z.object({
          query: z.string().describe('Symbols, file path, or architectural question to explore.'),
        }),
        execute: async (input) =>
          runTracked('cg_explore', input, async (_cg, rootReal) => {
            const query = sanitizeSymbolOrQuery(input.query);
            const stdout = await this.runCli(rootReal, ['explore', '-p', rootReal, '--', query]);
            return stripRepoPrefix(stdout, rootReal).slice(0, MAX_EXPLORE_OUTPUT_CHARS);
          }),
      });
    }

    if (isEnabled('cg_impact')) {
      tools['cg_impact'] = tool({
        description:
          'Compute upstream dependents, downstream dependencies, symbol impact radius, and cross-tier affected tests (including HTTP/route/event links) for PR-changed files or specified files/symbols.',
        inputSchema: z.object({
          files: z
            .array(z.string())
            .optional()
            .describe('Optional repo-relative file paths; omit to analyze all PR-changed files.'),
          symbol: z
            .string()
            .optional()
            .describe('Optional symbol name to compute multi-hop caller impact radius for.'),
          depth: z.number().optional().describe('Traversal hop depth (1 to 4, default 2).'),
        }),
        execute: async (input) =>
          runTracked('cg_impact', input, async (cg, rootReal) => {
            const depth = Math.min(4, Math.max(1, Math.round(input.depth ?? 2)));
            const rawFiles =
              Array.isArray(input.files) && input.files.length > 0
                ? input.files.slice(0, 20)
                : (await this.getChangedFiles(rootReal)).slice(0, 20);

            const files: string[] = [];
            for (const f of rawFiles) {
              files.push(await resolveSafeRelPath(rootReal, f));
            }

            const sections: string[] = [];

            if (input.symbol !== undefined && input.symbol.trim().length > 0) {
              const targetSymbol = sanitizeSymbolOrQuery(input.symbol);
              const node = this.resolveSymbolNode(cg, targetSymbol);
              if (node) {
                const radius = cg.getImpactRadius(node.id, depth);
                const nodes = [...radius.nodes.values()];
                sections.push(
                  `### Symbol Impact Radius: ${formatNode(node)} (depth=${depth}, ${nodes.length} impacted nodes)\n` +
                    nodes
                      .slice(0, 30)
                      .map((n) => `- ${formatNode(n)}`)
                      .join('\n'),
                );
              } else {
                sections.push(`Symbol "${targetSymbol}" not found in graph.`);
              }
            }

            if (files.length > 0) {
              const depLines: string[] = [];
              for (const file of files.slice(0, 12)) {
                const dependents = cg.getFileDependents(file);
                const dependencies = cg.getFileDependencies(file);
                depLines.push(
                  `- ${file}\n` +
                    `  dependents (${dependents.length}): ${dependents.slice(0, 12).join(', ')}${dependents.length > 12 ? ` (+${dependents.length - 12} more)` : ''}\n` +
                    `  dependencies (${dependencies.length}): ${dependencies.slice(0, 12).join(', ')}${dependencies.length > 12 ? ` (+${dependencies.length - 12} more)` : ''}`,
                );
              }
              sections.push(`### File Dependents & Dependencies\n${depLines.join('\n')}`);

              try {
                const affectedOut = await this.runCli(rootReal, [
                  'affected',
                  '-p',
                  rootReal,
                  '--cross-tier',
                  '--json',
                  '--',
                  ...files.slice(0, 20),
                ]);
                const parsed = tryParseJson(affectedOut) as {
                  readonly affectedTests?: readonly unknown[];
                } | null;
                const tests = Array.isArray(parsed?.affectedTests)
                  ? parsed.affectedTests.map((t) => stripRepoPrefix(String(t), rootReal))
                  : [];
                if (tests.length > 0) {
                  sections.push(
                    `### Cross-Tier Affected Tests (${tests.length})\n` +
                      tests
                        .slice(0, 25)
                        .map((t) => `- ${t}`)
                        .join('\n'),
                  );
                }
              } catch {
                // Cross-tier test check is optional; omit on error.
              }
            }

            return (sections.join('\n\n') || 'No impact results.').slice(0, MAX_TOOL_OUTPUT_CHARS);
          }),
      });
    }

    if (isEnabled('cg_query')) {
      tools['cg_query'] = tool({
        description:
          'Fast in-process structural graph query: callers_of, callees_of, call_sites, file_dependents, file_dependencies, file_summary, type_hierarchy, or path_to.',
        inputSchema: z.object({
          pattern: z
            .enum([
              'callers_of',
              'callees_of',
              'call_sites',
              'file_dependents',
              'file_dependencies',
              'file_summary',
              'type_hierarchy',
              'path_to',
            ])
            .describe('Structural relationship pattern.'),
          target: z.string().describe('Symbol name, qualified name, or repo-relative file path.'),
          to: z.string().optional().describe('Destination symbol (required only for path_to).'),
          direction: z
            .enum(['callers', 'callees'])
            .optional()
            .describe('Direction for call_sites (defaults to callers).'),
          maxResults: z.number().optional().describe('Max results to return (default 25).'),
        }),
        execute: async (input) =>
          runTracked('cg_query', input, async (cg, rootReal) => {
            const limit = Math.min(50, Math.max(1, Math.round(input.maxResults ?? 25)));

            if (input.pattern === 'file_dependents') {
              const rel = await resolveSafeRelPath(rootReal, input.target);
              const deps = cg.getFileDependents(rel);
              return `file_dependents(${rel}) [${deps.length}]:\n${deps.slice(0, limit).join('\n') || '(none)'}`.slice(
                0,
                MAX_TOOL_OUTPUT_CHARS,
              );
            }
            if (input.pattern === 'file_dependencies') {
              const rel = await resolveSafeRelPath(rootReal, input.target);
              const deps = cg.getFileDependencies(rel);
              return `file_dependencies(${rel}) [${deps.length}]:\n${deps.slice(0, limit).join('\n') || '(none)'}`.slice(
                0,
                MAX_TOOL_OUTPUT_CHARS,
              );
            }
            if (input.pattern === 'file_summary') {
              const rel = await resolveSafeRelPath(rootReal, input.target);
              const nodes = cg.getNodesInFile(rel).filter((n) => n.kind !== 'file');
              return `file_summary(${rel}) [${nodes.length} symbols]:\n${
                nodes
                  .slice(0, limit)
                  .map((n) => `- ${formatNode(n)}`)
                  .join('\n') || '(none)'
              }`.slice(0, MAX_TOOL_OUTPUT_CHARS);
            }

            const target = sanitizeSymbolOrQuery(input.target);
            const node = this.resolveSymbolNode(cg, target);
            if (!node) {
              return `No symbol found for "${target}". Try cg_search first.`;
            }

            switch (input.pattern) {
              case 'callers_of': {
                const callers = cg.getCallers(node.id);
                return `callers_of(${formatNode(node)}) [${callers.length}]:\n${
                  callers
                    .slice(0, limit)
                    .map((c) => {
                      const lineNote = c.edge.line !== undefined ? ` @line ${c.edge.line}` : '';
                      return `- ${formatNode(c.node)}${lineNote}`;
                    })
                    .join('\n') || '(none)'
                }`.slice(0, MAX_TOOL_OUTPUT_CHARS);
              }
              case 'callees_of': {
                const callees = cg.getCallees(node.id);
                return `callees_of(${formatNode(node)}) [${callees.length}]:\n${
                  callees
                    .slice(0, limit)
                    .map((c) => {
                      const lineNote = c.edge.line !== undefined ? ` @line ${c.edge.line}` : '';
                      return `- ${formatNode(c.node)}${lineNote}`;
                    })
                    .join('\n') || '(none)'
                }`.slice(0, MAX_TOOL_OUTPUT_CHARS);
              }
              case 'call_sites': {
                const direction = input.direction ?? 'callers';
                const sites = cg.getCallSites(node.id, direction);
                return `call_sites(${formatNode(node)}, ${direction}) [${sites.length}]:\n${
                  sites
                    .slice(0, limit)
                    .map((row) => {
                      const lines = row.edges
                        .map((e) => e.line)
                        .filter((l): l is number => l !== undefined);
                      const lineNote = lines.length > 0 ? ` lines=[${lines.join(', ')}]` : '';
                      const recNote = row.recursive ? ' [recursive]' : '';
                      return `- ${formatNode(row.node)}${lineNote}${recNote}`;
                    })
                    .join('\n') || '(none)'
                }`.slice(0, MAX_TOOL_OUTPUT_CHARS);
              }
              case 'type_hierarchy': {
                const hierarchy = cg.getTypeHierarchy(node.id);
                return `type_hierarchy(${formatNode(node)}):\n${formatSubgraph(hierarchy, limit)}`.slice(
                  0,
                  MAX_TOOL_OUTPUT_CHARS,
                );
              }
              case 'path_to': {
                if (input.to === undefined || input.to.trim().length === 0) {
                  return 'Tool error (cg_query): "to" is required for path_to.';
                }
                const toTarget = sanitizeSymbolOrQuery(input.to);
                const toNode = this.resolveSymbolNode(cg, toTarget);
                if (!toNode) {
                  return `Destination symbol "${toTarget}" not found.`;
                }
                const foundPath = cg.findPath(node.id, toNode.id);
                if (!foundPath || foundPath.length === 0) {
                  return `No path found from ${node.name} to ${toNode.name}.`;
                }
                const lines = foundPath.slice(0, limit).map((step, idx) => {
                  const via = step.edge
                    ? ` via [${step.edge.kind}${step.edge.line !== undefined ? ` @line ${step.edge.line}` : ''}]`
                    : '';
                  return `${idx + 1}. ${formatNode(step.node)}${via}`;
                });
                return `path_to(${node.name} -> ${toNode.name}) [${foundPath.length} hops]:\n${lines.join('\n')}`.slice(
                  0,
                  MAX_TOOL_OUTPUT_CHARS,
                );
              }
            }
          }),
      });
    }

    if (isEnabled('cg_search')) {
      tools['cg_search'] = tool({
        description:
          'Fast in-process symbol search (FTS5) across the entire codebase, returning exact file paths, line ranges, kinds, and signatures.',
        inputSchema: z.object({
          query: z.string().describe('Symbol name or keyword to search.'),
          limit: z.number().optional().describe('Max matches to return (default 15).'),
        }),
        execute: async (input) =>
          runTracked('cg_search', input, (cg) => {
            const query = sanitizeSymbolOrQuery(input.query);
            const limit = Math.min(40, Math.max(1, Math.round(input.limit ?? 15)));
            const hits = cg.searchNodes(query, { limit });
            if (hits.length === 0) {
              return Promise.resolve(`No symbols matching "${query}".`);
            }
            return Promise.resolve(
              hits
                .map((h) => `- ${formatNode(h.node)}`)
                .join('\n')
                .slice(0, MAX_TOOL_OUTPUT_CHARS),
            );
          }),
      });
    }

    return tools;
  }

  private releaseEnv(): void {
    if (this.envAcquired) {
      this.envAcquired = false;
      releaseCodeGraphEnv();
    }
  }

  /**
   * Close the underlying SQLite handle, remove the temporary `.codegraph-*` directory
   * from the checkout, and release the process environment override.
   */
  async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;

    try {
      this.cg?.close();
    } catch {
      // ignore close errors
    }
    this.cg = undefined;

    if (this.rootReal !== undefined) {
      await rm(path.join(this.rootReal, this.dirName), { recursive: true, force: true }).catch(
        () => undefined,
      );
      this.rootReal = undefined;
    }

    this.releaseEnv();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.dispose();
  }
}

/** Factory helper for creating a `CodeGraphSession`. */
export function createCodeGraphSession(options: CodeGraphSessionOptions): CodeGraphSession {
  return new CodeGraphSession(options);
}

/**
 * Create a CodeGraph-first `prepareStep` tool-gating hook matching Detektive's
 * benchmarked `codegraph-forced` workflow:
 *
 * - `'finder'` passes:
 *   - Step 0: ONLY `cg_*` tools unlocked (forces batch structural reconnaissance)
 *   - Step 1: `cg_*` + `read_file` + `git_show` unlocked
 *   - Step 2+: all tools unlocked (including `grep_search`, `list_files`)
 * - `'verifier'` passes:
 *   - Step 0: `cg_*` + `read_file` + `git_show` unlocked
 *   - Step 1+: all tools unlocked
 */
export function createCodeGraphPrepareStep(phase: CodeGraphToolPhase): PrepareStepHook {
  return ({ stepNumber, toolNames }) => {
    const graphOnly = CODEGRAPH_TOOL_NAMES.filter((name) => toolNames.includes(name));
    if (graphOnly.length === 0) {
      return undefined;
    }
    const graphAndRead = [
      ...graphOnly,
      ...['read_file', 'git_show'].filter((name) => toolNames.includes(name)),
    ];

    if (phase === 'finder') {
      if (stepNumber === 0) return { activeTools: graphOnly };
      if (stepNumber === 1) return { activeTools: graphAndRead };
      return undefined;
    }

    if (stepNumber === 0) return { activeTools: graphAndRead };
    return undefined;
  };
}
