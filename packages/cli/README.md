# @detektive/cli

CLI for [Detektive](https://github.com/detektivedev/detektive) — the open, high-signal AI code reviewer (bring your own LLM key or coding agent harness).

## Installation

```bash
npm install -g @detektive/cli
# or run directly with npx
npx @detektive/cli review --help
```

## Quickstart

```bash
# Built-in BYO-key agentic harness (Anthropic, OpenAI, or Google)
export ANTHROPIC_API_KEY="sk-ant-..."
detektive review --base origin/main --head HEAD

# Emit machine-readable ReviewResult JSON
detektive review --base origin/main --head HEAD --json

# Run with OpenAI or Google
export OPENAI_API_KEY="sk-..."
detektive review --provider openai --model gpt-5

export GOOGLE_GENERATIVE_AI_API_KEY="..."
detektive review --provider google --model gemini-2.5-pro

# Use OpenRouter
export OPENROUTER_API_KEY="sk-or-..."
detektive review --provider openrouter --model anthropic/claude-sonnet-4.5

# Use any OpenAI-compatible custom endpoint (Ollama, vLLM, LiteLLM, etc.)
detektive review --provider custom --base-url http://localhost:11434/v1 --model qwen2.5-coder:32b

# Delegate to read-only Claude Code or OpenCode harnesses
detektive review --harness claudecode --permission-mode read-only
detektive review --harness opencode --opencode-mode auto
```

See the [CLI Reference](https://docs.detektive.dev/guides/cli/) for all commands and flags.

## License

Apache-2.0. See [`LICENSE`](./LICENSE).
