import type { Command } from 'commander';
import { loadConfig } from '../config/schema.js';
import { AndroidMcpProxy } from '../mcp/android-proxy.js';
import type { CommandDeps } from '../types.js';

export interface McpCommandOptions {
  holder?: string;
  device?: string;
  ownerApproved?: boolean;
  allowUnlocked?: boolean;
  serve?: boolean;
  port?: string;
  config?: string;
}

export function registerMcpCommand(program: Command, deps: CommandDeps): void {
  program
    .command('mcp')
    .description('Run a lock-checked stdio MCP proxy wrapping serve-avd mcp')
    .option('--holder <holder>', 'Lock holder identity')
    .option('-d, --device <serial>', 'Target Android device serial, codename, or AVD name')
    .option('--owner-approved', 'Allow access to devices listed in android.blockedDevices')
    .option('--allow-unlocked', 'Bypass lock verification (read/debug emergencies only)')
    .option('--serve', 'Also host the serve-avd preview server in-process')
    .option('-p, --port <port>', 'Preview port when --serve is set')
    .option('-c, --config <path>', 'Path to .rex-mobile.json')
    .action(async (opts: McpCommandOptions) => {
      const globalConfig = (program.opts() as { config?: string }).config;
      const loaded = await loadConfig(process.cwd(), opts.config ?? globalConfig);
      const locks = deps.createLockProvider(loaded.config);
      const holder =
        opts.holder?.trim() ||
        process.env.REX_MOBILE_HOLDER?.trim() ||
        process.env.USER?.trim() ||
        'agent';

      let parsedPort: number | undefined;
      if (opts.port !== undefined) {
        const n = Number.parseInt(opts.port, 10);
        if (!Number.isInteger(n) || n < 1 || n > 65535) {
          throw new Error(`Invalid --port "${opts.port}": must be an integer between 1 and 65535`);
        }
        parsedPort = n;
      }

      const proxy = new AndroidMcpProxy({
        config: loaded.config,
        locks,
        holder,
        device: opts.device,
        ownerApproved: Boolean(opts.ownerApproved),
        allowUnlocked: Boolean(opts.allowUnlocked),
        serve: Boolean(opts.serve),
        port: parsedPort,
      });

      const onSignal = () => {
        void proxy.stop();
      };
      process.once('SIGINT', onSignal);
      process.once('SIGTERM', onSignal);

      try {
        await proxy.start();
        const code = await proxy.waitForExit();
        if (code !== 0) {
          process.exitCode = code;
        }
      } finally {
        process.removeListener('SIGINT', onSignal);
        process.removeListener('SIGTERM', onSignal);
      }
    });
}
