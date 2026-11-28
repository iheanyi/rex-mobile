import { spawn } from 'node:child_process';
import type { Command } from 'commander';
import { loadConfig } from '../config/schema.js';
import { createLockProvider } from '../locks/provider.js';
import type { CommandDeps, LockProvider, LockStatus, RexMobileConfig } from '../types.js';
import { getLockPollMs } from '../util/ports.js';

function parsePositiveInt(value: string, flag: string): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || String(parsed) !== value.trim()) {
    throw new Error(`Invalid integer for ${flag}: "${value}"`);
  }
  return parsed;
}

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
    .description('Manage device locks and iOS Simulator slots')
    .enablePositionalOptions();

  lockCmd
    .command('take <target> <holder>')
    .description('Immediately acquire a device lock without waiting')
    .option('--ttl <minutes>', 'Lock TTL in minutes', (v) => Number.parseInt(v, 10))
    .option('--pid <pid>', 'Bind lock liveness to this process ID', (v) => parsePositiveInt(v, '--pid'))
    .option('--hold-seconds <seconds>', 'Override hold duration in seconds', (v) =>
      parsePositiveInt(v, '--hold-seconds'),
    )
    .option('--json', 'Output JSON')
    .action(
      async (
        target: string,
        holder: string,
        opts: { ttl?: number; pid?: number; holdSeconds?: number; json?: boolean },
        cmd: Command,
      ) => {
        const globals = cmd.optsWithGlobals<{ config?: string }>();
        const { config } = await loadConfig(process.cwd(), globals.config);
        const provider = getProvider(config, deps);
        const res = await provider.acquire({
          target,
          holder,
          ttlMinutes: opts.ttl,
          pid: opts.pid,
          holdSeconds: opts.holdSeconds,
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
      },
    );

  lockCmd
    .command('wait <target> <holder> [minutes]')
    .description('Wait in FIFO queue for a device lock')
    .option('--ttl <minutes>', 'Lock TTL in minutes', (v) => Number.parseInt(v, 10))
    .option('--pid <pid>', 'Bind lock liveness to this process ID', (v) => parsePositiveInt(v, '--pid'))
    .option('--hold-seconds <seconds>', 'Override hold duration in seconds', (v) =>
      parsePositiveInt(v, '--hold-seconds'),
    )
    .option('--json', 'Output JSON')
    .action(
      async (
        target: string,
        holder: string,
        minutesArg: string | undefined,
        opts: { ttl?: number; pid?: number; holdSeconds?: number; json?: boolean },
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
          pid: opts.pid,
          holdSeconds: opts.holdSeconds,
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
    .command('run <target> <holder> <command...>')
    .description('Wait for a lock, run a command while holding it, and release on exit')
    .passThroughOptions()
    .option('--ttl <minutes>', 'Lock TTL in minutes', (v) => Number.parseInt(v, 10))
    .option('--wait <minutes>', 'Max minutes to wait in queue', (v) => Number.parseFloat(v))
    .option('--hold-seconds <seconds>', 'Override hold duration in seconds', (v) =>
      parsePositiveInt(v, '--hold-seconds'),
    )
    .action(
      async (
        target: string,
        holder: string,
        commandParts: string[],
        opts: { ttl?: number; wait?: number; holdSeconds?: number },
        cmd: Command,
      ) => {
        const globals = cmd.optsWithGlobals<{ config?: string }>();
        const { config } = await loadConfig(process.cwd(), globals.config);
        const provider = getProvider(config, deps);
        const ttlMinutes = opts.ttl ?? config.locks.defaultTtlMinutes;
        const holdSeconds = opts.holdSeconds ?? ttlMinutes * 60;
        const res = await provider.acquire({
          target,
          holder,
          ttlMinutes: opts.ttl,
          waitMinutes: opts.wait ?? 30,
          pid: process.pid,
          holdSeconds,
          noWait: false,
        });
        if (!res.acquired) {
          console.error(res.message ?? `Timed out waiting for lock ${target}`);
          process.exitCode = 75;
          return;
        }

        const [bin, ...binArgs] = commandParts;
        if (!bin) {
          await provider.release(target, holder).catch(() => false);
          throw new Error('lock run requires a command to execute');
        }

        try {
          const child = spawn(bin, binArgs, { stdio: 'inherit' });
          let lostLock = false;
          let stopping = false;
          let checkInFlight = false;

          const forwardSignal = (sig: NodeJS.Signals) => {
            try {
              child.kill(sig);
            } catch {
              // Ignore if child already exited
            }
          };
          const onSigTerm = () => forwardSignal('SIGTERM');
          const onSigInt = () => forwardSignal('SIGINT');
          const onSigHup = () => forwardSignal('SIGHUP');
          process.once('SIGTERM', onSigTerm);
          process.once('SIGINT', onSigInt);
          process.once('SIGHUP', onSigHup);

          const checkMs = Math.min(1000, Math.max(25, getLockPollMs(1000)));
          const timer = setInterval(() => {
            if (stopping || checkInFlight) return;
            checkInFlight = true;
            void provider
              .check(target, holder)
              .then((chk) => {
                if (!chk.ok && !stopping) {
                  stopping = true;
                  lostLock = true;
                  console.error(`lock run: stopping ${bin}; the hold on ${target} ended.`);
                  try {
                    child.kill('SIGTERM');
                  } catch {
                    // Ignore
                  }
                  const killTimer = setTimeout(() => {
                    try {
                      child.kill('SIGKILL');
                    } catch {
                      // Ignore
                    }
                  }, 2000);
                  killTimer.unref();
                }
              })
              .catch(() => undefined)
              .finally(() => {
                checkInFlight = false;
              });
          }, checkMs);
          timer.unref();

          const exitInfo = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
            (resolve, reject) => {
              child.once('error', reject);
              child.once('close', (code, signal) => resolve({ code, signal }));
            },
          ).finally(() => {
            clearInterval(timer);
            process.removeListener('SIGTERM', onSigTerm);
            process.removeListener('SIGINT', onSigInt);
            process.removeListener('SIGHUP', onSigHup);
          });

          if (lostLock) {
            process.exitCode = 75;
          } else if (exitInfo.code !== null) {
            process.exitCode = exitInfo.code;
          } else if (exitInfo.signal) {
            process.exitCode = exitInfo.signal === 'SIGINT' ? 130 : 143;
          }
        } finally {
          await provider.release(target, holder).catch(() => false);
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
    .command('next <target>')
    .description('Print the first queued waiter for a device lock, if any')
    .option('--json', 'Output JSON')
    .action(async (target: string, opts: { json?: boolean }, cmd: Command) => {
      const globals = cmd.optsWithGlobals<{ config?: string }>();
      const { config } = await loadConfig(process.cwd(), globals.config);
      const provider = getProvider(config, deps);
      const next = provider.nextWaiter
        ? await provider.nextWaiter(target)
        : ((await provider.status(target)).waiters[0]?.holder ?? null);
      if (opts.json) {
        console.log(JSON.stringify({ target, next }, null, 2));
      } else if (next) {
        console.log(next);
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
    .option('--pid <pid>', 'Bind slot lock liveness to this process ID', (v) =>
      parsePositiveInt(v, '--pid'),
    )
    .option('--hold-seconds <seconds>', 'Override hold duration in seconds', (v) =>
      parsePositiveInt(v, '--hold-seconds'),
    )
    .option('--json', 'Output JSON')
    .action(
      async (
        holder: string,
        opts: {
          exclusive?: boolean;
          ttl?: number;
          wait?: number | boolean;
          pid?: number;
          holdSeconds?: number;
          json?: boolean;
        },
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
          pid: opts.pid,
          holdSeconds: opts.holdSeconds,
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
    .command('next')
    .description('Print the next holder waiting for a Simulator slot, if any')
    .option('--json', 'Output JSON')
    .action(async (opts: { json?: boolean }, cmd: Command) => {
      const globals = cmd.optsWithGlobals<{ config?: string }>();
      const { config } = await loadConfig(process.cwd(), globals.config);
      const provider = getProvider(config, deps);
      let next: string | null;
      if (provider.nextSlotWaiter) {
        next = await provider.nextSlotWaiter();
      } else {
        const gate = await provider.status('mac-devices');
        next = (gate.locked && !gate.expired ? gate.holder : null) ?? gate.waiters[0]?.holder ?? null;
      }
      if (opts.json) {
        console.log(JSON.stringify({ next }, null, 2));
      } else if (next) {
        console.log(next);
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
