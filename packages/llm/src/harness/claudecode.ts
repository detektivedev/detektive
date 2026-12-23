import type {
  Options as ClaudeAgentOptions,
  SDKMessage,
  SDKResultMessage,
  SettingSource,
} from '@anthropic-ai/claude-agent-sdk';
import { parseStructuredOutput, zodToJsonSchema } from '../structured.js';
import type {
  CompleteOptions,
  Harness,
  HarnessPermissionMode,
  StructuredOptions,
} from '../types.js';

/** Default tools enabled for read-only Claude Code runs. */
export const CLAUDE_CODE_READ_ONLY_TOOLS: readonly string[] = ['Read', 'Glob', 'Grep'];

/** Default mutating tools blocked during read-only Claude Code runs. */
export const CLAUDE_CODE_MUTATING_TOOLS: readonly string[] = [
  'Edit',
  'Write',
  'NotebookEdit',
  'Bash',
];

/** Minimal callable shape of `@anthropic-ai/claude-agent-sdk`'s `query()`. */
export type ClaudeQueryFn = (params: {
  prompt: string;
  options?: ClaudeAgentOptions;
}) => AsyncIterable<SDKMessage> & { close?: () => void };

/** Configuration for the Claude Agent SDK harness (`@detektive/llm/harness/claudecode`). */
export interface ClaudeCodeHarnessConfig {
  /** Harness identifier. */
  harness?: 'claudecode';
  /** Optional Claude model alias or full id (e.g. `'claude-opus-4-8'`, `'sonnet'`). Defaults to Claude Code's configured model. */
  model?: string;
  /** Default working directory for the agent session. */
  cwd?: string;
  /** Default tool permission policy (defaults to `'read-only'`). */
  permissionMode?: HarnessPermissionMode;
  /** Default maximum number of agentic turns. */
  maxTurns?: number;
  /** Optional USD spend ceiling per call. */
  maxBudgetUsd?: number;
  /** Default allowed tools list (overrides read-only defaults when supplied). */
  allowedTools?: readonly string[];
  /** Default disallowed tools list (overrides read-only defaults when supplied). */
  disallowedTools?: readonly string[];
  /** Persist Claude Code session transcripts to disk (defaults to `false`). */
  persistSession?: boolean;
  /** Filesystem setting sources to load (`'user' | 'project' | 'local'`). */
  settingSources?: readonly SettingSource[];
  /** Optional Anthropic API key (falls back to Claude Code's environment / OAuth / cloud auth when omitted). */
  apiKey?: string;
  /** Additional environment variables merged on top of `process.env`. */
  env?: Record<string, string | undefined>;
  /** Explicit JS runtime executable for Claude Code. */
  executable?: 'bun' | 'deno' | 'node';
  /** Explicit path to the Claude Code executable. */
  pathToClaudeCodeExecutable?: string;
  /** Escape hatch for any additional `@anthropic-ai/claude-agent-sdk` `Options`. */
  sdkOptions?: Partial<ClaudeAgentOptions>;
  /** Optional override for the SDK `query` function (useful for testing or custom wrappers). */
  queryFn?: ClaudeQueryFn;
}

let cachedQueryFn: ClaudeQueryFn | undefined;

function isModuleNotFoundError(error: unknown, pkg: string): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  return (
    (code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND') && error.message.includes(pkg)
  );
}

async function loadClaudeQueryFn(customQueryFn?: ClaudeQueryFn): Promise<ClaudeQueryFn> {
  if (customQueryFn) {
    return customQueryFn;
  }
  if (cachedQueryFn) {
    return cachedQueryFn;
  }
  try {
    const mod = await import('@anthropic-ai/claude-agent-sdk');
    const queryFn: ClaudeQueryFn = (params) => mod.query(params);
    cachedQueryFn = queryFn;
    return queryFn;
  } catch (error) {
    if (isModuleNotFoundError(error, '@anthropic-ai/claude-agent-sdk')) {
      throw new Error(
        'The "claudecode" harness requires "@anthropic-ai/claude-agent-sdk". ' +
          'Install it with: pnpm add @anthropic-ai/claude-agent-sdk',
        { cause: error },
      );
    }
    throw error;
  }
}

function buildPermissionOptions(
  mode: HarnessPermissionMode,
  allowedTools: readonly string[] | undefined,
  disallowedTools: readonly string[] | undefined,
): Partial<ClaudeAgentOptions> {
  const base: Partial<ClaudeAgentOptions> = {};

  switch (mode) {
    case 'read-only':
      base.permissionMode = 'dontAsk';
      base.permissionPrompts = 'none';
      base.allowedTools = [...(allowedTools ?? CLAUDE_CODE_READ_ONLY_TOOLS)];
      base.disallowedTools = [...(disallowedTools ?? CLAUDE_CODE_MUTATING_TOOLS)];
      break;
    case 'default':
      base.permissionMode = 'default';
      if (allowedTools) base.allowedTools = [...allowedTools];
      if (disallowedTools) base.disallowedTools = [...disallowedTools];
      break;
    case 'auto':
      base.permissionMode = 'auto';
      if (allowedTools) base.allowedTools = [...allowedTools];
      if (disallowedTools) base.disallowedTools = [...disallowedTools];
      break;
    case 'bypass':
      base.permissionMode = 'bypassPermissions';
      base.allowDangerouslySkipPermissions = true;
      if (allowedTools) base.allowedTools = [...allowedTools];
      if (disallowedTools) base.disallowedTools = [...disallowedTools];
      break;
  }

  return base;
}

function emitAssistantEvents(message: SDKMessage, onEvent: CompleteOptions['onEvent']): void {
  if (!onEvent || message.type !== 'assistant') return;
  const content: unknown = message.message.content;
  if (!Array.isArray(content)) return;

  for (const block of content) {
    if (typeof block !== 'object' || block === null || !('type' in block)) continue;
    const typed = block as {
      type: string;
      text?: string;
      thinking?: string;
      name?: string;
      input?: unknown;
    };
    if (typed.type === 'text' && typeof typed.text === 'string' && typed.text.length > 0) {
      onEvent({ type: 'text-delta', text: typed.text });
    } else if (
      typed.type === 'thinking' &&
      typeof typed.thinking === 'string' &&
      typed.thinking.length > 0
    ) {
      onEvent({ type: 'reasoning-delta', text: typed.thinking });
    } else if (typed.type === 'tool_use' && typeof typed.name === 'string') {
      onEvent({
        type: 'tool-start',
        tool: typed.name,
        ...(typed.input !== undefined ? { input: typed.input } : {}),
      });
    }
  }
}

function emitResultUsage(result: SDKResultMessage, onEvent: CompleteOptions['onEvent']): void {
  if (!onEvent) return;
  let inputTokens = 0;
  let outputTokens = 0;
  let hasModelUsage = false;

  for (const usage of Object.values(result.modelUsage)) {
    hasModelUsage = true;
    inputTokens += usage.inputTokens;
    outputTokens += usage.outputTokens;
  }

  if (!hasModelUsage) {
    inputTokens = result.usage.input_tokens;
    outputTokens = result.usage.output_tokens;
  }

  onEvent({
    type: 'usage',
    inputTokens,
    outputTokens,
    costUsd: result.total_cost_usd,
  });
}

function formatResultError(result: SDKResultMessage): string {
  if (result.subtype === 'success') {
    return result.result || 'Claude Code query ended with an error.';
  }
  const details = result.errors.length > 0 ? `: ${result.errors.join('; ')}` : '';
  return `Claude Code query failed (${result.subtype})${details}`;
}

/**
 * Create a Detektive `Harness` backed by the Claude Agent SDK (`@anthropic-ai/claude-agent-sdk`).
 *
 * The SDK is dynamically imported on first invocation so `@detektive/llm` stays
 * lightweight when this harness is not used.
 */
export function createClaudeCodeHarness(config: ClaudeCodeHarnessConfig = {}): Harness {
  const defaultPermissionMode: HarnessPermissionMode = config.permissionMode ?? 'read-only';

  const configSnapshot: Readonly<Record<string, unknown>> = {
    harness: 'claudecode',
    permissionMode: defaultPermissionMode,
    ...(config.model !== undefined ? { model: config.model } : {}),
    ...(config.cwd !== undefined ? { cwd: config.cwd } : {}),
    ...(config.maxTurns !== undefined ? { maxTurns: config.maxTurns } : {}),
    ...(config.maxBudgetUsd !== undefined ? { maxBudgetUsd: config.maxBudgetUsd } : {}),
  };

  async function runQuery(
    opts: CompleteOptions,
    outputSchema?: Record<string, unknown>,
  ): Promise<SDKResultMessage> {
    const queryFn = await loadClaudeQueryFn(config.queryFn);

    const abortController = new AbortController();
    const onAbort = (): void => {
      abortController.abort(opts.signal?.reason);
    };
    if (opts.signal) {
      if (opts.signal.aborted) {
        abortController.abort(opts.signal.reason);
      } else {
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    const permissionMode = opts.permissionMode ?? defaultPermissionMode;
    const allowedTools = opts.allowedTools ?? config.allowedTools;
    const disallowedTools = opts.disallowedTools ?? config.disallowedTools;
    const cwd = opts.cwd ?? config.cwd;
    const maxTurns = opts.maxTurns ?? config.maxTurns;

    const mergedEnv =
      config.apiKey !== undefined || config.env !== undefined
        ? {
            ...process.env,
            ...config.env,
            ...(config.apiKey !== undefined ? { ANTHROPIC_API_KEY: config.apiKey } : {}),
          }
        : undefined;

    const sdkOptions: ClaudeAgentOptions = {
      ...config.sdkOptions,
      ...buildPermissionOptions(permissionMode, allowedTools, disallowedTools),
      abortController,
      persistSession: config.persistSession ?? false,
      ...(config.model !== undefined ? { model: config.model } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      ...(maxTurns !== undefined ? { maxTurns } : {}),
      ...(config.maxBudgetUsd !== undefined ? { maxBudgetUsd: config.maxBudgetUsd } : {}),
      ...(config.settingSources !== undefined
        ? { settingSources: [...config.settingSources] }
        : {}),
      ...(mergedEnv !== undefined ? { env: mergedEnv } : {}),
      ...(config.executable !== undefined ? { executable: config.executable } : {}),
      ...(config.pathToClaudeCodeExecutable !== undefined
        ? { pathToClaudeCodeExecutable: config.pathToClaudeCodeExecutable }
        : {}),
      ...(opts.system !== undefined ? { systemPrompt: opts.system } : {}),
      ...(outputSchema !== undefined
        ? { outputFormat: { type: 'json_schema' as const, schema: outputSchema } }
        : {}),
    };

    const stream = queryFn({ prompt: opts.prompt, options: sdkOptions });
    let finalResult: SDKResultMessage | undefined;

    try {
      for await (const message of stream) {
        emitAssistantEvents(message, opts.onEvent);
        if (message.type === 'result') {
          finalResult = message;
          emitResultUsage(message, opts.onEvent);
        }
      }
    } finally {
      opts.signal?.removeEventListener('abort', onAbort);
      stream.close?.();
    }

    if (!finalResult) {
      throw new Error('Claude Code query finished without producing a result message.');
    }
    if (finalResult.subtype !== 'success' || finalResult.is_error) {
      throw new Error(formatResultError(finalResult));
    }

    return finalResult;
  }

  return {
    info: {
      name: 'claudecode',
      provider: 'anthropic',
      ...(config.model !== undefined ? { model: config.model } : {}),
      capabilities: {
        agentic: true,
        structuredOutput: true,
        events: true,
      },
    },
    config: configSnapshot,
    async text(opts: CompleteOptions): Promise<string> {
      const result = await runQuery(opts);
      return result.subtype === 'success' ? result.result : '';
    },
    async object<T>(opts: StructuredOptions<T>): Promise<T> {
      const jsonSchema = zodToJsonSchema(opts.schema);
      const result = await runQuery(opts, jsonSchema);
      if (result.subtype !== 'success') {
        throw new Error(formatResultError(result));
      }
      const rawOutput =
        result.structured_output !== undefined ? result.structured_output : result.result;
      return parseStructuredOutput(rawOutput, opts.schema, 'claudecode');
    },
  };
}
