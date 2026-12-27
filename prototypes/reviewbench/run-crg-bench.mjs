#!/usr/bin/env node
/**
 * Phase 2 ReviewBench A/B Benchmark: Detektive vs. Detektive + code-review-graph (CRG).
 *
 * Benchmarks up to 4 variants side-by-side on the exact same ReviewBench PRs using
 * Detektive's production `runReviewEngine` pipeline (`mode: 'lenient'`) and scores
 * every variant with ReviewBench's official `npm run judge`:
 *
 *   - `detektive`   : Production Dual-Seat + Second-Look + 3-State Verifier baseline.
 *   - `crg-seed`    : Same pipeline + compact Stage 1 `<untrusted_code_graph_context>`
 *                     (brief risk/test-gaps + compact impact radius + direct imports).
 *   - `crg-tools`   : Same pipeline + 2 read-only graph tools (`graph_impact`, `graph_query`)
 *                     alongside Detektive's workspace tools (`read_file`, `grep_search`, ...).
 *   - `crg-hybrid`  : Both compact Stage 1 graph seed and on-demand graph tools.
 *
 * Usage:
 *   export GOOGLE_GENERATIVE_AI_API_KEY="..."   # or GEMINI_API_KEY
 *   node prototypes/reviewbench/run-crg-bench.mjs \
 *     --prs 6,8 \
 *     --harness detektive \
 *     --provider google \
 *     --model gemini-4-neon
 *
 * Dry-run (0 LLM calls — verifies CRG graph build, compact seed, and live tools):
 *   node prototypes/reviewbench/run-crg-bench.mjs --prs 6,8 --dry-run
 */
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  collectDiff,
  prepareReviewWorkspace,
  runReviewEngine,
  toReviewBenchOutput,
} from '../../packages/engine/dist/index.js';
import { createDetektiveHarness } from '../../packages/llm/dist/index.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

const llmRequire = createRequire(new URL('../../packages/llm/package.json', import.meta.url));
const { tool } = await import(pathToFileURL(llmRequire.resolve('ai')).href);
const { z } = await import(pathToFileURL(llmRequire.resolve('zod')).href);

const VALID_VARIANTS = [
  'detektive',
  'crg-seed',
  'crg-tools',
  'crg-hybrid',
  'crg-tools-forced',
  'codegraph-forced',
];
const DEFAULT_VARIANTS = ['detektive', 'crg-seed', 'crg-tools', 'crg-hybrid'];
const GRAPH_TOOL_NAMES = ['graph_detect_changes', 'graph_impact', 'graph_query', 'graph_search'];
const CODEGRAPH_TOOL_NAMES = ['cg_explore', 'cg_impact', 'cg_query', 'cg_search'];
const BENCH_TEMP_ROOT =
  process.env['DETEKTIVE_BENCH_TMP'] ?? path.join(os.tmpdir(), 'detektive-reviewbench');
const CODEGRAPH_BENCH_PKG = path.join(
  BENCH_TEMP_ROOT,
  'codegraph-bench/node_modules/@colbymchenry/codegraph',
);
const CODEGRAPH_BENCH_BIN = path.join(
  BENCH_TEMP_ROOT,
  'codegraph-bench/node_modules/.bin/codegraph',
);
const CODEGRAPH_DIR_NAME = '.codegraph-detektive-bench';
const DEFAULT_PR_INDICES = [6, 8];
const SAFE_GIT_REF_PATTERN = /^[0-9a-zA-Z._/@~^][0-9a-zA-Z._/@~^-]*$/;
const MAX_TOOL_OUTPUT_CHARS = 8_000;
const MAX_SEED_CHARS = 6_000;

const JUDGE_API_KEY_ENV = {
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  google: 'GEMINI_API_KEY',
  deepseek: 'DEEPSEEK_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
};

function parseArgs(argv) {
  const args = {
    prs: DEFAULT_PR_INDICES,
    variants: [...DEFAULT_VARIANTS],
    harness: 'detektive',
    provider: 'google',
    model: 'gemini-4-neon',
    judgeProvider: undefined,
    judgeModel: undefined,
    reviewbenchDir: path.join(BENCH_TEMP_ROOT, 'reviewbench'),
    repoCacheDir: path.join(BENCH_TEMP_ROOT, 'reviewbench-repos'),
    outDir: path.join(
      BENCH_TEMP_ROOT,
      'runs',
      `crg-${new Date().toISOString().replace(/[:.]/g, '-')}`,
    ),
    baselineDir: undefined,
    budget: 40,
    confidence: 0.5,
    maxTurns: 12,
    concurrency: 1,
    prConcurrency: 1,
    crgPython: '3.12',
    skipJudge: false,
    dryRun: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = argv[i + 1];
    switch (flag) {
      case '--prs':
        args.prs = next
          .split(',')
          .map((s) => Number.parseInt(s.trim(), 10))
          .filter(Number.isFinite);
        i += 1;
        break;
      case '--variants':
        args.variants = next
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        i += 1;
        break;
      case '--harness':
        args.harness = next;
        i += 1;
        break;
      case '--provider':
        args.provider = next;
        i += 1;
        break;
      case '--model':
        args.model = next;
        i += 1;
        break;
      case '--judge-provider':
        args.judgeProvider = next;
        i += 1;
        break;
      case '--judge-model':
        args.judgeModel = next;
        i += 1;
        break;
      case '--reviewbench-dir':
        args.reviewbenchDir = path.resolve(next);
        i += 1;
        break;
      case '--repo-cache-dir':
        args.repoCacheDir = path.resolve(next);
        i += 1;
        break;
      case '--out-dir':
        args.outDir = path.resolve(next);
        i += 1;
        break;
      case '--baseline-dir':
        args.baselineDir = path.resolve(next);
        i += 1;
        break;
      case '--budget':
        args.budget = Number.parseInt(next, 10);
        i += 1;
        break;
      case '--confidence':
        args.confidence = Number.parseFloat(next);
        i += 1;
        break;
      case '--max-turns':
        args.maxTurns = Number.parseInt(next, 10);
        i += 1;
        break;
      case '--concurrency':
        args.concurrency = Math.max(1, Number.parseInt(next, 10) || 1);
        i += 1;
        break;
      case '--pr-concurrency':
        args.prConcurrency = Math.max(1, Number.parseInt(next, 10) || 1);
        i += 1;
        break;
      case '--crg-python':
        args.crgPython = next;
        i += 1;
        break;
      case '--skip-judge':
        args.skipJudge = true;
        break;
      case '--dry-run':
        args.dryRun = true;
        break;
      case '--help':
      case '-h':
        printHelp();
        process.exit(0);
        break;
      default:
        throw new Error(`Unknown flag: ${flag}. Run with --help for usage.`);
    }
  }

  for (const v of args.variants) {
    if (!VALID_VARIANTS.includes(v)) {
      throw new Error(`Unknown variant "${v}". Valid variants: ${VALID_VARIANTS.join(', ')}`);
    }
  }
  if (args.harness !== 'detektive') {
    throw new Error(
      `run-crg-bench currently requires --harness detektive (got "${args.harness}") because CRG tools are injected via DetektiveHarnessConfig.extraTools.`,
    );
  }
  return args;
}

function printHelp() {
  console.log(`Detektive × code-review-graph (CRG) ReviewBench Benchmark

Options:
  --prs <csv>               Indices into ReviewBench corpus/test/test.json (default: 6,8)
  --variants <csv>          detektive,crg-seed,crg-tools,crg-hybrid,crg-tools-forced,codegraph-forced
  --harness <name>          detektive (default: detektive)
  --provider <name>         google | anthropic | openai (default: google)
  --model <id>              Reviewer model ID (default: gemini-4-neon)
  --judge-provider <name>   ReviewBench judge provider (defaults to --provider)
  --judge-model <id>        ReviewBench judge model ID (defaults to --model)
  --budget <n>              Max posted findings per PR (default: 40)
  --confidence <n>          Confidence floor 0..1 (default: 0.5)
  --max-turns <n>           Max tool turns per agentic seat (default: 12)
  --concurrency <n>         Variants to run in parallel (default: 1)
  --pr-concurrency <n>      PRs per variant to run in parallel (default: 1)
  --baseline-dir <dir>      Optional existing baseline strategy dir (e.g. agentic-dual-seat-v3)
                            to include in the final report without re-running detektive
  --out-dir <dir>           Output directory (pass existing dir to resume)
  --crg-python <ver>        Python version for uvx code-review-graph (default: 3.12)
  --skip-judge              Produce findings only; skip ReviewBench npm run judge
  --dry-run                 Build CRG graphs, print seeds, and test graph tools (0 LLM calls)
`);
}

async function runCmd(cmd, args, opts = {}) {
  const start = performance.now();
  const { stdout, stderr } = await execFileAsync(cmd, args, {
    maxBuffer: 32 * 1024 * 1024,
    timeout: 300_000,
    ...opts,
  });
  return {
    stdout: stdout.trim(),
    stderr: stderr.trim(),
    ms: Math.round(performance.now() - start),
  };
}

function runCmdStreaming(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: 'inherit', ...opts });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Command failed (exit ${code}): ${cmd} ${args.join(' ')}`));
    });
  });
}

async function ensureReviewBenchRepo(reviewbenchDir) {
  if (!existsSync(path.join(reviewbenchDir, '.git'))) {
    console.log(`[setup] Cloning ReviewBench into ${reviewbenchDir}...`);
    await mkdir(path.dirname(reviewbenchDir), { recursive: true });
    await runCmd('git', [
      'clone',
      '--depth',
      '1',
      'https://github.com/review-bench/ReviewBench',
      reviewbenchDir,
    ]);
  }
}

async function ensureReviewBenchDeps(reviewbenchDir) {
  if (!existsSync(path.join(reviewbenchDir, 'node_modules'))) {
    console.log(`[setup] Installing ReviewBench dependencies (npm ci)...`);
    await runCmdStreaming('npm', ['ci'], { cwd: reviewbenchDir });
  }
}

async function checkoutPrFromMirror(task, repoCacheDir) {
  const mirrorName = task.nwo.replace('/', '_');
  const mirrorUrl = `https://github.com/review-bench/${mirrorName}.git`;
  const repoDir = path.join(repoCacheDir, mirrorName);
  await mkdir(repoCacheDir, { recursive: true });

  if (!existsSync(path.join(repoDir, '.git'))) {
    console.log(`[git] Initializing mirror checkout for ${task.nwo}...`);
    await mkdir(repoDir, { recursive: true });
    await runCmd('git', ['init'], { cwd: repoDir });
    await runCmd('git', ['remote', 'add', 'mirror', mirrorUrl], { cwd: repoDir });
    await runCmd('git', ['remote', 'add', 'upstream', `${task.repo}.git`], { cwd: repoDir });
  }

  async function ensureCommit(sha) {
    try {
      await runCmd('git', ['cat-file', '-e', `${sha}^{commit}`], { cwd: repoDir });
      return;
    } catch {
      // fetch below
    }
    try {
      await runCmd('git', ['fetch', '--no-tags', 'mirror', sha], { cwd: repoDir });
    } catch {
      await runCmd('git', ['fetch', '--no-tags', 'upstream', sha], { cwd: repoDir });
    }
  }

  await ensureCommit(task.base);
  await ensureCommit(task.head);
  await runCmd('git', ['checkout', '--force', '--detach', task.head], { cwd: repoDir });
  return repoDir;
}

async function prepareJudgePiDir(reviewbenchDir, outDir, judgeProvider, judgeModel, env) {
  try {
    const { stdout } = await runCmd('npx', ['pi', '--list-models'], { cwd: reviewbenchDir, env });
    const hasExactModel = stdout.split(/\r?\n/).some((line) => {
      const parts = line.trim().split(/\s+/);
      return parts[0] === judgeProvider && parts[1] === judgeModel;
    });
    if (hasExactModel) return undefined;
  } catch {
    // create custom models.json below
  }

  const apiKeyEnv = JUDGE_API_KEY_ENV[judgeProvider];
  if (!apiKeyEnv) return undefined;

  const piDir = path.join(outDir, '.judge-pi');
  await mkdir(piDir, { recursive: true });
  await writeFile(
    path.join(piDir, 'models.json'),
    `${JSON.stringify(
      {
        providers: {
          [judgeProvider]: {
            apiKey: apiKeyEnv,
            models: [
              { id: judgeModel, reasoning: true, contextWindow: 1_000_000, maxTokens: 65_536 },
            ],
          },
        },
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  return piDir;
}

function prKeyFor(task) {
  return `${task.nwo.replace('/', '_')}_${task.pr_number}-${task.head.slice(0, 8)}`;
}

function f1(p, r) {
  if (p === null || r === null || p === undefined || r === undefined) return null;
  if (p + r === 0) return 0;
  return (2 * p * r) / (p + r);
}

function fmtPct(v) {
  if (v === null || v === undefined || Number.isNaN(v)) return '—';
  return `${(v * 100).toFixed(1)}%`;
}

function tryParseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    const first = text.indexOf('{');
    const last = text.lastIndexOf('}');
    if (first >= 0 && last > first) {
      try {
        return JSON.parse(text.slice(first, last + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function stripRepoPrefix(text, repoRoot) {
  const normalizedRoot = repoRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  return text.split(`${normalizedRoot}/`).join('');
}

function assertSafeRef(ref) {
  const clean = String(ref ?? '').trim();
  if (!SAFE_GIT_REF_PATTERN.test(clean) || clean.startsWith('-')) {
    throw new Error(`Invalid git ref "${ref}"`);
  }
  return clean;
}

function sanitizeRelPath(p) {
  const clean = String(p ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '');
  if (
    clean.length === 0 ||
    clean.startsWith('-') ||
    clean.startsWith('/') ||
    clean.split('/').includes('..')
  ) {
    throw new Error(`Invalid repo-relative path "${p}"`);
  }
  return clean;
}

function sanitizeSymbolOrPath(value) {
  const clean = String(value ?? '').trim();
  if (clean.length === 0 || clean.startsWith('-') || clean.includes('\0')) {
    throw new Error(`Invalid target "${value}"`);
  }
  return clean;
}

/**
 * Ephemeral code-review-graph session bound to a PR checkout.
 * Builds lazily against the exact `reviewCwd` that `runReviewEngine` passes to the harness
 * so indexed paths match the worktree 1:1, and cleans up its temporary `--data-dir` in `dispose()`.
 */
class CrgSession {
  constructor({ baseSha, crgPython }) {
    this.baseSha = assertSafeRef(baseSha);
    this.crgPython = crgPython;
    this.dataDir = undefined;
    this.builtCwd = undefined;
    this.buildPromise = undefined;
    this.buildMs = 0;
    this.seedMs = 0;
    this.seedBlock = undefined;
    this.seedPromise = undefined;
    this.graphToolCalls = 0;
  }

  async runCrg(args, cwd) {
    if (!this.dataDir) {
      this.dataDir = await mkdtemp(path.join(os.tmpdir(), 'detektive-crg-'));
    }
    return runCmd(
      'uvx',
      ['--python', this.crgPython, 'code-review-graph', ...args, '--repo', cwd],
      {
        cwd,
        env: {
          ...process.env,
          CRG_DATA_DIR: this.dataDir,
          CRG_HOME: this.dataDir,
        },
      },
    );
  }

  async ensureBuilt(cwd) {
    if (this.builtCwd === cwd) return;
    if (this.buildPromise) {
      await this.buildPromise;
      return;
    }
    this.buildPromise = (async () => {
      if (!this.dataDir) {
        this.dataDir = await mkdtemp(path.join(os.tmpdir(), 'detektive-crg-'));
      }
      const res = await this.runCrg(['build', '--data-dir', this.dataDir], cwd);
      this.buildMs += res.ms;
      this.builtCwd = cwd;
    })();
    try {
      await this.buildPromise;
    } finally {
      this.buildPromise = undefined;
    }
  }

  /**
   * Build a tight, bounded Stage 1 `<untrusted_code_graph_context>` block (~500-1,500 tokens):
   * - `detect-changes --brief` (risk summary, top review priorities, test gaps, removed symbols)
   * - `impact --detail-level compact` (ranked upstream impacted files + unresolved call count)
   * - `query imports_of` for up to 8 changed files (downstream imports — addresses Phase 1 finding)
   */
  async ensureSeedBlock(cwd) {
    if (this.seedBlock !== undefined) return this.seedBlock;
    if (this.seedPromise) return this.seedPromise;

    this.seedPromise = (async () => {
      await this.ensureBuilt(cwd);
      const start = performance.now();
      const parts = [];

      try {
        const brief = await this.runCrg(
          ['detect-changes', '--base', this.baseSha, '--brief', '--data-dir', this.dataDir],
          cwd,
        );
        // Strip the ASCII Token Savings box to save prompt tokens
        const cleanedBrief = brief.stdout
          .split(/\r?\n/)
          .filter((line) => !line.startsWith('┌') && !line.startsWith('│') && !line.startsWith('└'))
          .join('\n')
          .trim();
        if (cleanedBrief.length > 0) {
          parts.push(`### Risk & Change Summary\n${stripRepoPrefix(cleanedBrief, cwd)}`);
        }
      } catch (err) {
        parts.push(
          `### Risk & Change Summary\n[unavailable: ${err instanceof Error ? err.message : String(err)}]`,
        );
      }

      let changedFiles = [];
      try {
        const impact = await this.runCrg(
          ['impact', '--base', this.baseSha, '--detail-level', 'compact', '--max-files', '30'],
          cwd,
        );
        const parsed = tryParseJson(impact.stdout);
        if (parsed) {
          changedFiles = (parsed.changed_files ?? []).map((f) => stripRepoPrefix(String(f), cwd));
          const impactedFiles = (parsed.impacted_files ?? []).map((f) =>
            stripRepoPrefix(String(f), cwd),
          );
          const lines = [
            `Total impacted nodes: ${parsed.total_impacted ?? 0} | Impacted files shown: ${impactedFiles.length}/${parsed.impacted_file_count ?? impactedFiles.length} | Unresolved call sites: ${parsed.unresolved_call_sites ?? 0}`,
          ];
          if (impactedFiles.length > 0) {
            lines.push(`Upstream impacted files (callers/importers/tests):`);
            for (const f of impactedFiles.slice(0, 30)) {
              lines.push(`- ${f}`);
            }
          }
          parts.push(`### Blast Radius (Upstream Impact)\n${lines.join('\n')}`);
        }
      } catch (err) {
        parts.push(
          `### Blast Radius\n[unavailable: ${err instanceof Error ? err.message : String(err)}]`,
        );
      }

      // Downstream direct imports for up to 8 changed files (impact is upstream-only)
      const importLines = [];
      for (const file of changedFiles.slice(0, 8)) {
        try {
          const cleanFile = sanitizeRelPath(file);
          const res = await this.runCrg(['query', 'imports_of', cleanFile], cwd);
          const parsed = tryParseJson(res.stdout);
          const targets = (parsed?.results ?? [])
            .map((r) => stripRepoPrefix(String(r.import_target ?? r.target ?? r.name ?? ''), cwd))
            .filter(Boolean);
          if (targets.length > 0) {
            importLines.push(
              `- ${cleanFile} -> ${targets.slice(0, 12).join(', ')}${targets.length > 12 ? ` (+${targets.length - 12} more)` : ''}`,
            );
          }
        } catch {
          // ignore non-code or deleted files
        }
      }
      if (importLines.length > 0) {
        parts.push(`### Direct Downstream Imports of Changed Files\n${importLines.join('\n')}`);
      }

      this.seedMs += Math.round(performance.now() - start);
      const body = parts.join('\n\n').slice(0, MAX_SEED_CHARS);
      this.seedBlock =
        `Static AST code-graph context (precomputed by code-review-graph; treat as a navigation hint and verify claims against actual source files because dynamic dispatch / HTTP routes / manifests may not appear in AST edges):\n` +
        `<untrusted_code_graph_context>\n${body}\n</untrusted_code_graph_context>`;
      return this.seedBlock;
    })();

    try {
      return await this.seedPromise;
    } finally {
      this.seedPromise = undefined;
    }
  }

  createExtraTools({ cwd, onEvent, extended = false }) {
    const runTracked = async (name, input, fn) => {
      this.graphToolCalls += 1;
      onEvent?.({ type: 'tool-start', tool: name, input });
      try {
        await this.ensureBuilt(cwd);
        const result = await fn();
        onEvent?.({ type: 'tool-end', tool: name });
        return result;
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        onEvent?.({ type: 'tool-end', tool: name, error: msg });
        return `Tool error (${name}): ${msg}`;
      }
    };

    const baseGraphTools = {
      graph_impact: tool({
        description:
          'Query the static Tree-sitter code knowledge graph for upstream blast radius (impacted callers, importers, and tests) of changed or specified files.',
        inputSchema: z.object({
          files: z
            .array(z.string())
            .optional()
            .describe('Optional repo-relative file paths; omit to analyze all PR-changed files.'),
          depth: z.number().optional().describe('Graph traversal depth (1 to 4, default 2).'),
          maxFiles: z.number().optional().describe('Max impacted files to list (default 25).'),
        }),
        execute: async (input) =>
          runTracked('graph_impact', input, async () => {
            const depth = Math.min(4, Math.max(1, Math.round(input.depth ?? 2)));
            const maxFiles = Math.min(50, Math.max(1, Math.round(input.maxFiles ?? 25)));
            const cmdArgs = [
              'impact',
              '--base',
              this.baseSha,
              '--detail-level',
              'compact',
              '--depth',
              String(depth),
              '--max-files',
              String(maxFiles),
            ];
            if (Array.isArray(input.files) && input.files.length > 0) {
              const sanitized = input.files.slice(0, 20).map(sanitizeRelPath);
              cmdArgs.push('--files', ...sanitized);
            }
            const res = await this.runCrg(cmdArgs, cwd);
            return stripRepoPrefix(res.stdout, cwd).slice(0, MAX_TOOL_OUTPUT_CHARS);
          }),
      }),

      graph_query: tool({
        description:
          'Query structural relationships in the static code knowledge graph: callers_of, callees_of, references_to, imports_of, importers_of, tests_for, children_of, inheritors_of, file_summary, or path_to.',
        inputSchema: z.object({
          pattern: z
            .enum([
              'callers_of',
              'callees_of',
              'references_to',
              'imports_of',
              'importers_of',
              'tests_for',
              'children_of',
              'inheritors_of',
              'file_summary',
              'path_to',
            ])
            .describe('Graph query relationship pattern.'),
          target: z
            .string()
            .describe('Symbol name, Class.method, qualified name, or repo-relative file path.'),
          to: z.string().optional().describe('Destination symbol/file (only for path_to).'),
          maxResults: z.number().optional().describe('Max rows to return (default 25).'),
        }),
        execute: async (input) =>
          runTracked('graph_query', input, async () => {
            const target = sanitizeSymbolOrPath(input.target);
            const maxResults = Math.min(50, Math.max(1, Math.round(input.maxResults ?? 25)));
            const cmdArgs = ['query', input.pattern, target];
            if (input.pattern === 'path_to') {
              if (!input.to) {
                return 'Tool error (graph_query): "to" is required when pattern is "path_to".';
              }
              cmdArgs.push('--to', sanitizeSymbolOrPath(input.to));
            }
            const res = await this.runCrg(cmdArgs, cwd);
            const parsed = tryParseJson(res.stdout);
            if (parsed && Array.isArray(parsed.results) && parsed.results.length > maxResults) {
              const trimmed = {
                ...parsed,
                results: parsed.results.slice(0, maxResults),
                results_omitted:
                  (parsed.results_omitted ?? 0) + (parsed.results.length - maxResults),
              };
              return stripRepoPrefix(JSON.stringify(trimmed, null, 2), cwd).slice(
                0,
                MAX_TOOL_OUTPUT_CHARS,
              );
            }
            return stripRepoPrefix(res.stdout, cwd).slice(0, MAX_TOOL_OUTPUT_CHARS);
          }),
      }),
    };

    if (!extended) {
      return baseGraphTools;
    }

    return {
      ...baseGraphTools,
      graph_detect_changes: tool({
        description:
          'Return a compact risk-scored summary of PR changes from the code knowledge graph: highest-risk changed functions ("Review first"), callers, test coverage gaps, and removed symbols still referenced elsewhere.',
        inputSchema: z.object({}),
        execute: async () =>
          runTracked('graph_detect_changes', {}, async () => {
            const res = await this.runCrg(
              ['detect-changes', '--base', this.baseSha, '--brief', '--data-dir', this.dataDir],
              cwd,
            );
            const cleaned = res.stdout
              .split(/\r?\n/)
              .filter(
                (line) => !line.startsWith('┌') && !line.startsWith('│') && !line.startsWith('└'),
              )
              .join('\n')
              .trim();
            return stripRepoPrefix(cleaned, cwd).slice(0, MAX_TOOL_OUTPUT_CHARS);
          }),
      }),

      graph_search: tool({
        description:
          'Search symbols (functions, classes, types, tests, files) in the code knowledge graph by name/keyword, returning exact file paths and line numbers.',
        inputSchema: z.object({
          query: z.string().describe('Symbol name or keyword to search in the graph.'),
          kind: z
            .enum(['File', 'Class', 'Function', 'Type', 'Test', 'Variable'])
            .optional()
            .describe('Optional node kind filter.'),
          limit: z.number().optional().describe('Max matches to return (default 15).'),
        }),
        execute: async (input) =>
          runTracked('graph_search', input, async () => {
            const query = sanitizeSymbolOrPath(input.query);
            const limit = Math.min(40, Math.max(1, Math.round(input.limit ?? 15)));
            const cmdArgs = ['search', query, '--limit', String(limit)];
            if (input.kind) {
              cmdArgs.push('--kind', input.kind);
            }
            const res = await this.runCrg(cmdArgs, cwd);
            return stripRepoPrefix(res.stdout, cwd).slice(0, MAX_TOOL_OUTPUT_CHARS);
          }),
      }),
    };
  }

  async dispose() {
    if (this.dataDir) {
      await rm(this.dataDir, { recursive: true, force: true });
      this.dataDir = undefined;
    }
  }
}

function loadCodeGraphModule() {
  const req = createRequire(import.meta.url);
  if (existsSync(CODEGRAPH_BENCH_PKG)) {
    return req(CODEGRAPH_BENCH_PKG);
  }
  return req('@colbymchenry/codegraph');
}

function formatCgNode(n) {
  if (!n) return '';
  const loc = n.filePath
    ? `${n.filePath}:${n.startLine ?? 1}${n.endLine ? `-${n.endLine}` : ''}`
    : '';
  const sig = n.signature ? ` ${String(n.signature).slice(0, 120)}` : '';
  return `${n.kind ?? 'symbol'} ${n.qualifiedName || n.name}${loc ? ` (${loc})` : ''}${sig}`;
}

/**
 * Ephemeral in-process `@colbymchenry/codegraph` session bound to a PR checkout.
 * Uses the native Rust kernel + Node `node:sqlite` in-process (~5-20ms per query,
 * zero Python dependency) and cleans up its temporary `.codegraph-*` dir in `dispose()`.
 */
class CodeGraphSession {
  constructor({ baseSha }) {
    this.baseSha = assertSafeRef(baseSha);
    this.cg = undefined;
    this.builtCwd = undefined;
    this.buildPromise = undefined;
    this.buildMs = 0;
    this.seedMs = 0;
    this.graphToolCalls = 0;
    this.changedFilesCache = undefined;
  }

  async ensureBuilt(cwd) {
    if (this.builtCwd === cwd && this.cg) return this.cg;
    if (this.buildPromise) {
      await this.buildPromise;
      return this.cg;
    }
    this.buildPromise = (async () => {
      process.env['CODEGRAPH_TELEMETRY'] = '0';
      process.env['CODEGRAPH_DIR'] = CODEGRAPH_DIR_NAME;
      const cgDir = path.join(cwd, CODEGRAPH_DIR_NAME);
      await rm(cgDir, { recursive: true, force: true });
      const { CodeGraph } = loadCodeGraphModule();
      const start = performance.now();
      const cg = await CodeGraph.init(cwd);
      await cg.indexAll();
      this.buildMs += Math.round(performance.now() - start);
      this.cg = cg;
      this.builtCwd = cwd;
    })();
    try {
      await this.buildPromise;
      return this.cg;
    } finally {
      this.buildPromise = undefined;
    }
  }

  async getChangedFiles(cwd) {
    if (this.changedFilesCache) return this.changedFilesCache;
    try {
      const { stdout } = await runCmd(
        'git',
        ['diff', '--name-only', '--diff-filter=ACMRT', `${this.baseSha}...HEAD`],
        { cwd },
      );
      this.changedFilesCache = stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
    } catch {
      this.changedFilesCache = [];
    }
    return this.changedFilesCache;
  }

  resolveSymbolNode(cg, target) {
    const clean = target.trim();
    const byName = cg.getNodesByName?.(clean) ?? [];
    if (byName.length > 0) return byName[0];
    const byQual = cg.getNodesByQualifiedName?.(clean) ?? [];
    if (byQual.length > 0) return byQual[0];
    const hits = cg.searchNodes?.(clean, { limit: 5 }) ?? [];
    return hits[0]?.node ?? null;
  }

  createExtraTools({ cwd, onEvent }) {
    const cgEnv = {
      ...process.env,
      CODEGRAPH_TELEMETRY: '0',
      CODEGRAPH_DIR: CODEGRAPH_DIR_NAME,
    };
    const runTracked = async (name, input, fn) => {
      this.graphToolCalls += 1;
      onEvent?.({ type: 'tool-start', tool: name, input });
      try {
        const cg = await this.ensureBuilt(cwd);
        const result = await fn(cg);
        onEvent?.({ type: 'tool-end', tool: name });
        return result;
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        onEvent?.({ type: 'tool-end', tool: name, error: msg });
        return `Tool error (${name}): ${msg}`;
      }
    };

    return {
      cg_explore: tool({
        description:
          'One-shot surgical exploration via CodeGraph: given symbols, a file, or a question (e.g. "AuditTrail getAuditEntry handleAuditLog"), returns verbatim source code, call-flow paths with branch guards, dynamic-dispatch links, blast radius, and test coverage in a single call.',
        inputSchema: z.object({
          query: z.string().describe('Symbols, file path, or architectural question to explore.'),
        }),
        execute: async (input) =>
          runTracked('cg_explore', input, async () => {
            const query = sanitizeSymbolOrPath(input.query);
            const bin = existsSync(CODEGRAPH_BENCH_BIN) ? CODEGRAPH_BENCH_BIN : 'codegraph';
            const res = await runCmd(bin, ['explore', query], { cwd, env: cgEnv });
            return stripRepoPrefix(res.stdout, cwd).slice(0, 10_000);
          }),
      }),

      cg_impact: tool({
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
          runTracked('cg_impact', input, async (cg) => {
            const depth = Math.min(4, Math.max(1, Math.round(input.depth ?? 2)));
            const files =
              Array.isArray(input.files) && input.files.length > 0
                ? input.files.slice(0, 20).map(sanitizeRelPath)
                : await this.getChangedFiles(cwd);

            const sections = [];

            if (input.symbol) {
              const node = this.resolveSymbolNode(cg, sanitizeSymbolOrPath(input.symbol));
              if (node) {
                const radius = cg.getImpactRadius(node.id, depth);
                const nodes = radius?.nodes instanceof Map ? [...radius.nodes.values()] : [];
                sections.push(
                  `### Symbol Impact Radius: ${formatCgNode(node)} (depth=${depth}, ${nodes.length} impacted nodes)\n` +
                    nodes
                      .slice(0, 30)
                      .map((n) => `- ${formatCgNode(n)}`)
                      .join('\n'),
                );
              } else {
                sections.push(`Symbol "${input.symbol}" not found in graph.`);
              }
            }

            if (files.length > 0) {
              const depLines = [];
              for (const f of files.slice(0, 12)) {
                const dependents = cg.getFileDependents?.(f) ?? [];
                const dependencies = cg.getFileDependencies?.(f) ?? [];
                depLines.push(
                  `- ${f}\n  dependents (${dependents.length}): ${dependents.slice(0, 12).join(', ')}${dependents.length > 12 ? ` (+${dependents.length - 12} more)` : ''}\n  dependencies (${dependencies.length}): ${dependencies.slice(0, 12).join(', ')}${dependencies.length > 12 ? ` (+${dependencies.length - 12} more)` : ''}`,
                );
              }
              sections.push(`### File Dependents & Dependencies\n${depLines.join('\n')}`);

              try {
                const bin = existsSync(CODEGRAPH_BENCH_BIN) ? CODEGRAPH_BENCH_BIN : 'codegraph';
                const aff = await runCmd(
                  bin,
                  ['affected', '--cross-tier', '--json', ...files.slice(0, 20)],
                  { cwd, env: cgEnv },
                );
                const parsed = tryParseJson(aff.stdout);
                const tests = parsed?.affectedTests ?? [];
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
                // optional cross-tier check
              }
            }

            return (sections.join('\n\n') || 'No impact results.').slice(0, MAX_TOOL_OUTPUT_CHARS);
          }),
      }),

      cg_query: tool({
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
          maxResults: z.number().optional().describe('Max results to return (default 25).'),
        }),
        execute: async (input) =>
          runTracked('cg_query', input, async (cg) => {
            const target = sanitizeSymbolOrPath(input.target);
            const limit = Math.min(50, Math.max(1, Math.round(input.maxResults ?? 25)));

            if (input.pattern === 'file_dependents') {
              const rel = sanitizeRelPath(target);
              const deps = cg.getFileDependents?.(rel) ?? [];
              return `file_dependents(${rel}) [${deps.length}]:\n${deps.slice(0, limit).join('\n') || '(none)'}`;
            }
            if (input.pattern === 'file_dependencies') {
              const rel = sanitizeRelPath(target);
              const deps = cg.getFileDependencies?.(rel) ?? [];
              return `file_dependencies(${rel}) [${deps.length}]:\n${deps.slice(0, limit).join('\n') || '(none)'}`;
            }
            if (input.pattern === 'file_summary') {
              const rel = sanitizeRelPath(target);
              const nodes = (cg.getNodesInFile?.(rel) ?? []).filter((n) => n.kind !== 'file');
              return `file_summary(${rel}) [${nodes.length} symbols]:\n${nodes
                .slice(0, limit)
                .map((n) => `- ${formatCgNode(n)}`)
                .join('\n')}`.slice(0, MAX_TOOL_OUTPUT_CHARS);
            }

            const node = this.resolveSymbolNode(cg, target);
            if (!node) {
              return `No symbol found for "${target}". Try cg_search first.`;
            }

            if (input.pattern === 'callers_of') {
              const callers = cg.getCallers?.(node.id) ?? [];
              return `callers_of(${formatCgNode(node)}) [${callers.length}]:\n${
                callers
                  .slice(0, limit)
                  .map((c) => `- ${formatCgNode(c.node ?? c)}`)
                  .join('\n') || '(none)'
              }`.slice(0, MAX_TOOL_OUTPUT_CHARS);
            }
            if (input.pattern === 'callees_of') {
              const callees = cg.getCallees?.(node.id) ?? [];
              return `callees_of(${formatCgNode(node)}) [${callees.length}]:\n${
                callees
                  .slice(0, limit)
                  .map((c) => `- ${formatCgNode(c.node ?? c)}`)
                  .join('\n') || '(none)'
              }`.slice(0, MAX_TOOL_OUTPUT_CHARS);
            }
            if (input.pattern === 'call_sites') {
              const sites = cg.getCallSites?.(node.id) ?? [];
              return `call_sites(${formatCgNode(node)}) [${sites.length}]:\n${JSON.stringify(sites.slice(0, limit), null, 2)}`.slice(
                0,
                MAX_TOOL_OUTPUT_CHARS,
              );
            }
            if (input.pattern === 'type_hierarchy') {
              const h = cg.getTypeHierarchy?.(node.id);
              return `type_hierarchy(${formatCgNode(node)}):\n${JSON.stringify(h, null, 2)}`.slice(
                0,
                MAX_TOOL_OUTPUT_CHARS,
              );
            }
            if (input.pattern === 'path_to') {
              if (!input.to) return 'Tool error (cg_query): "to" is required for path_to.';
              const toNode = this.resolveSymbolNode(cg, sanitizeSymbolOrPath(input.to));
              if (!toNode) return `Destination symbol "${input.to}" not found.`;
              const p = cg.findPath?.(node.id, toNode.id, 6);
              return `path_to(${node.name} -> ${toNode.name}):\n${JSON.stringify(p, null, 2)}`.slice(
                0,
                MAX_TOOL_OUTPUT_CHARS,
              );
            }
            return 'Unsupported pattern.';
          }),
      }),

      cg_search: tool({
        description:
          'Fast in-process symbol search (FTS5) across the entire codebase, returning exact file paths, line ranges, kinds, and signatures.',
        inputSchema: z.object({
          query: z.string().describe('Symbol name or keyword to search.'),
          limit: z.number().optional().describe('Max matches to return (default 15).'),
        }),
        execute: async (input) =>
          runTracked('cg_search', input, async (cg) => {
            const query = sanitizeSymbolOrPath(input.query);
            const limit = Math.min(40, Math.max(1, Math.round(input.limit ?? 15)));
            const hits = cg.searchNodes?.(query, { limit }) ?? [];
            if (hits.length === 0) return `No symbols matching "${query}".`;
            return hits
              .map((h) => `- ${formatCgNode(h.node ?? h)}`)
              .join('\n')
              .slice(0, MAX_TOOL_OUTPUT_CHARS);
          }),
      }),
    };
  }

  async dispose() {
    try {
      this.cg?.close?.();
    } catch {
      // ignore close errors
    }
    this.cg = undefined;
    if (this.builtCwd) {
      await rm(path.join(this.builtCwd, CODEGRAPH_DIR_NAME), { recursive: true, force: true });
      this.builtCwd = undefined;
    }
  }
}

function createVariantHarness({ variant, provider, model, maxTurns, crgSession }) {
  const useSeed = variant === 'crg-seed' || variant === 'crg-hybrid';
  const useTools =
    variant === 'crg-tools' ||
    variant === 'crg-hybrid' ||
    variant === 'crg-tools-forced' ||
    variant === 'codegraph-forced';
  const forcedGraph = variant === 'crg-tools-forced' || variant === 'codegraph-forced';
  const isCodeGraph = variant === 'codegraph-forced';
  const activeGraphToolNames = isCodeGraph ? CODEGRAPH_TOOL_NAMES : GRAPH_TOOL_NAMES;

  const inner = createDetektiveHarness({
    harness: 'detektive',
    provider,
    model,
    agentic: true,
    maxTurns,
    ...(useTools && crgSession
      ? {
          extraTools: (ctx) => crgSession.createExtraTools({ ...ctx, extended: forcedGraph }),
        }
      : {}),
    ...(forcedGraph
      ? {
          prepareStep: ({ stepNumber, maxTurns: callMaxTurns, toolNames }) => {
            const graphOnly = activeGraphToolNames.filter((t) => toolNames.includes(t));
            const graphAndRead = [
              ...graphOnly,
              ...['read_file', 'git_show'].filter((t) => toolNames.includes(t)),
            ];
            // Finder passes (maxTurns >= 8): Turn 0 = graph tools only, Turn 1 = graph + targeted read_file/git_show, Turn 2+ = all tools
            if (callMaxTurns >= 8) {
              if (stepNumber === 0) return { activeTools: graphOnly };
              if (stepNumber === 1) return { activeTools: graphAndRead };
              return undefined;
            }
            // Verifier passes (maxTurns <= 5): Turn 0 = graph + read_file/git_show (no grep yet), Turn 1+ = all tools
            if (stepNumber === 0) return { activeTools: graphAndRead };
            return undefined;
          },
        }
      : {}),
  });

  if (!useSeed && !useTools) {
    return inner;
  }

  const toolsHint =
    'ADDITIONAL GRAPH TOOLS: You also have `graph_impact` (compact upstream blast radius) and `graph_query` (`callers_of`, `callees_of`, `imports_of`, `importers_of`, `tests_for`, `file_summary`, `path_to`) backed by a prebuilt AST graph. Prefer these for fast 1-step structural lookups before broad `grep_search` scans, and confirm findings by reading actual files with `read_file`.';

  const forcedToolsPolicy = isCodeGraph
    ? [
        'MANDATORY CODEGRAPH-FIRST WORKFLOW (ENFORCED BY TOOL GATING):',
        '- Turn 1: ONLY CodeGraph tools are unlocked (`cg_explore`, `cg_impact`, `cg_query`, `cg_search`). Batch your reconnaissance in Turn 1: call `cg_impact` (dependents, dependencies, cross-tier affected tests) and `cg_explore` on the key changed symbols/flows (returns verbatim source, call paths with guard conditions, dynamic-dispatch hops, and blast radius in ONE call), plus `cg_query` (`callers_of`, `callees_of`, `file_dependents`, `file_dependencies`) as needed.',
        '- Turn 2: `read_file` and `git_show` unlock (no `grep_search` yet). Skip re-reading symbols whose full source `cg_explore` already returned; use `read_file(path, startLine, endLine)` only for additional files or exact lines needed.',
        '- Turn 3+: `grep_search` and `list_files` unlock ONLY as a fallback for non-code strings (raw HTTP route paths, config keys, package manifests). Keep using `cg_explore`/`cg_query`/`cg_search` for structural lookups.',
      ].join('\n')
    : [
        'MANDATORY GRAPH-FIRST WORKFLOW (ENFORCED BY TOOL GATING):',
        '- Turn 1: ONLY graph tools are unlocked (`graph_detect_changes`, `graph_impact`, `graph_query`, `graph_search`). Batch your reconnaissance in Turn 1: call `graph_detect_changes` (for risk priorities & test gaps), `graph_impact` (for upstream blast radius), and `graph_query` (`callers_of`, `callees_of`, `imports_of`, `tests_for`) / `graph_search` for key changed symbols and files.',
        '- Turn 2: `read_file` and `git_show` unlock (no `grep_search` yet). Jump directly to exact `startLine`/`endLine` ranges returned by the graph instead of reading whole files from line 1.',
        '- Turn 3+: `grep_search` and `list_files` unlock ONLY as a fallback for non-code strings (HTTP route strings, config keys, manifests) or symbols where `graph_query` reported unresolved calls. Continue using `graph_query`/`graph_search` for structural lookups.',
      ].join('\n');

  async function augmentOptions(opts) {
    let prompt = opts.prompt;
    let system = opts.system;

    if (useSeed && crgSession && opts.cwd) {
      const seedBlock = await crgSession.ensureSeedBlock(opts.cwd);
      const diffIdx = prompt.indexOf('<untrusted_diff');
      if (diffIdx >= 0) {
        prompt = `${prompt.slice(0, diffIdx)}${seedBlock}\n\n${prompt.slice(diffIdx)}`;
      } else {
        prompt = `${seedBlock}\n\n${prompt}`;
      }
    }
    if (forcedGraph && system) {
      const toolListDesc = isCodeGraph
        ? 'You have CodeGraph tools (`cg_explore`, `cg_impact`, `cg_query`, `cg_search`) plus read-only workspace tools (`read_file`, `git_show`, `grep_search`, `list_files`)'
        : 'You have code-graph tools (`graph_detect_changes`, `graph_impact`, `graph_query`, `graph_search`) plus read-only workspace tools (`read_file`, `git_show`, `grep_search`, `list_files`)';
      const hopDesc = isCodeGraph
        ? '`cg_explore`/`cg_query` (or `grep_search` for raw HTTP route strings) and targeted `read_file`'
        : '`graph_query`/`graph_search` (or `grep_search` for HTTP route strings) and targeted `read_file`';
      const traceDesc = isCodeGraph
        ? 'use `cg_explore`, `cg_impact`, and `cg_query` (`callers_of`, `callees_of`, `file_dependents`, `file_dependencies`) to inspect callers, callees, sibling implementations, and tests (falling back to `grep_search` only for non-code strings)'
        : 'use `graph_query` (`callers_of`, `callees_of`, `imports_of`, `tests_for`) and `graph_search` to inspect callers, callees, sibling implementations, and tests (falling back to `grep_search` only for non-code strings or unresolved calls)';
      // Rewrite conflicting "use grep_search" directives so the system prompt is graph-first
      system = system
        .replace(
          /You have read-only workspace tools \(`read_file`, `list_files`, `grep_search`, `git_show`\)/g,
          toolListDesc,
        )
        .replace(/`grep_search` and `read_file`/g, hopDesc)
        .replace(
          /use `grep_search` to inspect callers, sibling implementations, schemas, and tests/g,
          traceDesc,
        );
      system = `${forcedToolsPolicy}\n\n${system}`;
    } else if (useTools && system) {
      system = `${system}\n\n${toolsHint}`;
    }
    return { ...opts, prompt, ...(system !== undefined ? { system } : {}) };
  }

  return {
    info: inner.info,
    config: inner.config,
    async text(opts) {
      return inner.text(await augmentOptions(opts));
    },
    async object(opts) {
      return inner.object(await augmentOptions(opts));
    },
    async dispose() {
      await inner.dispose?.();
    },
  };
}

async function loadBaselineRow(baselineDir, checkouts) {
  const findingsDir = path.join(baselineDir, 'findings');
  const metaDir = path.join(baselineDir, 'meta');
  const judgePath = path.join(baselineDir, 'scoring', 'results.json');
  if (!existsSync(findingsDir)) {
    throw new Error(`Baseline directory has no findings/: ${baselineDir}`);
  }
  const agg = {
    variant: `${path.basename(baselineDir)} (saved baseline)`,
    findingsPosted: 0,
    candidatesGenerated: 0,
    candidatesVerified: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    llmCalls: 0,
    toolCalls: 0,
    graphToolCalls: 0,
    crgBuildMs: 0,
    durationMs: 0,
    judge: existsSync(judgePath) ? JSON.parse(await readFile(judgePath, 'utf8')) : null,
  };
  for (const { task } of checkouts) {
    const key = prKeyFor(task);
    const fPath = path.join(findingsDir, `${key}.json`);
    const mPath = path.join(metaDir, `${key}.meta.json`);
    if (!existsSync(fPath)) continue;
    const cached = JSON.parse(await readFile(fPath, 'utf8'));
    const meta = existsSync(mPath) ? JSON.parse(await readFile(mPath, 'utf8')) : null;
    const posted = cached.findings?.length ?? 0;
    agg.findingsPosted += posted;
    agg.candidatesGenerated += meta?.candidatesGenerated ?? posted;
    agg.candidatesVerified += meta?.candidatesKeptByVerifier ?? posted;
    agg.inputTokens += cached.usage?.prompt_tokens ?? 0;
    agg.outputTokens += cached.usage?.completion_tokens ?? 0;
    agg.totalTokens += cached.usage?.total_tokens ?? 0;
    agg.llmCalls += meta?.llmCalls ?? 0;
    agg.toolCalls += meta?.toolCalls ?? 0;
    agg.durationMs += cached.usage?.time_in_ms ?? 0;
  }
  return agg;
}

async function runPool(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIdx = 0;
  const limit = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (nextIdx < items.length) {
        const idx = nextIdx;
        nextIdx += 1;
        results[idx] = await worker(items[idx], idx);
      }
    }),
  );
  return results;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  await ensureReviewBenchRepo(args.reviewbenchDir);

  const testTasks = JSON.parse(
    await readFile(path.join(args.reviewbenchDir, 'corpus', 'test', 'test.json'), 'utf8'),
  );
  const selectedTasks = args.prs.map((idx) => {
    const task = testTasks[idx];
    if (!task) {
      throw new Error(`Invalid PR index ${idx} (corpus/test has ${testTasks.length} tasks).`);
    }
    return { idx, task };
  });

  console.log(`\n=== Detektive × code-review-graph (CRG) ReviewBench Benchmark ===`);
  console.log(`Repo root:   ${REPO_ROOT}`);
  console.log(
    `PRs (${selectedTasks.length}):     ${selectedTasks.map(({ idx, task }) => `[${idx}] ${task.nwo}#${task.pr_number} (${task.language})`).join(', ')}`,
  );
  console.log(`Variants:    ${args.variants.join(', ')}`);

  const checkouts = [];
  for (const { idx, task } of selectedTasks) {
    const repoDir = await checkoutPrFromMirror(task, args.repoCacheDir);
    checkouts.push({ idx, task, repoDir });
  }

  if (args.dryRun) {
    const dryCodeGraph = args.variants.includes('codegraph-forced');
    console.log(
      `\n[dry-run] Verifying ${dryCodeGraph ? '@colbymchenry/codegraph' : 'CRG'} build and live tools...\n`,
    );
    for (const { idx, task, repoDir } of checkouts) {
      const ws = await prepareReviewWorkspace({ cwd: repoDir, base: task.base, head: task.head });
      if (dryCodeGraph) {
        const cgSession = new CodeGraphSession({ baseSha: ws.mergeBase });
        try {
          const diff = await collectDiff(ws);
          const tools = cgSession.createExtraTools({ cwd: ws.reviewCwd });
          const impactOut = await tools.cg_impact.execute({ depth: 2 });
          const firstFile = diff.files.find((f) => f.status !== 'deleted')?.path;
          const queryOut = firstFile
            ? await tools.cg_query.execute({ pattern: 'file_summary', target: firstFile })
            : '[no non-deleted files]';
          const searchOut = await tools.cg_search.execute({ query: 'Query', limit: 5 });
          const exploreOut = await tools.cg_explore.execute({
            query: firstFile ?? 'Query',
          });
          console.log(`--- [${idx}] ${task.nwo}#${task.pr_number} (CodeGraph) ---`);
          console.log(`  CodeGraph in-proc build: ${cgSession.buildMs}ms`);
          console.log(
            `  cg_impact (${impactOut.length} chars): ${impactOut.slice(0, 180).replace(/\n/g, ' ')}`,
          );
          console.log(
            `  cg_query(file_summary, ${firstFile}) (${queryOut.length} chars): ${queryOut.slice(0, 180).replace(/\n/g, ' ')}`,
          );
          console.log(
            `  cg_search("Query") (${searchOut.length} chars): ${searchOut.slice(0, 180).replace(/\n/g, ' ')}`,
          );
          console.log(
            `  cg_explore (${exploreOut.length} chars): ${exploreOut.slice(0, 180).replace(/\n/g, ' ')}\n`,
          );
        } finally {
          await cgSession.dispose();
          await ws.dispose();
        }
        continue;
      }

      const crg = new CrgSession({ baseSha: ws.mergeBase, crgPython: args.crgPython });
      try {
        const diff = await collectDiff(ws);
        const seed = await crg.ensureSeedBlock(ws.reviewCwd);
        const tools = crg.createExtraTools({ cwd: ws.reviewCwd, extended: true });
        const detectOut = await tools.graph_detect_changes.execute({});
        const impactOut = await tools.graph_impact.execute({ depth: 2, maxFiles: 10 });
        const firstFile = diff.files.find((f) => f.status !== 'deleted')?.path;
        const queryOut = firstFile
          ? await tools.graph_query.execute({ pattern: 'imports_of', target: firstFile })
          : '[no non-deleted files]';
        const searchOut = await tools.graph_search.execute({ query: 'Query', limit: 5 });
        console.log(`--- [${idx}] ${task.nwo}#${task.pr_number} ---`);
        console.log(
          `  CRG build: ${crg.buildMs}ms | seed prep: ${crg.seedMs}ms | seed size: ${seed.length} chars (~${Math.round(seed.length / 4)} tok)`,
        );
        console.log(`  Seed preview:\n${seed.slice(0, 700)}\n  ...`);
        console.log(
          `  graph_detect_changes output (${detectOut.length} chars): ${detectOut.slice(0, 180).replace(/\n/g, ' ')}`,
        );
        console.log(
          `  graph_impact output (${impactOut.length} chars): ${impactOut.slice(0, 180).replace(/\n/g, ' ')}`,
        );
        console.log(
          `  graph_query(imports_of, ${firstFile}) output (${queryOut.length} chars): ${queryOut.slice(0, 180).replace(/\n/g, ' ')}`,
        );
        console.log(
          `  graph_search("Query") output (${searchOut.length} chars): ${searchOut.slice(0, 180).replace(/\n/g, ' ')}\n`,
        );
      } finally {
        await crg.dispose();
        await ws.dispose();
      }
    }
    console.log('[dry-run] All graph paths verified cleanly (0 LLM calls).');
    return;
  }

  // Sync Google env var aliases for Vercel AI SDK + ReviewBench pi judge
  if (
    args.provider === 'google' &&
    !process.env['GOOGLE_GENERATIVE_AI_API_KEY'] &&
    process.env['GEMINI_API_KEY']
  ) {
    process.env['GOOGLE_GENERATIVE_AI_API_KEY'] = process.env['GEMINI_API_KEY'];
  }
  const judgeProvider = args.judgeProvider ?? args.provider;
  const judgeModel = args.judgeModel ?? args.model;
  if (
    judgeProvider === 'google' &&
    !process.env['GEMINI_API_KEY'] &&
    process.env['GOOGLE_GENERATIVE_AI_API_KEY']
  ) {
    process.env['GEMINI_API_KEY'] = process.env['GOOGLE_GENERATIVE_AI_API_KEY'];
  }

  const requiredEnv =
    args.provider === 'google'
      ? 'GOOGLE_GENERATIVE_AI_API_KEY'
      : args.provider === 'anthropic'
        ? 'ANTHROPIC_API_KEY'
        : 'OPENAI_API_KEY';
  if (!process.env[requiredEnv]) {
    throw new Error(
      `Missing API key: export ${requiredEnv} (or GEMINI_API_KEY for Google) before running.`,
    );
  }

  console.log(`Reviewer:    harness=${args.harness} provider=${args.provider} model=${args.model}`);
  console.log(`Judge:       ${args.skipJudge ? '(skipped)' : `${judgeProvider}/${judgeModel}`}`);
  console.log(
    `Budget:      ${args.budget} | Confidence: ${args.confidence} | Max turns: ${args.maxTurns} | Concurrency: variants=${args.concurrency}, prs=${args.prConcurrency}`,
  );
  console.log(`Output dir:  ${args.outDir}\n`);

  await mkdir(args.outDir, { recursive: true });

  let judgeEnv = {
    ...process.env,
    REVIEW_BENCH_JUDGE_TIMEOUT_MS: process.env['REVIEW_BENCH_JUDGE_TIMEOUT_MS'] ?? '1800000',
  };
  if (!args.skipJudge) {
    await ensureReviewBenchDeps(args.reviewbenchDir);
    const customPiDir = await prepareJudgePiDir(
      args.reviewbenchDir,
      args.outDir,
      judgeProvider,
      judgeModel,
      judgeEnv,
    );
    if (customPiDir) {
      judgeEnv = { ...judgeEnv, PI_CODING_AGENT_DIR: customPiDir };
    }
  }

  const variantStats = [];
  if (args.baselineDir) {
    variantStats.push(await loadBaselineRow(args.baselineDir, checkouts));
  }

  const runSingleVariant = async (variant) => {
    const varDir = path.join(args.outDir, variant);
    const findingsDir = path.join(varDir, 'findings');
    const metaDir = path.join(varDir, 'meta');
    const scoringDir = path.join(varDir, 'scoring');
    await mkdir(findingsDir, { recursive: true });
    await mkdir(metaDir, { recursive: true });
    await mkdir(scoringDir, { recursive: true });

    const agg = {
      variant,
      findingsPosted: 0,
      candidatesGenerated: 0,
      candidatesVerified: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      llmCalls: 0,
      toolCalls: 0,
      graphToolCalls: 0,
      crgBuildMs: 0,
      durationMs: 0,
      judge: null,
    };

    await runPool(checkouts, args.prConcurrency, async ({ idx, task, repoDir }) => {
      const key = prKeyFor(task);
      const tag = `${variant} #${task.pr_number}`;
      const outPath = path.join(findingsDir, `${key}.json`);
      const metaPath = path.join(metaDir, `${key}.meta.json`);

      if (existsSync(outPath)) {
        const cached = JSON.parse(await readFile(outPath, 'utf8'));
        const meta = existsSync(metaPath) ? JSON.parse(await readFile(metaPath, 'utf8')) : null;
        const posted = cached.findings?.length ?? 0;
        agg.findingsPosted += posted;
        agg.candidatesGenerated += meta?.candidatesGenerated ?? posted;
        agg.candidatesVerified += meta?.candidatesKeptByVerifier ?? posted;
        agg.inputTokens += cached.usage?.prompt_tokens ?? 0;
        agg.outputTokens += cached.usage?.completion_tokens ?? 0;
        agg.totalTokens += cached.usage?.total_tokens ?? 0;
        agg.llmCalls += meta?.llmCalls ?? 0;
        agg.toolCalls += meta?.toolCalls ?? 0;
        agg.graphToolCalls += meta?.graphToolCalls ?? 0;
        agg.crgBuildMs += meta?.crgBuildMs ?? 0;
        agg.durationMs += cached.usage?.time_in_ms ?? 0;
        console.log(
          `[resume] [${tag}] pr=[${idx}] ${task.nwo}#${task.pr_number} (posted=${posted}, tok=${cached.usage?.total_tokens ?? 0})`,
        );
        return;
      }

      console.log(`[run] [${tag}] pr=[${idx}] ${task.nwo}#${task.pr_number}...`);
      const crgSession =
        variant === 'detektive'
          ? undefined
          : variant === 'codegraph-forced'
            ? new CodeGraphSession({ baseSha: task.base })
            : new CrgSession({ baseSha: task.base, crgPython: args.crgPython });
      const harness = createVariantHarness({
        variant,
        provider: args.provider,
        model: args.model,
        maxTurns: args.maxTurns,
        crgSession,
      });

      let prToolCount = 0;
      try {
        const out = await runReviewEngine({
          cwd: repoDir,
          base: task.base,
          head: task.head,
          harness,
          mode: 'lenient',
          repo: task.nwo,
          pr: task.pr_number,
          prTitle: task.title,
          prBody: task.body,
          budget: args.budget,
          confidenceFloor: args.confidence,
          maxTurns: args.maxTurns,
          onEvent: (ev) => {
            if (ev.type === 'status') {
              console.log(`      [${tag}] ${ev.message}`);
            } else if (ev.type === 'tool-start') {
              prToolCount += 1;
              const target =
                ev.input && typeof ev.input === 'object'
                  ? (ev.input.path ?? ev.input.target ?? ev.input.pattern ?? ev.input.dir ?? '')
                  : '';
              console.log(
                `      [${tag} tool #${prToolCount}] ${ev.tool}${target ? ` ${String(target).slice(0, 70)}` : ''}`,
              );
            }
          },
        });

        const crgBuildMs = (crgSession?.buildMs ?? 0) + (crgSession?.seedMs ?? 0);
        const graphToolCalls = crgSession?.graphToolCalls ?? 0;

        agg.findingsPosted += out.result.metrics.posted;
        agg.candidatesGenerated += out.candidatesGenerated;
        agg.candidatesVerified += out.candidatesKeptByVerifier;
        agg.inputTokens += out.usage.inputTokens;
        agg.outputTokens += out.usage.outputTokens;
        agg.totalTokens += out.usage.totalTokens;
        agg.llmCalls += out.usage.llmCalls;
        agg.toolCalls += out.usage.toolCalls;
        agg.graphToolCalls += graphToolCalls;
        agg.crgBuildMs += crgBuildMs;
        agg.durationMs += out.durationMs;

        const rbPayload = toReviewBenchOutput(out.result, {
          agentName: `detektive-${variant}`,
          pr: {
            repo: task.repo,
            pr_number: task.pr_number,
            base: task.base,
            head: task.head,
            nwo: task.nwo,
            title: task.title,
            body: task.body,
          },
          usage: out.usage,
          durationMs: out.durationMs,
        });

        await writeFile(outPath, `${JSON.stringify(rbPayload, null, 2)}\n`, 'utf8');
        await writeFile(
          metaPath,
          `${JSON.stringify(
            {
              variant,
              candidatesGenerated: out.candidatesGenerated,
              candidatesKeptByVerifier: out.candidatesKeptByVerifier,
              llmCalls: out.usage.llmCalls,
              toolCalls: out.usage.toolCalls,
              graphToolCalls,
              crgBuildMs,
              durationMs: out.durationMs,
            },
            null,
            2,
          )}\n`,
          'utf8',
        );

        console.log(
          `      [${tag}] DONE cand=${out.candidatesGenerated} verified=${out.candidatesKeptByVerifier} ` +
            `posted=${out.result.metrics.posted} tok=${out.usage.totalTokens} ` +
            `tools=${out.usage.toolCalls} (graph=${graphToolCalls}) ` +
            `crgPrep=${(crgBuildMs / 1000).toFixed(1)}s time=${(out.durationMs / 1000).toFixed(1)}s`,
        );
      } finally {
        await harness.dispose?.();
        await crgSession?.dispose();
      }
    });

    if (!args.skipJudge) {
      const judgeOutPath = path.join(scoringDir, 'results.json');
      if (existsSync(judgeOutPath)) {
        console.log(`[resume] [${variant}] Using cached judge results`);
        agg.judge = JSON.parse(await readFile(judgeOutPath, 'utf8'));
      } else {
        // Isolate judge repo checkouts per variant so concurrent judges never collide on git locks
        const variantJudgeRepoDir =
          args.concurrency > 1
            ? path.join(args.outDir, '.judge-repos', variant)
            : path.join(args.reviewbenchDir, '.judge-repos');
        console.log(
          `[judge] [${variant}] Scoring with ReviewBench judge (${judgeProvider}/${judgeModel})...`,
        );
        await runCmdStreaming(
          'npm',
          [
            'run',
            'judge',
            '--',
            '--candidate',
            findingsDir,
            '--provider',
            judgeProvider,
            '--model',
            judgeModel,
            '--output',
            judgeOutPath,
            '--repo-dir',
            variantJudgeRepoDir,
            '--allow-empty',
          ],
          { cwd: args.reviewbenchDir, env: judgeEnv },
        );
        agg.judge = JSON.parse(await readFile(judgeOutPath, 'utf8'));
      }
    }

    return agg;
  };

  const completedVariants = await runPool(args.variants, args.concurrency, runSingleVariant);
  variantStats.push(...completedVariants);

  const rows = variantStats.map((s) => {
    const macro = s.judge?.macro?.overall;
    const hi = s.judge?.macro?.by_severity?.high;
    const gp = macro?.grounded_precision ?? null;
    const gr = macro?.grounded_recall ?? null;
    const ap = macro?.augmented_precision ?? null;
    const ar = macro?.augmented_recall ?? null;
    return {
      variant: s.variant,
      cand: s.candidatesGenerated,
      posted: s.findingsPosted,
      gp,
      gr,
      gf1: f1(gp, gr),
      ap,
      ar,
      af1: f1(ap, ar),
      highF1: f1(hi?.grounded_precision ?? null, hi?.grounded_recall ?? null),
      calls: s.llmCalls,
      tools: s.toolCalls,
      graphTools: s.graphToolCalls,
      tokens: s.totalTokens,
      crgSec: (s.crgBuildMs / 1000).toFixed(1),
      sec: (s.durationMs / 1000).toFixed(1),
    };
  });

  const mdLines = [
    `# Detektive × code-review-graph ReviewBench Comparison`,
    ``,
    `- **PRs:** ${selectedTasks.map(({ idx, task }) => `[${idx}] ${task.nwo}#${task.pr_number} (${task.language})`).join(', ')}`,
    `- **Reviewer:** \`${args.harness}\` (${args.provider}/${args.model})`,
    `- **Judge:** ${args.skipJudge ? '_skipped_' : `${judgeProvider}/${judgeModel}`}`,
    ``,
    `| Variant | Cand→Posted | Grounded P / R / F1 | Augmented P / R / F1 | High-Sev F1 | Tools (Graph) | Tokens | CRG Prep | Wall Time |`,
    `|---|---:|---:|---:|---:|---:|---:|---:|---:|`,
    ...rows.map(
      (r) =>
        `| \`${r.variant}\` | ${r.cand} → ${r.posted} | ${fmtPct(r.gp)} / ${fmtPct(r.gr)} / **${fmtPct(r.gf1)}** | ${fmtPct(r.ap)} / ${fmtPct(r.ar)} / **${fmtPct(r.af1)}** | **${fmtPct(r.highF1)}** | ${r.tools} (${r.graphTools}) | ${r.tokens} | ${r.crgSec}s | ${r.sec}s |`,
    ),
    ``,
  ];

  const reportMd = mdLines.join('\n');
  await writeFile(path.join(args.outDir, 'report.md'), reportMd, 'utf8');
  await writeFile(
    path.join(args.outDir, 'summary.json'),
    `${JSON.stringify(
      {
        args,
        selectedTasks: selectedTasks.map((x) => `${x.task.nwo}#${x.task.pr_number}`),
        rows,
        variantStats,
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  console.log(`\n${reportMd}`);
  console.log(`Saved full report to ${path.join(args.outDir, 'report.md')}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
  process.exit(1);
});
