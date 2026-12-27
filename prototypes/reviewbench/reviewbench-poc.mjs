#!/usr/bin/env node
/**
 * ReviewBench multi-strategy POC runner & scorer for Detektive.
 *
 * Clones ReviewBench (into `$TMPDIR/detektive-reviewbench/reviewbench` by default), checks out
 * 2 real-world PRs from ReviewBench's frozen mirrors, runs each review strategy
 * via `@detektive/engine`, writes ReviewBench-normalized findings JSON, scores
 * each strategy with ReviewBench's official `npm run judge`, and prints a
 * side-by-side comparison table.
 *
 * Usage:
 *   export ANTHROPIC_API_KEY=... # or OPENAI_API_KEY / GOOGLE_GENERATIVE_AI_API_KEY
 *   node prototypes/reviewbench/reviewbench-poc.mjs --provider google --model gemini-4-neon
 *
 * Resume an interrupted run without re-running completed PRs/strategies:
 *   node prototypes/reviewbench/reviewbench-poc.mjs --provider google --model gemini-4-neon \
 *     --out-dir <existing-run-dir>
 *
 * Dry-run (verifies ReviewBench fetch + Stage 1 git/diff prep with 0 LLM calls):
 *   node prototypes/reviewbench/reviewbench-poc.mjs --dry-run
 */
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  collectCommitIntents,
  collectDiff,
  planReviewSlices,
  prepareReviewWorkspace,
  runReviewEngine,
  toReviewBenchOutput,
} from '../../packages/engine/dist/index.js';
import {
  isPrototypeStrategy,
  PROTOTYPE_STRATEGIES,
  runPrototypeStrategy,
} from '../../packages/engine/dist/prototypes/index.js';
import { createHarness } from '../../packages/llm/dist/index.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

const DEFAULT_STRATEGIES = ['detektive'];
const ALL_VALID_STRATEGIES = ['detektive', ...PROTOTYPE_STRATEGIES];

// Default 2 diverse test-set PRs:
//   6 = brianc/node-postgres#3650 (JavaScript, +557/-11, 6 files, 11 golden TPs)
//   8 = brexhq/CrabTrap#15        (Go,         +273/-51, 9 files, 15 golden TPs)
const DEFAULT_PR_INDICES = [6, 8];

const JUDGE_API_KEY_ENV = {
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  google: 'GEMINI_API_KEY',
  deepseek: 'DEEPSEEK_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
};

const BENCH_TEMP_ROOT =
  process.env['DETEKTIVE_BENCH_TMP'] ?? path.join(os.tmpdir(), 'detektive-reviewbench');

function parseArgs(argv) {
  const args = {
    prs: DEFAULT_PR_INDICES,
    strategies: DEFAULT_STRATEGIES,
    harness: 'detektive',
    provider: undefined,
    model: undefined,
    judgeProvider: undefined,
    judgeModel: undefined,
    reviewbenchDir: path.join(BENCH_TEMP_ROOT, 'reviewbench'),
    repoCacheDir: path.join(BENCH_TEMP_ROOT, 'reviewbench-repos'),
    outDir: path.join(BENCH_TEMP_ROOT, 'runs', new Date().toISOString().replace(/[:.]/g, '-')),
    budget: 12,
    confidence: 0.7,
    maxTurns: 10,
    label: undefined,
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
          .filter((n) => Number.isFinite(n));
        i += 1;
        break;
      case '--strategies':
        args.strategies = next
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
      case '--label':
        args.label = next;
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
        throw new Error(`Unknown argument: ${flag}. Run with --help for usage.`);
    }
  }

  for (const s of args.strategies) {
    if (s !== 'detektive' && !isPrototypeStrategy(s)) {
      throw new Error(
        `Unknown strategy "${s}". Valid strategies: ${ALL_VALID_STRATEGIES.join(', ')}`,
      );
    }
  }

  return args;
}

function printHelp() {
  console.log(`Detektive ReviewBench Multi-Strategy POC

Options:
  --prs <csv>               Indices into ReviewBench corpus/test/test.json (default: 6,8)
  --strategies <csv>        Comma-separated strategy names (default: all 7 strategies)
  --harness <name>          detektive | opencode | claudecode (default: detektive)
  --provider <name>         anthropic | openai | google (auto-detected from env if omitted)
  --model <id>              Reviewer model ID
  --judge-provider <name>   ReviewBench judge provider (defaults to --provider)
  --judge-model <id>        ReviewBench judge model ID (defaults to --model)
  --budget <n>              Max posted findings per PR (default: 12)
  --confidence <n>          Confidence floor 0..1 (default: 0.7)
  --max-turns <n>           Max tool turns for agentic strategies (default: 10)
  --reviewbench-dir <dir>   Local ReviewBench clone path (default: $TMPDIR/detektive-reviewbench/reviewbench)
  --out-dir <dir>           Output directory (pass existing dir to resume completed PRs/scores)
  --skip-judge              Produce findings only; skip ReviewBench npm run judge
  --dry-run                 Clone mirrors & run Stage 1 diff prep only (0 LLM calls)
`);
}

function detectProviderFromEnv() {
  if (process.env['ANTHROPIC_API_KEY'])
    return { provider: 'anthropic', model: 'claude-sonnet-4-5' };
  if (process.env['OPENAI_API_KEY']) return { provider: 'openai', model: 'gpt-4.1' };
  if (process.env['GOOGLE_GENERATIVE_AI_API_KEY'] || process.env['GEMINI_API_KEY']) {
    if (!process.env['GOOGLE_GENERATIVE_AI_API_KEY'] && process.env['GEMINI_API_KEY']) {
      process.env['GOOGLE_GENERATIVE_AI_API_KEY'] = process.env['GEMINI_API_KEY'];
    }
    return { provider: 'google', model: 'gemini-2.5-pro' };
  }
  return undefined;
}

async function runCmd(cmd, args, opts = {}) {
  const { stdout, stderr } = await execFileAsync(cmd, args, {
    maxBuffer: 16 * 1024 * 1024,
    ...opts,
  });
  return { stdout: stdout.trim(), stderr: stderr.trim() };
}

function runCmdStreaming(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      stdio: 'inherit',
      ...opts,
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`Command failed (exit ${code}): ${cmd} ${args.join(' ')}`));
      }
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

/**
 * Ensure the requested judge model is known to ReviewBench's bundled `pi` registry.
 * If the model is newer than the bundled registry (e.g. `gemini-4-neon`, `claude-sonnet-5`),
 * writes a minimal `models.json` under `<outDir>/.judge-pi` and returns its path for
 * `PI_CODING_AGENT_DIR`.
 */
async function prepareJudgePiDir(reviewbenchDir, outDir, judgeProvider, judgeModel, env) {
  try {
    const { stdout } = await runCmd('npx', ['pi', '--list-models'], {
      cwd: reviewbenchDir,
      env,
    });
    const hasExactModel = stdout.split(/\r?\n/).some((line) => {
      const parts = line.trim().split(/\s+/);
      return parts[0] === judgeProvider && parts[1] === judgeModel;
    });
    if (hasExactModel) {
      return undefined;
    }
  } catch {
    // Fall through to creating custom models.json
  }

  const apiKeyEnv = JUDGE_API_KEY_ENV[judgeProvider];
  if (!apiKeyEnv) {
    return undefined;
  }

  const piDir = path.join(outDir, '.judge-pi');
  await mkdir(piDir, { recursive: true });
  const modelsJson = {
    providers: {
      [judgeProvider]: {
        apiKey: apiKeyEnv,
        models: [
          {
            id: judgeModel,
            reasoning: true,
            contextWindow: 1_000_000,
            maxTokens: 65_536,
          },
        ],
      },
    },
  };
  await writeFile(
    path.join(piDir, 'models.json'),
    `${JSON.stringify(modelsJson, null, 2)}\n`,
    'utf8',
  );
  console.log(
    `[judge] Registered custom model ${judgeProvider}/${judgeModel} via PI_CODING_AGENT_DIR=${piDir}`,
  );
  return piDir;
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
      // fetch from mirror first, fall back to upstream
    }
    try {
      await runCmd('git', ['fetch', '--no-tags', 'mirror', sha], { cwd: repoDir });
      return;
    } catch {
      await runCmd('git', ['fetch', '--no-tags', 'upstream', sha], { cwd: repoDir });
    }
  }

  await ensureCommit(task.base);
  await ensureCommit(task.head);
  await runCmd('git', ['checkout', '--force', '--detach', task.head], { cwd: repoDir });

  return repoDir;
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

function prKeyFor(task) {
  return `${task.nwo.replace('/', '_')}_${task.pr_number}-${task.head.slice(0, 8)}`;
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

  console.log(`\n=== Detektive × ReviewBench POC ===`);
  console.log(`Repo root:   ${REPO_ROOT}`);
  console.log(
    `PRs (${selectedTasks.length}):     ${selectedTasks.map(({ idx, task }) => `[${idx}] ${task.nwo}#${task.pr_number} (${task.language})`).join(', ')}`,
  );
  console.log(`Strategies:  ${args.strategies.join(', ')}`);

  // Checkout frozen mirror commits for each PR
  const checkouts = [];
  for (const { idx, task } of selectedTasks) {
    const repoDir = await checkoutPrFromMirror(task, args.repoCacheDir);
    checkouts.push({ idx, task, repoDir });
  }

  if (args.dryRun) {
    console.log('\n[dry-run] Running Stage 1 deterministic git/diff prep across selected PRs...\n');
    for (const { idx, task, repoDir } of checkouts) {
      const ws = await prepareReviewWorkspace({ cwd: repoDir, base: task.base, head: task.head });
      try {
        const diff = await collectDiff(ws);
        const commits = await collectCommitIntents(ws.repoRoot, ws.mergeBase, ws.headSha);
        const plan = planReviewSlices(diff, commits);
        console.log(
          `  [${idx}] ${task.nwo}#${task.pr_number}: ` +
            `files=${diff.files.length} omitted=${diff.omittedFiles.length} ` +
            `+${diff.totalAdditions}/-${diff.totalDeletions} ` +
            `tier=${plan.tier} slices=${plan.slices.length} ~${plan.totalEstimatedTokens} tok`,
        );
      } finally {
        await ws.dispose();
      }
    }
    console.log('\n[dry-run] Complete. Ready to run live strategies once an API key is exported.');
    return;
  }

  const detected = detectProviderFromEnv();
  const provider = args.provider ?? detected?.provider;
  const model = args.model ?? detected?.model;
  if (args.harness === 'detektive' && (!provider || !model)) {
    throw new Error(
      'No provider/model configured and no API key found in environment. ' +
        'Export ANTHROPIC_API_KEY, OPENAI_API_KEY, or GOOGLE_GENERATIVE_AI_API_KEY (or pass --provider / --model).',
    );
  }

  // Ensure both Google env var names are populated for Vercel AI SDK + ReviewBench pi
  if (
    provider === 'google' &&
    !process.env['GOOGLE_GENERATIVE_AI_API_KEY'] &&
    process.env['GEMINI_API_KEY']
  ) {
    process.env['GOOGLE_GENERATIVE_AI_API_KEY'] = process.env['GEMINI_API_KEY'];
  }

  const judgeProvider = args.judgeProvider ?? provider;
  const judgeModel = args.judgeModel ?? model;
  if (
    judgeProvider === 'google' &&
    !process.env['GEMINI_API_KEY'] &&
    process.env['GOOGLE_GENERATIVE_AI_API_KEY']
  ) {
    process.env['GEMINI_API_KEY'] = process.env['GOOGLE_GENERATIVE_AI_API_KEY'];
  }

  console.log(
    `Reviewer:    harness=${args.harness} provider=${provider ?? 'default'} model=${model ?? 'default'}`,
  );
  if (!args.skipJudge) {
    console.log(`Judge:       provider=${judgeProvider} model=${judgeModel}`);
  }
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

  const strategyStats = [];

  for (const strategy of args.strategies) {
    const dirName = args.label && args.strategies.length === 1 ? args.label : strategy;
    const stratDir = path.join(args.outDir, dirName);
    const findingsDir = path.join(stratDir, 'findings');
    const metaDir = path.join(stratDir, 'meta');
    const scoringDir = path.join(stratDir, 'scoring');
    await mkdir(findingsDir, { recursive: true });
    await mkdir(metaDir, { recursive: true });
    await mkdir(scoringDir, { recursive: true });

    const isAgentic = strategy === 'detektive' || strategy.startsWith('agentic-');
    const harness = createHarness(
      args.harness === 'detektive'
        ? {
            harness: 'detektive',
            provider,
            model,
            agentic: isAgentic,
            maxTurns: args.maxTurns,
          }
        : {
            harness: args.harness,
            ...(provider ? { provider } : {}),
            ...(model ? { model } : {}),
            permissionMode: 'read-only',
            maxTurns: args.maxTurns,
          },
    );

    const agg = {
      strategy,
      findingsPosted: 0,
      candidatesGenerated: 0,
      candidatesVerified: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      llmCalls: 0,
      toolCalls: 0,
      durationMs: 0,
      judge: null,
    };

    try {
      for (const { idx, task, repoDir } of checkouts) {
        const key = prKeyFor(task);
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
          agg.llmCalls += meta?.llmCalls ?? 1;
          agg.toolCalls += meta?.toolCalls ?? 0;
          agg.durationMs += cached.usage?.time_in_ms ?? 0;
          console.log(
            `[resume] strategy=${strategy} pr=[${idx}] ${task.nwo}#${task.pr_number} ` +
              `(cached: posted=${posted} tok=${cached.usage?.total_tokens ?? 0})`,
          );
          continue;
        }

        console.log(`[run] strategy=${dirName} pr=[${idx}] ${task.nwo}#${task.pr_number}...`);
        let prToolCount = 0;
        const sharedOpts = {
          cwd: repoDir,
          base: task.base,
          head: task.head,
          harness,
          repo: task.nwo,
          pr: task.pr_number,
          prTitle: task.title,
          prBody: task.body,
          budget: args.budget,
          confidenceFloor: args.confidence,
          maxTurns: args.maxTurns,
          onEvent: (ev) => {
            if (ev.type === 'status') {
              console.log(`      [status] ${ev.message}`);
            } else if (ev.type === 'tool-start') {
              prToolCount += 1;
              const target =
                ev.input && typeof ev.input === 'object'
                  ? (ev.input.path ?? ev.input.pattern ?? ev.input.dir ?? '')
                  : '';
              console.log(
                `      [tool #${prToolCount}] ${ev.tool}${target ? ` ${String(target).slice(0, 70)}` : ''}`,
              );
            }
          },
        };
        const out =
          strategy === 'detektive'
            ? await runReviewEngine({ ...sharedOpts, mode: 'lenient' })
            : await runPrototypeStrategy({ ...sharedOpts, strategy });

        agg.findingsPosted += out.result.metrics.posted;
        agg.candidatesGenerated += out.candidatesGenerated;
        agg.candidatesVerified += out.candidatesKeptByVerifier;
        agg.inputTokens += out.usage.inputTokens;
        agg.outputTokens += out.usage.outputTokens;
        agg.totalTokens += out.usage.totalTokens;
        agg.llmCalls += out.usage.llmCalls;
        agg.toolCalls += out.usage.toolCalls;
        agg.durationMs += out.durationMs;

        const rbPayload = toReviewBenchOutput(out.result, {
          agentName: `detektive-${strategy}`,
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
              candidatesGenerated: out.candidatesGenerated,
              candidatesKeptByVerifier: out.candidatesKeptByVerifier,
              llmCalls: out.usage.llmCalls,
              toolCalls: out.usage.toolCalls,
            },
            null,
            2,
          )}\n`,
          'utf8',
        );
        console.log(
          `      cand=${out.candidatesGenerated} verified=${out.candidatesKeptByVerifier} ` +
            `posted=${out.result.metrics.posted} tok=${out.usage.totalTokens} ` +
            `tools=${out.usage.toolCalls} time=${(out.durationMs / 1000).toFixed(1)}s`,
        );
      }
    } finally {
      await harness.dispose?.();
    }

    if (!args.skipJudge) {
      const judgeOutPath = path.join(scoringDir, 'results.json');
      if (existsSync(judgeOutPath)) {
        console.log(`[resume] Using cached judge results for strategy=${strategy}`);
        agg.judge = JSON.parse(await readFile(judgeOutPath, 'utf8'));
      } else {
        console.log(
          `[judge] Scoring strategy=${strategy} with ReviewBench judge (${judgeProvider}/${judgeModel})...`,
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
            path.join(args.reviewbenchDir, '.judge-repos'),
            '--allow-empty',
          ],
          { cwd: args.reviewbenchDir, env: judgeEnv },
        );
        agg.judge = JSON.parse(await readFile(judgeOutPath, 'utf8'));
      }
    }

    strategyStats.push(agg);
  }

  // Build comparison table
  const rows = strategyStats.map((s) => {
    const macro = s.judge?.macro?.overall;
    const micro = s.judge?.micro?.overall;
    const gp = macro?.grounded_precision ?? null;
    const gr = macro?.grounded_recall ?? null;
    const gf1 = f1(gp, gr);
    const ap = macro?.augmented_precision ?? null;
    const ar = macro?.augmented_recall ?? null;
    const af1 = f1(ap, ar);
    return {
      strategy: s.strategy,
      posted: s.findingsPosted,
      cand: s.candidatesGenerated,
      gp,
      gr,
      gf1,
      ap,
      ar,
      af1,
      microAf1: f1(micro?.augmented_precision ?? null, micro?.augmented_recall ?? null),
      tokens: s.totalTokens,
      calls: s.llmCalls,
      tools: s.toolCalls,
      sec: (s.durationMs / 1000).toFixed(1),
    };
  });

  const mdLines = [
    `# Detektive × ReviewBench Strategy Comparison`,
    ``,
    `- **PRs:** ${selectedTasks.map(({ idx, task }) => `[${idx}] ${task.nwo}#${task.pr_number} (${task.language})`).join(', ')}`,
    `- **Reviewer:** \`${args.harness}\` (${provider ?? 'default'}/${model ?? 'default'})`,
    `- **Judge:** ${args.skipJudge ? '_skipped_' : `${judgeProvider}/${judgeModel}`}`,
    ``,
    `| Strategy | Cand→Posted | Grounded P / R / F1 | Augmented P / R / F1 | LLM Calls | Tools | Tokens | Time |`,
    `|---|---:|---:|---:|---:|---:|---:|---:|`,
    ...rows.map(
      (r) =>
        `| \`${r.strategy}\` | ${r.cand} → ${r.posted} | ${fmtPct(r.gp)} / ${fmtPct(r.gr)} / **${fmtPct(r.gf1)}** | ${fmtPct(r.ap)} / ${fmtPct(r.ar)} / **${fmtPct(r.af1)}** | ${r.calls} | ${r.tools} | ${r.tokens} | ${r.sec}s |`,
    ),
    ``,
  ];

  const reportMd = mdLines.join('\n');
  await writeFile(path.join(args.outDir, 'report.md'), reportMd, 'utf8');
  await writeFile(
    path.join(args.outDir, 'summary.json'),
    `${JSON.stringify({ args, selectedTasks: selectedTasks.map((x) => x.task.nwo + '#' + x.task.pr_number), rows, strategyStats }, null, 2)}\n`,
    'utf8',
  );

  console.log(`\n${reportMd}`);
  console.log(`Saved full report to ${path.join(args.outDir, 'report.md')}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
  process.exit(1);
});
