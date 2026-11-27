import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import { registerDoctorCommand } from './commands/doctor.js';
import { registerInitCommand } from './commands/init.js';
import { registerLockCommand } from './commands/lock.js';
import { registerMcpCommand } from './commands/mcp.js';
import { registerOpenCommand } from './commands/open.js';
import { registerPassCommand } from './commands/pass.js';
import { registerRecordCommand } from './commands/record.js';
import { registerSkillCommand, setupSkill } from './commands/skill.js';
import { registerStartCommand } from './commands/start.js';
import { registerStatusCommand } from './commands/status.js';
import { registerStopCommand } from './commands/stop.js';
import { registerWorkspaceCommand } from './commands/workspace.js';
import { createLockProvider } from './locks/provider.js';
import { recordAvccStream } from './runtime/avcc-recorder.js';
import type { CommandDeps } from './types.js';
import { openViewport } from './viewport/router.js';

export function createDefaultDeps(): CommandDeps {
  return {
    createLockProvider: (config) => createLockProvider(config),
    openViewport: (config, opts) => openViewport(config, opts),
    recordAvcc: (opts) => recordAvccStream(opts),
    setupSkill: async (opts) => {
      await setupSkill(opts);
    },
  };
}

export function createProgram(deps: CommandDeps = createDefaultDeps()): Command {
  const program = new Command();

  program
    .name('rex-mobile')
    .description('Multi-agent-safe, terminal-native mobile testing and live preview stack')
    .version('0.2.0')
    .option('-c, --config <path>', 'Path to .rex-mobile.json');

  registerInitCommand(program, deps);
  registerDoctorCommand(program, deps);
  registerWorkspaceCommand(program, deps);
  registerLockCommand(program, deps);
  registerStartCommand(program, deps);
  registerStopCommand(program, deps);
  registerStatusCommand(program, deps);
  registerOpenCommand(program, deps);
  registerRecordCommand(program, deps);
  registerPassCommand(program, deps);
  registerSkillCommand(program, deps);
  registerMcpCommand(program, deps);

  return program;
}

function isMainEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  const selfPath = fileURLToPath(import.meta.url);
  try {
    return realpathSync(entry) === realpathSync(selfPath);
  } catch {
    return entry === selfPath;
  }
}

if (isMainEntry()) {
  const program = createProgram();
  try {
    await program.parseAsync(process.argv);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(message);
    if (!process.exitCode || process.exitCode === 0) {
      process.exitCode = 1;
    }
  }
}
