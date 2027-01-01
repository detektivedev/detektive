import type { LanguageModel, ToolSet } from 'ai';
import type { z } from 'zod';

/** Built-in LLM providers supported by Detektive's default harness (`detektive`). */
export type ProviderName = 'anthropic' | 'openai' | 'google' | 'openrouter' | 'custom';

/**
 * High-level tool permission policy understood across agentic harnesses:
 * - `'read-only'`: inspect files/git without mutating the workspace (default for code review).
 * - `'default'`: defer to the underlying harness's default permission behavior.
 * - `'auto'`: automatically approve safe actions without interactive prompts.
 * - `'bypass'`: bypass permission checks entirely (use only in trusted/sandboxed environments).
 */
export type HarnessPermissionMode = 'read-only' | 'default' | 'auto' | 'bypass';

/** Progress and telemetry events emitted by a harness during a run. */
export type HarnessEvent =
  | { readonly type: 'text-delta'; readonly text: string }
  | { readonly type: 'reasoning-delta'; readonly text: string }
  | { readonly type: 'tool-start'; readonly tool: string; readonly input?: unknown }
  | { readonly type: 'tool-end'; readonly tool: string; readonly error?: string }
  | { readonly type: 'status'; readonly message: string }
  | {
      readonly type: 'usage';
      readonly inputTokens?: number;
      readonly outputTokens?: number;
      readonly costUsd?: number;
    };

/** Capability flags advertised by a harness. */
export interface HarnessCapabilities {
  /** Whether the harness can natively execute agentic tools against a workspace. */
  readonly agentic?: boolean;
  /** Whether the harness supports native schema-constrained structured output. */
  readonly structuredOutput?: boolean;
  /** Whether the harness emits progress/telemetry events via `onEvent`. */
  readonly events?: boolean;
  /** Whether the harness supports per-call `extraTools` and `prepareStep` hooks. */
  readonly extraTools?: boolean;
}

/**
 * Additional read-only tools merged into an agentic toolset alongside
 * Detektive's built-in workspace tools (e.g. CodeGraph or custom query tools).
 */
export type ExtraToolsInput =
  | ToolSet
  | ((ctx: { readonly cwd: string; readonly onEvent?: CompleteOptions['onEvent'] }) => ToolSet);

/**
 * Per-step tool-gating hook forwarded to the agentic tool loop
 * (e.g. restricting `activeTools` on early turns).
 */
export type PrepareStepHook = (ctx: {
  readonly stepNumber: number;
  readonly maxTurns: number;
  readonly toolNames: readonly string[];
}) => { readonly activeTools?: readonly string[] } | undefined;

/** Identity and capability metadata for a live harness instance. */
export interface HarnessInfo {
  /** Unique harness identifier (e.g. `'detektive'`, `'claudecode'`, `'opencode'`, or custom). */
  readonly name: string;
  /** Configured model identifier, if known. */
  readonly model?: string;
  /** Configured provider identifier, if known. */
  readonly provider?: string;
  /** Capabilities supported by this harness. */
  readonly capabilities?: HarnessCapabilities;
}

/** Options for a text completion or agentic run. */
export interface CompleteOptions {
  /** Optional system / developer instructions. */
  system?: string;
  /** Primary prompt for the model or agent. */
  prompt: string;
  /** Working directory for agentic harnesses (falls back to harness config or `process.cwd()`). */
  cwd?: string;
  /** Cancellation signal. */
  signal?: AbortSignal;
  /** Tool permission policy for agentic harnesses. */
  permissionMode?: HarnessPermissionMode;
  /** Maximum number of agentic turns / tool round-trips. */
  maxTurns?: number;
  /** Optional allowlist of tool names for agentic harnesses. */
  allowedTools?: readonly string[];
  /** Optional denylist of tool names for agentic harnesses. */
  disallowedTools?: readonly string[];
  /** Optional additional read-only tools merged into this call's agentic toolset. */
  extraTools?: ExtraToolsInput;
  /** Optional per-step tool-gating hook for this call's agentic tool loop. */
  prepareStep?: PrepareStepHook;
  /** Optional progress callback for streaming text, tool activity, and usage. */
  onEvent?: (event: HarnessEvent) => void;
}

/** Options for a schema-constrained completion. */
export interface StructuredOptions<T> extends CompleteOptions {
  /** Zod schema the model output must conform to. */
  schema: z.ZodType<T>;
}

/** Configuration for Detektive's built-in BYO-key harness (`detektive`). */
export interface DetektiveHarnessConfig {
  /** Harness identifier (defaults to `'detektive'`). */
  harness?: 'detektive';
  /** Which provider to route to (ignored when `languageModel` is supplied directly). */
  provider: ProviderName;
  /** Provider-specific model id, e.g. `"claude-opus-5-6"`, `"gpt-5"`, or a custom model id. */
  model: string;
  /**
   * API key. Falls back to the provider's conventional env var when omitted
   * (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY`,
   * `OPENROUTER_API_KEY`, or `DETEKTIVE_API_KEY` / `OPENAI_API_KEY` for `'custom'`).
   * Optional for `'custom'` endpoints that do not require authentication (such as
   * local Ollama or vLLM).
   */
  apiKey?: string;
  /**
   * Base URL for API calls. Required for `provider: 'custom'` (falls back to
   * `DETEKTIVE_BASE_URL`), targeting an OpenAI-compatible `/chat/completions` endpoint.
   * Defaults to `https://openrouter.ai/api/v1` for `'openrouter'`, and is optional for
   * `'anthropic'`, `'openai'`, and `'google'` to route through a proxy/gateway.
   */
  baseUrl?: string;
  /** Optional default working directory. */
  cwd?: string;
  /**
   * Enable Detektive's built-in read-only agentic tool loop (`read_file`, `list_files`,
   * `grep_search`, `git_show`) backed by Vercel AI SDK multi-step tool calling.
   * Defaults to `false`.
   */
  agentic?: boolean;
  /** Tool permission policy when `agentic` is enabled (defaults to `'read-only'`). */
  permissionMode?: HarnessPermissionMode;
  /** Maximum number of agentic tool-loop steps (defaults to `12`). */
  maxTurns?: number;
  /** Optional allowlist of built-in read-only tool names. */
  allowedTools?: readonly string[];
  /** Optional denylist of built-in read-only tool names. */
  disallowedTools?: readonly string[];
  /**
   * Optional additional read-only tools merged into the agentic toolset alongside
   * Detektive's built-in workspace tools (e.g. code-graph or custom query tools).
   */
  extraTools?: ExtraToolsInput;
  /**
   * Optional per-step tool-gating hook forwarded to the agentic tool loop
   * (e.g. restricting `activeTools` on early turns).
   */
  prepareStep?: PrepareStepHook;
  /** Optional pre-configured Vercel AI SDK `LanguageModel` instance (overrides provider/apiKey). */
  languageModel?: LanguageModel;
}

/** Configuration for any named or custom harness resolved through the registry. */
export interface CustomHarnessConfig {
  /** Registered harness name, e.g. `'detektive'`, `'claudecode'`, `'opencode'`, or a custom name. */
  harness: string;
  /** Optional model identifier understood by the harness. */
  model?: string;
  /** Optional provider identifier understood by the harness. */
  provider?: string;
  /** Optional default working directory for agentic runs. */
  cwd?: string;
  /** Additional harness-specific configuration options. */
  [key: string]: unknown;
}

/** Union of built-in Detektive harness config and arbitrary custom harness configs. */
export type HarnessConfig = DetektiveHarnessConfig | CustomHarnessConfig;

/**
 * The harness interface the rest of Detektive depends on. Keeping review code
 * behind this boundary lets users swap between the built-in Detektive BYO-key
 * harness, agentic SDK harnesses (Claude Code, OpenCode), or any custom
 * implementation without touching review orchestration.
 */
export interface Harness {
  /** Identity and capability metadata for this harness. */
  readonly info: HarnessInfo;
  /** Configuration snapshot this harness was constructed with. */
  readonly config: Readonly<Record<string, unknown>>;
  /** Free-text completion or agentic run. */
  text(opts: CompleteOptions): Promise<string>;
  /** Schema-constrained completion — the primary path for producing findings. */
  object<T>(opts: StructuredOptions<T>): Promise<T>;
  /** Optional cleanup hook for stateful harnesses (e.g. shutting down an embedded server). */
  dispose?(): Promise<void>;
  /** Explicit resource management hook (`await using harness = ...`). */
  [Symbol.asyncDispose]?(): Promise<void>;
}

/** Factory that constructs a `Harness` from its configuration. */
export type HarnessFactory<TConfig extends CustomHarnessConfig = CustomHarnessConfig> = (
  config: TConfig,
) => Harness;

/** Input to `defineHarness()` for creating custom harnesses with minimal boilerplate. */
export interface DefineHarnessInput {
  /** Unique harness identifier. */
  name: string;
  /** Optional configured model identifier. */
  model?: string;
  /** Optional configured provider identifier. */
  provider?: string;
  /** Optional declared capabilities. */
  capabilities?: HarnessCapabilities;
  /** Optional configuration snapshot to expose on `harness.config`. */
  config?: Readonly<Record<string, unknown>>;
  /** Free-text completion implementation. */
  text(opts: CompleteOptions): Promise<string>;
  /**
   * Optional structured completion implementation. When omitted, `defineHarness()`
   * automatically augments the prompt with the JSON Schema derived from `opts.schema`,
   * calls `text()`, extracts the JSON payload, and validates it with Zod.
   */
  object?<T>(opts: StructuredOptions<T>): Promise<T>;
  /** Optional cleanup hook; automatically wired to `[Symbol.asyncDispose]`. */
  dispose?(): Promise<void>;
}
