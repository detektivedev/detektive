import type { Command } from 'commander';
import pc from 'picocolors';
import {
  CODEGRAPH_MODES,
  isCodeGraphMode,
  isReviewMode,
  REVIEW_MODES,
  runReviewEngine,
  type CodeGraphMode,
  type ReviewMode,
} from '@detektive/engine';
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
  mode: string;
  codegraph?: boolean | string;
  budget?: string;
  confidence?: string;
  repo?: string;
  pr?: string;
  cwd?: string;
  json: boolean;
}

function parseReviewMode(raw: string): ReviewMode {
  if (isReviewMode(raw)) {
    return raw;
  }
  throw new Error(`Invalid --mode "${raw}". Expected one of: ${REVIEW_MODES.join(', ')}.`);
}

export function parseCodeGraphMode(raw: boolean | string | undefined): CodeGraphMode {
  if (raw === undefined) return 'auto';
  if (raw === true) return 'on';
  if (raw === false) return 'off';
  const normalized = raw.trim().toLowerCase();
  if (normalized === '' || normalized === 'auto') return 'auto';
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return 'on';
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return 'off';
  if (isCodeGraphMode(normalized)) {
    return normalized;
  }
  throw new Error(`Invalid --codegraph "${raw}". Expected one of: ${CODEGRAPH_MODES.join(', ')}.`);
}

export async function runReview(options: ReviewOptions): Promise<void> {
  const mode = parseReviewMode(options.mode);
  const codeGraph = parseCodeGraphMode(options.codegraph);
  const budget = options.budget !== undefined ? Number.parseInt(options.budget, 10) : undefined;
  const confidenceFloor =
    options.confidence !== undefined ? Number.parseFloat(options.confidence) : undefined;
  const cwd = options.cwd ?? process.cwd();

  // Detektive's canonical review pipeline uses read-only workspace tools by default.
  const harness = createReviewHarness(
    {
      ...options,
      agentic: options.agentic ?? true,
    },
    cwd,
  );

  try {
    const parsedMaxTurns =
      options.maxTurns !== undefined ? Number.parseInt(options.maxTurns, 10) : undefined;
    const output = await runReviewEngine({
      cwd,
      base: options.base,
      head: options.head,
      harness,
      mode,
      codeGraph,
      ...(budget !== undefined && Number.isFinite(budget) ? { budget } : {}),
      ...(confidenceFloor !== undefined && Number.isFinite(confidenceFloor)
        ? { confidenceFloor }
        : {}),
      ...(options.repo !== undefined ? { repo: options.repo } : {}),
      ...(options.pr !== undefined ? { pr: Number.parseInt(options.pr, 10) } : {}),
      ...(parsedMaxTurns !== undefined && Number.isFinite(parsedMaxTurns)
        ? { maxTurns: parsedMaxTurns }
        : {}),
    });

    if (options.json) {
      process.stdout.write(`${JSON.stringify(output.result, null, 2)}\n`);
      return;
    }

    const modelLabel = output.result.metrics.model ?? options.model;
    console.log(pc.bold('Detektive'), pc.dim(`review ${options.base}...${options.head}`));
    const providerNote =
      harness.info.provider !== undefined ? ` provider=${harness.info.provider}` : '';
    const modelNote = modelLabel !== undefined ? ` model=${modelLabel}` : '';
    const codeGraphNote = output.codeGraph?.enabled
      ? ` codegraph=on(${output.codeGraph.buildMs}ms, ${output.codeGraph.toolCalls} calls)`
      : '';
    console.log(
      pc.dim(
        `mode=${mode} harness=${harness.info.name}${providerNote}${modelNote}${codeGraphNote} ` +
          `candidates=${output.candidatesGenerated} verified=${output.candidatesKeptByVerifier} ` +
          `posted=${output.result.metrics.posted} tokens=${output.usage.totalTokens} ` +
          `tools=${output.usage.toolCalls} duration=${output.durationMs}ms`,
      ),
    );

    if (output.result.findings.length === 0) {
      console.log(pc.green('No findings above confidence floor.'));
      return;
    }

    for (const finding of output.result.findings) {
      if (finding.suppressed) continue;
      const loc =
        finding.endLine && finding.endLine > finding.line
          ? `${finding.path}:${finding.line}-${finding.endLine}`
          : `${finding.path}:${finding.line}`;
      const badge =
        finding.severity === 'security' || finding.severity === 'bug'
          ? pc.red(`[${finding.severity}]`)
          : pc.yellow(`[${finding.severity}]`);
      console.log(
        `\n${badge} ${pc.bold(loc)} ${pc.dim(`(${finding.rule}, conf=${finding.confidence.toFixed(2)})`)}`,
      );
      console.log(`  ${finding.message}`);
      if (finding.rationale) {
        console.log(pc.dim(`  ${finding.rationale}`));
      }
    }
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
    .option('--mode <mode>', `output strictness mode (${REVIEW_MODES.join('|')})`, 'strict')
    .option('--codegraph', 'require CodeGraph static analysis (default: auto)')
    .option('--no-codegraph', 'disable CodeGraph static analysis')
    .option('--harness <name>', `LLM harness (${listHarnesses().join('|')})`, 'detektive')
    .option(
      '--provider <name>',
      'LLM provider (anthropic|openai|google|openrouter|custom for detektive, or opencode provider)',
    )
    .option(
      '--model <id>',
      `model id (defaults to ${DEFAULT_DETEKTIVE_MODEL} for detektive; required for openrouter/custom; harness default otherwise)`,
    )
    .option(
      '--base-url <url>',
      'API base URL (required for --provider custom, or override built-in provider endpoint)',
    )
    .option(
      '--permission-mode <mode>',
      `tool permission mode for agentic harnesses (${PERMISSION_MODES.join('|')})`,
      'read-only',
    )
    .option('--max-turns <n>', 'max agentic turns per pass')
    .option('--opencode-url <url>', 'explicit OpenCode server URL (for --harness opencode)')
    .option('--opencode-mode <mode>', `OpenCode backend mode (${OPENCODE_MODES.join('|')})`, 'auto')
    .option(
      '--budget <n>',
      'max comments to post this run (defaults by mode: strict=10, lenient=40)',
    )
    .option('--confidence <n>', 'confidence floor 0..1 (defaults by mode: strict=0.7, lenient=0.5)')
    .option('--repo <owner/name>', 'repository slug')
    .option('--pr <number>', 'pull request number')
    .option('--cwd <path>', 'repository directory to review (defaults to current directory)')
    .option('--json', 'emit the raw ReviewResult as JSON', false)
    .action(runReview);
}
