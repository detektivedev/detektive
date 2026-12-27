# @detektive/llm

Extensible LLM harness runtime for [Detektive](https://github.com/detektivedev/detektive). Supports Detektive's built-in BYO-key harness (Anthropic, OpenAI, Google, OpenRouter, and OpenAI-compatible `custom` endpoints via `baseUrl`, with optional sandboxed read-only workspace tools), Claude Code, OpenCode, and custom harnesses via `defineHarness()`.

## Installation

```bash
npm install @detektive/llm
```

Optional peer dependencies for agentic harnesses:

```bash
# For --harness claudecode
npm install @anthropic-ai/claude-agent-sdk

# For --harness opencode
npm install @opencode/client @opencode/sdk
```

## Usage

```ts
import { createHarness } from '@detektive/llm';

const harness = createHarness({
  harness: 'detektive',
  provider: 'anthropic',
  model: 'claude-opus-5-6',
  agentic: true,
  cwd: process.cwd(),
});
```

See the [LLM Harnesses Guide](https://docs.detektive.dev/guides/harnesses/) for `claudecode`, `opencode`, and custom `defineHarness()` examples.

## License

Apache-2.0. See [`LICENSE`](./LICENSE).
