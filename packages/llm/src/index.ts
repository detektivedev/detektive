/**
 * @detektive/llm — Detektive's custom LLM harness & extensible harness runtime.
 *
 * Detektive's review logic talks to the `Harness` interface, never to a provider
 * or agent SDK directly. By default, `@detektive/llm` runs Detektive's own
 * BYO-key harness (`detektive`, backed by the Vercel AI SDK), and supports custom
 * harnesses via `defineHarness()` / `registerHarness()` as well as built-in
 * third-party agent harness subpaths:
 *
 * - `@detektive/llm/harness/detektive` — Detektive BYO-key harness (also re-exported from `@detektive/llm`)
 * - `@detektive/llm/harness/claudecode` — Claude Agent SDK
 * - `@detektive/llm/harness/opencode` — OpenCode (`@opencode/client` with `@opencode/sdk` fallback)
 */
export { createDetektiveHarness } from './harness/detektive.js';
export {
  CODEGRAPH_TOOL_NAMES,
  CodeGraphSession,
  createCodeGraphPrepareStep,
  createCodeGraphSession,
  DEFAULT_CODEGRAPH_DIR_NAME,
  type CodeGraphSessionOptions,
  type CodeGraphToolName,
  type CodeGraphToolPhase,
  type CreateCodeGraphToolsOptions,
} from './harness/codegraph.js';
export {
  createReadOnlyWorkspaceTools,
  DETEKTIVE_READ_ONLY_TOOLS,
  type CreateWorkspaceToolsOptions,
  type DetektiveToolName,
} from './harness/workspace-tools.js';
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
  CompleteOptions,
  CustomHarnessConfig,
  DefineHarnessInput,
  DetektiveHarnessConfig,
  ExtraToolsInput,
  Harness,
  HarnessCapabilities,
  HarnessConfig,
  HarnessEvent,
  HarnessFactory,
  HarnessInfo,
  HarnessPermissionMode,
  PrepareStepHook,
  ProviderName,
  StructuredOptions,
} from './types.js';
