import type { Command } from 'commander';
import { loadConfig } from '../config/schema.js';
import { AndroidMcpProxy } from '../mcp/android-proxy.js';
import { IosMcpServer } from '../mcp/ios-server.js';
import type { CommandDeps, Platform } from '../types.js';

export interface McpCommandOptions {
  platform?: string;
  holder?: string;
  device?: string;
  udid?: string;
  url?: string;
  ownerApproved?: boolean;
  allowUnlocked?: boolean;
  serve?: boolean;
  port?: string;
  config?: string;
}

function resolveMcpPlatform(positional?: string, flag?: string): Platform {
  const raw = (positional ?? flag ?? 'android').trim().toLowerCase();
  if (raw === 'android' || raw === 'ios') {
    return raw;
  }
  throw new Error(`Invalid MCP platform "${raw}": expected "android" or "ios".`);
}

export function registerMcpCommand(program: Command, deps: CommandDeps): void {
  program
    .command('mcp [platform]')
    .description(
      'Run a lock-checked stdio MCP server (android wraps serve-avd mcp; ios wraps serve-sim + simctl)',
    )
    .option('--platform <platform>', 'Target platform: android (default) or ios')
    .option('--holder <holder>', 'Lock holder identity')
    .option('-d, --device <serial>', 'Target Android device serial/codename/AVD or iOS Simulator UDID/name')
    .option('--udid <udid>', 'Target iOS Simulator UDID (alias for --device on ios)')
    .option('--url <url>', 'Explicit serve-sim preview base URL (for ios)')
    .option('--owner-approved', 'Allow access to devices listed in android.blockedDevices')
    .option('--allow-unlocked', 'Bypass lock verification (read/debug emergencies only)')
    .option('--serve', 'Also host the serve-avd preview server in-process (android)')
    .option('-p, --port <port>', 'Preview port when --serve is set (android)')
    .option('-c, --config <path>', 'Path to .rex-mobile.json')
    .action(async (platformArg: string | undefined, opts: McpCommandOptions, cmd: Command) => {
      const platform = resolveMcpPlatform(platformArg, opts.platform);
      const globals = cmd.optsWithGlobals<{ config?: string }>();
      const loaded = await loadConfig(process.cwd(), opts.config ?? globals.config);
      const locks = deps.createLockProvider(loaded.config);
      const holder =
        opts.holder?.trim() ||
        process.env.REX_MOBILE_HOLDER?.trim() ||
        process.env.USER?.trim() ||
        'agent';

      if (platform === 'ios') {
        const server = new IosMcpServer({
          config: loaded.config,
          locks,
          holder,
          udid: opts.udid ?? opts.device,
          previewUrl: opts.url,
          allowUnlocked: Boolean(opts.allowUnlocked),
        });

        const onSignal = () => {
          void server.stop();
        };
        process.once('SIGINT', onSignal);
        process.once('SIGTERM', onSignal);

        try {
          await server.start();
          const code = await server.waitForExit();
          if (code !== 0) {
            process.exitCode = code;
          }
        } finally {
          process.removeListener('SIGINT', onSignal);
          process.removeListener('SIGTERM', onSignal);
        }
        return;
      }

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
