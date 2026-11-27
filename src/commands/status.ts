import type { Command } from 'commander';
import { loadConfig } from '../config/schema.js';
import { loadPreviewStates } from '../runtime/ios.js';
import type {
  CommandDeps,
  LockProvider,
  LockStatus,
  PreviewStatusEntry,
  RexMobileConfig,
  StatusOptions,
} from '../types.js';
import { getStateDir } from '../util/ports.js';

export interface FullStatusReport {
  previews: PreviewStatusEntry[];
  simSlots: LockStatus[];
  locks: LockStatus[];
}

export async function getPreviewStatus(
  config: RexMobileConfig,
  locks: LockProvider,
  opts: StatusOptions = {},
): Promise<FullStatusReport> {
  const stateDir = getStateDir(config.locks.dir);
  const previews = await loadPreviewStates(stateDir, {
    platform: 'all',
    holder: opts.holder,
  });

  const simSlots = await locks.slotStatus().catch(() => []);
  const namedTargets =
    config.locks.namedLocks && config.locks.namedLocks.length > 0
      ? config.locks.namedLocks
      : config.android.defaultDevice
        ? [config.android.defaultDevice]
        : [];

  const lockStatuses: LockStatus[] = [];
  for (const target of namedTargets) {
    try {
      lockStatuses.push(await locks.status(target));
    } catch {
      // Ignore unavailable lock target in read-only status
    }
  }

  return {
    previews,
    simSlots,
    locks: lockStatuses,
  };
}

function formatLockLine(status: LockStatus): string {
  if (status.rawOutput) {
    return `  ${status.rawOutput.trim()}`;
  }
  if (!status.locked) {
    return `  ${status.target}: unlocked`;
  }
  const rem =
    status.remainingSeconds !== null ? ` remaining=${status.remainingSeconds}s` : '';
  const expired = status.expired ? ' (EXPIRED)' : '';
  const waiters =
    status.waiters.length > 0 ? ` waiters=${status.waiters.length}` : '';
  return `  ${status.target}: locked by ${status.holder ?? 'unknown'}${rem}${expired}${waiters}`;
}

export function registerStatusCommand(program: Command, deps: CommandDeps): void {
  program
    .command('status')
    .description('Show active previews, Simulator slots, and device/build locks')
    .option('--holder <task>', 'Filter previews by holder')
    .option('--json', 'Output status as JSON')
    .option('--config <path>', 'Path to .rex-mobile.json')
    .action(async (opts: { holder?: string; json?: boolean; config?: string }, cmd: Command) => {
      const globals = cmd.optsWithGlobals<{ config?: string }>();
      const loaded = await loadConfig(process.cwd(), opts.config ?? globals.config);
      const locks = deps.createLockProvider(loaded.config);
      const report = await getPreviewStatus(loaded.config, locks, {
        holder: opts.holder,
        json: opts.json,
      });

      if (opts.json) {
        console.log(JSON.stringify(report, null, 2));
        return;
      }

      console.log('=== Mobile Previews ===');
      if (report.previews.length === 0) {
        console.log('  (none)');
      } else {
        for (const item of report.previews) {
          const state = item.alive ? 'UP   ' : 'STALE';
          const extra = item.avcc_url ? ` avcc=${item.avcc_url}` : '';
          console.log(
            `  [${state}] ${item.platform.padEnd(7)} holder=${item.holder} device=${item.device} url=${item.url} pid=${item.pid}${extra}`,
          );
        }
      }

      console.log('\n=== Simulator Slots ===');
      if (report.simSlots.length === 0) {
        console.log('  (unavailable)');
      } else {
        for (const slot of report.simSlots) {
          console.log(formatLockLine(slot));
        }
      }

      if (report.locks.length > 0) {
        console.log('\n=== Device & Build Locks ===');
        for (const lock of report.locks) {
          console.log(formatLockLine(lock));
        }
      }
    });
}
