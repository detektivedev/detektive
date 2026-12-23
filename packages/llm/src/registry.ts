import { createClaudeCodeHarness, type ClaudeCodeHarnessConfig } from './harness/claudecode.js';
import { createDetektiveHarness } from './harness/detektive.js';
import { createOpenCodeHarness, type OpenCodeHarnessConfig } from './harness/opencode.js';
import { buildStructuredPrompt, parseStructuredOutput, zodToJsonSchema } from './structured.js';
import type {
  CompleteOptions,
  CustomHarnessConfig,
  DefineHarnessInput,
  DetektiveHarnessConfig,
  Harness,
  HarnessConfig,
  HarnessFactory,
  StructuredOptions,
} from './types.js';

/** Runtime type guard for checking whether a value is already a `Harness` instance. */
export function isHarness(value: unknown): value is Harness {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  const info = candidate['info'];
  return (
    typeof candidate['text'] === 'function' &&
    typeof candidate['object'] === 'function' &&
    typeof info === 'object' &&
    info !== null &&
    typeof (info as Record<string, unknown>)['name'] === 'string'
  );
}

/**
 * Helper for creating a custom `Harness` with minimal boilerplate.
 *
 * - Automatically provides a Zod-validated JSON fallback for `object()` when
 *   only `text()` is implemented.
 * - Wires `[Symbol.asyncDispose]` automatically when `dispose()` is provided.
 */
export function defineHarness(input: DefineHarnessInput): Harness {
  const name = input.name.trim();
  if (name.length === 0) {
    throw new Error('Harness name must be a non-empty string.');
  }

  const info = {
    name,
    ...(input.model !== undefined ? { model: input.model } : {}),
    ...(input.provider !== undefined ? { provider: input.provider } : {}),
    capabilities: {
      agentic: false,
      structuredOutput: input.object !== undefined,
      events: false,
      ...input.capabilities,
    },
  };

  const config: Readonly<Record<string, unknown>> = input.config ?? {
    harness: name,
    ...(input.provider !== undefined ? { provider: input.provider } : {}),
    ...(input.model !== undefined ? { model: input.model } : {}),
  };

  const disposeFn =
    input.dispose !== undefined
      ? (): Promise<void> => input.dispose?.() ?? Promise.resolve()
      : undefined;

  const harness: Harness = {
    info,
    config,
    text(opts: CompleteOptions): Promise<string> {
      return input.text(opts);
    },
    async object<T>(opts: StructuredOptions<T>): Promise<T> {
      if (input.object !== undefined) {
        return input.object(opts);
      }
      const jsonSchema = zodToJsonSchema(opts.schema);
      const raw = await input.text({
        ...opts,
        prompt: buildStructuredPrompt(opts.prompt, jsonSchema),
      });
      return parseStructuredOutput(raw, opts.schema, name);
    },
    ...(disposeFn !== undefined
      ? {
          dispose: disposeFn,
          [Symbol.asyncDispose]: disposeFn,
        }
      : {}),
  };

  return harness;
}

/** Registry mapping harness names to factories. */
export interface HarnessRegistry {
  /** Register or replace a harness factory by name. */
  register<TConfig extends CustomHarnessConfig = CustomHarnessConfig>(
    name: string,
    factory: HarnessFactory<TConfig>,
  ): void;
  /** Remove a registered harness factory. Returns `true` if it existed. */
  unregister(name: string): boolean;
  /** Check whether a harness name is registered. */
  has(name: string): boolean;
  /** List all registered harness names. */
  list(): readonly string[];
  /** Instantiate a harness from its config (defaults to `'detektive'` when `harness` is omitted). */
  create(config: HarnessConfig): Harness;
}

function normalizeHarnessName(name: string): string {
  const normalized = name.trim();
  if (normalized.length === 0) {
    throw new Error('Harness name must be a non-empty string.');
  }
  return normalized;
}

/** Create an isolated `HarnessRegistry`, optionally seeded with initial factories. */
export function createHarnessRegistry(
  initial?: Readonly<Record<string, HarnessFactory>>,
): HarnessRegistry {
  const factories = new Map<string, HarnessFactory>();

  if (initial) {
    for (const [name, factory] of Object.entries(initial)) {
      factories.set(normalizeHarnessName(name), factory);
    }
  }

  return {
    register<TConfig extends CustomHarnessConfig = CustomHarnessConfig>(
      name: string,
      factory: HarnessFactory<TConfig>,
    ): void {
      factories.set(normalizeHarnessName(name), factory as HarnessFactory);
    },
    unregister(name: string): boolean {
      return factories.delete(normalizeHarnessName(name));
    },
    has(name: string): boolean {
      return factories.has(normalizeHarnessName(name));
    },
    list(): readonly string[] {
      return [...factories.keys()];
    },
    create(config: HarnessConfig): Harness {
      const harnessName = normalizeHarnessName(config.harness ?? 'detektive');
      const factory = factories.get(harnessName);
      if (!factory) {
        const available = [...factories.keys()].join(', ') || '(none)';
        throw new Error(
          `Unknown harness "${harnessName}". Registered harnesses: ${available}. ` +
            'Register custom harnesses with registerHarness() or pass a Harness instance directly.',
        );
      }
      return factory({ ...config, harness: harnessName });
    },
  };
}

/** Default global harness registry with Detektive's built-in harnesses pre-registered. */
export const defaultHarnessRegistry: HarnessRegistry = createHarnessRegistry({
  detektive: (config) => createDetektiveHarness(config as unknown as DetektiveHarnessConfig),
  claudecode: (config) => createClaudeCodeHarness(config as unknown as ClaudeCodeHarnessConfig),
  opencode: (config) => createOpenCodeHarness(config as unknown as OpenCodeHarnessConfig),
});

/** Register a custom harness factory in the default global registry. */
export function registerHarness<TConfig extends CustomHarnessConfig = CustomHarnessConfig>(
  name: string,
  factory: HarnessFactory<TConfig>,
): void {
  defaultHarnessRegistry.register(name, factory);
}

/** Remove a harness factory from the default global registry. */
export function unregisterHarness(name: string): boolean {
  return defaultHarnessRegistry.unregister(name);
}

/** List all harness names available in the default global registry. */
export function listHarnesses(): readonly string[] {
  return defaultHarnessRegistry.list();
}

/**
 * Create a `Harness` from configuration via the default registry.
 *
 * - `{ provider: 'anthropic', model: '...' }` (or `harness: 'detektive'`) -> built-in Detektive BYO-key harness
 * - `{ harness: 'claudecode', ... }` -> Claude Agent SDK harness
 * - `{ harness: 'opencode', ... }` -> OpenCode harness (`@opencode/client` with `@opencode/sdk` fallback)
 * - `{ harness: '<custom>', ... }` -> any factory registered with `registerHarness()`
 */
export function createHarness(config: HarnessConfig): Harness {
  return defaultHarnessRegistry.create(config);
}

/**
 * Accept either a pre-built `Harness` instance (e.g. from `defineHarness()`,
 * `createClaudeCodeHarness()`, or `createOpenCodeHarness()`) or a `HarnessConfig`,
 * returning a live `Harness`.
 */
export function resolveHarness(input: Harness | HarnessConfig): Harness {
  return isHarness(input) ? input : createHarness(input);
}
