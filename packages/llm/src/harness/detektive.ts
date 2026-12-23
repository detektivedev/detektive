import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { generateText, Output, type LanguageModel } from 'ai';
import type {
  CompleteOptions,
  DetektiveHarnessConfig,
  Harness,
  ProviderName,
  StructuredOptions,
} from '../types.js';

const ENV_KEYS: Record<ProviderName, string> = {
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  google: 'GOOGLE_GENERATIVE_AI_API_KEY',
};

function isProviderName(value: unknown): value is ProviderName {
  return value === 'anthropic' || value === 'openai' || value === 'google';
}

function resolveModel(config: DetektiveHarnessConfig): LanguageModel {
  if (config.languageModel) {
    return config.languageModel;
  }

  if (!isProviderName(config.provider)) {
    throw new Error(
      `Unknown Detektive harness provider "${String(config.provider)}". Expected one of: anthropic, openai, google.`,
    );
  }

  const envKey = ENV_KEYS[config.provider];
  const apiKey = config.apiKey ?? process.env[envKey];
  if (!apiKey) {
    throw new Error(`No API key for provider "${config.provider}". Set ${envKey} or pass apiKey.`);
  }

  switch (config.provider) {
    case 'anthropic':
      return createAnthropic({ apiKey })(config.model);
    case 'openai':
      return createOpenAI({ apiKey })(config.model);
    case 'google':
      return createGoogleGenerativeAI({ apiKey })(config.model);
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

/**
 * Create Detektive's built-in BYO-key LLM harness (`detektive`), backed by the Vercel AI SDK.
 */
export function createDetektiveHarness(config: DetektiveHarnessConfig): Harness {
  const model = resolveModel(config);
  const configSnapshot: Readonly<Record<string, unknown>> = {
    harness: 'detektive',
    provider: config.provider,
    model: config.model,
    ...(config.cwd !== undefined ? { cwd: config.cwd } : {}),
  };

  return {
    info: {
      name: 'detektive',
      provider: config.provider,
      model: config.model,
      capabilities: {
        agentic: false,
        structuredOutput: true,
        events: true,
      },
    },
    config: configSnapshot,
    async text({ system, prompt, signal, onEvent }: CompleteOptions) {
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
    },
    async object<T>({ system, prompt, schema, signal, onEvent }: StructuredOptions<T>) {
      const result = await generateText({
        model,
        ...instructions(system),
        ...abortOption(signal),
        prompt,
        output: Output.object({ schema }),
      });
      emitUsage(onEvent, result.usage);
      return result.output;
    },
  };
}
