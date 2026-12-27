import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import type { Options as ClaudeAgentOptions, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { SessionCreateInput, SessionMessageInfo } from '@opencode/client';
import { z } from 'zod';
import {
  buildStructuredPrompt,
  createDetektiveHarness,
  createHarness,
  createHarnessRegistry,
  defineHarness,
  extractJson,
  isHarness,
  listHarnesses,
  parseStructuredOutput,
  resolveHarness,
  zodToJsonSchema,
  type HarnessEvent,
} from '../dist/index.js';
import {
  CLAUDE_CODE_MUTATING_TOOLS,
  CLAUDE_CODE_READ_ONLY_TOOLS,
  createClaudeCodeHarness,
  type ClaudeQueryFn,
} from '../dist/harness/claudecode.js';
import {
  createOpenCodeHarness,
  parseOpenCodeModel,
  type OpenCodeClientLike,
} from '../dist/harness/opencode.js';

const FindingSummary = z
  .object({
    rule: z.string().min(1),
    severity: z.enum(['low', 'high']),
    count: z.number().int().min(0),
  })
  .strict();

async function* yieldMessages(messages: readonly SDKMessage[]): AsyncGenerator<SDKMessage> {
  for (const message of messages) {
    yield await Promise.resolve(message);
  }
}

function makeClaudeSuccessResult(overrides?: {
  result?: string;
  structured_output?: unknown;
  is_error?: boolean;
}): SDKMessage {
  return {
    type: 'result',
    subtype: 'success',
    duration_ms: 42,
    duration_api_ms: 30,
    is_error: overrides?.is_error ?? false,
    num_turns: 2,
    result: overrides?.result ?? 'ok',
    stop_reason: 'end_turn',
    total_cost_usd: 0.0123,
    usage: {
      input_tokens: 100,
      output_tokens: 25,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    },
    modelUsage: {
      'claude-opus-4-8': {
        inputTokens: 120,
        outputTokens: 35,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        webSearchRequests: 0,
        costUSD: 0.0123,
        contextWindow: 200_000,
        maxOutputTokens: 16_384,
      },
    },
    permission_denials: [],
    ...(overrides?.structured_output !== undefined
      ? { structured_output: overrides.structured_output }
      : {}),
    uuid: '00000000-0000-4000-8000-000000000001',
    session_id: 'sess_test_1',
  } as unknown as SDKMessage;
}

interface MockOpenCodeState {
  createdInputs: SessionCreateInput[];
  promptedTexts: string[];
  waitedIds: string[];
  removedIds: string[];
  interruptedIds: string[];
  closedCount: number;
}

function makeMockOpenCodeClient(
  messages: readonly SessionMessageInfo[],
  opts?: { onWait?: () => Promise<void> },
): { client: OpenCodeClientLike; state: MockOpenCodeState } {
  const state: MockOpenCodeState = {
    createdInputs: [],
    promptedTexts: [],
    waitedIds: [],
    removedIds: [],
    interruptedIds: [],
    closedCount: 0,
  };

  let nextId = 1;
  const sessionApi = {
    create(input?: SessionCreateInput) {
      if (input) state.createdInputs.push(input);
      const id = `ses_${nextId++}`;
      return Promise.resolve({ id } as never);
    },
    prompt(input: { sessionID: string; text: string }) {
      state.promptedTexts.push(input.text);
      return Promise.resolve({} as never);
    },
    async wait(input: { sessionID: string }) {
      state.waitedIds.push(input.sessionID);
      if (opts?.onWait) {
        await opts.onWait();
      }
    },
    remove(input: { sessionID: string }) {
      state.removedIds.push(input.sessionID);
      return Promise.resolve();
    },
    interrupt(input: { sessionID: string }) {
      state.interruptedIds.push(input.sessionID);
      return Promise.resolve({ interrupted: true });
    },
  };

  const client: OpenCodeClientLike = {
    sessions: sessionApi,
    message: {
      list() {
        return Promise.resolve({
          data: [...messages],
          cursor: {},
        });
      },
    },
    close() {
      state.closedCount += 1;
      return Promise.resolve();
    },
  };

  return { client, state };
}

void describe('@detektive/llm structured helpers', () => {
  void it('extracts raw, fenced, and prose-wrapped JSON payloads', () => {
    assert.deepEqual(extractJson('{"rule":"sec/sqli","severity":"high","count":2}'), {
      rule: 'sec/sqli',
      severity: 'high',
      count: 2,
    });

    assert.deepEqual(
      extractJson('Here is the result:\n```json\n{"rule":"a","severity":"low","count":0}\n```'),
      { rule: 'a', severity: 'low', count: 0 },
    );

    assert.deepEqual(
      extractJson(
        'Checked `{not json}` and found {"rule":"ok","severity":"high","count":1} as final output.',
      ),
      { rule: 'ok', severity: 'high', count: 1 },
    );

    assert.throws(() => extractJson('   '), /empty output/);
    assert.throws(() => extractJson('no json here'), /Could not extract valid JSON/);
  });

  void it('validates structured output with Zod and formats issues cleanly', () => {
    const valid = parseStructuredOutput(
      '{"rule":"sec/xss","severity":"high","count":3}',
      FindingSummary,
      'custom',
    );
    assert.deepEqual(valid, { rule: 'sec/xss', severity: 'high', count: 3 });

    assert.throws(
      () =>
        parseStructuredOutput(
          { rule: '', severity: 'critical', count: -1 },
          FindingSummary,
          'demo',
        ),
      /Harness "demo" returned output that failed schema validation/,
    );

    const jsonSchema = zodToJsonSchema(FindingSummary);
    const prompt = buildStructuredPrompt('Review this diff', jsonSchema);
    assert.match(prompt, /Review this diff/);
    assert.match(prompt, /JSON Schema/);
  });
});

void describe('@detektive/llm custom harness helpers and registry', () => {
  void it('defineHarness supplies automatic JSON fallback for object() and asyncDispose', async () => {
    let disposed = 0;
    const prompts: string[] = [];

    const harness = defineHarness({
      name: 'echo-json',
      model: 'echo-1',
      text(opts) {
        prompts.push(opts.prompt);
        return Promise.resolve('```json\n{"rule":"style/unused","severity":"low","count":1}\n```');
      },
      dispose() {
        disposed += 1;
        return Promise.resolve();
      },
    });

    assert.equal(isHarness(harness), true);
    assert.equal(harness.info.name, 'echo-json');
    assert.equal(harness.info.model, 'echo-1');
    assert.equal(harness.info.capabilities?.structuredOutput, false);

    const parsed = await harness.object({
      prompt: 'Inspect diff',
      schema: FindingSummary,
    });
    assert.deepEqual(parsed, { rule: 'style/unused', severity: 'low', count: 1 });
    assert.equal(prompts.length, 1);
    assert.match(prompts[0] ?? '', /Inspect diff/);

    await harness[Symbol.asyncDispose]?.();
    assert.equal(disposed, 1);
  });

  void it('supports isolated registries and built-in default harnesses', async () => {
    assert.deepEqual([...listHarnesses()].sort(), ['claudecode', 'detektive', 'opencode']);

    const registry = createHarnessRegistry();
    registry.register('my-sdk', (cfg) =>
      defineHarness({
        name: cfg.harness,
        ...(cfg.model !== undefined ? { model: cfg.model } : {}),
        text: ({ prompt }) => Promise.resolve(`echo:${prompt}`),
      }),
    );

    assert.equal(registry.has('my-sdk'), true);
    const created = registry.create({ harness: 'my-sdk', model: 'v2' });
    assert.equal(await created.text({ prompt: 'hi' }), 'echo:hi');
    assert.equal(resolveHarness(created), created);

    assert.equal(registry.unregister('my-sdk'), true);
    assert.throws(() => registry.create({ harness: 'my-sdk' }), /Unknown harness "my-sdk"/);
  });

  void it('detektive harness validates provider and API key fail-fast and reports identity', () => {
    const prevKey = process.env['OPENAI_API_KEY'];
    delete process.env['OPENAI_API_KEY'];
    try {
      assert.throws(
        () => createDetektiveHarness({ provider: 'openai', model: 'gpt-5' }),
        /No API key for provider "openai"/,
      );
      assert.throws(
        () => createHarness({ provider: 'openai', model: 'gpt-5' }),
        /No API key for provider "openai"/,
      );

      const harness = createHarness({
        harness: 'detektive',
        provider: 'openai',
        model: 'gpt-5',
        apiKey: 'sk-test',
      });
      assert.equal(harness.info.name, 'detektive');
      assert.equal(harness.info.provider, 'openai');
      assert.equal(harness.info.model, 'gpt-5');
      assert.equal(harness.config['harness'], 'detektive');
    } finally {
      if (prevKey !== undefined) {
        process.env['OPENAI_API_KEY'] = prevKey;
      }
    }
  });

  void it('detektive harness supports provider="custom" with baseUrl (and optional API key) over OpenAI-compatible /chat/completions', async () => {
    const prevBase = process.env['DETEKTIVE_BASE_URL'];
    const prevDetKey = process.env['DETEKTIVE_API_KEY'];
    const prevOaiKey = process.env['OPENAI_API_KEY'];
    delete process.env['DETEKTIVE_BASE_URL'];
    delete process.env['DETEKTIVE_API_KEY'];
    delete process.env['OPENAI_API_KEY'];

    try {
      assert.throws(
        () => createDetektiveHarness({ provider: 'custom', model: 'qwen2.5-coder' }),
        /Provider "custom" requires a base URL/,
      );
      assert.throws(
        () =>
          createDetektiveHarness({
            provider: 'custom',
            model: 'qwen2.5-coder',
            baseUrl: 'ftp://invalid.local/v1',
          }),
        /Invalid baseUrl/,
      );
      assert.throws(
        () =>
          createDetektiveHarness({
            provider: 'custom',
            model: '   ',
            baseUrl: 'http://127.0.0.1:11434/v1',
          }),
        /requires a non-empty model id/,
      );

      // Stand up a minimal OpenAI-compatible /chat/completions server on loopback
      const receivedRequests: {
        url: string | undefined;
        auth: string | undefined;
        model: string;
      }[] = [];
      const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            model: string;
            response_format?: unknown;
          };
          receivedRequests.push({
            url: req.url,
            auth: req.headers.authorization,
            model: body.model,
          });
          const content =
            body.response_format !== undefined
              ? JSON.stringify({ rule: 'correctness/null', severity: 'high', count: 2 })
              : 'custom-endpoint-ok';
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'chatcmpl-test',
              object: 'chat.completion',
              created: 0,
              model: body.model,
              choices: [
                {
                  index: 0,
                  message: { role: 'assistant', content },
                  finish_reason: 'stop',
                },
              ],
              usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
            }),
          );
        });
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

      try {
        const harness = createDetektiveHarness({
          provider: 'custom',
          model: 'qwen2.5-coder:32b',
          baseUrl,
          apiKey: 'local-secret',
        });
        assert.equal(harness.info.provider, 'custom');
        assert.equal(harness.info.model, 'qwen2.5-coder:32b');
        assert.equal(harness.config['baseUrl'], baseUrl);

        const textOut = await harness.text({ prompt: 'Say hello' });
        assert.equal(textOut, 'custom-endpoint-ok');

        const objOut = await harness.object({
          prompt: 'Return summary',
          schema: FindingSummary,
        });
        assert.deepEqual(objOut, { rule: 'correctness/null', severity: 'high', count: 2 });

        assert.equal(receivedRequests.length, 2);
        const firstReq = receivedRequests[0];
        assert.ok(firstReq);
        assert.equal(firstReq.url, '/v1/chat/completions');
        assert.equal(firstReq.auth, 'Bearer local-secret');
        assert.equal(firstReq.model, 'qwen2.5-coder:32b');

        // Also verifies optional API key (no env vars set) succeeds for local endpoints
        const keyless = createDetektiveHarness({
          provider: 'custom',
          model: 'qwen2.5-coder:32b',
          baseUrl,
        });
        assert.equal(await keyless.text({ prompt: 'Ping' }), 'custom-endpoint-ok');
      } finally {
        await new Promise<void>((resolve) => {
          server.close(() => {
            resolve();
          });
        });
      }
    } finally {
      if (prevBase !== undefined) process.env['DETEKTIVE_BASE_URL'] = prevBase;
      if (prevDetKey !== undefined) process.env['DETEKTIVE_API_KEY'] = prevDetKey;
      if (prevOaiKey !== undefined) process.env['OPENAI_API_KEY'] = prevOaiKey;
    }
  });

  void it('detektive harness supports provider="openrouter" with OPENROUTER_API_KEY, attribution headers, and structured-output fallback', async () => {
    const prevKey = process.env['OPENROUTER_API_KEY'];
    delete process.env['OPENROUTER_API_KEY'];

    try {
      assert.throws(
        () =>
          createDetektiveHarness({
            provider: 'openrouter',
            model: 'anthropic/claude-sonnet-4.5',
          }),
        /No API key for provider "openrouter".*OPENROUTER_API_KEY/,
      );

      process.env['OPENROUTER_API_KEY'] = 'sk-or-test';
      assert.throws(
        () => createDetektiveHarness({ provider: 'openrouter', model: '  ' }),
        /Provider "openrouter" requires a non-empty model id/,
      );

      const defaultHarness = createDetektiveHarness({
        provider: 'openrouter',
        model: 'anthropic/claude-sonnet-4.5',
      });
      assert.equal(defaultHarness.info.provider, 'openrouter');
      assert.equal(defaultHarness.config['baseUrl'], 'https://openrouter.ai/api/v1');

      const receivedHeaders: Record<string, string | string[] | undefined>[] = [];
      let callCount = 0;
      const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          callCount += 1;
          receivedHeaders.push(req.headers);
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            model: string;
            response_format?: unknown;
          };
          // Simulate an OpenRouter upstream model rejecting response_format so fallback is exercised
          if (body.response_format !== undefined) {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'response_format not supported' } }));
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'chatcmpl-or-test',
              object: 'chat.completion',
              created: 0,
              model: body.model,
              choices: [
                {
                  index: 0,
                  message: {
                    role: 'assistant',
                    content:
                      callCount === 1
                        ? 'openrouter-ok'
                        : '```json\n{"rule":"security/auth","severity":"high","count":1}\n```',
                  },
                  finish_reason: 'stop',
                },
              ],
              usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
            }),
          );
        });
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;

      try {
        const harness = createDetektiveHarness({
          provider: 'openrouter',
          model: 'deepseek/deepseek-r1',
          baseUrl,
        });
        assert.equal(await harness.text({ prompt: 'Hello' }), 'openrouter-ok');
        const firstHeaders = receivedHeaders[0];
        assert.ok(firstHeaders);
        assert.equal(firstHeaders['authorization'], 'Bearer sk-or-test');
        assert.equal(firstHeaders['http-referer'], 'https://detektive.dev');
        assert.equal(firstHeaders['x-title'], 'Detektive');

        const parsed = await harness.object({ prompt: 'Summarize', schema: FindingSummary });
        assert.deepEqual(parsed, { rule: 'security/auth', severity: 'high', count: 1 });
      } finally {
        await new Promise<void>((resolve) => {
          server.close(() => {
            resolve();
          });
        });
      }
    } finally {
      if (prevKey !== undefined) {
        process.env['OPENROUTER_API_KEY'] = prevKey;
      } else {
        delete process.env['OPENROUTER_API_KEY'];
      }
    }
  });
});

void describe('@detektive/llm/harness/claudecode', () => {
  void it('defaults to read-only permissions, streams events, and returns text/structured output', async () => {
    const capturedOptions: ClaudeAgentOptions[] = [];
    let closedCount = 0;

    const queryFn: ClaudeQueryFn = ({ options }) => {
      if (options) capturedOptions.push(options);
      const isStructured = options?.outputFormat !== undefined;
      const assistantMsg = {
        type: 'assistant',
        message: {
          content: [
            { type: 'thinking', thinking: 'Checking SQL query' },
            { type: 'tool_use', name: 'Read', input: { file_path: 'src/db.ts' } },
            { type: 'text', text: 'Found an issue.' },
          ],
        },
        parent_tool_use_id: null,
        uuid: '00000000-0000-4000-8000-000000000002',
        session_id: 'sess_test_1',
      } as unknown as SDKMessage;

      const resultMsg = makeClaudeSuccessResult(
        isStructured
          ? {
              result: '',
              structured_output: { rule: 'security/sqli', severity: 'high', count: 1 },
            }
          : { result: 'Found an issue.' },
      );

      const gen = yieldMessages([assistantMsg, resultMsg]);
      return Object.assign(gen, {
        close() {
          closedCount += 1;
        },
      });
    };

    const harness = createClaudeCodeHarness({
      model: 'claude-opus-4-8',
      cwd: '/repo',
      maxTurns: 5,
      apiKey: 'sk-ant-test',
      queryFn,
    });

    const events: HarnessEvent[] = [];
    const text = await harness.text({
      system: 'Be concise.',
      prompt: 'Review src/db.ts',
      onEvent: (event) => events.push(event),
    });

    assert.equal(text, 'Found an issue.');
    assert.equal(closedCount, 1);

    const firstOpts = capturedOptions[0];
    assert.ok(firstOpts);
    assert.equal(firstOpts.model, 'claude-opus-4-8');
    assert.equal(firstOpts.cwd, '/repo');
    assert.equal(firstOpts.maxTurns, 5);
    assert.equal(firstOpts.persistSession, false);
    assert.equal(firstOpts.permissionMode, 'dontAsk');
    assert.equal(firstOpts.permissionPrompts, 'none');
    assert.deepEqual(firstOpts.allowedTools, [...CLAUDE_CODE_READ_ONLY_TOOLS]);
    assert.deepEqual(firstOpts.disallowedTools, [...CLAUDE_CODE_MUTATING_TOOLS]);
    assert.equal(firstOpts.systemPrompt, 'Be concise.');
    assert.equal(firstOpts.env?.['ANTHROPIC_API_KEY'], 'sk-ant-test');

    assert.deepEqual(
      events.map((e) => e.type),
      ['reasoning-delta', 'tool-start', 'text-delta', 'usage'],
    );

    const structured = await harness.object({
      prompt: 'Emit findings',
      schema: FindingSummary,
      permissionMode: 'bypass',
    });
    assert.deepEqual(structured, { rule: 'security/sqli', severity: 'high', count: 1 });

    const secondOpts = capturedOptions[1];
    assert.ok(secondOpts);
    assert.equal(secondOpts.permissionMode, 'bypassPermissions');
    assert.equal(secondOpts.allowDangerouslySkipPermissions, true);
    assert.equal(secondOpts.outputFormat?.type, 'json_schema');
  });

  void it('throws a descriptive error when Claude Code returns an error result', async () => {
    const queryFn: ClaudeQueryFn = () =>
      yieldMessages([
        {
          type: 'result',
          subtype: 'error_max_turns',
          duration_ms: 10,
          duration_api_ms: 5,
          is_error: true,
          num_turns: 3,
          stop_reason: null,
          total_cost_usd: 0,
          usage: {
            input_tokens: 0,
            output_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
          modelUsage: {},
          permission_denials: [],
          errors: ['Exceeded max turns'],
          uuid: '00000000-0000-4000-8000-000000000003',
          session_id: 'sess_err',
        } as unknown as SDKMessage,
      ]);

    const harness = createClaudeCodeHarness({ queryFn });
    await assert.rejects(
      () => harness.text({ prompt: 'hi' }),
      /Claude Code query failed \(error_max_turns\): Exceeded max turns/,
    );
  });
});

void describe('@detektive/llm/harness/opencode', () => {
  void it('parses OpenCode provider/model#variant references cleanly', () => {
    assert.equal(parseOpenCodeModel(undefined, undefined, undefined), undefined);
    assert.deepEqual(parseOpenCodeModel('anthropic/claude-opus-4-8', undefined, undefined), {
      providerID: 'anthropic',
      id: 'claude-opus-4-8',
    });
    assert.deepEqual(parseOpenCodeModel('google/gemini-3#high', undefined, undefined), {
      providerID: 'google',
      id: 'gemini-3',
      variant: 'high',
    });
    assert.deepEqual(parseOpenCodeModel('gpt-5', 'openai', 'medium'), {
      providerID: 'openai',
      id: 'gpt-5',
      variant: 'medium',
    });
    assert.throws(
      () => parseOpenCodeModel('claude-opus-4-8', undefined, undefined),
      /must include a provider prefix/,
    );
  });

  void it('uses @opencode/client first in auto mode and skips @opencode/sdk when available', async () => {
    const assistantMsg = {
      id: 'msg_1',
      type: 'assistant',
      time: { created: 1 },
      agent: 'build',
      model: { providerID: 'anthropic', id: 'claude-opus-4-8' },
      content: [
        { type: 'reasoning', text: 'Inspecting files' },
        {
          type: 'tool',
          id: 't1',
          name: 'read',
          state: {
            status: 'completed',
            input: {},
            output: '',
            title: 'read',
            metadata: {},
            time: { start: 1, end: 2 },
          },
          time: { created: 1, completed: 2 },
        },
        { type: 'text', text: '{"rule":"bug/null","severity":"high","count":2}' },
      ],
      tokens: { input: 50, output: 20, reasoning: 10, cache: { read: 0, write: 0 } },
      cost: 0.004,
    } as unknown as SessionMessageInfo;

    const { client, state } = makeMockOpenCodeClient([assistantMsg]);
    let sdkCalls = 0;

    const harness = createOpenCodeHarness({
      model: 'anthropic/claude-opus-4-8',
      cwd: '/workspace',
      loader: {
        connectClient: () => Promise.resolve(client),
        createSdkHost: () => {
          sdkCalls += 1;
          return Promise.resolve(client);
        },
      },
    });

    const events: HarnessEvent[] = [];
    const output = await harness.object({
      system: 'You are a reviewer.',
      prompt: 'Check diff',
      schema: FindingSummary,
      onEvent: (e) => events.push(e),
    });

    assert.deepEqual(output, { rule: 'bug/null', severity: 'high', count: 2 });
    assert.equal(sdkCalls, 0);
    assert.equal(state.createdInputs.length, 1);
    const firstCreated = state.createdInputs[0];
    assert.ok(firstCreated);
    assert.deepEqual(firstCreated.location, { directory: '/workspace' });
    assert.deepEqual(firstCreated.model, {
      providerID: 'anthropic',
      id: 'claude-opus-4-8',
    });
    assert.ok(
      firstCreated.permissions?.some((rule) => rule.action === 'write' && rule.effect === 'deny'),
    );
    assert.equal(state.removedIds.length, 1);
    assert.match(
      state.promptedTexts[0] ?? '',
      /<instructions>\nYou are a reviewer.\n<\/instructions>/,
    );
    assert.deepEqual(
      events.map((e) => e.type),
      ['status', 'reasoning-delta', 'tool-start', 'tool-end', 'text-delta', 'usage'],
    );

    // Client backend is external (not owned), so dispose does not close it.
    await harness.dispose?.();
    assert.equal(state.closedCount, 0);
  });

  void it('falls back to embedded @opencode/sdk when @opencode/client is unavailable and closes it on dispose', async () => {
    const assistantMsg = {
      id: 'msg_2',
      type: 'assistant',
      time: { created: 1 },
      agent: 'build',
      model: { providerID: 'openai', id: 'gpt-5' },
      content: [{ type: 'text', text: 'Looks good.' }],
    } as unknown as SessionMessageInfo;

    const { client: sdkHost, state } = makeMockOpenCodeClient([assistantMsg]);
    let clientAttempts = 0;
    let sdkAttempts = 0;

    const harness = createOpenCodeHarness({
      mode: 'auto',
      loader: {
        connectClient: () => {
          clientAttempts += 1;
          return Promise.reject(new Error('opencode binary not found'));
        },
        createSdkHost: () => {
          sdkAttempts += 1;
          return Promise.resolve(sdkHost);
        },
      },
    });

    const statuses: string[] = [];
    const text = await harness.text({
      prompt: 'Say hi',
      onEvent: (e) => {
        if (e.type === 'status') statuses.push(e.message);
      },
    });

    assert.equal(text, 'Looks good.');
    assert.equal(clientAttempts, 1);
    assert.equal(sdkAttempts, 1);
    assert.ok(statuses.some((m) => m.includes('@opencode/sdk')));

    // Subsequent calls reuse the already-running embedded SDK host.
    assert.equal(await harness.text({ prompt: 'Again' }), 'Looks good.');
    assert.equal(sdkAttempts, 1);

    // Embedded SDK host is owned, so dispose() shuts it down cleanly.
    await harness[Symbol.asyncDispose]?.();
    assert.equal(state.closedCount, 1);
  });

  void it('respects mode="client" (no fallback) and interrupts on AbortSignal', async () => {
    const failHarness = createOpenCodeHarness({
      mode: 'client',
      loader: {
        connectClient: () => Promise.resolve(undefined),
        createSdkHost: () => {
          throw new Error('should not be called');
        },
      },
    });

    await assert.rejects(
      () => failHarness.text({ prompt: 'test' }),
      /Failed to connect to OpenCode via @opencode\/client/,
    );

    const ac = new AbortController();
    const { client, state } = makeMockOpenCodeClient(
      [
        {
          id: 'msg_3',
          type: 'assistant',
          time: { created: 1 },
          agent: 'build',
          model: { providerID: 'openai', id: 'gpt-5' },
          content: [{ type: 'text', text: 'partial' }],
        } as unknown as SessionMessageInfo,
      ],
      {
        onWait: () => {
          ac.abort();
          return Promise.resolve();
        },
      },
    );

    const abortHarness = createOpenCodeHarness({ client });
    await abortHarness.text({ prompt: 'cancel me', signal: ac.signal });
    assert.equal(state.interruptedIds.length, 1);
    assert.equal(state.removedIds.length, 1);
  });
});
