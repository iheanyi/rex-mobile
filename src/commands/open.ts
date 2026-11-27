import type { Command } from 'commander';
import { loadConfig, SplitDirectionSchema } from '../config/schema.js';
import type { CommandDeps, SplitDirection } from '../types.js';
import { openViewport } from '../viewport/router.js';

export function registerOpenCommand(program: Command, deps: CommandDeps): void {
  program
    .command('open <url>')
    .description('Open a preview URL in Rex/terminal-browser or fall back to printing the URL')
    .option('--split <direction>', 'Split direction in Rex (right, below, left, above, none)')
    .option('--ratio <percent>', 'Split ratio percentage (integer 1-99)', (value: string) => {
      const parsed = Number.parseInt(value, 10);
      if (!Number.isFinite(parsed) || parsed < 1 || parsed > 99) {
        throw new Error(`Invalid --ratio "${value}": expected integer between 1 and 99`);
      }
      return parsed;
    })
    .option('--new-tab', 'Open URL in a new tab of an existing terminal-browser pane')
    .option('--ssh <host>', 'Proxy network requests via SSH user@host')
    .option('--label <label>', 'Rex split block label', 'preview')
    .option('--session <name>', 'Target an existing Rex session when running outside Rex')
    .option('--json', 'Output JSON result')
    .action(
      async (
        url: string,
        opts: {
          split?: string;
          ratio?: number;
          newTab?: boolean;
          ssh?: string;
          label?: string;
          session?: string;
          json?: boolean;
        },
        cmd: Command,
      ) => {
        const globals = cmd.optsWithGlobals<{ config?: string }>();
        const loaded = await loadConfig(process.cwd(), globals.config);
        let split: SplitDirection | undefined;
        if (opts.split !== undefined) {
          split = SplitDirectionSchema.parse(opts.split);
        }

        const openFn = deps.openViewport ?? openViewport;
        const result = await openFn(loaded.config, {
          url,
          split,
          ratio: opts.ratio,
          newTab: Boolean(opts.newTab),
          sshHost: opts.ssh,
          label: opts.label,
          session: opts.session,
        });

        if (opts.json) {
          console.log(JSON.stringify(result, null, 2));
          return;
        }

        if (result.method !== 'url') {
          const suffix = result.browserKey ? ` (browser ${result.browserKey})` : '';
          console.log(`Opened ${result.url} via ${result.method}${suffix}.`);
        }
      },
    );
}
