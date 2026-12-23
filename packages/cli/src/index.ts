#!/usr/bin/env node
import { Command } from 'commander';
import pc from 'picocolors';
import { SCHEMA_VERSION, type ReviewResult } from '@detektive/schema';
import {
  createHarness,
  listHarnesses,
  type Harness,
  type HarnessConfig,
  type HarnessPermissionMode,
  type ProviderName,
} from '@detektive/llm';
import { createClaudeCodeHarness } from '@detektive/llm/harness/claudecode';
import { createOpenCodeHarness, type OpenCodeMode } from '@detektive/llm/harness/opencode';

const VERSION = '0.0.0';
const DEFAULT_AI_SDK_PROVIDER: ProviderName = 'anthropic';
const DEFAULT_AI_SDK_MODEL = 'claude-opus-4-8';
const PERMISSION_MODES: readonly HarnessPermissionMode[] = [
  'read-only',
  'default',
  'auto',
  'bypass',
];
const OPENCODE_MODES: readonly OpenCodeMode[] = ['auto', 'client', 'sdk'];

interface ReviewOptions {
  base: string;
  head: string;
  harness: string;
  provider?: string;
  model?: string;
  permissionMode: string;
  maxTurns?: string;
  opencodeUrl?: string;
  opencodeMode: string;
  budget: string;
  confidence: string;
  repo?: string;
  pr?: string;
  json: boolean;
}

function parsePermissionMode(raw: string): HarnessPermissionMode {
  if ((PERMISSION_MODES as readonly string[]).includes(raw)) {
    return raw as HarnessPermissionMode;
  }
  throw new Error(
    `Invalid --permission-mode "${raw}". Expected one of: ${PERMISSION_MODES.join(', ')}.`,
  );
}

function parseOpenCodeMode(raw: string): OpenCodeMode {
  if ((OPENCODE_MODES as readonly string[]).includes(raw)) {
    return raw as OpenCodeMode;
  }
  throw new Error(
    `Invalid --opencode-mode "${raw}". Expected one of: ${OPENCODE_MODES.join(', ')}.`,
  );
}

function parseOptionalPositiveInt(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid ${flag} "${raw}". Expected a positive integer.`);
  }
  return parsed;
}

function createReviewHarness(options: ReviewOptions): Harness {
  const cwd = process.cwd();
  const permissionMode = parsePermissionMode(options.permissionMode);
  const maxTurns = parseOptionalPositiveInt(options.maxTurns, '--max-turns');

  if (options.harness === 'ai-sdk') {
    const provider = (options.provider ?? DEFAULT_AI_SDK_PROVIDER) as ProviderName;
    const model = options.model ?? DEFAULT_AI_SDK_MODEL;
    const config: HarnessConfig = { harness: 'ai-sdk', provider, model, cwd };
    return createHarness(config);
  }

  if (options.harness === 'claudecode') {
    return createClaudeCodeHarness({
      cwd,
      permissionMode,
      ...(options.model !== undefined ? { model: options.model } : {}),
      ...(maxTurns !== undefined ? { maxTurns } : {}),
    });
  }

  if (options.harness === 'opencode') {
    const mode = parseOpenCodeMode(options.opencodeMode);
    return createOpenCodeHarness({
      cwd,
      permissionMode,
      mode,
      ...(options.provider !== undefined ? { provider: options.provider } : {}),
      ...(options.model !== undefined ? { model: options.model } : {}),
      ...(options.opencodeUrl !== undefined ? { baseUrl: options.opencodeUrl } : {}),
    });
  }

  const config: HarnessConfig = {
    harness: options.harness,
    cwd,
    permissionMode,
    ...(options.provider !== undefined ? { provider: options.provider } : {}),
    ...(options.model !== undefined ? { model: options.model } : {}),
    ...(maxTurns !== undefined ? { maxTurns } : {}),
  };
  return createHarness(config);
}

const program = new Command();
program
  .name('detektive')
  .description('The open, high-signal AI code reviewer (bring-your-own-key or agent harness).')
  .version(VERSION);

program
  .command('review')
  .description('Review the diff between two refs and emit findings.')
  .option('--base <ref>', 'base ref to diff against', 'origin/main')
  .option('--head <ref>', 'head ref to review', 'HEAD')
  .option('--harness <name>', `LLM harness (${listHarnesses().join('|')})`, 'ai-sdk')
  .option(
    '--provider <name>',
    'LLM provider (anthropic|openai|google for ai-sdk, or opencode provider)',
  )
  .option(
    '--model <id>',
    'model id (defaults to claude-opus-4-8 for ai-sdk; harness default otherwise)',
  )
  .option(
    '--permission-mode <mode>',
    'tool permission mode for agentic harnesses (read-only|default|auto|bypass)',
    'read-only',
  )
  .option('--max-turns <n>', 'max agentic turns for agent harnesses')
  .option('--opencode-url <url>', 'explicit OpenCode server URL (for --harness opencode)')
  .option('--opencode-mode <mode>', 'OpenCode backend mode (auto|client|sdk)', 'auto')
  .option('--budget <n>', 'max comments to post this run', '10')
  .option('--confidence <n>', 'confidence floor 0..1 (findings below are dropped)', '0.7')
  .option('--repo <owner/name>', 'repository slug')
  .option('--pr <number>', 'pull request number')
  .option('--json', 'emit the raw ReviewResult as JSON', false)
  .action(async (options: ReviewOptions) => {
    const budget = Number.parseInt(options.budget, 10);
    const confidenceFloor = Number.parseFloat(options.confidence);

    // Fail fast if harness config or API key is missing, before doing any work.
    const harness = createReviewHarness(options);

    try {
      // TODO: collect the diff (simple-git), run the harness to produce findings,
      // compute fingerprints, apply inline/learned suppressions, then confidence-gate
      // and budget-rank before emitting. For now, emit a valid empty result.
      const modelLabel = harness.info.model ?? options.model;
      const result: ReviewResult = {
        schemaVersion: SCHEMA_VERSION,
        repo: options.repo ?? 'unknown/unknown',
        pr: options.pr ? Number.parseInt(options.pr, 10) : 1,
        commit: options.head,
        baseCommit: options.base,
        createdAt: new Date().toISOString(),
        findings: [],
        metrics: {
          posted: 0,
          suppressed: 0,
          budget,
          confidenceFloor,
          ...(modelLabel !== undefined ? { model: modelLabel } : {}),
        },
      };

      if (options.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        return;
      }
      console.log(pc.bold('Detektive'), pc.dim(`review ${options.base}...${options.head}`));
      console.log(pc.yellow('review orchestration not yet implemented — emitted empty result'));
      const providerNote =
        harness.info.provider !== undefined ? ` provider=${harness.info.provider}` : '';
      const modelNote = modelLabel !== undefined ? ` model=${modelLabel}` : '';
      console.log(
        pc.dim(
          `budget=${budget} confidenceFloor=${confidenceFloor} harness=${harness.info.name}${providerNote}${modelNote}`,
        ),
      );
    } finally {
      await harness.dispose?.();
    }
  });

program
  .command('suppressions')
  .description('List or inspect learned suppressions for this repo.')
  .argument('[action]', 'list | why <fingerprint>', 'list')
  .action((action: string) => {
    console.log(pc.dim(`suppressions ${action}: not yet implemented`));
  });

program
  .command('bench')
  .description("Measure Detektive's precision/recall on your last N merged PRs.")
  .option('-n, --count <n>', 'number of merged PRs to sample', '20')
  .action((opts: { count: string }) => {
    console.log(pc.dim(`bench over last ${opts.count} PRs: not yet implemented`));
  });

await program.parseAsync();
