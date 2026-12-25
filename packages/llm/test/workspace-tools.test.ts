import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createReadOnlyWorkspaceTools, DETEKTIVE_READ_ONLY_TOOLS } from '../dist/index.js';

void describe('createReadOnlyWorkspaceTools', () => {
  void it('reads, lists, and greps files within cwd while blocking path traversal and .git access', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'detektive-tools-test-'));
    try {
      await mkdir(path.join(dir, 'src'), { recursive: true });
      await mkdir(path.join(dir, '.git'), { recursive: true });
      await writeFile(
        path.join(dir, 'src', 'auth.ts'),
        'export function checkAuth(user?: string) {\n  return Boolean(user);\n}\n',
      );
      await writeFile(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');

      const events: string[] = [];
      const tools = createReadOnlyWorkspaceTools({
        cwd: dir,
        onEvent: (ev) => {
          if (ev.type === 'tool-start' || ev.type === 'tool-end') {
            events.push(`${ev.type}:${ev.tool}`);
          }
        },
      });

      assert.deepEqual(Object.keys(tools).sort(), [...DETEKTIVE_READ_ONLY_TOOLS].sort());

      const invoke = async (toolName: string, input: Record<string, unknown>): Promise<string> => {
        const entry = tools[toolName];
        assert.ok(entry && typeof entry.execute === 'function');
        const exec = entry.execute as unknown as (
          args: Record<string, unknown>,
          ctx: { toolCallId: string; messages: [] },
        ) => Promise<unknown>;
        return String(await exec(input, { toolCallId: `call-${toolName}`, messages: [] }));
      };

      const readRes = await invoke('read_file', { path: 'src/auth.ts', startLine: 1, endLine: 2 });
      assert.match(readRes, /1: export function checkAuth/);
      assert.match(readRes, /2: {3}return Boolean\(user\);/);

      const traversalRes = await invoke('read_file', { path: '../etc/passwd' });
      assert.match(traversalRes, /Access denied/);

      const gitRes = await invoke('read_file', { path: '.git/HEAD' });
      assert.match(gitRes, /Access denied/);

      const listRes = await invoke('list_files', {});
      assert.equal(listRes.trim(), 'src/auth.ts');

      const grepRes = await invoke('grep_search', { pattern: 'checkAuth', literal: true });
      assert.match(grepRes, /src\/auth\.ts:1:/);

      assert.ok(events.includes('tool-start:read_file'));
      assert.ok(events.includes('tool-end:read_file'));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
