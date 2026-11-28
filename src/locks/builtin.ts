import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type {
  LockAcquireOptions,
  LockAcquireResult,
  LockCheckResult,
  LockProvider,
  LockStatus,
  LockWaiter,
  RexMobileConfig,
  SlotAcquireOptions,
} from '../types.js';
import { isPidAlive } from '../util/exec.js';
import { getLockDir, getLockPollMs, getSimSlots } from '../util/ports.js';

const LOCK_PREFIX = 'rex-mobile-';
const GATE_TARGET = 'mac-devices';
const GUARD_STALE_MS = 10_000;
const GUARD_TIMEOUT_MS = 30_000;

let ticketSeq = 0;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function validateTarget(target: string): void {
  if (
    !target ||
    target === '.' ||
    target === '..' ||
    target.startsWith('.') ||
    target.includes('/') ||
    target.includes('\\')
  ) {
    throw new Error(`Invalid lock target "${target}"`);
  }
}

interface ParsedLockMeta {
  holder: string;
  since: number;
  limit: number;
  pid: number | null;
}

export class BuiltinLockProvider implements LockProvider {
  readonly kind = 'builtin' as const;
  private readonly config: RexMobileConfig;
  private readonly lockDir: string;

  constructor(config: RexMobileConfig) {
    this.config = config;
    this.lockDir = getLockDir(config.locks.dir);
  }

  private lockPath(target: string): string {
    validateTarget(target);
    return path.join(this.lockDir, `${LOCK_PREFIX}${target}.lock`);
  }

  private guardPath(target: string): string {
    return `${this.lockPath(target)}.guard`;
  }

  private queuePath(target: string): string {
    validateTarget(target);
    return path.join(this.lockDir, `${LOCK_PREFIX}${target}.queue`);
  }

  private async readLockMeta(target: string): Promise<ParsedLockMeta | null> {
    const dir = this.lockPath(target);
    let dirStat;
    try {
      dirStat = await stat(dir);
    } catch {
      return null;
    }
    if (!dirStat.isDirectory()) {
      return null;
    }

    let holder = '';
    try {
      const rawHolder = await readFile(path.join(dir, 'holder'), 'utf8');
      holder = rawHolder.split(/\r?\n/, 1)[0]?.trim() ?? '';
    } catch {
      // Fall back to any hand-created file inside the lock dir (excluding metadata files)
      try {
        const entries = await readdir(dir);
        for (const entry of entries) {
          if (entry === 'since' || entry === 'pid' || entry === 'limit') continue;
          try {
            const content = await readFile(path.join(dir, entry), 'utf8');
            const firstLine = content.split(/\r?\n/, 1)[0]?.trim();
            if (firstLine) {
              holder = firstLine;
              break;
            }
          } catch {
            // Ignore unreadable entries
          }
        }
      } catch {
        // Ignore readdir failure
      }
    }
    if (!holder) {
      holder = 'someone (no name in the lock)';
    }

    let since = Math.floor(dirStat.mtimeMs / 1000);
    try {
      const rawSince = (await readFile(path.join(dir, 'since'), 'utf8')).trim();
      if (/^\d+$/.test(rawSince)) {
        since = Number.parseInt(rawSince, 10);
      }
    } catch {
      // Use dir mtime fallback
    }

    let limit = this.config.locks.abandonedSeconds;
    try {
      const rawLimit = (await readFile(path.join(dir, 'limit'), 'utf8')).trim();
      if (/^\d+$/.test(rawLimit)) {
        limit = Number.parseInt(rawLimit, 10);
      }
    } catch {
      // Use abandonedSeconds fallback
    }

    let pid: number | null = null;
    try {
      const rawPid = (await readFile(path.join(dir, 'pid'), 'utf8')).trim();
      if (/^\d+$/.test(rawPid)) {
        pid = Number.parseInt(rawPid, 10);
      }
    } catch {
      // No pid recorded
    }

    return { holder, since, limit, pid };
  }

  private isMetaAbandoned(meta: ParsedLockMeta, nowSec = Math.floor(Date.now() / 1000)): boolean {
    if (meta.pid !== null && !isPidAlive(meta.pid)) {
      return true;
    }
    const heldFor = nowSec - meta.since;
    return heldFor >= meta.limit;
  }

  private async writeLockFiles(
    dir: string,
    holder: string,
    limitSeconds: number,
    pid?: number,
  ): Promise<void> {
    const nowSec = Math.floor(Date.now() / 1000);
    await writeFile(path.join(dir, 'holder'), `${holder}\n`, 'utf8');
    await writeFile(path.join(dir, 'since'), `${nowSec}\n`, 'utf8');
    await writeFile(path.join(dir, 'limit'), `${limitSeconds}\n`, 'utf8');
    if (pid !== undefined && Number.isInteger(pid) && pid > 0) {
      await writeFile(path.join(dir, 'pid'), `${pid}\n`, 'utf8');
    }
  }

  private async lockNow(
    target: string,
    holder: string,
    limitSeconds: number,
    pid?: number,
  ): Promise<boolean> {
    await mkdir(this.lockDir, { recursive: true });
    const dir = this.lockPath(target);
    try {
      await mkdir(dir, { recursive: false });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') {
        return false;
      }
      throw err;
    }

    try {
      await this.writeLockFiles(dir, holder, limitSeconds, pid);
      return true;
    } catch (err) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      throw err;
    }
  }

  private async withGuard<T>(target: string, fn: () => Promise<T>): Promise<T> {
    await mkdir(this.lockDir, { recursive: true });
    const guard = this.guardPath(target);
    const deadline = Date.now() + GUARD_TIMEOUT_MS;

    while (true) {
      try {
        await mkdir(guard, { recursive: false });
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST') {
          throw err;
        }
        try {
          const info = await stat(guard);
          if (Date.now() - info.mtimeMs >= GUARD_STALE_MS) {
            await rm(guard, { recursive: true, force: true }).catch(() => undefined);
            continue;
          }
        } catch {
          // Guard just disappeared, retry immediately
          continue;
        }
        if (Date.now() >= deadline) {
          throw new Error(`Guard lock ${guard} is stuck; remove it manually`);
        }
        await sleep(Math.min(50, getLockPollMs(50)));
      }
    }

    try {
      return await fn();
    } finally {
      await rm(guard, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async tryTake(
    target: string,
    holder: string,
    limitSeconds: number,
    pid?: number,
  ): Promise<{ acquired: boolean; brokenHolder?: string }> {
    if (await this.lockNow(target, holder, limitSeconds, pid)) {
      return { acquired: true };
    }

    const meta = await this.readLockMeta(target);
    if (!meta || !this.isMetaAbandoned(meta)) {
      return { acquired: false };
    }

    return this.withGuard(target, async () => {
      const current = await this.readLockMeta(target);
      let brokenHolder: string | undefined;
      if (current) {
        if (!this.isMetaAbandoned(current)) {
          return { acquired: false };
        }
        brokenHolder = current.holder;
        await rm(this.lockPath(target), { recursive: true, force: true });
      }
      const acquired = await this.lockNow(target, holder, limitSeconds, pid);
      return { acquired, brokenHolder };
    });
  }

  private parseTicketPid(ticket: string): number | null {
    const parts = ticket.split('-');
    if (parts.length >= 2) {
      const candidate = parts[1];
      if (candidate && /^\d+$/.test(candidate)) {
        return Number.parseInt(candidate, 10);
      }
    }
    return null;
  }

  private async listWaiters(target: string): Promise<Array<{ ticket: string; holder: string }>> {
    const qDir = this.queuePath(target);
    if (!existsSync(qDir)) {
      return [];
    }
    let entries: string[];
    try {
      entries = (await readdir(qDir)).sort((a, b) => a.localeCompare(b));
    } catch {
      return [];
    }

    const live: Array<{ ticket: string; holder: string }> = [];
    for (const ticket of entries) {
      const pid = this.parseTicketPid(ticket);
      if (pid !== null && !isPidAlive(pid)) {
        await rm(path.join(qDir, ticket), { force: true }).catch(() => undefined);
        continue;
      }
      try {
        const content = await readFile(path.join(qDir, ticket), 'utf8');
        const holder = content.split(/\r?\n/, 1)[0]?.trim() || 'unknown';
        live.push({ ticket, holder });
      } catch {
        // Ticket removed concurrently
      }
    }
    return live;
  }

  private resolveTtlMinutes(requested?: number): number {
    const ttl = requested ?? this.config.locks.defaultTtlMinutes;
    if (!Number.isFinite(ttl) || ttl < 1 || ttl > this.config.locks.maxTtlMinutes) {
      throw new Error(
        `TTL must be between 1 and ${this.config.locks.maxTtlMinutes} minutes (got ${requested})`,
      );
    }
    return ttl;
  }

  async acquire(opts: LockAcquireOptions): Promise<LockAcquireResult> {
    validateTarget(opts.target);
    const ttlMinutes = this.resolveTtlMinutes(opts.ttlMinutes);
    const limitSeconds = opts.holdSeconds ?? ttlMinutes * 60;

    if (opts.noWait) {
      const waiters = await this.listWaiters(opts.target);
      if (waiters.length > 0) {
        return {
          target: opts.target,
          holder: opts.holder,
          acquired: false,
          ttlMinutes,
          message: `${waiters[0]!.holder} is queued ahead for ${opts.target}`,
        };
      }
      const res = await this.tryTake(opts.target, opts.holder, limitSeconds, opts.pid);
      if (res.acquired) {
        return {
          target: opts.target,
          holder: opts.holder,
          acquired: true,
          ttlMinutes,
          message: res.brokenHolder
            ? `Reclaimed abandoned lock from ${res.brokenHolder}`
            : undefined,
        };
      }
      const st = await this.status(opts.target);
      return {
        target: opts.target,
        holder: opts.holder,
        acquired: false,
        ttlMinutes,
        message: st.holder ? `${opts.target} is held by ${st.holder}` : `${opts.target} is busy`,
      };
    }

    const qDir = this.queuePath(opts.target);
    await mkdir(qDir, { recursive: true });
    ticketSeq += 1;
    const seq = String(ticketSeq).padStart(6, '0');
    const rand = Math.random().toString(36).slice(2, 8);
    const ticket = `${String(Date.now()).padStart(15, '0')}-${process.pid}-${seq}-${rand}`;
    const ticketFile = path.join(qDir, ticket);
    await writeFile(ticketFile, `${opts.holder}\n`, 'utf8');

    const waitMinutes = opts.waitMinutes ?? this.config.locks.defaultWaitMinutes;
    const deadline = Date.now() + Math.max(0, waitMinutes) * 60_000;
    const pollMs = getLockPollMs(5000);

    try {
      while (true) {
        const waiters = await this.listWaiters(opts.target);
        const first = waiters[0];
        if (!first || first.ticket === ticket) {
          const res = await this.tryTake(opts.target, opts.holder, limitSeconds, opts.pid);
          if (res.acquired) {
            return {
              target: opts.target,
              holder: opts.holder,
              acquired: true,
              ttlMinutes,
              message: res.brokenHolder
                ? `Reclaimed abandoned lock from ${res.brokenHolder}`
                : undefined,
            };
          }
        }

        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          const st = await this.status(opts.target);
          return {
            target: opts.target,
            holder: opts.holder,
            acquired: false,
            ttlMinutes,
            message: st.holder
              ? `Timed out waiting for ${opts.target}; held by ${st.holder}`
              : `Timed out waiting for ${opts.target}`,
          };
        }

        await sleep(Math.min(pollMs, remaining));
      }
    } finally {
      await rm(ticketFile, { force: true }).catch(() => undefined);
    }
  }

  async release(target: string, holder: string): Promise<boolean> {
    validateTarget(target);
    if (!existsSync(this.lockPath(target))) {
      return false;
    }
    return this.withGuard(target, async () => {
      const meta = await this.readLockMeta(target);
      if (!meta) {
        return false;
      }
      if (meta.holder !== holder) {
        return false;
      }
      await rm(this.lockPath(target), { recursive: true, force: true });
      return true;
    });
  }

  async renew(target: string, holder: string, minutes?: number): Promise<boolean> {
    validateTarget(target);
    const addMinutes = minutes ?? this.config.locks.defaultTtlMinutes;
    if (!Number.isFinite(addMinutes) || addMinutes < 1) {
      return false;
    }

    const chk = await this.check(target, holder);
    if (!chk.ok) {
      return false;
    }

    const waiters = await this.listWaiters(target);
    if (waiters.length > 0) {
      return false;
    }

    const meta = await this.readLockMeta(target);
    if (!meta || meta.holder !== holder) {
      return false;
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const heldFor = Math.max(0, nowSec - meta.since);
    const newLimit = heldFor + addMinutes * 60;
    const maxSeconds = this.config.locks.maxTtlMinutes * 60;
    if (newLimit > maxSeconds) {
      return false;
    }

    await writeFile(path.join(this.lockPath(target), 'limit'), `${newLimit}\n`, 'utf8');
    return true;
  }

  async check(target: string, holder: string): Promise<LockCheckResult> {
    validateTarget(target);
    const meta = await this.readLockMeta(target);
    if (!meta) {
      return {
        ok: false,
        target,
        holder,
        reason: `${target} is not locked`,
      };
    }
    if (meta.holder !== holder) {
      return {
        ok: false,
        target,
        holder,
        reason: `${target} is held by ${meta.holder}, not ${holder}`,
      };
    }
    if (this.isMetaAbandoned(meta)) {
      return {
        ok: false,
        target,
        holder,
        reason: `${holder}'s hold on ${target} has expired`,
      };
    }
    return { ok: true, target, holder };
  }

  async status(target: string): Promise<LockStatus> {
    validateTarget(target);
    const meta = await this.readLockMeta(target);
    const rawWaiters = await this.listWaiters(target);
    const nowSec = Math.floor(Date.now() / 1000);

    let locked = false;
    let holder: string | null = null;
    let heldSeconds = 0;
    let ttlSeconds: number | null = null;
    let remainingSeconds: number | null = null;
    let expired = false;
    let pid: number | null = null;
    let etaMinutes = 0;

    if (meta) {
      locked = true;
      holder = meta.holder;
      heldSeconds = Math.max(0, nowSec - meta.since);
      ttlSeconds = meta.limit;
      pid = meta.pid;
      expired = this.isMetaAbandoned(meta, nowSec);
      remainingSeconds = expired ? 0 : Math.max(0, meta.limit - heldSeconds);
      if (!expired) {
        etaMinutes = Math.max(0, Math.floor(remainingSeconds / 60));
      }
    }

    const waiters: LockWaiter[] = rawWaiters.map((w, idx) => {
      const entry: LockWaiter = {
        ticket: w.ticket,
        holder: w.holder,
        ahead: idx,
        etaMinutes,
      };
      etaMinutes += this.config.locks.defaultTtlMinutes;
      return entry;
    });

    return {
      target,
      locked,
      holder,
      heldSeconds,
      ttlSeconds,
      remainingSeconds,
      expired,
      pid,
      waiters,
    };
  }

  private slotCount(): number {
    return getSimSlots(this.config.locks.simSlots);
  }

  async slotsOf(holder: string): Promise<number[]> {
    const count = this.slotCount();
    const held: number[] = [];
    for (let k = 1; k <= count; k += 1) {
      const chk = await this.check(`${GATE_TARGET}-${k}`, holder);
      if (chk.ok) {
        held.push(k);
      }
    }
    return held;
  }

  async acquireSlot(opts: SlotAcquireOptions): Promise<LockAcquireResult> {
    const ttlMinutes = this.resolveTtlMinutes(opts.ttlMinutes);
    const count = this.slotCount();
    const exclusive = opts.exclusive ?? false;
    const waitMinutes = opts.waitMinutes ?? 60;

    const existing = await this.slotsOf(opts.holder);
    if (!exclusive && existing.length > 0) {
      return {
        target: GATE_TARGET,
        holder: opts.holder,
        acquired: true,
        slots: existing,
        ttlMinutes,
      };
    }
    if (exclusive && existing.length === count) {
      return {
        target: GATE_TARGET,
        holder: opts.holder,
        acquired: true,
        slots: existing,
        ttlMinutes,
      };
    }

    const gateRes = await this.acquire({
      target: GATE_TARGET,
      holder: opts.holder,
      ttlMinutes,
      waitMinutes,
      noWait: opts.noWait,
      pid: process.pid,
      holdSeconds: Math.max(600, Math.ceil(waitMinutes * 60 + 600)),
    });

    if (!gateRes.acquired) {
      return {
        target: GATE_TARGET,
        holder: opts.holder,
        acquired: false,
        ttlMinutes,
        message: gateRes.message,
      };
    }

    const deadline = Date.now() + Math.max(0, waitMinutes) * 60_000;
    const pollMs = getLockPollMs(5000);

    try {
      if (exclusive) {
        const taken: number[] = [];
        for (let k = 1; k <= count; k += 1) {
          if (existing.includes(k)) {
            taken.push(k);
            continue;
          }
          const remainingMin = Math.max(0, (deadline - Date.now()) / 60_000);
          const slotRes = await this.acquire({
            target: `${GATE_TARGET}-${k}`,
            holder: opts.holder,
            ttlMinutes,
            waitMinutes: remainingMin,
            noWait: opts.noWait,
            pid: opts.pid,
            holdSeconds: opts.holdSeconds,
          });
          if (!slotRes.acquired) {
            for (const acquiredSlot of taken) {
              if (!existing.includes(acquiredSlot)) {
                await this.release(`${GATE_TARGET}-${acquiredSlot}`, opts.holder);
              }
            }
            return {
              target: GATE_TARGET,
              holder: opts.holder,
              acquired: false,
              ttlMinutes,
              message: slotRes.message ?? `Could not acquire exclusive Simulator slot ${k}`,
            };
          }
          taken.push(k);
        }
        return {
          target: GATE_TARGET,
          holder: opts.holder,
          acquired: true,
          slots: taken,
          ttlMinutes,
        };
      }

      while (true) {
        for (let k = 1; k <= count; k += 1) {
          const slotRes = await this.acquire({
            target: `${GATE_TARGET}-${k}`,
            holder: opts.holder,
            ttlMinutes,
            noWait: true,
            pid: opts.pid,
            holdSeconds: opts.holdSeconds,
          });
          if (slotRes.acquired) {
            return {
              target: GATE_TARGET,
              holder: opts.holder,
              acquired: true,
              slots: [k],
              ttlMinutes,
            };
          }
        }

        const remaining = deadline - Date.now();
        if (opts.noWait || remaining <= 0) {
          return {
            target: GATE_TARGET,
            holder: opts.holder,
            acquired: false,
            ttlMinutes,
            message: `All ${count} Simulator slots are busy`,
          };
        }

        await sleep(Math.min(pollMs, remaining));
      }
    } finally {
      await this.release(GATE_TARGET, opts.holder);
    }
  }

  async releaseSlot(holder: string): Promise<boolean> {
    const count = this.slotCount();
    let releasedAny = false;
    for (let k = 1; k <= count; k += 1) {
      const target = `${GATE_TARGET}-${k}`;
      const meta = await this.readLockMeta(target);
      if (meta && meta.holder === holder) {
        const ok = await this.release(target, holder);
        if (ok) releasedAny = true;
      }
    }
    return releasedAny;
  }

  async renewSlot(holder: string, minutes?: number): Promise<boolean> {
    const slots = await this.slotsOf(holder);
    if (slots.length === 0) {
      return false;
    }
    let allOk = true;
    for (const k of slots) {
      const ok = await this.renew(`${GATE_TARGET}-${k}`, holder, minutes);
      if (!ok) allOk = false;
    }
    return allOk;
  }

  async checkSlot(holder: string): Promise<LockCheckResult> {
    const count = this.slotCount();
    const matchedTargets: Array<{ slot: number; target: string }> = [];
    for (let k = 1; k <= count; k += 1) {
      const target = `${GATE_TARGET}-${k}`;
      const meta = await this.readLockMeta(target);
      if (meta && meta.holder === holder) {
        matchedTargets.push({ slot: k, target });
      }
    }

    if (matchedTargets.length === 0) {
      return {
        ok: false,
        target: GATE_TARGET,
        holder,
        reason: `${holder} has no Simulator slot`,
      };
    }

    const validSlots: number[] = [];
    for (const entry of matchedTargets) {
      const chk = await this.check(entry.target, holder);
      if (!chk.ok) {
        return {
          ok: false,
          target: entry.target,
          holder,
          reason: chk.reason,
        };
      }
      validSlots.push(entry.slot);
    }

    return {
      ok: true,
      target: GATE_TARGET,
      holder,
      slots: validSlots,
    };
  }

  async nextWaiter(target: string): Promise<string | null> {
    validateTarget(target);
    const waiters = await this.listWaiters(target);
    return waiters[0]?.holder ?? null;
  }

  async nextSlotWaiter(): Promise<string | null> {
    const gateMeta = await this.readLockMeta(GATE_TARGET);
    if (gateMeta && !this.isMetaAbandoned(gateMeta)) {
      return gateMeta.holder;
    }
    return this.nextWaiter(GATE_TARGET);
  }

  async slotStatus(): Promise<LockStatus[]> {
    const count = this.slotCount();
    const statuses: LockStatus[] = [];
    for (let k = 1; k <= count; k += 1) {
      statuses.push(await this.status(`${GATE_TARGET}-${k}`));
    }
    return statuses;
  }
}
