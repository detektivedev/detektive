import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import {
  CODEGRAPH_TOOL_NAMES,
  DEFAULT_CODEGRAPH_DIR_NAME,
  DETEKTIVE_READ_ONLY_TOOLS,
  type Harness,
  type StructuredOptions,
} from '@detektive/llm';
import { runReviewEngine, type CandidateFinding } from '../dist/index.js';

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd });
  return stdout.trim();
}

async function createCodeGraphFixtureRepo(): Promise<{
  dir: string;
  baseSha: string;
  headSha: string;
}> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'detektive-engine-cg-'));
  await git(dir, ['init']);
  await git(dir, ['config', 'user.email', 'test@detektive.dev']);
  await git(dir, ['config', 'user.name', 'Detektive Test']);

  await writeFile(
    path.join(dir, 'auth.ts'),
    [
      'export function verifyToken(token: string | undefined): boolean {',
      '  if (!token) return false;',
      '  return token.startsWith("valid_");',
      '}',
      '',
    ].join('\n'),
  );
  await writeFile(
    path.join(dir, 'route.ts'),
    [
      'import { verifyToken } from "./auth";',
      '',
      'export function handleLogin(token: string | undefined): boolean {',
      '  return verifyToken(token);',
      '}',
      '',
    ].join('\n'),
  );
  await git(dir, ['add', 'auth.ts', 'route.ts']);
  await git(dir, ['commit', '-m', 'initial auth']);
  const baseSha = await git(dir, ['rev-parse', 'HEAD']);

  await writeFile(
    path.join(dir, 'auth.ts'),
    [
      'export function verifyToken(token: string | undefined): boolean {',
      '  return token!.startsWith("valid_");',
      '}',
      '',
    ].join('\n'),
  );
  await git(dir, ['add', 'auth.ts']);
  await git(dir, ['commit', '-m', 'remove null check in verifyToken']);
  const headSha = await git(dir, ['rev-parse', 'HEAD']);

  return { dir, baseSha, headSha };
}

interface CapturedCall {
  readonly system: string;
  readonly isVerifier: boolean;
  readonly hasExtraTools: boolean;
  readonly extraToolNames: readonly string[];
  readonly step0Tools: readonly string[] | undefined;
  readonly step1Tools: readonly string[] | undefined;
}

function createInspectingHarness(opts: {
  readonly supportsExtraTools: boolean;
  readonly invokeSearchOnce?: boolean;
  readonly candidate: CandidateFinding;
}): { harness: Harness; calls: CapturedCall[] } {
  const calls: CapturedCall[] = [];
  let searchInvoked = false;

  const harness: Harness = {
    info: {
      name: opts.supportsExtraTools ? 'detektive' : 'external-agent',
      provider: 'anthropic',
      model: 'mock-model',
      capabilities: {
        agentic: true,
        structuredOutput: true,
        events: true,
        extraTools: opts.supportsExtraTools,
      },
    },
    config: { harness: opts.supportsExtraTools ? 'detektive' : 'external-agent' },
    text() {
      return Promise.resolve('');
    },
    async object<T>(callOpts: StructuredOptions<T>): Promise<T> {
      const sys = callOpts.system ?? '';
      const isVerifier = sys.includes('confirmed: the code shows');

      const materializedTools =
        typeof callOpts.extraTools === 'function'
          ? callOpts.extraTools({
              cwd: callOpts.cwd ?? process.cwd(),
              ...(callOpts.onEvent !== undefined ? { onEvent: callOpts.onEvent } : {}),
            })
          : callOpts.extraTools;
      const extraToolNames = materializedTools ? Object.keys(materializedTools).sort() : [];
      const allToolNames = [...DETEKTIVE_READ_ONLY_TOOLS, ...extraToolNames];

      const step0Tools = callOpts.prepareStep?.({
        stepNumber: 0,
        maxTurns: callOpts.maxTurns ?? 12,
        toolNames: allToolNames,
      })?.activeTools;
      const step1Tools = callOpts.prepareStep?.({
        stepNumber: 1,
        maxTurns: callOpts.maxTurns ?? 12,
        toolNames: allToolNames,
      })?.activeTools;

      calls.push({
        system: sys,
        isVerifier,
        hasExtraTools: extraToolNames.length > 0,
        extraToolNames,
        step0Tools,
        step1Tools,
      });

      if (opts.invokeSearchOnce && !searchInvoked && materializedTools?.['cg_search']?.execute) {
        searchInvoked = true;
        const exec = materializedTools['cg_search'].execute as unknown as (
          input: Record<string, unknown>,
          ctx: { toolCallId: string; messages: [] },
        ) => Promise<unknown>;
        const out = String(
          await exec(
            { query: 'verifyToken', limit: 5 },
            { toolCallId: 'call-cg-search', messages: [] },
          ),
        );
        assert.match(out, /verifyToken/);
      }

      callOpts.onEvent?.({ type: 'usage', inputTokens: 80, outputTokens: 20 });

      if (isVerifier) {
        return callOpts.schema.parse({
          verdicts: [
            {
              candidateIndex: 0,
              verdict: 'confirmed',
              confidence: 0.94,
              reason: 'Confirmed missing null guard in auth.ts.',
            },
          ],
        });
      }

      if (sys.includes('SECOND-LOOK AUDIT')) {
        return callOpts.schema.parse({ findings: [] });
      }

      return callOpts.schema.parse({ findings: [opts.candidate] });
    },
  };

  return { harness, calls };
}

const SAMPLE_CANDIDATE: CandidateFinding = {
  rule: 'correctness/null-deref',
  severity: 'bug',
  category: 'correctness',
  path: 'auth.ts',
  line: 2,
  endLine: 2,
  codeQuote: '  return token!.startsWith("valid_");',
  message: 'Non-null assertion on optional token throws TypeError when token is undefined.',
  rationale: 'handleLogin forwards undefined token directly into verifyToken.',
  confidence: 0.91,
};

void describe('@detektive/engine CodeGraph lifecycle', () => {
  void it('auto-enables CodeGraph, injects cg_* tools, gates finder/verifier turns, and cleans up', async () => {
    const { dir, baseSha, headSha } = await createCodeGraphFixtureRepo();
    try {
      const { harness, calls } = createInspectingHarness({
        supportsExtraTools: true,
        invokeSearchOnce: true,
        candidate: SAMPLE_CANDIDATE,
      });

      const out = await runReviewEngine({
        cwd: dir,
        base: baseSha,
        head: headSha,
        harness,
        mode: 'strict',
        codeGraph: 'auto',
      });

      assert.ok(out.codeGraph);
      assert.equal(out.codeGraph.enabled, true);
      assert.ok(out.codeGraph.buildMs >= 0);
      assert.equal(out.codeGraph.toolCalls, 1);
      assert.equal(out.usage.graphToolCalls, 1);
      assert.equal(out.result.findings.length, 1);

      const finderCalls = calls.filter((c) => !c.isVerifier);
      const verifierCalls = calls.filter((c) => c.isVerifier);
      assert.equal(finderCalls.length, 3);
      assert.equal(verifierCalls.length, 1);

      for (const call of finderCalls) {
        assert.equal(call.hasExtraTools, true);
        assert.deepEqual(call.extraToolNames, [...CODEGRAPH_TOOL_NAMES].sort());
        assert.match(call.system, /MANDATORY CODEGRAPH-FIRST WORKFLOW/);
        assert.deepEqual(call.step0Tools, [...CODEGRAPH_TOOL_NAMES]);
        assert.deepEqual(call.step1Tools, [...CODEGRAPH_TOOL_NAMES, 'read_file', 'git_show']);
      }

      for (const call of verifierCalls) {
        assert.equal(call.hasExtraTools, true);
        assert.match(call.system, /MANDATORY CODEGRAPH-FIRST VERIFICATION/);
        assert.deepEqual(call.step0Tools, [...CODEGRAPH_TOOL_NAMES, 'read_file', 'git_show']);
        assert.equal(call.step1Tools, undefined);
      }

      // Ephemeral .codegraph-detektive dir must be removed after review finishes
      assert.equal(existsSync(path.join(dir, DEFAULT_CODEGRAPH_DIR_NAME)), false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  void it('disables CodeGraph when codeGraph="off" and skips gracefully on unsupported harnesses in auto mode', async () => {
    const { dir, baseSha, headSha } = await createCodeGraphFixtureRepo();
    try {
      const offRun = createInspectingHarness({
        supportsExtraTools: true,
        candidate: SAMPLE_CANDIDATE,
      });
      const offOut = await runReviewEngine({
        cwd: dir,
        base: baseSha,
        head: headSha,
        harness: offRun.harness,
        codeGraph: 'off',
      });
      assert.equal(offOut.codeGraph?.enabled, false);
      assert.ok(offRun.calls.every((c) => !c.hasExtraTools));
      assert.ok(offRun.calls.every((c) => !c.system.includes('MANDATORY CODEGRAPH-FIRST')));

      const unsupportedAuto = createInspectingHarness({
        supportsExtraTools: false,
        candidate: SAMPLE_CANDIDATE,
      });
      const autoOut = await runReviewEngine({
        cwd: dir,
        base: baseSha,
        head: headSha,
        harness: unsupportedAuto.harness,
        codeGraph: 'auto',
      });
      assert.equal(autoOut.codeGraph?.enabled, false);
      assert.ok(unsupportedAuto.calls.every((c) => !c.hasExtraTools));

      const unsupportedOn = createInspectingHarness({
        supportsExtraTools: false,
        candidate: SAMPLE_CANDIDATE,
      });
      await assert.rejects(
        () =>
          runReviewEngine({
            cwd: dir,
            base: baseSha,
            head: headSha,
            harness: unsupportedOn.harness,
            codeGraph: 'on',
          }),
        /CodeGraph was explicitly enabled.*does not support injected agent tools/,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
