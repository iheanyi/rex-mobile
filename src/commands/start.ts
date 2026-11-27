import type { Command } from 'commander';
import { loadConfig } from '../config/schema.js';
import { startAndroidPreview } from '../runtime/android.js';
import { startIosPreview } from '../runtime/ios.js';
import type {
  CommandDeps,
  LockProvider,
  PreviewCodec,
  PreviewState,
  PreviewTheme,
  RexMobileConfig,
  SplitDirection,
  StartBothOptions,
} from '../types.js';

function parseIntOpt(value: string, label: string): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || String(parsed) !== value.trim()) {
    throw new Error(`Invalid integer for ${label}: "${value}"`);
  }
  return parsed;
}

function parseWaitMs(waitSeconds?: string): number | undefined {
  if (waitSeconds === undefined) return undefined;
  const parsed = Number.parseFloat(waitSeconds);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`Invalid --wait-seconds value: "${waitSeconds}"`);
  }
  return Math.round(parsed * 1000);
}

export async function startBothPreviews(
  config: RexMobileConfig,
  locks: LockProvider,
  opts: StartBothOptions = {},
): Promise<{ ios: PreviewState; android: PreviewState }> {
  const [ios, android] = await Promise.all([
    startIosPreview(config, locks, {
      holder: opts.holder,
      udid: opts.udid,
      port: opts.iosPort,
      buffer: opts.buffer,
      theme: opts.theme,
      panes: opts.panes,
      allowUnlocked: opts.allowUnlocked,
      waitMs: opts.waitMs,
      noWait: opts.noWait,
    }),
    startAndroidPreview(config, locks, {
      holder: opts.holder,
      device: opts.device,
      port: opts.androidPort,
      codec: opts.codec,
      theme: opts.theme,
      panes: opts.panes,
      ownerApproved: opts.ownerApproved,
      allowUnlocked: opts.allowUnlocked,
      waitMs: opts.waitMs,
      noWait: opts.noWait,
    }),
  ]);

  return { ios, android };
}

async function maybeOpenViewport(
  deps: CommandDeps,
  config: RexMobileConfig,
  url: string,
  opts: {
    open?: boolean;
    split?: SplitDirection;
    ratio?: number;
    ssh?: string;
    newTab?: boolean;
    label?: string;
    session?: string;
  },
): Promise<void> {
  if (!opts.open) {
    return;
  }
  if (!deps.openViewport) {
    console.error(`Open ${url} in any browser.`);
    return;
  }
  await deps.openViewport(config, {
    url,
    split: opts.split ?? config.viewport.defaultSplit,
    ratio: opts.ratio ?? config.viewport.defaultRatio,
    sshHost: opts.ssh,
    newTab: opts.newTab,
    label: opts.label,
    session: opts.session,
  });
}

export function registerStartCommand(program: Command, deps: CommandDeps): void {
  const startCmd = program
    .command('start')
    .description('Start a lock-safe iOS or Android live preview');

  startCmd
    .command('ios')
    .description('Start serve-sim on a held iOS Simulator slot')
    .option('--holder <task>', 'Lock holder name (required unless --allow-unlocked)')
    .option('--udid <udid>', 'Explicit Simulator UDID')
    .option('--port <port>', 'Override HTTP port', (v) => parseIntOpt(v, '--port'))
    .option('--buffer', 'Enable SERVE_SIM_BUFFER=1 rolling frame buffer')
    .option('--theme <theme>', 'Preview theme (light|dark)')
    .option('--panes <panes>', 'Initial serve-sim panes')
    .option('--allow-unlocked', 'Skip Simulator slot lock check (ad-hoc only)')
    .option('--open', 'Open viewport in Rex/terminal-browser (falls back to URL)')
    .option('--split <direction>', 'Rex split direction (right|below|left|above|none)')
    .option('--ratio <pct>', 'Rex split percentage (0-100)', (v) => parseIntOpt(v, '--ratio'))
    .option('--ssh <host>', 'Proxy browser network requests over SSH host')
    .option('--session <name>', 'Target an existing Rex session when running outside Rex')
    .option('--wait-seconds <sec>', 'HTTP readiness timeout in seconds')
    .option('--no-wait', 'Return immediately without waiting for HTTP readiness')
    .option('--config <path>', 'Path to .rex-mobile.json')
    .action(async (opts: {
      holder?: string;
      udid?: string;
      port?: number;
      buffer?: boolean;
      theme?: PreviewTheme;
      panes?: string;
      allowUnlocked?: boolean;
      open?: boolean;
      split?: SplitDirection;
      ratio?: number;
      ssh?: string;
      session?: string;
      waitSeconds?: string;
      wait: boolean;
      config?: string;
    }, cmd: Command) => {
      const globals = cmd.optsWithGlobals<{ config?: string }>();
      const loaded = await loadConfig(process.cwd(), opts.config ?? globals.config);
      const locks = deps.createLockProvider(loaded.config);
      const state = await startIosPreview(loaded.config, locks, {
        holder: opts.holder,
        udid: opts.udid,
        port: opts.port,
        buffer: opts.buffer,
        theme: opts.theme,
        panes: opts.panes,
        allowUnlocked: opts.allowUnlocked,
        waitMs: parseWaitMs(opts.waitSeconds),
        noWait: opts.wait === false,
      });
      console.log(state.url);
      await maybeOpenViewport(deps, loaded.config, state.url, {
        open: opts.open,
        split: opts.split,
        ratio: opts.ratio,
        ssh: opts.ssh,
        session: opts.session,
        label: 'ios-preview',
      });
    });

  startCmd
    .command('android')
    .description('Start serve-avd on an Android device or emulator')
    .option('--holder <task>', 'Lock holder name (required unless --allow-unlocked)')
    .option('--device <device>', 'Android device serial, codename, or AVD name')
    .option('--port <port>', 'Override HTTP port', (v) => parseIntOpt(v, '--port'))
    .option('--codec <codec>', 'Stream codec (auto|mjpeg)')
    .option('--theme <theme>', 'Preview theme (light|dark)')
    .option('--panes <panes>', 'Initial serve-avd panes')
    .option('--owner-approved', 'Allow starting on a blocked personal device')
    .option('--allow-unlocked', 'Skip Android device lock check')
    .option('--open', 'Open viewport in Rex/terminal-browser (falls back to URL)')
    .option('--split <direction>', 'Rex split direction (right|below|left|above|none)')
    .option('--ratio <pct>', 'Rex split percentage (0-100)', (v) => parseIntOpt(v, '--ratio'))
    .option('--ssh <host>', 'Proxy browser network requests over SSH host')
    .option('--session <name>', 'Target an existing Rex session when running outside Rex')
    .option('--wait-seconds <sec>', 'HTTP readiness timeout in seconds')
    .option('--no-wait', 'Return immediately without waiting for HTTP readiness')
    .option('--config <path>', 'Path to .rex-mobile.json')
    .action(async (opts: {
      holder?: string;
      device?: string;
      port?: number;
      codec?: PreviewCodec;
      theme?: PreviewTheme;
      panes?: string;
      ownerApproved?: boolean;
      allowUnlocked?: boolean;
      open?: boolean;
      split?: SplitDirection;
      ratio?: number;
      ssh?: string;
      session?: string;
      waitSeconds?: string;
      wait: boolean;
      config?: string;
    }, cmd: Command) => {
      const globals = cmd.optsWithGlobals<{ config?: string }>();
      const loaded = await loadConfig(process.cwd(), opts.config ?? globals.config);
      const locks = deps.createLockProvider(loaded.config);
      const state = await startAndroidPreview(loaded.config, locks, {
        holder: opts.holder,
        device: opts.device,
        port: opts.port,
        codec: opts.codec,
        theme: opts.theme,
        panes: opts.panes,
        ownerApproved: opts.ownerApproved,
        allowUnlocked: opts.allowUnlocked,
        waitMs: parseWaitMs(opts.waitSeconds),
        noWait: opts.wait === false,
      });
      console.log(state.url);
      await maybeOpenViewport(deps, loaded.config, state.url, {
        open: opts.open,
        split: opts.split,
        ratio: opts.ratio,
        ssh: opts.ssh,
        session: opts.session,
        label: 'android-preview',
      });
    });

  startCmd
    .command('both')
    .description('Start iOS and Android live previews in parallel')
    .option('--holder <task>', 'Lock holder name (required unless --allow-unlocked)')
    .option('--udid <udid>', 'Explicit iOS Simulator UDID')
    .option('--device <device>', 'Android device serial, codename, or AVD name')
    .option('--ios-port <port>', 'Override iOS HTTP port', (v) => parseIntOpt(v, '--ios-port'))
    .option('--android-port <port>', 'Override Android HTTP port', (v) =>
      parseIntOpt(v, '--android-port'),
    )
    .option('--buffer', 'Enable SERVE_SIM_BUFFER=1 for iOS')
    .option('--codec <codec>', 'Android stream codec (auto|mjpeg)')
    .option('--theme <theme>', 'Preview theme (light|dark)')
    .option('--panes <panes>', 'Initial panes')
    .option('--owner-approved', 'Allow starting on a blocked personal Android device')
    .option('--allow-unlocked', 'Skip lock checks')
    .option('--open', 'Open viewports in Rex/terminal-browser (falls back to URLs)')
    .option('--tabs', 'Open Android preview as a second tab in the same terminal-browser pane')
    .option('--split <direction>', 'Rex split direction (right|below|left|above|none)')
    .option('--ratio <pct>', 'Rex split percentage (0-100)', (v) => parseIntOpt(v, '--ratio'))
    .option('--ssh <host>', 'Proxy browser network requests over SSH host')
    .option('--session <name>', 'Target an existing Rex session when running outside Rex')
    .option('--wait-seconds <sec>', 'HTTP readiness timeout in seconds')
    .option('--no-wait', 'Return immediately without waiting for HTTP readiness')
    .option('--config <path>', 'Path to .rex-mobile.json')
    .action(async (opts: {
      holder?: string;
      udid?: string;
      device?: string;
      iosPort?: number;
      androidPort?: number;
      buffer?: boolean;
      codec?: PreviewCodec;
      theme?: PreviewTheme;
      panes?: string;
      ownerApproved?: boolean;
      allowUnlocked?: boolean;
      open?: boolean;
      tabs?: boolean;
      split?: SplitDirection;
      ratio?: number;
      ssh?: string;
      session?: string;
      waitSeconds?: string;
      wait: boolean;
      config?: string;
    }, cmd: Command) => {
      const globals = cmd.optsWithGlobals<{ config?: string }>();
      const loaded = await loadConfig(process.cwd(), opts.config ?? globals.config);
      const locks = deps.createLockProvider(loaded.config);
      const { ios, android } = await startBothPreviews(loaded.config, locks, {
        holder: opts.holder,
        udid: opts.udid,
        device: opts.device,
        iosPort: opts.iosPort,
        androidPort: opts.androidPort,
        buffer: opts.buffer,
        codec: opts.codec,
        theme: opts.theme,
        panes: opts.panes,
        ownerApproved: opts.ownerApproved,
        allowUnlocked: opts.allowUnlocked,
        open: opts.open,
        tabs: opts.tabs,
        waitMs: parseWaitMs(opts.waitSeconds),
        noWait: opts.wait === false,
      });

      console.log(`ios: ${ios.url}`);
      console.log(`android: ${android.url}`);

      if (opts.open) {
        await maybeOpenViewport(deps, loaded.config, ios.url, {
          open: true,
          split: opts.split,
          ratio: opts.ratio,
          ssh: opts.ssh,
          session: opts.session,
          newTab: false,
          label: 'ios-preview',
        });
        await maybeOpenViewport(deps, loaded.config, android.url, {
          open: true,
          split: opts.split,
          ratio: opts.ratio,
          ssh: opts.ssh,
          session: opts.session,
          newTab: Boolean(opts.tabs),
          label: 'android-preview',
        });
      }
    });
}
