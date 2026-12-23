import type { Command } from 'commander';
import pc from 'picocolors';

export interface BenchOptions {
  count: string;
}

export function registerBenchCommand(program: Command): void {
  program
    .command('bench')
    .description("Measure Detektive's precision/recall on your last N merged PRs.")
    .option('-n, --count <n>', 'number of merged PRs to sample', '20')
    .action((opts: BenchOptions) => {
      console.log(pc.dim(`bench over last ${opts.count} PRs: not yet implemented`));
    });
}
