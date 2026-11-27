import { Command } from 'commander';

export function createProgram(): Command {
  const program = new Command();

  program
    .name('rex-mobile')
    .description('Multi-agent-safe, terminal-native mobile testing and live preview stack')
    .version('0.1.0');

  return program;
}

const program = createProgram();
await program.parseAsync(process.argv);
