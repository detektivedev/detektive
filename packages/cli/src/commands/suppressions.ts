import type { Command } from 'commander';
import pc from 'picocolors';

export function registerSuppressionsCommand(program: Command): void {
  program
    .command('suppressions')
    .description('List or inspect learned suppressions for this repo.')
    .argument('[action]', 'list | why <fingerprint>', 'list')
    .action((action: string) => {
      console.log(pc.dim(`suppressions ${action}: not yet implemented`));
    });
}
