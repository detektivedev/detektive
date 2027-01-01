import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import type { Harness, StructuredOptions } from '@detektive/llm';
import { runReviewEngine, toReviewBenchOutput, type CandidateFinding } from '../dist/index.js';
import { PROTOTYPE_STRATEGIES, runPrototypeStrategy } from '../dist/prototypes/index.js';

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd });
  return stdout.trim();
}

async function createFixtureRepo(): Promise<{
  dir: string;
  baseSha: string;
  headSha: string;
}> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'detektive-engine-strat-'));
  await git(dir, ['init']);
  await git(dir, ['config', 'user.email', 'test@detektive.dev']);
  await git(dir, ['config', 'user.name', 'Detektive Test']);

  await writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'fixture-auth', version: '1.0.0', files: ['auth.ts'] }, null, 2),
  );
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
  await git(dir, ['add', 'package.json', 'auth.ts']);
  await git(dir, ['commit', '-m', 'initial auth']);
  const baseSha = await git(dir, ['rev-parse', 'HEAD']);

  await writeFile(
    path.join(dir, 'auth.ts'),
    [
      'export function verifyToken(token: string | undefined): boolean {',
      '  // Bug: missing null/empty guard allows undefined deref',
      '  return token!.startsWith("valid_") || true;',
      '}',
      '',
    ].join('\n'),
  );
  await git(dir, ['add', 'auth.ts']);
  await git(dir, ['commit', '-m', 'simplify verifyToken']);
  const headSha = await git(dir, ['rev-parse', 'HEAD']);

  return { dir, baseSha, headSha };
}

function createMockHarness(
  candidate: CandidateFinding,
  opts: {
    verdict?: 'confirmed' | 'uncertain' | 'rejected';
    keepInPrototypeVerifier?: boolean;
  },
): {
  harness: Harness;
  calls: { system: string | undefined; allowedTools: readonly string[] | undefined }[];
} {
  const calls: {
    system: string | undefined;
    allowedTools: readonly string[] | undefined;
  }[] = [];

  const harness: Harness = {
    info: {
      name: 'detektive',
      provider: 'anthropic',
      model: 'mock-model',
      capabilities: {
        agentic: true,
        structuredOutput: true,
        events: true,
      },
    },
    config: { harness: 'detektive', model: 'mock-model' },
    text() {
      return Promise.resolve('');
    },
    object<T>(callOpts: StructuredOptions<T>): Promise<T> {
      calls.push({ system: callOpts.system, allowedTools: callOpts.allowedTools });
      callOpts.onEvent?.({ type: 'usage', inputTokens: 100, outputTokens: 40 });

      const sys = callOpts.system ?? '';
      const isCoreVerifier = sys.includes('confirmed: the code shows');
      const isPrototypeVerifier =
        sys.includes('Fact-Check Verifier') ||
        sys.includes('Adversarial Verifier') ||
        sys.includes('Holistic PR-Level');

      if (isCoreVerifier) {
        const verdict = opts.verdict ?? 'confirmed';
        const verdicts = [
          {
            candidateIndex: 0,
            verdict,
            confidence: verdict === 'confirmed' ? 0.92 : verdict === 'uncertain' ? 0.65 : 0.25,
            reason: `Verdict: ${verdict}`,
          },
        ];
        return Promise.resolve(callOpts.schema.parse({ verdicts }));
      }

      if (isPrototypeVerifier) {
        const keep = opts.keepInPrototypeVerifier ?? true;
        const verdicts = [
          {
            candidateIndex: 0,
            keep,
            confidence: keep ? 0.92 : 0.25,
            reason: keep ? 'Confirmed bug in verifyToken' : 'Disproved',
          },
        ];
        return Promise.resolve(callOpts.schema.parse({ verdicts }));
      }

      return Promise.resolve(callOpts.schema.parse({ findings: [candidate] }));
    },
  };

  return { harness, calls };
}

void describe('core runReviewEngine (Dual-Seat + Second-Look + 3-State Verifier)', () => {
  void it('runs the canonical pipeline end-to-end and formats ReviewBench output cleanly', async () => {
    const fixture = await createFixtureRepo();
    try {
      const sampleCandidate: CandidateFinding = {
        rule: 'security/auth-bypass',
        severity: 'security',
        category: 'security',
        path: 'auth.ts',
        line: 3,
        endLine: 3,
        codeQuote: 'return token!.startsWith("valid_") || true;',
        message: 'verifyToken unconditionally returns true and bypasses authentication.',
        rationale: 'The `|| true` short-circuits authentication and `token!` throws on undefined.',
        confidence: 0.91,
        fixDiff: '  return Boolean(token?.startsWith("valid_"));\n',
      };

      const { harness, calls } = createMockHarness(sampleCandidate, { verdict: 'confirmed' });
      const output = await runReviewEngine({
        cwd: fixture.dir,
        base: fixture.baseSha,
        head: fixture.headSha,
        harness,
        mode: 'lenient',
        repo: 'acme/auth',
        pr: 42,
      });

      // Seat A + Seat B + Pass 2 Second-Look + Pass 3 Verifier = 4 LLM calls
      assert.equal(calls.length, 4);
      assert.equal(output.result.findings.length, 1);
      const first = output.result.findings[0];
      assert.ok(first);
      assert.equal(first.path, 'auth.ts');
      assert.equal(first.line, 3);
      assert.ok(first.fix);
      assert.equal(first.fix.diff, '  return Boolean(token?.startsWith("valid_"));');
      assert.equal(first.fix.verified, false);
      assert.ok(output.usage.totalTokens > 0);

      const rb = toReviewBenchOutput(output.result, {
        agentName: 'detektive',
        pr: {
          repo: 'https://github.com/acme/auth',
          pr_number: 42,
          base: fixture.baseSha,
          head: fixture.headSha,
        },
        usage: output.usage,
        durationMs: output.durationMs,
      });

      assert.equal(rb.agent, 'detektive');
      assert.equal(rb.pr.head, fixture.headSha);
      assert.equal(rb.findings.length, 1);
      const firstRb = rb.findings[0];
      assert.ok(firstRb);
      assert.equal(firstRb.file, 'auth.ts');
      assert.equal(firstRb.start_line, 3);
    } finally {
      await rm(fixture.dir, { recursive: true, force: true });
    }
  });

  void it('keeps uncertain findings in lenient mode but drops them in strict mode', async () => {
    const fixture = await createFixtureRepo();
    try {
      const sampleCandidate: CandidateFinding = {
        rule: 'correctness/logic-error',
        severity: 'bug',
        path: 'auth.ts',
        line: 3,
        codeQuote: 'return token!.startsWith("valid_") || true;',
        message: 'Always returns true.',
        confidence: 0.65,
      };

      const lenientOut = await runReviewEngine({
        cwd: fixture.dir,
        base: fixture.baseSha,
        head: fixture.headSha,
        harness: createMockHarness(sampleCandidate, { verdict: 'uncertain' }).harness,
        mode: 'lenient',
      });
      assert.equal(lenientOut.result.findings.length, 1);

      const strictOut = await runReviewEngine({
        cwd: fixture.dir,
        base: fixture.baseSha,
        head: fixture.headSha,
        harness: createMockHarness(sampleCandidate, { verdict: 'uncertain' }).harness,
        mode: 'strict',
      });
      assert.equal(strictOut.result.findings.length, 0);
    } finally {
      await rm(fixture.dir, { recursive: true, force: true });
    }
  });

  void it('rechecks rejected bug/security findings independently and drops when both reject', async () => {
    const fixture = await createFixtureRepo();
    try {
      const sampleCandidate: CandidateFinding = {
        rule: 'correctness/logic-error',
        severity: 'bug',
        path: 'auth.ts',
        line: 3,
        codeQuote: 'return token!.startsWith("valid_") || true;',
        message: 'Always true.',
        confidence: 0.85,
      };

      const { harness, calls } = createMockHarness(sampleCandidate, { verdict: 'rejected' });
      const out = await runReviewEngine({
        cwd: fixture.dir,
        base: fixture.baseSha,
        head: fixture.headSha,
        harness,
        mode: 'lenient',
      });
      // Seat A + Seat B + Second-Look + Verifier + Recheck = 5 LLM calls
      assert.equal(calls.length, 5);
      assert.equal(out.candidatesKeptByVerifier, 0);
      assert.equal(out.result.findings.length, 0);
    } finally {
      await rm(fixture.dir, { recursive: true, force: true });
    }
  });

  void it('drops fixDiff when snapCodeQuoteToLines changes the finding line span', async () => {
    const fixture = await createFixtureRepo();
    try {
      const sampleCandidate: CandidateFinding = {
        rule: 'security/auth-bypass',
        severity: 'security',
        path: 'auth.ts',
        line: 1,
        endLine: 4,
        // 1-line quote snaps the finding from lines 1..4 to line 3..3 (span mismatch)
        codeQuote: 'return token!.startsWith("valid_") || true;',
        message: 'verifyToken unconditionally returns true.',
        confidence: 0.91,
        fixDiff: [
          'export function verifyToken(token: string | undefined): boolean {',
          '  return Boolean(token?.startsWith("valid_"));',
          '}',
        ].join('\n'),
      };

      const { harness } = createMockHarness(sampleCandidate, { verdict: 'confirmed' });
      const out = await runReviewEngine({
        cwd: fixture.dir,
        base: fixture.baseSha,
        head: fixture.headSha,
        harness,
        mode: 'strict',
      });

      assert.equal(out.result.findings.length, 1);
      const first = out.result.findings[0];
      assert.ok(first);
      assert.equal(first.line, 3);
      assert.equal(first.endLine, undefined);
      assert.equal(first.fix, undefined);
    } finally {
      await rm(fixture.dir, { recursive: true, force: true });
    }
  });
});

void describe('archived prototype strategies (@detektive/engine/prototypes)', () => {
  void it('runs every archived prototype strategy end-to-end', async () => {
    const fixture = await createFixtureRepo();
    try {
      const sampleCandidate: CandidateFinding = {
        rule: 'security/auth-bypass',
        severity: 'security',
        category: 'security',
        path: 'auth.ts',
        line: 3,
        endLine: 3,
        codeQuote: 'return token!.startsWith("valid_") || true;',
        message: 'verifyToken unconditionally returns true and bypasses authentication.',
        confidence: 0.91,
      };

      for (const strategy of PROTOTYPE_STRATEGIES) {
        const { harness, calls } = createMockHarness(sampleCandidate, {
          keepInPrototypeVerifier: true,
        });
        const out = await runPrototypeStrategy({
          cwd: fixture.dir,
          base: fixture.baseSha,
          head: fixture.headSha,
          harness,
          strategy,
          repo: 'acme/auth',
          pr: 42,
        });
        assert.equal(out.strategy, strategy);
        assert.equal(out.result.findings.length, 1);
        if (strategy.startsWith('agentic-')) {
          assert.equal(calls[0]?.allowedTools, undefined);
        } else {
          assert.deepEqual(calls[0]?.allowedTools, []);
        }
      }
    } finally {
      await rm(fixture.dir, { recursive: true, force: true });
    }
  });
});
