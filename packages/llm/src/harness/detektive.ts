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
  Harness,
  ProviderName,
  StructuredOptions,
} from '../types.js';
import { createReadOnlyWorkspaceTools } from './workspace-tools.js';

const DEFAULT_MAX_TURNS = 12;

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

  const rawExtra =
    typeof config.extraTools === 'function'
      ? config.extraTools({
          cwd,
          ...(opts.onEvent !== undefined ? { onEvent: opts.onEvent } : {}),
        })
      : config.extraTools;

  const tools: ToolSet = { ...baseTools };
  if (rawExtra) {
    const allowedSet = allowedTools !== undefined ? new Set(allowedTools) : undefined;
    const disallowedSet = new Set(disallowedTools ?? []);
    for (const [name, definition] of Object.entries(rawExtra)) {
      if (disallowedSet.has(name)) continue;
      if (allowedSet !== undefined && !allowedSet.has(name)) continue;
      tools[name] = definition;
    }
  }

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
  const model = resolveModel(config);
  const agentic = config.agentic === true;
  const configSnapshot: Readonly<Record<string, unknown>> = {
    harness: 'detektive',
    provider: config.provider,
    model: config.model,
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
          const custom = config.prepareStep?.({ stepNumber, maxTurns, toolNames });
          if (custom?.activeTools !== undefined) {
            const valid = custom.activeTools.filter((name) => name in tools);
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

      if (!toolConfig) {
        const result = await generateText({
          model,
          ...instructions(system),
          ...abortOption(signal),
          prompt,
          output: Output.object({ schema }),
        });
        emitUsage(onEvent, result.usage);
        return result.output;
      }

      const { tools, maxTurns } = toolConfig;
      const toolNames = Object.keys(tools);
      const buildPrepareStep =
        (disableOnLastStep: boolean) =>
        ({ stepNumber }: { readonly stepNumber: number }) => {
          if (disableOnLastStep && stepNumber >= maxTurns - 1) {
            return { activeTools: [] };
          }
          const custom = config.prepareStep?.({ stepNumber, maxTurns, toolNames });
          if (custom?.activeTools !== undefined) {
            const valid = custom.activeTools.filter((name) => name in tools);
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
          ...(config.prepareStep !== undefined ? { prepareStep: buildPrepareStep(false) } : {}),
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

        const formatted = await generateText({
          model,
          ...instructions(system),
          ...abortOption(signal),
          prompt: synthesisPrompt,
          output: Output.object({ schema }),
        });
        emitUsage(onEvent, formatted.usage);
        return formatted.output;
      };

      // Google Gemini does not support combining function calling (`tools`) with
      // `responseMimeType: "application/json"` (`Output.object`) on the same call.
      if (config.provider === 'google') {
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
