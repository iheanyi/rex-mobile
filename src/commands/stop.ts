import type { Command } from 'commander';
import { loadConfig } from '../config/schema.js';
import { loadPreviewStates, stopPreview } from '../runtime/ios.js';
import type { CommandDeps, Platform, RexMobileConfig, StopOptions } from '../types.js';
import { getStateDir } from '../util/ports.js';

export async function stopPreviews(
  config: RexMobileConfig,
  opts: StopOptions = {},
): Promise<string[]> {
  const stateDir = getStateDir(config.locks.dir);
  const platform: Platform | 'all' = opts.all || !opts.platform ? 'all' : opts.platform;
  const entries = await loadPreviewStates(stateDir, {
    platform,
    holder: opts.holder,
    device: opts.device,
  });

  const messages: string[] = [];
  for (const entry of entries) {
    const res = await stopPreview(entry, entry.stateFile);
    messages.push(res.message);
  }
  return messages;
}

export function registerStopCommand(program: Command, _deps: CommandDeps): void {
  program
    .command('stop [platform]')
    .description('Stop tracked mobile preview(s) (ios|android|all)')
    .option('--holder <task>', 'Only stop previews belonging to this holder')
    .option('--device <device>', 'Only stop previews matching this device ID/UDID')
    .option('--all', 'Stop previews across all platforms')
    .option('--config <path>', 'Path to .rex-mobile.json')
    .action(async (
      platformArg: string | undefined,
      opts: { holder?: string; device?: string; all?: boolean; config?: string },
      cmd: Command,
    ) => {
      if (
        platformArg &&
        platformArg !== 'ios' &&
        platformArg !== 'android' &&
        platformArg !== 'all'
      ) {
        throw new Error(`Invalid platform "${platformArg}": expected ios, android, or all.`);
      }

      const globals = cmd.optsWithGlobals<{ config?: string }>();
      const loaded = await loadConfig(process.cwd(), opts.config ?? globals.config);
      const messages = await stopPreviews(loaded.config, {
        platform: !opts.all && (platformArg === 'ios' || platformArg === 'android') ? platformArg : undefined,
        all: Boolean(opts.all) || !platformArg || platformArg === 'all',
        holder: opts.holder,
        device: opts.device,
      });

      if (messages.length === 0) {
        console.log('No tracked mobile previews running.');
        return;
      }
      for (const msg of messages) {
        console.log(msg);
      }
    });
}
