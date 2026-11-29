import type { Command } from 'commander';
import { loadConfig } from '../config/schema.js';
import { AndroidMcpProxy } from '../mcp/android-proxy.js';
import { IosMcpServer } from '../mcp/ios-server.js';
import {
  formatMcpSnippets,
  getMcpStatus,
  parseMcpClientsArg,
  removeMcp,
  resolveMcpCommandSpec,
  setupMcp,
} from '../mcp/setup.js';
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
  const mcpCmd = program
    .command('mcp [platform]')
    .description(
      'Run a lock-checked stdio MCP server (android|ios) or manage MCP client setup (setup|status|remove)',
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

  mcpCmd
    .command('setup')
    .description('Register rex-mobile-ios and rex-mobile-android MCP servers in local AI clients or project .mcp.json')
    .option('--project', 'Write project-scoped <cwd>/.mcp.json instead of global client configs')
    .option('--clients <list>', 'Comma-separated clients: claude,claude-desktop,codex,cursor,gemini,project,all')
    .option('--command <bin>', 'Override rex-mobile binary command path')
    .option('--npx', 'Use `npx -y rex-mobile` instead of the resolved binary path')
    .option('--config-path <path>', 'Pass `-c <path>` to the MCP server args (for pinning a global server to one project)')
    .option('--dry-run', 'Show planned edits without modifying any files')
    .option('--print', 'Print ready-to-paste JSON and TOML config snippets without writing files')
    .option('--json', 'Output JSON')
    .action(
      async (opts: {
        project?: boolean;
        clients?: string;
        command?: string;
        npx?: boolean;
        configPath?: string;
        dryRun?: boolean;
        print?: boolean;
        json?: boolean;
      }) => {
        if (opts.print) {
          const spec = await resolveMcpCommandSpec({
            project: Boolean(opts.project),
            command: opts.command,
            npx: Boolean(opts.npx),
            configPath: opts.configPath,
          });
          const snippets = formatMcpSnippets(spec);
          if (opts.json) {
            process.stdout.write(`${JSON.stringify({ command: spec, snippets }, null, 2)}\n`);
            return;
          }
          process.stdout.write(`# JSON (Claude Code / Claude Desktop / Cursor / Antigravity)\n${snippets.json}\n\n# TOML (Codex)\n${snippets.toml}\n`);
          return;
        }

        const result = await setupMcp({
          project: Boolean(opts.project),
          clients: parseMcpClientsArg(opts.clients),
          command: opts.command,
          npx: Boolean(opts.npx),
          configPath: opts.configPath,
          dryRun: Boolean(opts.dryRun),
          cwd: process.cwd(),
        });

        if (opts.json) {
          process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
          return;
        }

        if (result.targets.length === 0) {
          process.stdout.write(
            'No installed MCP client configs detected. Pass --clients <list>, --project, or --print.\n',
          );
          return;
        }
        process.stdout.write(`MCP command: ${result.command.command}\n`);
        for (const t of result.targets) {
          process.stdout.write(`  [${t.action}] ${t.label}: ${t.path}\n`);
        }
      },
    );

  mcpCmd
    .command('status')
    .description('Check whether rex-mobile-ios and rex-mobile-android MCP servers are registered')
    .option('--project', 'Check <cwd>/.mcp.json instead of global client configs')
    .option('--clients <list>', 'Comma-separated clients: claude,claude-desktop,codex,cursor,gemini,project,all')
    .option('--json', 'Output JSON')
    .action(async (opts: { project?: boolean; clients?: string; json?: boolean }) => {
      const report = await getMcpStatus({
        project: Boolean(opts.project),
        clients: parseMcpClientsArg(opts.clients),
        cwd: process.cwd(),
      });
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
        return;
      }
      for (const t of report.targets) {
        const note = t.detected ? '' : ' (client not detected)';
        process.stdout.write(`  [${t.state}] ${t.label}: ${t.path}${note}\n`);
      }
    });

  mcpCmd
    .command('remove')
    .description('Remove rex-mobile-ios and rex-mobile-android MCP entries from client configs')
    .option('--project', 'Remove from <cwd>/.mcp.json instead of global client configs')
    .option('--clients <list>', 'Comma-separated clients: claude,claude-desktop,codex,cursor,gemini,project,all')
    .option('--dry-run', 'Show planned removals without modifying any files')
    .option('--json', 'Output JSON')
    .action(
      async (opts: { project?: boolean; clients?: string; dryRun?: boolean; json?: boolean }) => {
        const result = await removeMcp({
          project: Boolean(opts.project),
          clients: parseMcpClientsArg(opts.clients),
          dryRun: Boolean(opts.dryRun),
          cwd: process.cwd(),
        });
        if (opts.json) {
          process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
          return;
        }
        for (const t of result.targets) {
          process.stdout.write(`  [${t.action}] ${t.label}: ${t.path}\n`);
        }
      },
    );
}
