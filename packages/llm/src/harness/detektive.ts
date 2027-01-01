import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import {
  generateText,
  NoOutputGeneratedError,
  Output,
  stepCountIs,
  type LanguageModel,
  type ToolSet,
} from 'ai';
import { buildStructuredPrompt, parseStructuredOutput, zodToJsonSchema } from '../structured.js';
import type {
  CompleteOptions,
  DetektiveHarnessConfig,
  ExtraToolsInput,
  Harness,
  PrepareStepHook,
  ProviderName,
  StructuredOptions,
} from '../types.js';
import { createReadOnlyWorkspaceTools } from './workspace-tools.js';

const DEFAULT_MAX_TURNS = 12;
const DEFAULT_OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';

type BuiltInProviderName = Exclude<ProviderName, 'custom'>;

const ENV_KEYS: Record<BuiltInProviderName, string> = {
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  google: 'GOOGLE_GENERATIVE_AI_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
};

function isProviderName(value: unknown): value is ProviderName {
  return (
    value === 'anthropic' ||
    value === 'openai' ||
    value === 'google' ||
    value === 'openrouter' ||
    value === 'custom'
  );
}

function validateBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid baseUrl "${raw}". Expected an http:// or https:// URL.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid baseUrl "${raw}". Expected an http:// or https:// URL.`);
  }
  return trimmed;
}

function resolveBaseUrl(config: DetektiveHarnessConfig): string | undefined {
  const raw =
    config.baseUrl ??
    (config.provider === 'custom' ? process.env['DETEKTIVE_BASE_URL'] : undefined);
  if (raw === undefined || raw.trim().length === 0) {
    return undefined;
  }
  return validateBaseUrl(raw);
}

function resolveModel(config: DetektiveHarnessConfig, baseUrl: string | undefined): LanguageModel {
  if (config.languageModel) {
    return config.languageModel;
  }

  if (!isProviderName(config.provider)) {
    throw new Error(
      `Unknown Detektive harness provider "${String(config.provider)}". Expected one of: anthropic, openai, google, openrouter, custom.`,
    );
  }

  if (config.provider === 'custom') {
    if (!baseUrl) {
      throw new Error(
        'Provider "custom" requires a base URL. Pass --base-url, config.baseUrl, or set DETEKTIVE_BASE_URL.',
      );
    }
    if (config.model.trim().length === 0) {
      throw new Error('Provider "custom" requires a non-empty model id.');
    }
    const apiKey =
      config.apiKey ?? process.env['DETEKTIVE_API_KEY'] ?? process.env['OPENAI_API_KEY'] ?? '';
    return createOpenAI({ baseURL: baseUrl, apiKey, name: 'custom' }).chat(config.model);
  }

  const envKey = ENV_KEYS[config.provider];
  const apiKey = config.apiKey ?? process.env[envKey];
  if (!apiKey) {
    throw new Error(`No API key for provider "${config.provider}". Set ${envKey} or pass apiKey.`);
  }

  if (config.provider === 'openrouter') {
    if (config.model.trim().length === 0) {
      throw new Error('Provider "openrouter" requires a non-empty model id.');
    }
    return createOpenAI({
      baseURL: baseUrl ?? DEFAULT_OPENROUTER_BASE_URL,
      apiKey,
      name: 'openrouter',
      headers: {
        'HTTP-Referer': 'https://detektive.dev',
        'X-Title': 'Detektive',
      },
    }).chat(config.model);
  }

  const providerOptions = {
    apiKey,
    ...(baseUrl !== undefined ? { baseURL: baseUrl } : {}),
  };

  switch (config.provider) {
    case 'anthropic':
      return createAnthropic(providerOptions)(config.model);
    case 'openai':
      return createOpenAI(providerOptions)(config.model);
    case 'google':
      return createGoogleGenerativeAI(providerOptions)(config.model);
  }
}

/** Omit `instructions` entirely when unset (required by exactOptionalPropertyTypes). */
function instructions(system: string | undefined): { instructions?: string } {
  return system === undefined ? {} : { instructions: system };
}

/** Omit `abortSignal` entirely when unset (required by exactOptionalPropertyTypes). */
function abortOption(signal: AbortSignal | undefined): { abortSignal?: AbortSignal } {
  return signal === undefined ? {} : { abortSignal: signal };
}

function emitUsage(
  onEvent: CompleteOptions['onEvent'],
  usage: { inputTokens?: number | undefined; outputTokens?: number | undefined } | undefined,
): void {
  if (!onEvent || !usage) return;
  const inputTokens = usage.inputTokens;
  const outputTokens = usage.outputTokens;
  if (inputTokens === undefined && outputTokens === undefined) return;
  onEvent({
    type: 'usage',
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
  });
}

function materializeExtraTools(
  input: ExtraToolsInput | undefined,
  cwd: string,
  onEvent: CompleteOptions['onEvent'],
): ToolSet | undefined {
  if (input === undefined) return undefined;
  return typeof input === 'function'
    ? input({ cwd, ...(onEvent !== undefined ? { onEvent } : {}) })
    : input;
}

function resolveCombinedActiveTools(
  configHook: PrepareStepHook | undefined,
  callHook: PrepareStepHook | undefined,
  ctx: {
    readonly stepNumber: number;
    readonly maxTurns: number;
    readonly toolNames: readonly string[];
  },
): readonly string[] | undefined {
  const fromConfig = configHook?.(ctx)?.activeTools;
  const fromCall = callHook?.(ctx)?.activeTools;
  if (fromConfig !== undefined && fromCall !== undefined) {
    const callSet = new Set(fromCall);
    return fromConfig.filter((name) => callSet.has(name));
  }
  return fromCall ?? fromConfig;
}

function resolveActiveTools(
  config: DetektiveHarnessConfig,
  opts: CompleteOptions,
): { tools: ToolSet; maxTurns: number } | undefined {
  const explicitlyDisabled = opts.allowedTools?.length === 0;
  if (explicitlyDisabled) {
    return undefined;
  }

  const explicitlyEnabled = (opts.allowedTools?.length ?? 0) > 0;
  const isAgentic = config.agentic === true || explicitlyEnabled;
  if (!isAgentic) {
    return undefined;
  }

  const cwd = opts.cwd ?? config.cwd ?? process.cwd();
  const allowedTools = opts.allowedTools ?? config.allowedTools;
  const disallowedTools = opts.disallowedTools ?? config.disallowedTools;
  const baseTools = createReadOnlyWorkspaceTools({
    cwd,
    ...(allowedTools !== undefined ? { allowedTools } : {}),
    ...(disallowedTools !== undefined ? { disallowedTools } : {}),
    ...(opts.onEvent !== undefined ? { onEvent: opts.onEvent } : {}),
  });

  const tools: ToolSet = { ...baseTools };
  const allowedSet = allowedTools !== undefined ? new Set(allowedTools) : undefined;
  const disallowedSet = new Set(disallowedTools ?? []);
  const mergeExtra = (rawExtra: ToolSet | undefined): void => {
    if (!rawExtra) return;
    for (const [name, definition] of Object.entries(rawExtra)) {
      if (disallowedSet.has(name)) continue;
      if (allowedSet !== undefined && !allowedSet.has(name)) continue;
      tools[name] = definition;
    }
  };

  mergeExtra(materializeExtraTools(config.extraTools, cwd, opts.onEvent));
  mergeExtra(materializeExtraTools(opts.extraTools, cwd, opts.onEvent));

  if (Object.keys(tools).length === 0) {
    return undefined;
  }

  const maxTurns = Math.max(2, opts.maxTurns ?? config.maxTurns ?? DEFAULT_MAX_TURNS);
  return { tools, maxTurns };
}

function summarizeStepsForSynthesis(
  steps: readonly {
    readonly text: string;
    readonly toolCalls: readonly { readonly toolName: string; readonly input: unknown }[];
    readonly toolResults: readonly { readonly toolName: string; readonly output: unknown }[];
  }[],
): string {
  const parts: string[] = [];
  let charBudget = 120_000;

  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    if (!step) continue;
    const stepLines: string[] = [];

    if (step.text.trim().length > 0) {
      stepLines.push(`Assistant notes:\n${step.text.trim()}`);
    }
    for (let j = 0; j < step.toolResults.length; j += 1) {
      const tr = step.toolResults[j];
      if (!tr) continue;
      const tc = step.toolCalls[j];
      const inputSummary = tc ? JSON.stringify(tc.input) : '';
      const outputStr = typeof tr.output === 'string' ? tr.output : JSON.stringify(tr.output);
      stepLines.push(`Tool ${tr.toolName}(${inputSummary}):\n${outputStr.slice(0, 8_000)}`);
    }

    if (stepLines.length > 0) {
      const block = `--- Step ${i + 1} ---\n${stepLines.join('\n\n')}`;
      if (block.length > charBudget && parts.length > 0) {
        parts.push('[earlier/additional tool output truncated due to synthesis budget]');
        break;
      }
      parts.push(block);
      charBudget -= block.length;
    }
  }

  return parts.join('\n\n');
}

/**
 * Create Detektive's built-in BYO-key LLM harness (`detektive`), backed by the Vercel AI SDK.
 *
 * When `agentic: true`, equips the model with sandboxed read-only workspace tools
 * (`read_file`, `list_files`, `grep_search`, `git_show`) and executes a bounded multi-step
 * tool loop via Vercel AI SDK.
 */
export function createDetektiveHarness(config: DetektiveHarnessConfig): Harness {
  const baseUrl = resolveBaseUrl(config);
  const model = resolveModel(config, baseUrl);
  const effectiveBaseUrl =
    baseUrl ?? (config.provider === 'openrouter' ? DEFAULT_OPENROUTER_BASE_URL : undefined);
  const agentic = config.agentic === true;
  const configSnapshot: Readonly<Record<string, unknown>> = {
    harness: 'detektive',
    provider: config.provider,
    model: config.model,
    ...(effectiveBaseUrl !== undefined ? { baseUrl: effectiveBaseUrl } : {}),
    ...(agentic ? { agentic: true } : {}),
    ...(config.maxTurns !== undefined ? { maxTurns: config.maxTurns } : {}),
    ...(config.permissionMode !== undefined ? { permissionMode: config.permissionMode } : {}),
    ...(config.cwd !== undefined ? { cwd: config.cwd } : {}),
  };

  return {
    info: {
      name: 'detektive',
      provider: config.provider,
      model: config.model,
      capabilities: {
        agentic,
        structuredOutput: true,
        events: true,
        extraTools: agentic,
      },
    },
    config: configSnapshot,
    async text(opts: CompleteOptions) {
      const { system, prompt, signal, onEvent } = opts;
      const toolConfig = resolveActiveTools(config, opts);

      if (!toolConfig) {
        const result = await generateText({
          model,
          ...instructions(system),
          ...abortOption(signal),
          prompt,
        });
        if (onEvent && result.text.length > 0) {
          onEvent({ type: 'text-delta', text: result.text });
        }
        emitUsage(onEvent, result.usage);
        return result.text;
      }

      const { tools, maxTurns } = toolConfig;
      const toolNames = Object.keys(tools);
      const buildPrepareStep =
        (disableOnLastStep: boolean) =>
        ({ stepNumber }: { readonly stepNumber: number }) => {
          if (disableOnLastStep && stepNumber >= maxTurns - 1) {
            return { activeTools: [] };
          }
          const active = resolveCombinedActiveTools(config.prepareStep, opts.prepareStep, {
            stepNumber,
            maxTurns,
            toolNames,
          });
          if (active !== undefined) {
            const valid = active.filter((name) => name in tools);
            return { activeTools: valid };
          }
          return {};
        };

      const result = await generateText({
        model,
        ...instructions(system),
        ...abortOption(signal),
        prompt,
        tools,
        stopWhen: stepCountIs(maxTurns),
        prepareStep: buildPrepareStep(true),
      });
      if (onEvent && result.text.length > 0) {
        onEvent({ type: 'text-delta', text: result.text });
      }
      emitUsage(onEvent, result.usage);
      return result.text;
    },
    async object<T>(opts: StructuredOptions<T>) {
      const { system, prompt, schema, signal, onEvent } = opts;
      const toolConfig = resolveActiveTools(config, opts);

      const generateStructuredObject = async (targetPrompt: string): Promise<T> => {
        try {
          const formatted = await generateText({
            model,
            ...instructions(system),
            ...abortOption(signal),
            prompt: targetPrompt,
            output: Output.object({ schema }),
          });
          emitUsage(onEvent, formatted.usage);
          return formatted.output;
        } catch (error) {
          const allowPromptFallback =
            config.provider === 'custom' || config.provider === 'openrouter';
          if (!allowPromptFallback || signal?.aborted) {
            throw error;
          }
          // Some OpenAI-compatible / OpenRouter models do not support `response_format: json_schema`.
          const jsonSchema = zodToJsonSchema(schema);
          const fallback = await generateText({
            model,
            ...instructions(system),
            ...abortOption(signal),
            prompt: buildStructuredPrompt(targetPrompt, jsonSchema),
          });
          emitUsage(onEvent, fallback.usage);
          return parseStructuredOutput(fallback.text, schema, 'detektive');
        }
      };

      if (!toolConfig) {
        return generateStructuredObject(prompt);
      }

      const { tools, maxTurns } = toolConfig;
      const toolNames = Object.keys(tools);
      const buildPrepareStep =
        (disableOnLastStep: boolean) =>
        ({ stepNumber }: { readonly stepNumber: number }) => {
          if (disableOnLastStep && stepNumber >= maxTurns - 1) {
            return { activeTools: [] };
          }
          const active = resolveCombinedActiveTools(config.prepareStep, opts.prepareStep, {
            stepNumber,
            maxTurns,
            toolNames,
          });
          if (active !== undefined) {
            const valid = active.filter((name) => name in tools);
            return { activeTools: valid };
          }
          return {};
        };

      const runToolLoopThenParse = async (): Promise<T> => {
        const jsonSchema = zodToJsonSchema(schema);
        const raw = await generateText({
          model,
          ...instructions(system),
          ...abortOption(signal),
          prompt: buildStructuredPrompt(prompt, jsonSchema),
          tools,
          stopWhen: stepCountIs(maxTurns),
          ...(config.prepareStep !== undefined || opts.prepareStep !== undefined
            ? { prepareStep: buildPrepareStep(false) }
            : {}),
        });
        emitUsage(onEvent, raw.usage);

        if (raw.text.trim().length > 0) {
          try {
            return parseStructuredOutput(raw.text, schema, 'detektive');
          } catch {
            // Fall through to structured synthesis below
          }
        }

        // Either the model hit `maxTurns` mid-investigation (empty final `raw.text`) or
        // concluded in prose. Preserve the full original prompt plus every tool result and
        // note collected across steps, then emit the final structured object in a clean
        // tool-free synthesis call.
        const transcript = summarizeStepsForSynthesis(raw.steps);
        const synthesisPrompt = [
          prompt,
          transcript.length > 0
            ? `<agent_investigation_transcript>\n${transcript}\n</agent_investigation_transcript>`
            : '',
          'Tool exploration is complete. Based on the diff and every file/search result gathered in <agent_investigation_transcript> above, emit the final structured JSON response now.',
        ]
          .filter((s) => s.length > 0)
          .join('\n\n');

        return generateStructuredObject(synthesisPrompt);
      };

      // Google Gemini, OpenRouter, and many OpenAI-compatible custom endpoints do not
      // reliably support combining function calling (`tools`) with `response_format`
      // (`Output.object`) on the same call.
      if (
        config.provider === 'google' ||
        config.provider === 'openrouter' ||
        config.provider === 'custom'
      ) {
        return runToolLoopThenParse();
      }

      try {
        const result = await generateText({
          model,
          ...instructions(system),
          ...abortOption(signal),
          prompt,
          tools,
          stopWhen: stepCountIs(maxTurns),
          prepareStep: buildPrepareStep(true),
          output: Output.object({ schema }),
        });
        emitUsage(onEvent, result.usage);
        return result.output;
      } catch (error) {
        if (!NoOutputGeneratedError.isInstance(error)) {
          throw error;
        }
        return runToolLoopThenParse();
      }
    },
  };
}
