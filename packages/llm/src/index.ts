/**
 * @detektive/llm — Detektive's custom LLM harness & extensible harness runtime.
 *
 * Detektive's review logic talks to the `Harness` interface, never to a provider
 * or agent SDK directly. By default, `@detektive/llm` runs Detektive's own
 * BYO-key harness built on the Vercel AI SDK (`ai-sdk`), and supports custom
 * harnesses via `defineHarness()` / `registerHarness()` as well as built-in
 * third-party agent harness subpaths:
 *
 * - `@detektive/llm/harness/claudecode` — Claude Agent SDK
 * - `@detektive/llm/harness/opencode` — OpenCode (`@opencode/client` with `@opencode/sdk` fallback)
 */
export { createAiSdkHarness } from './harness/ai-sdk.js';
export {
  createHarness,
  createHarnessRegistry,
  defaultHarnessRegistry,
  defineHarness,
  isHarness,
  listHarnesses,
  registerHarness,
  resolveHarness,
  unregisterHarness,
  type HarnessRegistry,
} from './registry.js';
export {
  buildStructuredPrompt,
  extractJson,
  parseStructuredOutput,
  zodToJsonSchema,
} from './structured.js';
export type {
  AiSdkHarnessConfig,
  CompleteOptions,
  CustomHarnessConfig,
  DefineHarnessInput,
  Harness,
  HarnessCapabilities,
  HarnessConfig,
  HarnessEvent,
  HarnessFactory,
  HarnessInfo,
  HarnessPermissionMode,
  ProviderName,
  StructuredOptions,
} from './types.js';
