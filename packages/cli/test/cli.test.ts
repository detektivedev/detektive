import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parseCodeGraphMode } from '../dist/commands/review.js';
import { createReviewHarness, parseOpenCodeMode, parsePermissionMode } from '../dist/harness.js';
import { createProgram, VERSION } from '../dist/program.js';

const execFileAsync = promisify(execFile);
const CLI_ENTRY = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const PKG_JSON_PATH = new URL('../package.json', import.meta.url);

void describe('@detektive/cli program and options', () => {
  void it('exposes package version and registers action, review, suppressions, and bench commands', () => {
    const pkg = JSON.parse(readFileSync(PKG_JSON_PATH, 'utf8')) as { version: string };
    assert.equal(VERSION, pkg.version);

    const program = createProgram();
    assert.equal(program.name(), 'detektive');
    assert.equal(program.version(), pkg.version);

    const commandNames = program.commands.map((cmd) => cmd.name()).sort();
    assert.deepEqual(commandNames, ['action', 'bench', 'review', 'suppressions']);
  });

  void it('validates permission modes and OpenCode modes', () => {
    assert.equal(parsePermissionMode('read-only'), 'read-only');
    assert.equal(parsePermissionMode('auto'), 'auto');
    assert.throws(() => parsePermissionMode('invalid-mode'), /Invalid --permission-mode/);

    assert.equal(parseOpenCodeMode('auto'), 'auto');
    assert.equal(parseOpenCodeMode('sdk'), 'sdk');
    assert.throws(() => parseOpenCodeMode('invalid'), /Invalid --opencode-mode/);

    assert.equal(parseCodeGraphMode(undefined), 'auto');
    assert.equal(parseCodeGraphMode(true), 'on');
    assert.equal(parseCodeGraphMode(false), 'off');
    assert.equal(parseCodeGraphMode('auto'), 'auto');
    assert.equal(parseCodeGraphMode('on'), 'on');
    assert.equal(parseCodeGraphMode('off'), 'off');
    assert.equal(parseCodeGraphMode('true'), 'on');
    assert.equal(parseCodeGraphMode('false'), 'off');
    assert.throws(() => parseCodeGraphMode('invalid'), /Invalid --codegraph/);
  });

  void it('rejects non-positive --max-turns and missing provider API key fail-fast', () => {
    assert.throws(
      () =>
        createReviewHarness({
          harness: 'detektive',
          permissionMode: 'read-only',
          opencodeMode: 'auto',
          maxTurns: '0',
        }),
      /Invalid --max-turns/,
    );

    const prevKey = process.env['ANTHROPIC_API_KEY'];
    delete process.env['ANTHROPIC_API_KEY'];
    try {
      assert.throws(
        () =>
          createReviewHarness({
            harness: 'detektive',
            provider: 'anthropic',
            permissionMode: 'read-only',
            opencodeMode: 'auto',
          }),
        /ANTHROPIC_API_KEY/,
      );
    } finally {
      if (prevKey !== undefined) {
        process.env['ANTHROPIC_API_KEY'] = prevKey;
      }
    }
  });

  void it('runs the compiled CLI binary cleanly for --version and --help', async () => {
    const { stdout: versionOut } = await execFileAsync(process.execPath, [CLI_ENTRY, '--version']);
    assert.equal(versionOut.trim(), VERSION);

    const { stdout: helpOut } = await execFileAsync(process.execPath, [
      CLI_ENTRY,
      'review',
      '--help',
    ]);
    assert.match(helpOut, /--mode <mode>.*strict\|lenient/);
    assert.match(helpOut, /--codegraph/);
    assert.match(helpOut, /--no-codegraph/);
    assert.match(helpOut, /--harness <name>/);
    assert.match(helpOut, /--base-url <url>/);
    assert.match(helpOut, /--json/);
  });

  void it('supports --provider custom with --base-url and --model without requiring an API key', () => {
    const prevBase = process.env['DETEKTIVE_BASE_URL'];
    const prevDetKey = process.env['DETEKTIVE_API_KEY'];
    const prevOaiKey = process.env['OPENAI_API_KEY'];
    delete process.env['DETEKTIVE_BASE_URL'];
    delete process.env['DETEKTIVE_API_KEY'];
    delete process.env['OPENAI_API_KEY'];

    try {
      assert.throws(
        () =>
          createReviewHarness({
            harness: 'detektive',
            provider: 'custom',
            baseUrl: 'http://localhost:11434/v1',
            permissionMode: 'read-only',
            opencodeMode: 'auto',
          }),
        /--model <id> is required when using --provider custom/,
      );

      assert.throws(
        () =>
          createReviewHarness({
            harness: 'detektive',
            provider: 'custom',
            model: 'qwen2.5-coder:32b',
            permissionMode: 'read-only',
            opencodeMode: 'auto',
          }),
        /requires a base URL/,
      );

      const harness = createReviewHarness({
        harness: 'detektive',
        provider: 'custom',
        model: 'qwen2.5-coder:32b',
        baseUrl: 'http://localhost:11434/v1',
        permissionMode: 'read-only',
        opencodeMode: 'auto',
      });
      assert.equal(harness.info.provider, 'custom');
      assert.equal(harness.info.model, 'qwen2.5-coder:32b');
      assert.equal(harness.config['baseUrl'], 'http://localhost:11434/v1');
    } finally {
      if (prevBase !== undefined) process.env['DETEKTIVE_BASE_URL'] = prevBase;
      if (prevDetKey !== undefined) process.env['DETEKTIVE_API_KEY'] = prevDetKey;
      if (prevOaiKey !== undefined) process.env['OPENAI_API_KEY'] = prevOaiKey;
    }
  });

  void it('supports --provider openrouter with --model and OPENROUTER_API_KEY', () => {
    const prevKey = process.env['OPENROUTER_API_KEY'];
    delete process.env['OPENROUTER_API_KEY'];

    try {
      assert.throws(
        () =>
          createReviewHarness({
            harness: 'detektive',
            provider: 'openrouter',
            permissionMode: 'read-only',
            opencodeMode: 'auto',
          }),
        /--model <id> is required when using --provider openrouter/,
      );

      assert.throws(
        () =>
          createReviewHarness({
            harness: 'detektive',
            provider: 'openrouter',
            model: 'anthropic/claude-sonnet-4.5',
            permissionMode: 'read-only',
            opencodeMode: 'auto',
          }),
        /OPENROUTER_API_KEY/,
      );

      process.env['OPENROUTER_API_KEY'] = 'sk-or-test';
      const harness = createReviewHarness({
        harness: 'detektive',
        provider: 'openrouter',
        model: 'anthropic/claude-sonnet-4.5',
        permissionMode: 'read-only',
        opencodeMode: 'auto',
      });
      assert.equal(harness.info.provider, 'openrouter');
      assert.equal(harness.info.model, 'anthropic/claude-sonnet-4.5');
      assert.equal(harness.config['baseUrl'], 'https://openrouter.ai/api/v1');
    } finally {
      if (prevKey !== undefined) {
        process.env['OPENROUTER_API_KEY'] = prevKey;
      } else {
        delete process.env['OPENROUTER_API_KEY'];
      }
    }
  });
});
