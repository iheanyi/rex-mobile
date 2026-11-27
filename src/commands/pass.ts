import type { Command } from 'commander';
import { loadConfig } from '../config/schema.js';
import { createLockProvider } from '../locks/provider.js';
import { addPassNote, capturePassShot, endPass, startPass } from '../pass/envelope.js';
import type { CommandDeps, Platform } from '../types.js';

export function registerPassCommand(program: Command, deps: CommandDeps): void {
  const passCmd = program
    .command('pass')
    .description('Manage revision-bound evidence passes (recording, shots, notes, pass.json)');

  passCmd
    .command('start <task> <platform> [device]')
    .description('Start a pass envelope on ios or android')
    .option('--out <dir>', 'Output evidence directory')
    .option('--size <preset>', 'Apply display preset from config (Android)')
    .option('--bundle <id>', 'iOS bundle ID override')
    .option('--package <id>', 'Android package ID override')
    .option('--no-record', 'Disable screen recording for this pass')
    .option('--owner-approved', 'Allow running on a blocked personal device')
    .option('--allow-unlocked', 'Skip lock ownership check')
    .option('--json', 'Output JSON')
    .action(
      async (
        task: string,
        platformArg: string,
        device: string | undefined,
        opts: {
          out?: string;
          size?: string;
          bundle?: string;
          package?: string;
          record?: boolean;
          ownerApproved?: boolean;
          allowUnlocked?: boolean;
          json?: boolean;
        },
        cmd: Command,
      ) => {
        if (platformArg !== 'ios' && platformArg !== 'android') {
          throw new Error(`Invalid platform "${platformArg}": expected "ios" or "android"`);
        }
        const platform: Platform = platformArg;
        const globals = cmd.optsWithGlobals<{ config?: string }>();
        const { config } = await loadConfig(process.cwd(), globals.config);
        const lockProvider = deps.createLockProvider
          ? deps.createLockProvider(config)
          : createLockProvider(config);

        const state = await startPass(
          config,
          {
            task,
            platform,
            device,
            out: opts.out,
            size: opts.size,
            bundle: opts.bundle,
            packageId: opts.package,
            noRecord: opts.record === false,
            ownerApproved: opts.ownerApproved,
            allowUnlocked: opts.allowUnlocked,
          },
          {
            lockProvider,
          },
        );

        if (opts.json) {
          console.log(JSON.stringify(state, null, 2));
        } else {
          console.log(state.out);
        }
      },
    );

  passCmd
    .command('shot <task> [name]')
    .description('Capture a PNG screenshot into the active pass directory')
    .option('--out <dir>', 'Output directory override')
    .option('--json', 'Output JSON')
    .action(
      async (
        task: string,
        name: string | undefined,
        opts: { out?: string; json?: boolean },
        cmd: Command,
      ) => {
        const globals = cmd.optsWithGlobals<{ config?: string }>();
        const { config } = await loadConfig(process.cwd(), globals.config);
        const lockProvider = deps.createLockProvider
          ? deps.createLockProvider(config)
          : createLockProvider(config);

        const filePath = await capturePassShot(
          config,
          { task, name, out: opts.out },
          { lockProvider },
        );

        if (opts.json) {
          console.log(JSON.stringify({ task, path: filePath }, null, 2));
        } else {
          console.log(filePath);
        }
      },
    );

  passCmd
    .command('note <task> <message>')
    .description('Append a timestamped note to steps.log')
    .option('--out <dir>', 'Output directory override')
    .option('--json', 'Output JSON')
    .action(
      async (
        task: string,
        message: string,
        opts: { out?: string; json?: boolean },
        cmd: Command,
      ) => {
        const globals = cmd.optsWithGlobals<{ config?: string }>();
        const { config } = await loadConfig(process.cwd(), globals.config);
        await addPassNote(config, { task, message, out: opts.out });
        if (opts.json) {
          console.log(JSON.stringify({ task, message, ok: true }, null, 2));
        } else {
          console.log(`note: ${message}`);
        }
      },
    );

  passCmd
    .command('end <task>')
    .description('Stop recording, restore display size if borrowed, and finalize pass.json')
    .option('--out <dir>', 'Output directory override')
    .option('--json', 'Output JSON')
    .action(
      async (
        task: string,
        opts: { out?: string; json?: boolean },
        cmd: Command,
      ) => {
        const globals = cmd.optsWithGlobals<{ config?: string }>();
        const { config } = await loadConfig(process.cwd(), globals.config);
        const lockProvider = deps.createLockProvider
          ? deps.createLockProvider(config)
          : createLockProvider(config);

        const manifest = await endPass(
          config,
          { task, out: opts.out },
          { lockProvider },
        );

        if (opts.json) {
          console.log(JSON.stringify(manifest, null, 2));
        } else {
          console.log(
            `pass ${manifest.task} ended: ${manifest.recordings.length} recording(s), ${manifest.screenshots.length} screenshot(s) in ${manifest.out}`,
          );
        }
      },
    );
}
