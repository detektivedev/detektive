import type { ReviewResult } from '@detektive/schema';
import type { ReviewUsage } from '../review/types.js';

/** ReviewBench PR metadata contract (`pr.json` and `corpus/manifest.json`). */
export interface ReviewBenchPrMetadata {
  readonly repo: string;
  readonly pr_number: number;
  readonly base: string;
  readonly head: string;
  readonly nwo?: string;
  readonly title?: string;
  readonly body?: string;
}

/** Single normalized finding in ReviewBench's `JUDGING_INPUT.md` / `AGENT_CONTRACT.md` format. */
export interface ReviewBenchFinding {
  readonly producer: string;
  readonly file: string;
  readonly start_line: number;
  readonly end_line: number;
  readonly message: string;
}

/** Normalized usage block accepted by ReviewBench's judging pipeline. */
export interface ReviewBenchUsage {
  readonly prompt_tokens?: number;
  readonly completion_tokens?: number;
  readonly total_tokens?: number;
  readonly time_in_ms?: number;
  readonly cost_usd?: number;
}

/** Complete normalized output file expected by ReviewBench `npm run judge` and `AGENT_CONTRACT.md`. */
export interface ReviewBenchCandidateOutput {
  readonly pr: {
    readonly repo: string;
    readonly pr_number: number;
    readonly base: string;
    readonly head: string;
  };
  readonly agent: string;
  readonly findings: readonly ReviewBenchFinding[];
  readonly usage?: ReviewBenchUsage;
}

export interface ToReviewBenchOutputOptions {
  readonly agentName: string;
  readonly pr: ReviewBenchPrMetadata;
  readonly usage?: ReviewUsage;
  readonly durationMs?: number;
}

/**
 * Convert a Detektive `ReviewResult` into ReviewBench's normalized judging input format.
 * Suppressed findings are excluded so only posted findings are evaluated.
 */
export function toReviewBenchOutput(
  reviewResult: ReviewResult,
  options: ToReviewBenchOutputOptions,
): ReviewBenchCandidateOutput {
  const findings: ReviewBenchFinding[] = reviewResult.findings
    .filter((f) => !f.suppressed)
    .map((f) => {
      const normalizedFile = f.path.replace(/\\/g, '/').replace(/^\.\/+/, '');
      const message =
        f.rationale && !f.message.includes(f.rationale)
          ? `${f.message}\n\n${f.rationale}`
          : f.message;
      return {
        producer: options.agentName,
        file: normalizedFile,
        start_line: f.line,
        end_line: f.endLine ?? f.line,
        message,
      };
    });

  const timeMs = options.durationMs ?? reviewResult.metrics.durationMs;
  const usage: ReviewBenchUsage | undefined =
    options.usage !== undefined || timeMs !== undefined
      ? {
          ...(options.usage !== undefined
            ? {
                prompt_tokens: options.usage.inputTokens,
                completion_tokens: options.usage.outputTokens,
                total_tokens: options.usage.totalTokens,
                ...(options.usage.costUsd !== undefined ? { cost_usd: options.usage.costUsd } : {}),
              }
            : {}),
          ...(timeMs !== undefined ? { time_in_ms: timeMs } : {}),
        }
      : undefined;

  return {
    pr: {
      repo: options.pr.repo,
      pr_number: options.pr.pr_number,
      base: options.pr.base,
      head: options.pr.head,
    },
    agent: options.agentName,
    findings,
    ...(usage !== undefined ? { usage } : {}),
  };
}
