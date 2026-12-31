import { readFileSync } from 'node:fs';
import { Command } from 'commander';
import { registerActionCommand } from './commands/action.js';
import { registerBenchCommand } from './commands/bench.js';
import { registerReviewCommand } from './commands/review.js';
import { registerSuppressionsCommand } from './commands/suppressions.js';

function readPackageVersion(): string {
  const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
  const parsed: unknown = JSON.parse(raw);
  if (
    typeof parsed === 'object' &&
    parsed !== null &&
    'version' in parsed &&
    typeof parsed.version === 'string'
  ) {
    return parsed.version;
  }
  return '0.0.0';
}

export const VERSION = readPackageVersion();

export function createProgram(): Command {
  const program = new Command();

  program
    .name('detektive')
    .description('The open, high-signal AI code reviewer (bring-your-own-key or agent harness).')
    .version(VERSION);

  registerReviewCommand(program);
  registerActionCommand(program);
  registerSuppressionsCommand(program);
  registerBenchCommand(program);

  return program;
}
