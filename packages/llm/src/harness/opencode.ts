import type * as OpenCodeClientModule from '@opencode/client';
import type {
  OpenCode as OpenCodeClientNamespace,
  OpenCodeClient,
  SessionCreateInput,
  SessionMessageAssistant,
  SessionMessageInfo,
} from '@opencode/client';
import type * as OpenCodeServiceModule from '@opencode/client/service';
import type { Endpoint as OpenCodeServiceEndpoint } from '@opencode/client/service';
import { buildStructuredPrompt, parseStructuredOutput, zodToJsonSchema } from '../structured.js';
import type {
  CompleteOptions,
  Harness,
  HarnessEvent,
  HarnessPermissionMode,
  StructuredOptions,
} from '../types.js';

/**
 * Resolution strategy for the OpenCode backend:
 * - `'auto'` (default): try `@opencode/client` first (using `baseUrl` or the local `opencode`
 *   background service), and automatically fall back to an embedded in-process `@opencode/sdk`
 *   server when OpenCode is not running/installed locally.
 * - `'client'`: connect only via `@opencode/client`; never start an embedded server.
 * - `'sdk'`: always host an embedded in-process server via `@opencode/sdk`.
 */
export type OpenCodeMode = 'auto' | 'client' | 'sdk';

/** Parsed OpenCode model reference (`providerID/modelID[#variant]`). */
export interface OpenCodeModelRef {
  readonly providerID: string;
  readonly id: string;
  readonly variant?: string;
}

/** Minimal structural contract shared by `@opencode/client` and `@opencode/sdk` hosts. */
export interface OpenCodeClientLike {
  readonly session?: Pick<
    OpenCodeClient['session'],
    'create' | 'prompt' | 'wait' | 'remove' | 'interrupt'
  >;
  readonly sessions?: Pick<
    OpenCodeClient['session'],
    'create' | 'prompt' | 'wait' | 'remove' | 'interrupt'
  >;
  readonly message: Pick<OpenCodeClient['message'], 'list'>;
  readonly close?: () => Promise<void>;
}

/** Options forwarded to `@opencode/sdk`'s `OpenCode.create()` when using embedded mode. */
export type OpenCodeSdkCreateOptions = Record<string, unknown>;

interface OpenCodeSdkModuleShape {
  readonly OpenCode: {
    create(options?: OpenCodeSdkCreateOptions): Promise<OpenCodeClientLike>;
  };
}

/** Injectable loader hooks for testing or custom OpenCode transport setups. */
export interface OpenCodeLoader {
  connectClient?(opts: {
    baseUrl?: string;
    headers?: Record<string, string>;
    autoStartService: boolean;
  }): Promise<OpenCodeClientLike | undefined>;
  createSdkHost?(opts?: OpenCodeSdkCreateOptions): Promise<OpenCodeClientLike>;
}

/** Configuration for the OpenCode harness (`@detektive/llm/harness/opencode`). */
export interface OpenCodeHarnessConfig {
  /** Harness identifier. */
  harness?: 'opencode';
  /**
   * Model reference as `"providerID/modelID"` or `"providerID/modelID#variant"`,
   * or a bare model ID paired with `provider`. Omit to use OpenCode's default model.
   */
  model?: string;
  /** Optional provider ID when `model` does not include a `"providerID/"` prefix. */
  provider?: string;
  /** Optional model variant when not encoded in `model` via `#variant`. */
  variant?: string;
  /** Optional OpenCode agent name (e.g. `'build'`, `'plan'`, or a custom agent). */
  agent?: string;
  /** Default working directory for OpenCode sessions. */
  cwd?: string;
  /** Backend resolution strategy (defaults to `'auto'`). */
  mode?: OpenCodeMode;
  /** Explicit OpenCode server URL; bypasses local service discovery and uses `@opencode/client`. */
  baseUrl?: string;
  /** Extra HTTP headers forwarded to `@opencode/client`. */
  headers?: Record<string, string>;
  /** Default tool permission policy (defaults to `'read-only'`). */
  permissionMode?: HarnessPermissionMode;
  /**
   * When connecting via `@opencode/client/service`, whether to start the local `opencode`
   * background service if not already running (`Service.ensure()` vs `Service.discover()`).
   * Defaults to `true`.
   */
  autoStartService?: boolean;
  /** Remove temporary OpenCode sessions after each call (defaults to `true`). */
  cleanupSessions?: boolean;
  /** Options forwarded to `OpenCode.create()` when falling back to embedded `@opencode/sdk`. */
  sdkOptions?: OpenCodeSdkCreateOptions;
  /** Pre-created `@opencode/client` or `@opencode/sdk` instance (caller owns lifecycle). */
  client?: OpenCodeClientLike;
  /** Optional loader override (primarily for testing). */
  loader?: OpenCodeLoader;
}

interface ResolvedBackend {
  readonly kind: 'injected' | 'client' | 'sdk';
  readonly client: OpenCodeClientLike;
  readonly owned: boolean;
}

type PermissionRule = NonNullable<SessionCreateInput['permissions']>[number];

function isModuleNotFoundError(error: unknown, pkg: string): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  return (
    (code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND') && error.message.includes(pkg)
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Parse a `"providerID/modelID[#variant]"` string (or separate `provider` + `model`
 * fields) into an OpenCode `ModelRef`.
 */
export function parseOpenCodeModel(
  model: string | undefined,
  provider: string | undefined,
  variant: string | undefined,
): OpenCodeModelRef | undefined {
  if (model === undefined || model.trim().length === 0) {
    return undefined;
  }

  const trimmed = model.trim();
  const slashIdx = trimmed.indexOf('/');
  if (slashIdx > 0) {
    const providerID = trimmed.slice(0, slashIdx);
    const rest = trimmed.slice(slashIdx + 1);
    const hashIdx = rest.indexOf('#');
    if (hashIdx > 0) {
      const id = rest.slice(0, hashIdx);
      const inlineVariant = rest.slice(hashIdx + 1);
      const resolvedVariant = variant ?? (inlineVariant.length > 0 ? inlineVariant : undefined);
      return {
        providerID,
        id,
        ...(resolvedVariant !== undefined ? { variant: resolvedVariant } : {}),
      };
    }
    if (rest.length === 0) {
      throw new Error(`Invalid OpenCode model "${model}": missing model ID after "/".`);
    }
    return {
      providerID,
      id: rest,
      ...(variant !== undefined ? { variant } : {}),
    };
  }

  if (provider !== undefined && provider.trim().length > 0) {
    const hashIdx = trimmed.indexOf('#');
    if (hashIdx > 0) {
      const id = trimmed.slice(0, hashIdx);
      const inlineVariant = trimmed.slice(hashIdx + 1);
      const resolvedVariant = variant ?? (inlineVariant.length > 0 ? inlineVariant : undefined);
      return {
        providerID: provider.trim(),
        id,
        ...(resolvedVariant !== undefined ? { variant: resolvedVariant } : {}),
      };
    }
    return {
      providerID: provider.trim(),
      id: trimmed,
      ...(variant !== undefined ? { variant } : {}),
    };
  }

  throw new Error(
    `OpenCode model "${model}" must include a provider prefix (e.g. "anthropic/${trimmed}") or pass config.provider.`,
  );
}

function buildPermissions(
  mode: HarnessPermissionMode,
  allowedTools: readonly string[] | undefined,
  disallowedTools: readonly string[] | undefined,
): PermissionRule[] | undefined {
  const rules: PermissionRule[] = [];

  switch (mode) {
    case 'read-only':
      rules.push(
        { action: 'read', resource: '*', effect: 'allow' },
        { action: 'glob', resource: '*', effect: 'allow' },
        { action: 'grep', resource: '*', effect: 'allow' },
        { action: 'edit', resource: '*', effect: 'deny' },
        { action: 'write', resource: '*', effect: 'deny' },
        { action: 'bash', resource: '*', effect: 'deny' },
      );
      break;
    case 'auto':
    case 'bypass':
      rules.push({ action: '*', resource: '*', effect: 'allow' });
      break;
    case 'default':
      break;
  }

  if (allowedTools) {
    for (const tool of allowedTools) {
      rules.push({ action: tool, resource: '*', effect: 'allow' });
    }
  }
  if (disallowedTools) {
    for (const tool of disallowedTools) {
      rules.push({ action: tool, resource: '*', effect: 'deny' });
    }
  }

  return rules.length > 0 ? rules : undefined;
}

async function defaultConnectClient(opts: {
  baseUrl?: string;
  headers?: Record<string, string>;
  autoStartService: boolean;
}): Promise<OpenCodeClientLike | undefined> {
  let clientMod: typeof OpenCodeClientModule;
  try {
    clientMod = await import('@opencode/client');
  } catch (error) {
    if (isModuleNotFoundError(error, '@opencode/client')) {
      return undefined;
    }
    throw error;
  }

  if (opts.baseUrl !== undefined) {
    return clientMod.OpenCode.make({
      baseUrl: opts.baseUrl,
      ...(opts.headers !== undefined ? { headers: opts.headers } : {}),
    });
  }

  let serviceMod: typeof OpenCodeServiceModule;
  try {
    serviceMod = await import('@opencode/client/service');
  } catch (error) {
    if (isModuleNotFoundError(error, '@opencode/client')) {
      return undefined;
    }
    throw error;
  }

  let endpoint: OpenCodeServiceEndpoint | undefined;
  if (opts.autoStartService) {
    endpoint = await serviceMod.Service.ensure();
  } else {
    const discovered = await serviceMod.Service.discover();
    if (discovered) {
      endpoint = {
        url: discovered.url,
        ...(discovered.auth !== undefined ? { auth: discovered.auth } : {}),
      };
    }
  }

  if (!endpoint) {
    return undefined;
  }

  const serviceHeaders = serviceMod.Service.headers(endpoint);
  const mergedHeaders =
    opts.headers !== undefined ? { ...serviceHeaders, ...opts.headers } : serviceHeaders;

  return clientMod.OpenCode.make({
    baseUrl: endpoint.url,
    headers: mergedHeaders,
  });
}

async function defaultCreateSdkHost(
  sdkOptions?: OpenCodeSdkCreateOptions,
): Promise<OpenCodeClientLike> {
  let sdkMod: OpenCodeSdkModuleShape;
  try {
    const raw: unknown = await import('@opencode/sdk');
    sdkMod = raw as OpenCodeSdkModuleShape;
  } catch (error) {
    if (isModuleNotFoundError(error, '@opencode/sdk')) {
      throw new Error(
        'Embedded OpenCode server requires "@opencode/sdk". Install it with: pnpm add @opencode/sdk',
        { cause: error },
      );
    }
    throw error;
  }
  return sdkMod.OpenCode.create(sdkOptions);
}

function getSessionApi(client: OpenCodeClientLike) {
  const api = client.sessions ?? client.session;
  if (!api) {
    throw new Error('OpenCode client instance is missing a `sessions` or `session` API.');
  }
  return api;
}

function formatPrompt(system: string | undefined, prompt: string): string {
  if (system === undefined || system.trim().length === 0) {
    return prompt;
  }
  return `<instructions>\n${system}\n</instructions>\n\n${prompt}`;
}

function extractAssistantMessage(messages: readonly SessionMessageInfo[]): SessionMessageAssistant {
  const assistant = messages.find(
    (msg): msg is SessionMessageAssistant => msg.type === 'assistant',
  );
  if (!assistant) {
    throw new Error('OpenCode session completed without an assistant response.');
  }
  if (assistant.error) {
    throw new Error(
      `OpenCode session failed (${assistant.error.type}): ${assistant.error.message}`,
    );
  }
  return assistant;
}

function emitAssistantEvents(
  assistant: SessionMessageAssistant,
  onEvent: CompleteOptions['onEvent'],
): string {
  const textParts: string[] = [];

  for (const part of assistant.content) {
    if (part.type === 'text') {
      textParts.push(part.text);
      if (onEvent && part.text.length > 0) {
        onEvent({ type: 'text-delta', text: part.text });
      }
    } else if (part.type === 'reasoning') {
      if (onEvent && part.text.length > 0) {
        onEvent({ type: 'reasoning-delta', text: part.text });
      }
    } else {
      if (onEvent) {
        onEvent({ type: 'tool-start', tool: part.name });
        const toolError = part.state.status === 'error' ? part.state.error.message : undefined;
        onEvent({
          type: 'tool-end',
          tool: part.name,
          ...(toolError !== undefined ? { error: toolError } : {}),
        });
      }
    }
  }

  if (onEvent && (assistant.tokens !== undefined || assistant.cost !== undefined)) {
    const usageEvent: HarnessEvent = {
      type: 'usage',
      ...(assistant.tokens !== undefined
        ? { inputTokens: assistant.tokens.input, outputTokens: assistant.tokens.output }
        : {}),
      ...(assistant.cost !== undefined ? { costUsd: assistant.cost } : {}),
    };
    onEvent(usageEvent);
  }

  return textParts.join('');
}

/**
 * Create a Detektive `Harness` backed by OpenCode V2.
 *
 * By default (`mode: 'auto'`), it connects through `@opencode/client` (either
 * `baseUrl` or the local `opencode` background service) and seamlessly falls
 * back to hosting an embedded in-process OpenCode server via `@opencode/sdk`
 * if OpenCode is not available locally.
 */
export function createOpenCodeHarness(config: OpenCodeHarnessConfig = {}): Harness {
  const mode: OpenCodeMode = config.mode ?? 'auto';
  const defaultPermissionMode: HarnessPermissionMode = config.permissionMode ?? 'read-only';
  const autoStartService = config.autoStartService ?? true;
  const cleanupSessions = config.cleanupSessions ?? true;
  const parsedModel = parseOpenCodeModel(config.model, config.provider, config.variant);

  const loader = config.loader;
  let backendPromise: Promise<ResolvedBackend> | undefined;

  async function resolveBackend(onEvent?: CompleteOptions['onEvent']): Promise<ResolvedBackend> {
    if (config.client) {
      return { kind: 'injected', client: config.client, owned: false };
    }

    let clientFailure: unknown;

    if (mode !== 'sdk') {
      try {
        const connectOpts = {
          ...(config.baseUrl !== undefined ? { baseUrl: config.baseUrl } : {}),
          ...(config.headers !== undefined ? { headers: config.headers } : {}),
          autoStartService,
        };
        const client = loader?.connectClient
          ? await loader.connectClient(connectOpts)
          : await defaultConnectClient(connectOpts);
        if (client) {
          onEvent?.({ type: 'status', message: 'Connected to OpenCode via @opencode/client.' });
          return { kind: 'client', client, owned: false };
        }
        clientFailure = new Error('No running or installable OpenCode service was found.');
      } catch (error) {
        clientFailure = error;
      }

      if (mode === 'client') {
        throw new Error(
          `Failed to connect to OpenCode via @opencode/client: ${errorMessage(clientFailure)}`,
          { cause: clientFailure },
        );
      }

      onEvent?.({
        type: 'status',
        message: 'OpenCode server unavailable; starting embedded @opencode/sdk server.',
      });
    }

    try {
      const host = loader?.createSdkHost
        ? await loader.createSdkHost(config.sdkOptions)
        : await defaultCreateSdkHost(config.sdkOptions);
      return { kind: 'sdk', client: host, owned: true };
    } catch (sdkError) {
      if (clientFailure !== undefined) {
        throw new Error(
          `Failed to connect to OpenCode client (${errorMessage(clientFailure)}) ` +
            `and failed to start embedded @opencode/sdk server (${errorMessage(sdkError)}). ` +
            'Start/install OpenCode, pass `baseUrl`, or install `@opencode/sdk`.',
          { cause: sdkError },
        );
      }
      throw sdkError;
    }
  }

  function getBackend(onEvent?: CompleteOptions['onEvent']): Promise<ResolvedBackend> {
    backendPromise ??= resolveBackend(onEvent).catch((error: unknown) => {
      backendPromise = undefined;
      throw error;
    });
    return backendPromise;
  }

  async function runSession(opts: CompleteOptions): Promise<string> {
    const { client } = await getBackend(opts.onEvent);
    const sessions = getSessionApi(client);
    const requestOptions: OpenCodeClientNamespace.RequestOptions | undefined =
      opts.signal !== undefined ? { signal: opts.signal } : undefined;

    const directory = opts.cwd ?? config.cwd ?? process.cwd();
    const permissionMode = opts.permissionMode ?? defaultPermissionMode;
    const permissions = buildPermissions(permissionMode, opts.allowedTools, opts.disallowedTools);

    const session = await sessions.create(
      {
        title: 'detektive',
        location: { directory },
        ...(parsedModel !== undefined ? { model: parsedModel } : {}),
        ...(config.agent !== undefined ? { agent: config.agent } : {}),
        ...(permissions !== undefined ? { permissions } : {}),
      },
      requestOptions,
    );

    const onAbort = (): void => {
      void sessions.interrupt({ sessionID: session.id }).catch(() => undefined);
    };
    if (opts.signal) {
      if (opts.signal.aborted) {
        onAbort();
      } else {
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    try {
      await sessions.prompt(
        {
          sessionID: session.id,
          text: formatPrompt(opts.system, opts.prompt),
        },
        requestOptions,
      );

      await sessions.wait({ sessionID: session.id }, requestOptions);

      const response = await client.message.list(
        {
          sessionID: session.id,
          type: 'assistant',
          order: 'desc',
          limit: 20,
        },
        requestOptions,
      );

      const assistant = extractAssistantMessage(response.data);
      return emitAssistantEvents(assistant, opts.onEvent);
    } finally {
      opts.signal?.removeEventListener('abort', onAbort);
      if (cleanupSessions) {
        await sessions.remove({ sessionID: session.id }).catch(() => undefined);
      }
    }
  }

  async function dispose(): Promise<void> {
    const pending = backendPromise;
    backendPromise = undefined;
    if (!pending) return;
    const resolved = await pending.catch(() => undefined);
    if (resolved?.owned && resolved.client.close) {
      await resolved.client.close();
    }
  }

  const configSnapshot: Readonly<Record<string, unknown>> = {
    harness: 'opencode',
    mode,
    permissionMode: defaultPermissionMode,
    ...(parsedModel !== undefined
      ? {
          provider: parsedModel.providerID,
          model: parsedModel.id,
          ...(parsedModel.variant !== undefined ? { variant: parsedModel.variant } : {}),
        }
      : {}),
    ...(config.agent !== undefined ? { agent: config.agent } : {}),
    ...(config.baseUrl !== undefined ? { baseUrl: config.baseUrl } : {}),
    ...(config.cwd !== undefined ? { cwd: config.cwd } : {}),
  };

  return {
    info: {
      name: 'opencode',
      ...(parsedModel !== undefined
        ? { provider: parsedModel.providerID, model: parsedModel.id }
        : {}),
      capabilities: {
        agentic: true,
        structuredOutput: false,
        events: true,
      },
    },
    config: configSnapshot,
    text(opts: CompleteOptions): Promise<string> {
      return runSession(opts);
    },
    async object<T>(opts: StructuredOptions<T>): Promise<T> {
      const jsonSchema = zodToJsonSchema(opts.schema);
      const raw = await runSession({
        ...opts,
        prompt: buildStructuredPrompt(opts.prompt, jsonSchema),
      });
      return parseStructuredOutput(raw, opts.schema, 'opencode');
    },
    dispose,
    [Symbol.asyncDispose]: dispose,
  };
}
