import path from 'node:path';
import type { Command } from 'commander';
import { loadConfig } from '../config/schema.js';
import type { CommandDeps } from '../types.js';
import { createRexWorkspace } from '../viewport/rex.js';

export function registerWorkspaceCommand(program: Command, _deps: CommandDeps): void {
  program
    .command('workspace [session]')
    .description('Create an idempotent 3-window Rex workspace (code, devices, monitor)')
    .option('--cwd <dir>', 'Working directory for workspace panes')
    .option('--dry-run', 'Print commands without creating the Rex session')
    .option('--json', 'Output JSON result')
    .action(
      async (
        session: string | undefined,
        opts: { cwd?: string; dryRun?: boolean; json?: boolean },
        cmd: Command,
      ) => {
        const cwd = path.resolve(opts.cwd ?? process.cwd());
        const globals = cmd.optsWithGlobals<{ config?: string }>();
        const loaded = await loadConfig(cwd, globals.config);
        const sessionName =
          session ?? loaded.config.viewport.rexSession ?? loaded.config.sessionName ?? 'rex-mobile';

        const result = await createRexWorkspace({
          sessionName,
          cwd,
          dryRun: Boolean(opts.dryRun),
        });

        if (opts.json) {
          console.log(JSON.stringify(result, null, 2));
          return;
        }

        if (result.dryRun) {
          if (result.commands.length === 0) {
            console.log(`Rex session '${result.sessionName}' already exists (leaving it untouched).`);
          } else {
            for (const cmd of result.commands) {
              console.log(`[dry-run] ${cmd}`);
            }
          }
          return;
        }

        if (!result.created) {
          console.log(`Rex session '${result.sessionName}' already exists (leaving it untouched).`);
          return;
        }

        console.log(
          `Created Rex workspace '${result.sessionName}' with windows: code, devices, monitor (cwd: ${cwd}).`,
        );
      },
    );
}
