import type { Command } from 'commander';
import { loadConfig } from '../config/schema.js';
import { createLockProvider } from '../locks/provider.js';
import type { CommandDeps, LockProvider, LockStatus, RexMobileConfig } from '../types.js';

function getProvider(config: RexMobileConfig, deps: CommandDeps): LockProvider {
  return deps.createLockProvider ? deps.createLockProvider(config) : createLockProvider(config);
}

function formatLockStatusText(st: LockStatus): string {
  const lines: string[] = [];
  if (!st.locked) {
    lines.push(`${st.target}: free`);
  } else if (st.expired) {
    lines.push(
      `${st.target}: held by ${st.holder} for ${Math.floor(st.heldSeconds / 60)} min (expired)`,
    );
  } else {
    const leftMin = st.remainingSeconds !== null ? Math.floor(st.remainingSeconds / 60) : 0;
    lines.push(
      `${st.target}: held by ${st.holder} for ${Math.floor(st.heldSeconds / 60)} min (${leftMin} min left)`,
    );
  }
  for (const w of st.waiters) {
    lines.push(`  waiting #${w.ahead + 1}: ${w.holder} (starts in about ${w.etaMinutes} min)`);
  }
  return lines.join('\n');
}

export function registerLockCommand(program: Command, deps: CommandDeps): void {
  const lockCmd = program
    .command('lock')
    .description('Manage device locks and iOS Simulator slots');

  lockCmd
    .command('take <target> <holder>')
    .description('Immediately acquire a device lock without waiting')
    .option('--ttl <minutes>', 'Lock TTL in minutes', (v) => Number.parseInt(v, 10))
    .option('--json', 'Output JSON')
    .action(async (target: string, holder: string, opts: { ttl?: number; json?: boolean }, cmd: Command) => {
      const globals = cmd.optsWithGlobals<{ config?: string }>();
      const { config } = await loadConfig(process.cwd(), globals.config);
      const provider = getProvider(config, deps);
      const res = await provider.acquire({
        target,
        holder,
        ttlMinutes: opts.ttl,
        noWait: true,
      });
      if (opts.json) {
        console.log(JSON.stringify(res, null, 2));
      } else if (res.acquired) {
        console.log(`Acquired lock ${res.target} (${res.holder}) for ${res.ttlMinutes} min`);
      } else {
        console.error(res.message ?? `Failed to acquire lock ${target}`);
      }
      if (!res.acquired) {
        process.exitCode = 75;
      }
    });

  lockCmd
    .command('wait <target> <holder> [minutes]')
    .description('Wait in FIFO queue for a device lock')
    .option('--ttl <minutes>', 'Lock TTL in minutes', (v) => Number.parseInt(v, 10))
    .option('--json', 'Output JSON')
    .action(
      async (
        target: string,
        holder: string,
        minutesArg: string | undefined,
        opts: { ttl?: number; json?: boolean },
        cmd: Command,
      ) => {
        const globals = cmd.optsWithGlobals<{ config?: string }>();
        const { config } = await loadConfig(process.cwd(), globals.config);
        const provider = getProvider(config, deps);
        const waitMinutes = minutesArg !== undefined ? Number.parseFloat(minutesArg) : undefined;
        const res = await provider.acquire({
          target,
          holder,
          ttlMinutes: opts.ttl,
          waitMinutes,
          noWait: false,
        });
        if (opts.json) {
          console.log(JSON.stringify(res, null, 2));
        } else if (res.acquired) {
          console.log(`Acquired lock ${res.target} (${res.holder}) for ${res.ttlMinutes} min`);
        } else {
          console.error(res.message ?? `Timed out waiting for lock ${target}`);
        }
        if (!res.acquired) {
          process.exitCode = 75;
        }
      },
    );

  lockCmd
    .command('release <target> <holder>')
    .description('Release a held device lock')
    .option('--json', 'Output JSON')
    .action(async (target: string, holder: string, opts: { json?: boolean }, cmd: Command) => {
      const globals = cmd.optsWithGlobals<{ config?: string }>();
      const { config } = await loadConfig(process.cwd(), globals.config);
      const provider = getProvider(config, deps);
      const released = await provider.release(target, holder);
      let notHeldByOther = true;
      if (!released) {
        const st = await provider.status(target);
        if (st.locked && st.holder && st.holder !== holder) {
          notHeldByOther = false;
        }
      }
      if (opts.json) {
        console.log(JSON.stringify({ target, holder, released }, null, 2));
      } else if (released) {
        console.log(`Released lock ${target}`);
      } else if (notHeldByOther) {
        console.log(`${target} is not locked`);
      } else {
        console.error(`${target} is held by another holder, not ${holder}`);
      }
      if (!released && !notHeldByOther) {
        process.exitCode = 1;
      }
    });

  lockCmd
    .command('renew <target> <holder> [minutes]')
    .description('Extend the TTL of a held lock')
    .option('--json', 'Output JSON')
    .action(
      async (
        target: string,
        holder: string,
        minutesArg: string | undefined,
        opts: { json?: boolean },
        cmd: Command,
      ) => {
        const globals = cmd.optsWithGlobals<{ config?: string }>();
        const { config } = await loadConfig(process.cwd(), globals.config);
        const provider = getProvider(config, deps);
        const minutes = minutesArg !== undefined ? Number.parseInt(minutesArg, 10) : undefined;
        const renewed = await provider.renew(target, holder, minutes);
        if (opts.json) {
          console.log(JSON.stringify({ target, holder, renewed }, null, 2));
        } else if (renewed) {
          console.log(`Renewed lock ${target} for ${holder}`);
        } else {
          console.error(`Could not renew lock ${target} for ${holder}`);
        }
        if (!renewed) {
          process.exitCode = 75;
        }
      },
    );

  lockCmd
    .command('check <target> <holder>')
    .description('Verify that holder currently owns the lock within its TTL')
    .option('--json', 'Output JSON')
    .action(async (target: string, holder: string, opts: { json?: boolean }, cmd: Command) => {
      const globals = cmd.optsWithGlobals<{ config?: string }>();
      const { config } = await loadConfig(process.cwd(), globals.config);
      const provider = getProvider(config, deps);
      const res = await provider.check(target, holder);
      if (opts.json) {
        console.log(JSON.stringify(res, null, 2));
      } else if (res.ok) {
        console.log(`${target}: held by ${holder}`);
      } else {
        console.error(res.reason ?? `${target}: not held by ${holder}`);
      }
      if (!res.ok) {
        process.exitCode = 75;
      }
    });

  lockCmd
    .command('status [target]')
    .description('Show lock status for a target, or named locks and Simulator slots')
    .option('--json', 'Output JSON')
    .action(async (target: string | undefined, opts: { json?: boolean }, cmd: Command) => {
      const globals = cmd.optsWithGlobals<{ config?: string }>();
      const { config } = await loadConfig(process.cwd(), globals.config);
      const provider = getProvider(config, deps);

      if (target) {
        const st = await provider.status(target);
        if (opts.json) {
          console.log(JSON.stringify(st, null, 2));
        } else {
          console.log(formatLockStatusText(st));
        }
        return;
      }

      const named: LockStatus[] = [];
      for (const name of config.locks.namedLocks ?? []) {
        named.push(await provider.status(name));
      }
      const slots = await provider.slotStatus();
      if (opts.json) {
        console.log(JSON.stringify({ namedLocks: named, slots }, null, 2));
      } else {
        for (const st of [...named, ...slots]) {
          console.log(formatLockStatusText(st));
        }
      }
    });

  const slotCmd = lockCmd.command('slot').description('Manage pooled iOS Simulator slots');

  slotCmd
    .command('take <holder>')
    .description('Acquire a Simulator slot (or all slots with --exclusive)')
    .option('--exclusive', 'Acquire all Simulator slots exclusively')
    .option('--ttl <minutes>', 'Lock TTL in minutes', (v) => Number.parseInt(v, 10))
    .option('--wait <minutes>', 'Max minutes to wait', (v) => Number.parseFloat(v))
    .option('--no-wait', 'Fail immediately if no slot is free')
    .option('--json', 'Output JSON')
    .action(
      async (
        holder: string,
        opts: { exclusive?: boolean; ttl?: number; wait?: number | boolean; json?: boolean },
        cmd: Command,
      ) => {
        const globals = cmd.optsWithGlobals<{ config?: string }>();
        const { config } = await loadConfig(process.cwd(), globals.config);
        const provider = getProvider(config, deps);
        const res = await provider.acquireSlot({
          holder,
          exclusive: opts.exclusive,
          ttlMinutes: opts.ttl,
          waitMinutes: typeof opts.wait === 'number' ? opts.wait : undefined,
          noWait: opts.wait === false,
        });
        if (opts.json) {
          console.log(JSON.stringify(res, null, 2));
        } else if (res.acquired) {
          console.log(`Acquired Simulator slot(s): ${(res.slots ?? []).join(', ')}`);
        } else {
          console.error(res.message ?? 'Failed to acquire Simulator slot');
        }
        if (!res.acquired) {
          process.exitCode = 75;
        }
      },
    );

  slotCmd
    .command('release <holder>')
    .description('Release all Simulator slots held by holder')
    .option('--json', 'Output JSON')
    .action(async (holder: string, opts: { json?: boolean }, cmd: Command) => {
      const globals = cmd.optsWithGlobals<{ config?: string }>();
      const { config } = await loadConfig(process.cwd(), globals.config);
      const provider = getProvider(config, deps);
      const released = await provider.releaseSlot(holder);
      if (opts.json) {
        console.log(JSON.stringify({ holder, released }, null, 2));
      } else {
        console.log(
          released
            ? `Released Simulator slot(s) for ${holder}`
            : `${holder} held no Simulator slots`,
        );
      }
    });

  slotCmd
    .command('renew <holder> [minutes]')
    .description('Renew Simulator slot(s) held by holder')
    .option('--json', 'Output JSON')
    .action(
      async (
        holder: string,
        minutesArg: string | undefined,
        opts: { json?: boolean },
        cmd: Command,
      ) => {
        const globals = cmd.optsWithGlobals<{ config?: string }>();
        const { config } = await loadConfig(process.cwd(), globals.config);
        const provider = getProvider(config, deps);
        const minutes = minutesArg !== undefined ? Number.parseInt(minutesArg, 10) : undefined;
        const renewed = await provider.renewSlot(holder, minutes);
        if (opts.json) {
          console.log(JSON.stringify({ holder, renewed }, null, 2));
        } else if (renewed) {
          console.log(`Renewed Simulator slot(s) for ${holder}`);
        } else {
          console.error(`Could not renew Simulator slot(s) for ${holder}`);
        }
        if (!renewed) {
          process.exitCode = 75;
        }
      },
    );

  slotCmd
    .command('check <holder>')
    .description('Check whether holder owns a valid Simulator slot')
    .option('--json', 'Output JSON')
    .action(async (holder: string, opts: { json?: boolean }, cmd: Command) => {
      const globals = cmd.optsWithGlobals<{ config?: string }>();
      const { config } = await loadConfig(process.cwd(), globals.config);
      const provider = getProvider(config, deps);
      const res = await provider.checkSlot(holder);
      if (opts.json) {
        console.log(JSON.stringify(res, null, 2));
      } else if (res.ok) {
        console.log(`${holder} holds slot(s): ${(res.slots ?? []).join(', ')}`);
      } else {
        console.error(res.reason ?? `${holder} has no Simulator slot`);
      }
      if (!res.ok) {
        process.exitCode = 75;
      }
    });

  slotCmd
    .command('of <holder>')
    .description('List Simulator slot numbers held by holder')
    .option('--json', 'Output JSON')
    .action(async (holder: string, opts: { json?: boolean }, cmd: Command) => {
      const globals = cmd.optsWithGlobals<{ config?: string }>();
      const { config } = await loadConfig(process.cwd(), globals.config);
      const provider = getProvider(config, deps);
      const slots = await provider.slotsOf(holder);
      if (opts.json) {
        console.log(JSON.stringify({ holder, slots }, null, 2));
      } else {
        for (const s of slots) {
          console.log(`mac-devices-${s}`);
        }
      }
    });

  slotCmd
    .command('status')
    .description('Show status of all Simulator slots')
    .option('--json', 'Output JSON')
    .action(async (opts: { json?: boolean }, cmd: Command) => {
      const globals = cmd.optsWithGlobals<{ config?: string }>();
      const { config } = await loadConfig(process.cwd(), globals.config);
      const provider = getProvider(config, deps);
      const slots = await provider.slotStatus();
      if (opts.json) {
        console.log(JSON.stringify(slots, null, 2));
      } else {
        for (const st of slots) {
          console.log(formatLockStatusText(st));
        }
      }
    });
}
