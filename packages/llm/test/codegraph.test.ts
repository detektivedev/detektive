import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  CODEGRAPH_TOOL_NAMES,
  createCodeGraphPrepareStep,
  createCodeGraphSession,
  createDetektiveHarness,
  createReadOnlyWorkspaceTools,
  DEFAULT_CODEGRAPH_DIR_NAME,
  DETEKTIVE_READ_ONLY_TOOLS,
} from '../dist/index.js';

type ToolExecuteFn = (
  args: Record<string, unknown>,
  ctx: { toolCallId: string; messages: [] },
) => Promise<unknown>;

async function invokeTool(
  tools: Record<string, { execute?: unknown }>,
  name: string,
  input: Record<string, unknown>,
): Promise<string> {
  const entry = tools[name];
  assert.ok(entry && typeof entry.execute === 'function', `Expected executable tool "${name}"`);
  const exec = entry.execute as unknown as ToolExecuteFn;
  return String(await exec(input, { toolCallId: `call-${name}`, messages: [] }));
}

void describe('@detektive/llm CodeGraph integration', () => {
  void it('indexes a real TypeScript project, runs all cg_* tools, blocks escapes, and cleans up on dispose', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'detektive-cg-test-'));
    const outsideDir = await mkdtemp(path.join(os.tmpdir(), 'detektive-cg-outside-'));
    const prevCgDir = process.env['CODEGRAPH_DIR'];
    delete process.env['CODEGRAPH_DIR'];

    try {
      await mkdir(path.join(dir, 'src'), { recursive: true });
      await mkdir(path.join(dir, '.git'), { recursive: true });
      await writeFile(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
      await writeFile(path.join(outsideDir, 'secret.ts'), 'export const SECRET = "nope";\n');
      await symlink(path.join(outsideDir, 'secret.ts'), path.join(dir, 'src', 'escaped.ts'));

      await writeFile(
        path.join(dir, 'src', 'store.ts'),
        [
          'export interface AuditStore {',
          '  saveEntry(entry: string): boolean;',
          '}',
          '',
          'export class MemoryAuditStore implements AuditStore {',
          '  saveEntry(entry: string): boolean {',
          '    return entry.length > 0;',
          '  }',
          '}',
          '',
          'export function persistAudit(store: AuditStore, payload: string): boolean {',
          '  return store.saveEntry(payload);',
          '}',
          '',
        ].join('\n'),
      );

      await writeFile(
        path.join(dir, 'src', 'handler.ts'),
        [
          'import { MemoryAuditStore, persistAudit } from "./store";',
          '',
          'export function handleAuditRequest(payload: string): boolean {',
          '  const store = new MemoryAuditStore();',
          '  return persistAudit(store, payload);',
          '}',
          '',
        ].join('\n'),
      );

      const events: string[] = [];
      const session = createCodeGraphSession({
        cwd: dir,
        changedFiles: ['src/store.ts'],
      });

      try {
        await session.ensureIndexed();
        assert.equal(session.isIndexed, true);
        assert.ok(session.buildMs >= 0);
        assert.equal(existsSync(path.join(dir, DEFAULT_CODEGRAPH_DIR_NAME)), true);

        // Built-in workspace tools must skip temporary .codegraph-detektive directory
        const wsTools = createReadOnlyWorkspaceTools({ cwd: dir });
        const listed = await invokeTool(wsTools, 'list_files', {});
        assert.doesNotMatch(listed, /\.codegraph/);

        const tools = session.createTools({
          onEvent: (ev) => {
            if (ev.type === 'tool-start' || ev.type === 'tool-end') {
              events.push(`${ev.type}:${ev.tool}`);
            }
          },
        });
        assert.deepEqual(Object.keys(tools).sort(), [...CODEGRAPH_TOOL_NAMES].sort());

        const searchOut = await invokeTool(tools, 'cg_search', {
          query: 'persistAudit',
          limit: 5,
        });
        assert.match(searchOut, /persistAudit/);
        assert.match(searchOut, /src\/store\.ts/);

        const summaryOut = await invokeTool(tools, 'cg_query', {
          pattern: 'file_summary',
          target: 'src/store.ts',
        });
        assert.match(summaryOut, /MemoryAuditStore/);
        assert.match(summaryOut, /persistAudit/);

        const callersOut = await invokeTool(tools, 'cg_query', {
          pattern: 'callers_of',
          target: 'persistAudit',
        });
        assert.match(callersOut, /handleAuditRequest/);

        const callSitesOut = await invokeTool(tools, 'cg_query', {
          pattern: 'call_sites',
          target: 'persistAudit',
          direction: 'callers',
        });
        assert.match(callSitesOut, /handleAuditRequest/);

        const dependentsOut = await invokeTool(tools, 'cg_query', {
          pattern: 'file_dependents',
          target: 'src/store.ts',
        });
        assert.match(dependentsOut, /src\/handler\.ts/);

        const depsOut = await invokeTool(tools, 'cg_query', {
          pattern: 'file_dependencies',
          target: 'src/handler.ts',
        });
        assert.match(depsOut, /src\/store\.ts/);

        const hierarchyOut = await invokeTool(tools, 'cg_query', {
          pattern: 'type_hierarchy',
          target: 'AuditStore',
        });
        assert.match(hierarchyOut, /MemoryAuditStore/);

        const pathOut = await invokeTool(tools, 'cg_query', {
          pattern: 'path_to',
          target: 'handleAuditRequest',
          to: 'persistAudit',
        });
        assert.match(pathOut, /handleAuditRequest/);
        assert.match(pathOut, /persistAudit/);

        const impactOut = await invokeTool(tools, 'cg_impact', {
          symbol: 'persistAudit',
          depth: 2,
        });
        assert.match(impactOut, /Symbol Impact Radius/);
        assert.match(impactOut, /src\/store\.ts/);

        const exploreOut = await invokeTool(tools, 'cg_explore', {
          query: 'handleAuditRequest persistAudit',
        });
        assert.match(exploreOut, /persistAudit/);

        // Security boundaries: traversal, .git, symlink escape, CLI flag injection
        const traversalOut = await invokeTool(tools, 'cg_query', {
          pattern: 'file_summary',
          target: '../etc/passwd',
        });
        assert.match(traversalOut, /Tool error \(cg_query\): Access denied/);

        const gitOut = await invokeTool(tools, 'cg_query', {
          pattern: 'file_summary',
          target: '.git/HEAD',
        });
        assert.match(gitOut, /Tool error \(cg_query\): Access denied/);

        const symlinkOut = await invokeTool(tools, 'cg_query', {
          pattern: 'file_summary',
          target: 'src/escaped.ts',
        });
        assert.match(symlinkOut, /Tool error \(cg_query\): Access denied/);

        const flagInjectOut = await invokeTool(tools, 'cg_explore', {
          query: '--help',
        });
        assert.match(flagInjectOut, /Tool error \(cg_explore\): Invalid target/);

        assert.ok(session.graphToolCalls >= 10);
        assert.ok(events.includes('tool-start:cg_search'));
        assert.ok(events.includes('tool-end:cg_search'));
      } finally {
        await session.dispose();
      }

      // Temporary .codegraph-detektive directory and env override must be cleaned up
      assert.equal(existsSync(path.join(dir, DEFAULT_CODEGRAPH_DIR_NAME)), false);
      assert.equal(process.env['CODEGRAPH_DIR'], undefined);
    } finally {
      if (prevCgDir !== undefined) {
        process.env['CODEGRAPH_DIR'] = prevCgDir;
      }
      await rm(dir, { recursive: true, force: true });
      await rm(outsideDir, { recursive: true, force: true });
    }
  });

  void it('enforces CodeGraph-first step gating for finder and verifier phases', () => {
    const allTools = [...DETEKTIVE_READ_ONLY_TOOLS, ...CODEGRAPH_TOOL_NAMES];

    const finderHook = createCodeGraphPrepareStep('finder');
    assert.deepEqual(finderHook({ stepNumber: 0, maxTurns: 12, toolNames: allTools }), {
      activeTools: [...CODEGRAPH_TOOL_NAMES],
    });
    assert.deepEqual(finderHook({ stepNumber: 1, maxTurns: 12, toolNames: allTools }), {
      activeTools: [...CODEGRAPH_TOOL_NAMES, 'read_file', 'git_show'],
    });
    assert.equal(finderHook({ stepNumber: 2, maxTurns: 12, toolNames: allTools }), undefined);

    const verifierHook = createCodeGraphPrepareStep('verifier');
    assert.deepEqual(verifierHook({ stepNumber: 0, maxTurns: 5, toolNames: allTools }), {
      activeTools: [...CODEGRAPH_TOOL_NAMES, 'read_file', 'git_show'],
    });
    assert.equal(verifierHook({ stepNumber: 1, maxTurns: 5, toolNames: allTools }), undefined);

    // If no cg_* tools are present, hook stays a safe no-op rather than emptying activeTools
    assert.equal(
      finderHook({ stepNumber: 0, maxTurns: 12, toolNames: [...DETEKTIVE_READ_ONLY_TOOLS] }),
      undefined,
    );
  });

  void it('advertises capabilities.extraTools on agentic detektive harnesses only', () => {
    const agenticHarness = createDetektiveHarness({
      provider: 'openai',
      model: 'gpt-5',
      apiKey: 'sk-test',
      agentic: true,
    });
    assert.equal(agenticHarness.info.capabilities?.extraTools, true);

    const nonAgenticHarness = createDetektiveHarness({
      provider: 'openai',
      model: 'gpt-5',
      apiKey: 'sk-test',
      agentic: false,
    });
    assert.equal(nonAgenticHarness.info.capabilities?.extraTools, false);
  });
});
