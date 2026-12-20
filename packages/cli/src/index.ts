#!/usr/bin/env node
import { Command } from 'commander';
import pc from 'picocolors';
import { SCHEMA_VERSION, type ReviewResult } from '@detektive/schema';
import { createHarness, type HarnessConfig, type ProviderName } from '@detektive/llm';

const VERSION = '0.0.0';

interface ReviewOptions {
  base: string;
  head: string;
  provider: string;
  model: string;
  budget: string;
  confidence: string;
  repo?: string;
  pr?: string;
  json: boolean;
}

const program = new Command();
program
  .name('detektive')
  .description('The open, high-signal AI code reviewer (bring-your-own-key).')
  .version(VERSION);

program
  .command('review')
  .description('Review the diff between two refs and emit findings.')
  .option('--base <ref>', 'base ref to diff against', 'origin/main')
  .option('--head <ref>', 'head ref to review', 'HEAD')
  .option('--provider <name>', 'LLM provider (anthropic|openai|google)', 'anthropic')
  .option('--model <id>', 'model id', 'claude-opus-4-8')
  .option('--budget <n>', 'max comments to post this run', '10')
  .option('--confidence <n>', 'confidence floor 0..1 (findings below are dropped)', '0.7')
  .option('--repo <owner/name>', 'repository slug')
  .option('--pr <number>', 'pull request number')
  .option('--json', 'emit the raw ReviewResult as JSON', false)
  // eslint-disable-next-line @typescript-eslint/require-await -- stub; will await git/harness calls (see TODO below)
  .action(async (options: ReviewOptions) => {
    const provider = options.provider as ProviderName;
    const budget = Number.parseInt(options.budget, 10);
    const confidenceFloor = Number.parseFloat(options.confidence);

    const config: HarnessConfig = { provider, model: options.model };
    // Fail fast if the key is missing, so misconfig surfaces before any work.
    createHarness(config);

    // TODO: collect the diff (simple-git), run the harness to produce findings,
    // compute fingerprints, apply inline/learned suppressions, then confidence-gate
    // and budget-rank before emitting. For now, emit a valid empty result.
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
        model: options.model,
      },
    };

    if (options.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return;
    }
    console.log(pc.bold('Detektive'), pc.dim(`review ${options.base}...${options.head}`));
    console.log(pc.yellow('review orchestration not yet implemented — emitted empty result'));
    console.log(pc.dim(`budget=${budget} confidenceFloor=${confidenceFloor} provider=${provider}`));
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
