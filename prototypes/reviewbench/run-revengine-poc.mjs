#!/usr/bin/env node
/**
 * Run upstream `laude-institute/rev-engine` verbatim on the same 2 ReviewBench PRs
 * using the same model (e.g. Google's OpenAI-compatible endpoint for gemini-4-neon),
 * then score it with the exact same ReviewBench judge for an apples-to-apples
 * comparison against Detektive's strategies.
 *
 * Usage:
 *   export GOOGLE_GENERATIVE_AI_API_KEY="..." # or GEMINI_API_KEY / ANTHROPIC_API_KEY / OPENAI_API_KEY
 *   node prototypes/reviewbench/run-revengine-poc.mjs \
 *     --provider google \
 *     --model gemini-4-neon \
 *     --out-dir <run-dir>
 */
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const PROVIDER_BASE_URLS = {
  google: 'https://generativelanguage.googleapis.com/v1beta/openai',
  openai: 'https://api.openai.com/v1',
  openrouter: 'https://openrouter.ai/api/v1',
};

const JUDGE_API_KEY_ENV = {
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  google: 'GEMINI_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
};

const BENCH_TEMP_ROOT =
  process.env['DETEKTIVE_BENCH_TMP'] ?? path.join(os.tmpdir(), 'detektive-reviewbench');

function parseArgs(argv) {
  const args = {
    prs: [6, 8],
    provider: 'google',
    model: 'gemini-4-neon',
    baseUrl: undefined,
    judgeProvider: undefined,
    judgeModel: undefined,
    mode: 'agent',
    secondLook: 'on',
    verify: 'lenient',
    recheck: 'off',
    maxTurns: 40,
    timeBudgetSec: 780,
    revEngineDir: path.join(BENCH_TEMP_ROOT, 'rev-engine'),
    reviewbenchDir: path.join(BENCH_TEMP_ROOT, 'reviewbench'),
    repoCacheDir: path.join(BENCH_TEMP_ROOT, 'reviewbench-repos'),
    outDir: path.join(
      BENCH_TEMP_ROOT,
      'runs',
      `rev-engine-${new Date().toISOString().replace(/[:.]/g, '-')}`,
    ),
    label: 'rev-engine-upstream',
    skipJudge: false,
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
      case '--provider':
        args.provider = next;
        i += 1;
        break;
      case '--model':
        args.model = next;
        i += 1;
        break;
      case '--base-url':
        args.baseUrl = next;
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
      case '--mode':
        args.mode = next;
        i += 1;
        break;
      case '--second-look':
        args.secondLook = next;
        i += 1;
        break;
      case '--verify':
        args.verify = next;
        i += 1;
        break;
      case '--recheck':
        args.recheck = next;
        i += 1;
        break;
      case '--max-turns':
        args.maxTurns = Number.parseInt(next, 10);
        i += 1;
        break;
      case '--time-budget':
        args.timeBudgetSec = Number.parseInt(next, 10);
        i += 1;
        break;
      case '--out-dir':
        args.outDir = path.resolve(next);
        i += 1;
        break;
      case '--label':
        args.label = next;
        i += 1;
        break;
      case '--skip-judge':
        args.skipJudge = true;
        break;
      default:
        throw new Error(`Unknown flag: ${flag}`);
    }
  }
  return args;
}

async function runCmd(cmd, args, opts = {}) {
  const { stdout, stderr } = await execFileAsync(cmd, args, {
    maxBuffer: 32 * 1024 * 1024,
    ...opts,
  });
  return { stdout: stdout.trim(), stderr: stderr.trim() };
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

async function ensureRepo(dir, url) {
  if (!existsSync(path.join(dir, '.git'))) {
    await mkdir(path.dirname(dir), { recursive: true });
    await runCmd('git', ['clone', '--depth', '1', url, dir]);
  }
}

async function checkoutPrFromMirror(task, repoCacheDir) {
  const mirrorName = task.nwo.replace('/', '_');
  const mirrorUrl = `https://github.com/review-bench/${mirrorName}.git`;
  const repoDir = path.join(repoCacheDir, mirrorName);
  await mkdir(repoCacheDir, { recursive: true });

  if (!existsSync(path.join(repoDir, '.git'))) {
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
      // fetch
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

function prKeyFor(task) {
  return `${task.nwo.replace('/', '_')}_${task.pr_number}-${task.head.slice(0, 8)}`;
}

function f1(p, r) {
  if (p == null || r == null) return null;
  if (p + r === 0) return 0;
  return (2 * p * r) / (p + r);
}

function pct(v) {
  return v == null ? '—' : `${(v * 100).toFixed(1)}%`;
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
    // create custom models.json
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

async function main() {
  const args = parseArgs(process.argv.slice(2));
  await ensureRepo(args.revEngineDir, 'https://github.com/laude-institute/rev-engine');
  await ensureRepo(args.reviewbenchDir, 'https://github.com/review-bench/ReviewBench');

  const baseUrl = args.baseUrl ?? PROVIDER_BASE_URLS[args.provider];
  if (!baseUrl) {
    throw new Error(
      `No default OpenAI-compatible base URL for provider "${args.provider}". Pass --base-url.`,
    );
  }

  const apiKey =
    process.env['MODEL_API_KEY'] ||
    (args.provider === 'google'
      ? process.env['GEMINI_API_KEY'] || process.env['GOOGLE_GENERATIVE_AI_API_KEY']
      : args.provider === 'openai'
        ? process.env['OPENAI_API_KEY']
        : process.env['OPENROUTER_API_KEY']);

  if (!apiKey) {
    throw new Error(
      `No API key found for provider "${args.provider}". Export GEMINI_API_KEY / GOOGLE_GENERATIVE_AI_API_KEY / MODEL_API_KEY.`,
    );
  }

  const testTasks = JSON.parse(
    await readFile(path.join(args.reviewbenchDir, 'corpus', 'test', 'test.json'), 'utf8'),
  );
  const selectedTasks = args.prs.map((idx) => {
    const task = testTasks[idx];
    if (!task) throw new Error(`Invalid PR index ${idx}`);
    return { idx, task };
  });

  const stratDir = path.join(args.outDir, args.label);
  const findingsDir = path.join(stratDir, 'findings');
  const prWorkDir = path.join(stratDir, 'pr-inputs');
  const scoringDir = path.join(stratDir, 'scoring');
  await mkdir(findingsDir, { recursive: true });
  await mkdir(prWorkDir, { recursive: true });
  await mkdir(scoringDir, { recursive: true });

  console.log(`\n=== Upstream RevEngine × ReviewBench ===`);
  console.log(`Endpoint:  ${baseUrl}`);
  console.log(
    `Model:     ${args.model} (mode=${args.mode}, second_look=${args.secondLook}, verify=${args.verify})`,
  );
  console.log(
    `PRs:       ${selectedTasks.map(({ idx, task }) => `[${idx}] ${task.nwo}#${task.pr_number}`).join(', ')}`,
  );
  console.log(`Output:    ${stratDir}\n`);

  for (const { idx, task } of selectedTasks) {
    const key = prKeyFor(task);
    const outPath = path.join(findingsDir, `${key}.json`);
    if (existsSync(outPath)) {
      const cached = JSON.parse(await readFile(outPath, 'utf8'));
      console.log(
        `[resume] ${args.label} pr=[${idx}] ${task.nwo}#${task.pr_number} (cached: ${cached.findings?.length ?? 0} findings)`,
      );
      continue;
    }

    const repoDir = await checkoutPrFromMirror(task, args.repoCacheDir);
    const prDir = path.join(prWorkDir, key);
    await mkdir(prDir, { recursive: true });

    const { stdout: diffText } = await execFileAsync(
      'git',
      ['diff', `${task.base}...${task.head}`],
      {
        cwd: repoDir,
        maxBuffer: 32 * 1024 * 1024,
      },
    );
    const diffPath = path.join(prDir, 'diff.patch');
    const prJsonPath = path.join(prDir, 'pr.json');
    await writeFile(diffPath, diffText, 'utf8');
    await writeFile(
      prJsonPath,
      `${JSON.stringify(
        {
          repo: task.repo,
          pr_number: task.pr_number,
          base: task.base,
          head: task.head,
          nwo: task.nwo,
          title: task.title,
          body: task.body,
        },
        null,
        2,
      )}\n`,
      'utf8',
    );

    console.log(`[run] upstream rev-engine pr=[${idx}] ${task.nwo}#${task.pr_number}...`);
    const revEnv = {
      ...process.env,
      RB_NWO: task.nwo,
      RB_PR_NUMBER: String(task.pr_number),
      RB_BASE: task.base,
      RB_HEAD: task.head,
      RB_AGENT: args.label,
      RB_REPO: repoDir,
      RB_DIFF: diffPath,
      RB_PR_JSON: prJsonPath,
      RB_OUT: outPath,
      RB_MODEL_BASE_URL: baseUrl,
      MODEL_API_KEY: apiKey,
      RB_CONFIG_MODEL: args.model,
      RB_CONFIG_VERIFIER: args.model,
      RB_CONFIG_MODE: args.mode,
      RB_CONFIG_SECOND_LOOK: args.secondLook,
      RB_CONFIG_VERIFY: args.verify,
      RB_CONFIG_RECHECK: args.recheck,
      RB_CONFIG_MAX_TURNS: String(args.maxTurns),
      RB_CONFIG_TIME_BUDGET: String(args.timeBudgetSec),
    };

    await runCmdStreaming('node', [path.join(args.revEngineDir, 'src', 'main.ts')], {
      cwd: args.revEngineDir,
      env: revEnv,
    });
  }

  if (!args.skipJudge) {
    const judgeProvider = args.judgeProvider ?? args.provider;
    const judgeModel = args.judgeModel ?? args.model;
    const judgeEnvBase = {
      ...process.env,
      ...(judgeProvider === 'google' &&
      !process.env['GEMINI_API_KEY'] &&
      process.env['GOOGLE_GENERATIVE_AI_API_KEY']
        ? { GEMINI_API_KEY: process.env['GOOGLE_GENERATIVE_AI_API_KEY'] }
        : {}),
      REVIEW_BENCH_JUDGE_TIMEOUT_MS: process.env['REVIEW_BENCH_JUDGE_TIMEOUT_MS'] ?? '1800000',
    };
    const piDir = await prepareJudgePiDir(
      args.reviewbenchDir,
      args.outDir,
      judgeProvider,
      judgeModel,
      judgeEnvBase,
    );
    const judgeEnv = piDir ? { ...judgeEnvBase, PI_CODING_AGENT_DIR: piDir } : judgeEnvBase;
    const judgeOutPath = path.join(scoringDir, 'results.json');

    console.log(
      `\n[judge] Scoring ${args.label} with ReviewBench judge (${judgeProvider}/${judgeModel})...`,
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

    const res = JSON.parse(await readFile(judgeOutPath, 'utf8'));
    const m = res.macro?.overall;
    const hi = res.macro?.by_severity?.high;
    console.log(`\n=== ${args.label} Summary ===`);
    console.log(
      `OVERALL  Grounded: P=${pct(m?.grounded_precision)} R=${pct(m?.grounded_recall)} F1=${pct(f1(m?.grounded_precision, m?.grounded_recall))} | ` +
        `Augmented: P=${pct(m?.augmented_precision)} R=${pct(m?.augmented_recall)} F1=${pct(f1(m?.augmented_precision, m?.augmented_recall))}`,
    );
    console.log(
      `HIGH SEV Grounded: P=${pct(hi?.grounded_precision)} R=${pct(hi?.grounded_recall)} F1=${pct(f1(hi?.grounded_precision, hi?.grounded_recall))} (${hi?.golden_tp_count ?? 0} golden)`,
    );
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
  process.exit(1);
});
