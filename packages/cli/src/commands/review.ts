import type { Command } from 'commander';
import pc from 'picocolors';
import { SCHEMA_VERSION, type ReviewResult } from '@detektive/schema';
import { listHarnesses } from '@detektive/llm';
import {
  createReviewHarness,
  DEFAULT_DETEKTIVE_MODEL,
  OPENCODE_MODES,
  PERMISSION_MODES,
  type HarnessCliOptions,
} from '../harness.js';

export interface ReviewOptions extends HarnessCliOptions {
  base: string;
  head: string;
  budget: string;
  confidence: string;
  repo?: string;
  pr?: string;
  json: boolean;
}

export async function runReview(options: ReviewOptions): Promise<void> {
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
}

export function registerReviewCommand(program: Command): void {
  program
    .command('review')
    .description('Review the diff between two refs and emit findings.')
    .option('--base <ref>', 'base ref to diff against', 'origin/main')
    .option('--head <ref>', 'head ref to review', 'HEAD')
    .option('--harness <name>', `LLM harness (${listHarnesses().join('|')})`, 'detektive')
    .option(
      '--provider <name>',
      'LLM provider (anthropic|openai|google for detektive, or opencode provider)',
    )
    .option(
      '--model <id>',
      `model id (defaults to ${DEFAULT_DETEKTIVE_MODEL} for detektive; harness default otherwise)`,
    )
    .option(
      '--permission-mode <mode>',
      `tool permission mode for agentic harnesses (${PERMISSION_MODES.join('|')})`,
      'read-only',
    )
    .option('--max-turns <n>', 'max agentic turns for agent harnesses')
    .option('--opencode-url <url>', 'explicit OpenCode server URL (for --harness opencode)')
    .option('--opencode-mode <mode>', `OpenCode backend mode (${OPENCODE_MODES.join('|')})`, 'auto')
    .option('--budget <n>', 'max comments to post this run', '10')
    .option('--confidence <n>', 'confidence floor 0..1 (findings below are dropped)', '0.7')
    .option('--repo <owner/name>', 'repository slug')
    .option('--pr <number>', 'pull request number')
    .option('--json', 'emit the raw ReviewResult as JSON', false)
    .action(runReview);
}
