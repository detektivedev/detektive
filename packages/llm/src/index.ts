/**
 * @detektive/llm — provider-agnostic LLM harness.
 *
 * Detektive's review logic talks to this harness, never to a provider SDK
 * directly. The harness is built on the Vercel AI SDK so it can run on
 * Anthropic / OpenAI / Google (bring-your-own-key), and can be swapped for
 * another backing SDK without touching review code.
 */
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { generateText, Output, type LanguageModel } from 'ai';
import type { z } from 'zod';

export type ProviderName = 'anthropic' | 'openai' | 'google';

export interface HarnessConfig {
  /** Which provider to route to. */
  provider: ProviderName;
  /** Provider-specific model id, e.g. "claude-opus-4-8" or "gpt-5". */
  model: string;
  /** API key. Falls back to the provider's conventional env var when omitted. */
  apiKey?: string;
}

const ENV_KEYS: Record<ProviderName, string> = {
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  google: 'GOOGLE_GENERATIVE_AI_API_KEY',
};

function resolveModel(config: HarnessConfig): LanguageModel {
  const apiKey = config.apiKey ?? process.env[ENV_KEYS[config.provider]];
  if (!apiKey) {
    throw new Error(
      `No API key for provider "${config.provider}". Set ${ENV_KEYS[config.provider]} or pass apiKey.`,
    );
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

export interface CompleteOptions {
  system?: string;
  prompt: string;
}

export interface StructuredOptions<T> extends CompleteOptions {
  /** Zod schema the model output must conform to. */
  schema: z.ZodType<T>;
}

/**
 * The harness interface the rest of Detektive depends on. Keeping review code
 * behind this boundary is what lets us change the backing SDK later.
 */
export interface Harness {
  readonly config: HarnessConfig;
  /** Free-text completion. */
  text(opts: CompleteOptions): Promise<string>;
  /** Schema-constrained completion — the primary path for producing findings. */
  object<T>(opts: StructuredOptions<T>): Promise<T>;
}

export function createHarness(config: HarnessConfig): Harness {
  const model = resolveModel(config);
  return {
    config,
    async text({ system, prompt }) {
      const { text } = await generateText({ model, ...instructions(system), prompt });
      return text;
    },
    async object<T>({ system, prompt, schema }: StructuredOptions<T>) {
      const { output } = await generateText({
        model,
        ...instructions(system),
        prompt,
        output: Output.object({ schema }),
      });
      return output;
    },
  };
}
