import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { registerLockCommand } from '../src/commands/lock.js';
import { detectProject } from '../src/config/detect.js';
import { resolveConfig } from '../src/config/schema.js';
import { BuiltinLockProvider } from '../src/locks/builtin.js';
import { ExternalLockProvider, parseExternalLockStatus } from '../src/locks/external.js';
import { createLockProvider } from '../src/locks/provider.js';
import type { RexMobileConfig } from '../src/types.js';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('locks (builtin, external, slot pool, CLI)', () => {
  const tempDirs: string[] = [];
  let prevLockDir: string | undefined;
  let prevPollMs: string | undefined;
  let prevSimSlots: string | undefined;

  beforeEach(() => {
    prevLockDir = process.env.REX_MOBILE_LOCK_DIR;
    prevPollMs = process.env.REX_MOBILE_LOCK_POLL_MS;
    prevSimSlots = process.env.REX_MOBILE_SIM_SLOTS;
    process.env.REX_MOBILE_LOCK_POLL_MS = '25';
  });

  afterEach(async () => {
    if (prevLockDir === undefined) delete process.env.REX_MOBILE_LOCK_DIR;
    else process.env.REX_MOBILE_LOCK_DIR = prevLockDir;

    if (prevPollMs === undefined) delete process.env.REX_MOBILE_LOCK_POLL_MS;
    else process.env.REX_MOBILE_LOCK_POLL_MS = prevPollMs;

    if (prevSimSlots === undefined) delete process.env.REX_MOBILE_SIM_SLOTS;
    else process.env.REX_MOBILE_SIM_SLOTS = prevSimSlots;

    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  async function makeTempDir(prefix = 'rex-mobile-locks-'): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  async function makeConfig(
    lockDir: string,
    overrides: Record<string, unknown> = {},
  ): Promise<RexMobileConfig> {
    process.env.REX_MOBILE_LOCK_DIR = lockDir;
    const detected = await detectProject(lockDir);
    return resolveConfig(
      {
        locks: {
          dir: lockDir,
          defaultTtlMinutes: 10,
          maxTtlMinutes: 30,
          simSlots: 3,
          ...(overrides.locks as Record<string, unknown> | undefined),
        },
        ...overrides,
      },
      detected,
    );
  }

  it('acquires atomic lock, rejects contender, enforces holder-only release, and checks TTL', async () => {
    const lockDir = await makeTempDir();
    const config = await makeConfig(lockDir);
    const provider = createLockProvider(config);
    expect(provider).toBeInstanceOf(BuiltinLockProvider);

    const first = await provider.acquire({ target: 'husky', holder: 'agent-a', noWait: true });
    expect(first.acquired).toBe(true);
    expect(first.ttlMinutes).toBe(10);

    const second = await provider.acquire({ target: 'husky', holder: 'agent-b', noWait: true });
    expect(second.acquired).toBe(false);
    expect(second.message).toContain('agent-a');

    expect((await provider.check('husky', 'agent-a')).ok).toBe(true);
    expect((await provider.check('husky', 'agent-b')).ok).toBe(false);

    // Non-holder cannot release
    expect(await provider.release('husky', 'agent-b')).toBe(false);
    expect((await provider.check('husky', 'agent-a')).ok).toBe(true);

    // Holder can release, then agent-b succeeds
    expect(await provider.release('husky', 'agent-a')).toBe(true);
    expect(await provider.release('husky', 'agent-a')).toBe(false);

    const third = await provider.acquire({ target: 'husky', holder: 'agent-b', noWait: true });
    expect(third.acquired).toBe(true);
  });

  it('reclaims expired locks by TTL and handles concurrent breakers cleanly', async () => {
    const lockDir = await makeTempDir();
    const config = await makeConfig(lockDir);
    const provider = new BuiltinLockProvider(config);

    await provider.acquire({ target: 'husky', holder: 'stale-holder', noWait: true });

    // Backdate `since` beyond 10-minute limit
    const lockPath = path.join(lockDir, 'rex-mobile-husky.lock');
    const pastSec = Math.floor(Date.now() / 1000) - 15 * 60;
    await writeFile(path.join(lockPath, 'since'), `${pastSec}\n`);

    const chk = await provider.check('husky', 'stale-holder');
    expect(chk.ok).toBe(false);
    expect(chk.reason).toContain('expired');

    const st = await provider.status('husky');
    expect(st.locked).toBe(true);
    expect(st.expired).toBe(true);

    // Race 8 contenders; exactly 1 must win
    const racers = await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        provider.acquire({ target: 'husky', holder: `racer-${idx}`, noWait: true }),
      ),
    );
    const winners = racers.filter((r) => r.acquired);
    expect(winners).toHaveLength(1);

    const winnerHolder = (await readFile(path.join(lockPath, 'holder'), 'utf8')).trim();
    expect(winnerHolder).toBe(winners[0]!.holder);
  });

  it('reclaims abandoned locks immediately when holder PID is dead', async () => {
    const lockDir = await makeTempDir();
    const config = await makeConfig(lockDir);
    const provider = new BuiltinLockProvider(config);

    const child = spawn(process.execPath, ['-e', 'process.exit(0)']);
    const deadPid = child.pid!;
    await new Promise<void>((resolve) => child.once('exit', () => resolve()));

    const taken = await provider.acquire({
      target: 'husky',
      holder: 'dead-worker',
      noWait: true,
      pid: deadPid,
    });
    expect(taken.acquired).toBe(true);

    const reclaimed = await provider.acquire({
      target: 'husky',
      holder: 'live-worker',
      noWait: true,
    });
    expect(reclaimed.acquired).toBe(true);
    expect(reclaimed.message).toContain('dead-worker');
    expect((await provider.check('husky', 'live-worker')).ok).toBe(true);
  });

  it('enforces FIFO wait queue ordering and prevents noWait barging', async () => {
    const lockDir = await makeTempDir();
    const config = await makeConfig(lockDir);
    const provider = new BuiltinLockProvider(config);

    await provider.acquire({ target: 'husky', holder: 'holder-0', noWait: true });

    const order: string[] = [];
    const wait1 = provider
      .acquire({ target: 'husky', holder: 'waiter-1', waitMinutes: 0.2 })
      .then((res) => {
        if (res.acquired) order.push('waiter-1');
        return res;
      });
    await sleep(30);
    const wait2 = provider
      .acquire({ target: 'husky', holder: 'waiter-2', waitMinutes: 0.2 })
      .then((res) => {
        if (res.acquired) order.push('waiter-2');
        return res;
      });
    await sleep(40);

    // Status reflects 2 waiters in order
    const st = await provider.status('husky');
    expect(st.waiters.map((w) => w.holder)).toEqual(['waiter-1', 'waiter-2']);

    // Renew refused while waiter is queued
    expect(await provider.renew('husky', 'holder-0', 10)).toBe(false);

    // noWait taker cannot jump the queue even right as holder-0 releases
    const barger = await provider.acquire({ target: 'husky', holder: 'barger', noWait: true });
    expect(barger.acquired).toBe(false);

    await provider.release('husky', 'holder-0');
    const r1 = await wait1;
    expect(r1.acquired).toBe(true);

    await sleep(40);
    await provider.release('husky', 'waiter-1');
    const r2 = await wait2;
    expect(r2.acquired).toBe(true);

    expect(order).toEqual(['waiter-1', 'waiter-2']);

    // Wait timeout leaves lock intact and cleans ticket
    const timedOut = await provider.acquire({
      target: 'husky',
      holder: 'impatient',
      waitMinutes: 0.0005,
    });
    expect(timedOut.acquired).toBe(false);
    expect((await provider.status('husky')).waiters).toHaveLength(0);
  });

  it('renews held lock within maxTtlMinutes when queue is empty', async () => {
    const lockDir = await makeTempDir();
    const config = await makeConfig(lockDir);
    const provider = new BuiltinLockProvider(config);

    await provider.acquire({ target: 'husky', holder: 'agent-a', ttlMinutes: 10, noWait: true });
    expect(await provider.renew('husky', 'agent-a', 15)).toBe(true);
    // Over 30m cap fails
    expect(await provider.renew('husky', 'agent-a', 35)).toBe(false);
    // Wrong holder fails
    expect(await provider.renew('husky', 'other', 5)).toBe(false);
  });

  it('manages Simulator slot pool (1..N) and exclusive mode', async () => {
    const lockDir = await makeTempDir();
    process.env.REX_MOBILE_SIM_SLOTS = '3';
    const config = await makeConfig(lockDir);
    const provider = new BuiltinLockProvider(config);

    const s1 = await provider.acquireSlot({ holder: 'ios-a', noWait: true });
    const s2 = await provider.acquireSlot({ holder: 'ios-b', noWait: true });
    const s3 = await provider.acquireSlot({ holder: 'ios-c', noWait: true });
    expect(s1.slots).toEqual([1]);
    expect(s2.slots).toEqual([2]);
    expect(s3.slots).toEqual([3]);

    // Idempotent for same holder
    const s1Again = await provider.acquireSlot({ holder: 'ios-a', noWait: true });
    expect(s1Again.acquired).toBe(true);
    expect(s1Again.slots).toEqual([1]);

    // 4th holder refused with noWait
    const s4 = await provider.acquireSlot({ holder: 'ios-d', noWait: true });
    expect(s4.acquired).toBe(false);

    // Release slot 2 and acquire exclusive fails with noWait while slots 1 & 3 are held
    expect(await provider.releaseSlot('ios-b')).toBe(true);
    const exclFail = await provider.acquireSlot({
      holder: 'perf-trace',
      exclusive: true,
      noWait: true,
    });
    expect(exclFail.acquired).toBe(false);
    // Ensure failed exclusive attempt didn't leave slot 2 leaked
    expect(await provider.slotsOf('perf-trace')).toEqual([]);

    await provider.releaseSlot('ios-a');
    await provider.releaseSlot('ios-c');

    const exclOk = await provider.acquireSlot({
      holder: 'perf-trace',
      exclusive: true,
      noWait: true,
    });
    expect(exclOk.acquired).toBe(true);
    expect(exclOk.slots).toEqual([1, 2, 3]);
    expect((await provider.checkSlot('perf-trace')).ok).toBe(true);
    expect(await provider.renewSlot('perf-trace', 10)).toBe(true);

    const statuses = await provider.slotStatus();
    expect(statuses).toHaveLength(3);
    expect(statuses.every((s) => s.locked && s.holder === 'perf-trace')).toBe(true);

    expect(await provider.releaseSlot('perf-trace')).toBe(true);
    expect(await provider.slotsOf('perf-trace')).toEqual([]);
  });

  it('invokes ExternalLockProvider shell hooks and parses plain-text & JSON status', async () => {
    const dir = await makeTempDir();
    const stateFile = path.join(dir, 'hook-state.txt');
    const lockScript = path.join(dir, 'mock-device-lock.sh');
    const slotScript = path.join(dir, 'mock-sim-slot.sh');

    await writeFile(
      lockScript,
      `#!/usr/bin/env bash
set -euo pipefail
cmd="$1"
dev="$2"
case "$cmd" in
  take)
    holder="$3"
    if [ -f "${stateFile}.$dev" ]; then
      echo "device-lock: $dev is held by $(cat "${stateFile}.$dev") for 1 min." >&2
      exit 75
    fi
    printf '%s' "$holder" > "${stateFile}.$dev"
    exit 0
    ;;
  wait)
    holder="$3"
    printf '%s' "$holder" > "${stateFile}.$dev"
    exit 0
    ;;
  check)
    holder="$3"
    if [ -f "${stateFile}.$dev" ] && [ "$(cat "${stateFile}.$dev")" = "$holder" ]; then
      exit 0
    fi
    echo "device-lock: $dev is not held by $holder" >&2
    exit 75
    ;;
  release)
    holder="$3"
    if [ -f "${stateFile}.$dev" ] && [ "$(cat "${stateFile}.$dev")" = "$holder" ]; then
      rm -f "${stateFile}.$dev"
      exit 0
    fi
    exit 1
    ;;
  renew)
    exit 0
    ;;
  status)
    if [ "$dev" = "json-dev" ]; then
      echo '{"target":"json-dev","locked":true,"holder":"json-agent","heldSeconds":60,"ttlSeconds":600,"remainingSeconds":540,"expired":false,"waiters":[]}'
      exit 0
    fi
    if [ -f "${stateFile}.$dev" ]; then
      echo "$dev: held by $(cat "${stateFile}.$dev") for 2 min (8 min left)"
      echo "  waiting #1: next-agent (starts in about 8 min)"
    else
      echo "$dev: free"
    fi
    exit 0
    ;;
esac
`,
    );
    await chmod(lockScript, 0o755);

    await writeFile(
      slotScript,
      `#!/usr/bin/env bash
set -euo pipefail
cmd="$1"
shift
case "$cmd" in
  take)
    holder="$1"
    shift
    exclusive=""
    for arg in "$@"; do
      if [ "$arg" = "--exclusive" ]; then exclusive=1; fi
    done
    if [ -n "$exclusive" ]; then
      printf '1\\n2\\n3\\n'
    else
      printf '2\\n'
    fi
    exit 0
    ;;
  slot)
    printf 'mac-devices-2\\n'
    exit 0
    ;;
  check)
    exit 0
    ;;
  renew)
    exit 0
    ;;
  release)
    exit 0
    ;;
  status)
    echo "mac-devices-1: free"
    echo "mac-devices-2: held by ios-worker for 3 min (7 min left)"
    echo "mac-devices-3: held by old-worker for 12 min (expired)"
    echo "queue: mac-devices: free"
    echo "  next in line: 0 ahead, starts in about 0 min"
    exit 0
    ;;
esac
`,
    );
    await chmod(slotScript, 0o755);

    const detected = await detectProject(dir);
    const config = resolveConfig(
      {
        locks: {
          provider: 'external',
          dir,
          external: {
            check: `${lockScript} check {device} {holder}`,
            acquire: `${lockScript} wait {device} {holder} {waitMinutes} --ttl {ttl}`,
            take: `${lockScript} take {device} {holder} --ttl {ttl}`,
            release: `${lockScript} release {device} {holder}`,
            renew: `${lockScript} renew {device} {holder} {minutes}`,
            status: `${lockScript} status {device}`,
            slot: `${slotScript} slot {holder}`,
            slotCheck: `${slotScript} check {holder}`,
            slotAcquire: `${slotScript} take {holder} {exclusiveFlag} --ttl {ttl} {waitMinutes}`,
            slotRelease: `${slotScript} release {holder}`,
            slotRenew: `${slotScript} renew {holder} {minutes}`,
            slotStatus: `${slotScript} status`,
          },
        },
      },
      detected,
    );

    const provider = createLockProvider(config);
    expect(provider).toBeInstanceOf(ExternalLockProvider);

    const take1 = await provider.acquire({ target: 'husky', holder: 'alpha', noWait: true });
    expect(take1.acquired).toBe(true);

    const take2 = await provider.acquire({ target: 'husky', holder: 'beta', noWait: true });
    expect(take2.acquired).toBe(false);
    expect(take2.message).toContain('alpha');

    expect((await provider.check('husky', 'alpha')).ok).toBe(true);
    expect((await provider.check('husky', 'beta')).ok).toBe(false);

    const st = await provider.status('husky');
    expect(st.locked).toBe(true);
    expect(st.holder).toBe('alpha');
    expect(st.heldSeconds).toBe(120);
    expect(st.remainingSeconds).toBe(480);
    expect(st.waiters).toEqual([
      { ticket: 'waiter-1', holder: 'next-agent', ahead: 0, etaMinutes: 8 },
    ]);
    expect(st.rawOutput).toContain('waiting #1: next-agent');

    const jsonSt = await provider.status('json-dev');
    expect(jsonSt.locked).toBe(true);
    expect(jsonSt.holder).toBe('json-agent');
    expect(jsonSt.rawOutput).toContain('json-agent');

    expect(await provider.release('husky', 'beta')).toBe(false);
    expect(await provider.release('husky', 'alpha')).toBe(true);
    expect((await provider.status('husky')).locked).toBe(false);

    // Slot hooks
    const slotShared = await provider.acquireSlot({ holder: 'ios-worker', noWait: true });
    expect(slotShared.acquired).toBe(true);
    expect(slotShared.slots).toEqual([2]);

    const slotExcl = await provider.acquireSlot({
      holder: 'ios-excl',
      exclusive: true,
      noWait: true,
    });
    expect(slotExcl.acquired).toBe(true);
    expect(slotExcl.slots).toEqual([1, 2, 3]);

    expect(await provider.slotsOf('ios-worker')).toEqual([2]);
    expect((await provider.checkSlot('ios-worker')).slots).toEqual([2]);
    expect(await provider.renewSlot('ios-worker', 10)).toBe(true);
    expect(await provider.releaseSlot('ios-worker')).toBe(true);

    const slotStatuses = await provider.slotStatus();
    expect(slotStatuses).toHaveLength(3);
    expect(slotStatuses[0]!.locked).toBe(false);
    expect(slotStatuses[1]!.holder).toBe('ios-worker');
    expect(slotStatuses[2]!.expired).toBe(true);
    expect(slotStatuses[0]!.rawOutput).toContain('queue: mac-devices: free');

    // Also test direct parser edge case
    const freeParsed = parseExternalLockStatus('husky', 'husky: free\n');
    expect(freeParsed.locked).toBe(false);
    expect(freeParsed.rawOutput).toBe('husky: free\n');
  });

  it('wires lock CLI commands via registerLockCommand', async () => {
    const lockDir = await makeTempDir();
    process.env.REX_MOBILE_LOCK_DIR = lockDir;

    const program = new Command();
    program.option('--config <path>');
    registerLockCommand(program, { createLockProvider });

    await program.parseAsync(['lock', 'take', 'husky', 'cli-agent', '--ttl', '5'], {
      from: 'user',
    });
    const config = await makeConfig(lockDir);
    const provider = createLockProvider(config);
    expect((await provider.check('husky', 'cli-agent')).ok).toBe(true);

    await program.parseAsync(['lock', 'release', 'husky', 'cli-agent'], { from: 'user' });
    expect((await provider.status('husky')).locked).toBe(false);

    await program.parseAsync(['lock', 'slot', 'take', 'slot-cli', '--no-wait'], {
      from: 'user',
    });
    expect(await provider.slotsOf('slot-cli')).toEqual([1]);

    await program.parseAsync(['lock', 'slot', 'release', 'slot-cli'], { from: 'user' });
    expect(await provider.slotsOf('slot-cli')).toEqual([]);
  });
});
