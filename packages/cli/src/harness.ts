import {
  createHarness,
  type DetektiveHarnessConfig,
  type Harness,
  type HarnessConfig,
  type HarnessPermissionMode,
  type ProviderName,
} from '@detektive/llm';
import type { ClaudeCodeHarnessConfig } from '@detektive/llm/harness/claudecode';
import type { OpenCodeHarnessConfig, OpenCodeMode } from '@detektive/llm/harness/opencode';

export const DEFAULT_DETEKTIVE_PROVIDER: ProviderName = 'anthropic';
export const DEFAULT_DETEKTIVE_MODEL = 'claude-opus-5-6';

export const PERMISSION_MODES: readonly HarnessPermissionMode[] = [
  'read-only',
  'default',
  'auto',
  'bypass',
];

/*
 * auto = attempts `client` first and if no opencode is connected/found uses `sdk`
 * client = uses @opencode/client, attempts to connect to opencode server or use a local opencode service
 * sdk = spawns a in memory opencode process via @opencode/sdk
 */
export const OPENCODE_MODES: readonly OpenCodeMode[] = ['auto', 'client', 'sdk'];

export interface HarnessCliOptions {
  harness: string;
  provider?: string;
  model?: string;
  baseUrl?: string;
  agentic?: boolean;
  permissionMode: string;
  maxTurns?: string;
  opencodeUrl?: string;
  opencodeMode: string;
}

interface ReviewHarnessContext {
  readonly options: HarnessCliOptions;
  readonly cwd: string;
  readonly permissionMode: HarnessPermissionMode;
  readonly maxTurns: number | undefined;
}

type HarnessConfigBuilder = (ctx: ReviewHarnessContext) => HarnessConfig;

export function parsePermissionMode(raw: string): HarnessPermissionMode {
  if ((PERMISSION_MODES as readonly string[]).includes(raw)) {
    return raw as HarnessPermissionMode;
  }
  throw new Error(
    `Invalid --permission-mode "${raw}". Expected one of: ${PERMISSION_MODES.join(', ')}.`,
  );
}

export function parseOpenCodeMode(raw: string): OpenCodeMode {
  if ((OPENCODE_MODES as readonly string[]).includes(raw)) {
    return raw as OpenCodeMode;
  }
  throw new Error(
    `Invalid --opencode-mode "${raw}". Expected one of: ${OPENCODE_MODES.join(', ')}.`,
  );
}

function parseOptionalPositiveInt(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid ${flag} "${raw}". Expected a positive integer.`);
  }
  return parsed;
}

export const HARNESS_CONFIG_BUILDERS = new Map<string, HarnessConfigBuilder>([
  [
    'detektive',
    ({ options, cwd, permissionMode, maxTurns }) => {
      const provider = (options.provider ?? DEFAULT_DETEKTIVE_PROVIDER) as ProviderName;
      if ((provider === 'custom' || provider === 'openrouter') && options.model === undefined) {
        throw new Error(`--model <id> is required when using --provider ${provider}.`);
      }
      return {
        harness: 'detektive',
        provider,
        model: options.model ?? DEFAULT_DETEKTIVE_MODEL,
        ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
        cwd,
        ...(options.agentic ? { agentic: true } : {}),
        permissionMode,
        ...(maxTurns !== undefined ? { maxTurns } : {}),
      } satisfies DetektiveHarnessConfig;
    },
  ],
  [
    'claudecode',
    ({ options, cwd, permissionMode, maxTurns }) =>
      ({
        harness: 'claudecode',
        cwd,
        permissionMode,
        ...(options.model !== undefined ? { model: options.model } : {}),
        ...(maxTurns !== undefined ? { maxTurns } : {}),
      }) satisfies ClaudeCodeHarnessConfig,
  ],
  [
    'opencode',
    ({ options, cwd, permissionMode }) =>
      ({
        harness: 'opencode',
        cwd,
        permissionMode,
        mode: parseOpenCodeMode(options.opencodeMode),
        ...(options.provider !== undefined ? { provider: options.provider } : {}),
        ...(options.model !== undefined ? { model: options.model } : {}),
        ...(options.opencodeUrl !== undefined ? { baseUrl: options.opencodeUrl } : {}),
      }) satisfies OpenCodeHarnessConfig,
  ],
]);

function buildDefaultHarnessConfig({
  options,
  cwd,
  permissionMode,
  maxTurns,
}: ReviewHarnessContext): HarnessConfig {
  return {
    harness: options.harness,
    cwd,
    permissionMode,
    ...(options.provider !== undefined ? { provider: options.provider } : {}),
    ...(options.model !== undefined ? { model: options.model } : {}),
    ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
    ...(maxTurns !== undefined ? { maxTurns } : {}),
  };
}

export function createReviewHarness(options: HarnessCliOptions, cwd = process.cwd()): Harness {
  const ctx: ReviewHarnessContext = {
    options,
    cwd,
    permissionMode: parsePermissionMode(options.permissionMode),
    maxTurns: parseOptionalPositiveInt(options.maxTurns, '--max-turns'),
  };

  const buildConfig = HARNESS_CONFIG_BUILDERS.get(options.harness) ?? buildDefaultHarnessConfig;
  return createHarness(buildConfig(ctx));
}
