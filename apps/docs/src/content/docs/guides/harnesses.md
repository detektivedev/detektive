---
title: LLM Harnesses
description: Configure Detektive's built-in BYO-key, Claude Code, and OpenCode harnesses—or build your own with defineHarness().
---

Detektive's review logic never calls a model provider or agent SDK directly. Everything goes through the `Harness` interface in `@detektive/llm`, letting you switch freely between direct BYO-key API calls, full read-only coding agents, or a custom internal gateway without touching review orchestration.

## The `Harness` Contract

Every harness implements the same minimal surface (`packages/llm/src/types.ts`):

```ts
export interface Harness {
  readonly info: HarnessInfo;
  readonly config: Readonly<Record<string, unknown>>;
  text(opts: CompleteOptions): Promise<string>;
  object<T>(opts: StructuredOptions<T>): Promise<T>;
  dispose?(): Promise<void>;
  [Symbol.asyncDispose]?(): Promise<void>;
}
```

- **`text(opts)`**: Free-text completion or agentic run.
- **`object(opts)`**: Zod-schema-constrained structured output—the primary path used to produce findings and critic verdicts.
- **`dispose()` / `[Symbol.asyncDispose]()`**: Optional cleanup hook for stateful harnesses (for example, shutting down an embedded OpenCode server). Supports `await using harness = ...`.
- **`info.capabilities`**: Advertises what the harness natively supports:
  - `agentic`: can inspect repository files/symbols directly via tools.
  - `structuredOutput`: supports native schema-constrained JSON output (harnesses with `false` automatically fall back to JSON-Schema prompt augmentation + Zod validation).
  - `events`: streams `HarnessEvent` telemetry (`text-delta`, `reasoning-delta`, `tool-start`, `tool-end`, `status`, `usage`) to `opts.onEvent`.

---

## Built-In Harnesses

`@detektive/llm` pre-registers three harnesses in `defaultHarnessRegistry`:

| Harness      | Subpath / Runtime                                                        | `agentic`      | `structuredOutput` | `events` | Best for                                                                                                                                               |
| ------------ | ------------------------------------------------------------------------ | -------------- | ------------------ | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `detektive`  | `@detektive/llm/harness/detektive` (Vercel AI SDK)                       | `configurable` | `true`             | `true`   | Fast, deterministic BYO-key reviews in CI with Anthropic, OpenAI, or Google keys, with optional sandboxed read-only workspace tools (`agentic: true`). |
| `claudecode` | `@detektive/llm/harness/claudecode` (`@anthropic-ai/claude-agent-sdk`)   | `true`         | `true`             | `true`   | Deep multi-file exploration in read-only mode using Claude Code's native tools.                                                                        |
| `opencode`   | `@detektive/llm/harness/opencode` (`@opencode/client` + `@opencode/sdk`) | `true`         | `false`*           | `true`   | Multi-provider agentic reviews via a local OpenCode service or embedded SDK server.                                                                    |

_\*`opencode` uses `@detektive/llm`'s automatic JSON-Schema prompt builder and Zod parser (`parseStructuredOutput`) for `object()` calls._

### 1. `detektive` (BYO-Key Default)

The default harness uses the Vercel AI SDK (`generateText` + `Output.object`) and supports four built-in providers (`anthropic`, `openai`, `google`, `openrouter`) plus any OpenAI-compatible custom endpoint (`custom`). Setting `agentic: true` (enabled automatically by `detektive review`) equips the model with sandboxed read-only workspace tools (`read_file`, `list_files`, `grep_search`, `git_show`), with optional `extraTools` and `prepareStep` hooks for custom workflows:

| Provider (`--provider`)     | Environment Variable(s)                                                                | Notes                                                                                        |
| --------------------------- | -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `anthropic` _(CLI default)_ | `ANTHROPIC_API_KEY`                                                                    | Optional `baseUrl` / `--base-url` override for proxies.                                      |
| `openai`                    | `OPENAI_API_KEY`                                                                       | Optional `baseUrl` / `--base-url` override for proxies.                                      |
| `google`                    | `GOOGLE_GENERATIVE_AI_API_KEY`                                                         | Optional `baseUrl` / `--base-url` override for proxies.                                      |
| `openrouter`                | `OPENROUTER_API_KEY`                                                                   | Routes to `https://openrouter.ai/api/v1` (overridable via `baseUrl` / `--base-url`).         |
| `custom`                    | `DETEKTIVE_BASE_URL` (or `baseUrl`), `DETEKTIVE_API_KEY` / `OPENAI_API_KEY` (optional) | OpenAI-compatible `/chat/completions` endpoint (Ollama, vLLM, LM Studio, LiteLLM, gateways). |

```ts
import { createHarness } from '@detektive/llm';

const harness = createHarness({
  harness: 'detektive',
  provider: 'anthropic',
  model: 'claude-opus-5-6',
  agentic: true, // enables read-only workspace tools (read_file, list_files, grep_search, git_show)
  cwd: process.cwd(),
  // apiKey is optional; defaults to ANTHROPIC_API_KEY
});

// Or point at any OpenAI-compatible endpoint (e.g. Ollama, vLLM, OpenRouter)
const customHarness = createHarness({
  harness: 'detektive',
  provider: 'custom',
  baseUrl: 'http://localhost:11434/v1',
  model: 'qwen2.5-coder:32b',
  agentic: true,
  cwd: process.cwd(),
});
```

You can also pass a pre-configured Vercel AI SDK `LanguageModel` directly via `languageModel` (bypassing `provider` and `apiKey` resolution) to route through custom proxies, Azure, Bedrock, or local endpoints.

### 2. `claudecode` (Claude Agent SDK)

Dynamically imports `@anthropic-ai/claude-agent-sdk` on first invocation so `@detektive/llm` stays lightweight when unused.

```ts
import { createClaudeCodeHarness } from '@detektive/llm/harness/claudecode';

const harness = createClaudeCodeHarness({
  model: 'sonnet', // optional; defaults to Claude Code's configured model
  cwd: process.cwd(),
  permissionMode: 'read-only',
  maxTurns: 12,
  maxBudgetUsd: 0.5,
  persistSession: false,
});
```

Key options on `ClaudeCodeHarnessConfig`:

- `permissionMode`: defaults to `'read-only'`.
- `maxTurns` / `maxBudgetUsd`: hard caps on agent loops and per-call spend.
- `allowedTools` / `disallowedTools`: override the default tool lists per harness or per call.
- `persistSession`: defaults to `false` so automated reviews don't clutter local transcript history.
- `settingSources`: optional `['user', 'project', 'local']` setting sources.
- `apiKey` / `env`: falls back to Claude Code's environment, OAuth, or cloud auth when omitted.
- `sdkOptions`: escape hatch for forwarding any additional `@anthropic-ai/claude-agent-sdk` options.

### 3. `opencode` (OpenCode V2)

Connects to OpenCode via `@opencode/client` or hosts an embedded in-process server via `@opencode/sdk`.

```ts
import { createOpenCodeHarness } from '@detektive/llm/harness/opencode';

await using harness = createOpenCodeHarness({
  model: 'anthropic/claude-sonnet-4-5', // or pass `provider` + `model` separately; `#variant` supported
  mode: 'auto', // 'auto' | 'client' | 'sdk'
  permissionMode: 'read-only',
  cleanupSessions: true,
});
```

Backend resolution modes (`mode` / `--opencode-mode`):

- **`auto`** _(default)_: Tries `@opencode/client` first (using explicit `baseUrl` or discovering/starting the local `opencode` background service via `@opencode/client/service`), then seamlessly falls back to an embedded in-process `@opencode/sdk` server if OpenCode is unavailable locally.
- **`client`**: Connects strictly via `@opencode/client`; never starts an embedded server.
- **`sdk`**: Always hosts an embedded in-process server via `@opencode/sdk` (cleaned up on `harness.dispose()`).

Model strings accept `"providerID/modelID"`, `"providerID/modelID#variant"`, or a bare `model` paired with `provider` (and optional `variant`). Temporary OpenCode sessions are removed automatically after each call unless `cleanupSessions: false`.

---

## Permission Modes

Agentic harnesses share a unified `HarnessPermissionMode` policy (`read-only` by default for code review):

| Mode                    | Intended Use                                                                         | `claudecode` Mapping                                                                                                                     | `opencode` Mapping                                                                               |
| ----------------------- | ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `read-only` _(default)_ | Safe automated code review; inspect repo without mutating files or running commands. | `permissionMode: 'dontAsk'`, `permissionPrompts: 'none'`; allows `Read`, `Glob`, `Grep`; blocks `Edit`, `Write`, `NotebookEdit`, `Bash`. | Explicit permission rules: `allow` on `read`, `glob`, `grep`; `deny` on `edit`, `write`, `bash`. |
| `default`               | Defer to the underlying agent's own interactive/configured permission rules.         | `permissionMode: 'default'`                                                                                                              | No override rules injected (uses OpenCode defaults).                                             |
| `auto`                  | Auto-approve safe actions without interactive prompts.                               | `permissionMode: 'auto'`                                                                                                                 | `allow` on `*`.                                                                                  |
| `bypass`                | Skip all permission checks (use **only** in isolated/sandboxed CI containers).       | `permissionMode: 'bypassPermissions'` + `allowDangerouslySkipPermissions: true`.                                                         | `allow` on `*`.                                                                                  |

Any per-call `allowedTools` or `disallowedTools` passed in `CompleteOptions` override or layer on top of these defaults.

---

## Building a Custom Harness

Use `defineHarness()` to wrap any internal LLM gateway, local model server, or custom agent with minimal boilerplate. If you omit `object()`, `defineHarness()` automatically appends the JSON Schema derived from your Zod schema, extracts JSON from the response, and validates it with Zod.

```ts
import { defineHarness, registerHarness, createHarness } from '@detektive/llm';

const myGatewayHarness = defineHarness({
  name: 'acme-gateway',
  provider: 'acme',
  model: 'acme-coder-v2',
  capabilities: {
    agentic: false,
    events: false,
  },
  async text({ system, prompt, signal }) {
    const res = await fetch('https://llm.internal.acme.dev/v1/complete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ system, prompt }),
      signal,
    });
    const data = (await res.json()) as { text: string };
    return data.text;
  },
  async dispose() {
    // Automatically wired to both dispose() and [Symbol.asyncDispose]()
  },
});

// Register globally so createHarness({ harness: 'acme-gateway' }) and the CLI can resolve it
registerHarness('acme-gateway', () => myGatewayHarness);

const live = createHarness({ harness: 'acme-gateway' });
```

For isolated tests or multi-tenant setups, use `createHarnessRegistry()` instead of the global `defaultHarnessRegistry`, and `resolveHarness(input)` to accept either a live `Harness` instance or a `HarnessConfig`.

---

## How the Review Engine Adapts to `capabilities.agentic`

The review engine inspects `harness.info.capabilities?.agentic` at runtime to match its strategy to the harness:

```mermaid
flowchart LR
  Engine["@detektive/engine"] --> Check{"capabilities.agentic?"}
  Check -- "true<br/>(claudecode, opencode, agentic)" --> Agentic["Point cwd at detached @head worktree<br/>permissionMode: read-only<br/>Seed diff + on-demand Read / Glob / Grep"]
  Check -- "false<br/>(single-shot / custom gateway)" --> Packed["Deterministic context packing<br/>Expanded hunks + enclosing functions<br/>Imported types + sibling test excerpts"]
  Agentic --> Verifier["Adversarial Verifier + Post-Processing"]
  Packed --> Verifier
```

- **When `agentic: true`** (`claudecode`, `opencode`, or custom agent harnesses):
  - The engine points the harness's `cwd` at a clean detached git worktree at `<head>` with `permissionMode: 'read-only'`.
  - Prompts provide the line-numbered PR diff as a seed and instruct the agent to inspect callers, types, schemas, and tests before raising a finding.
  - During the adversarial verifier pass, the critic can read additional files on demand to confirm or disprove candidate bugs.
- **When `agentic: false`** (`detektive` BYO-key or custom completion gateways):
  - The engine runs deterministic **context packing** in Stage 1—bundling enclosing functions, imported type definitions, and relevant test excerpts alongside the diff chunks.
  - Both the candidate finder and batched adversarial verifier execute via native `object()` structured completions with predictable token budgets and low latency.
