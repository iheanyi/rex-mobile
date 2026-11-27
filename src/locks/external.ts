import type {
  ExternalLockHooksConfig,
  LockAcquireOptions,
  LockAcquireResult,
  LockCheckResult,
  LockProvider,
  LockStatus,
  LockWaiter,
  RexMobileConfig,
  SlotAcquireOptions,
} from '../types.js';
import { exec, renderTemplate } from '../util/exec.js';
import { getSimSlots } from '../util/ports.js';

const GATE_TARGET = 'mac-devices';
const RAW_TEMPLATE_KEYS = new Set(['exclusiveFlag']);

function parseSlotNumbers(output: string): number[] {
  const slots: number[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const macMatch = line.match(/^mac-devices-(\d+)$/);
    if (macMatch?.[1]) {
      slots.push(Number.parseInt(macMatch[1], 10));
      continue;
    }
    if (/^\d+$/.test(line)) {
      slots.push(Number.parseInt(line, 10));
    }
  }
  return slots;
}

export function parseExternalLockStatus(target: string, rawOutput: string): LockStatus {
  const trimmed = rawOutput.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as Partial<LockStatus>;
      return {
        target: parsed.target ?? target,
        locked: Boolean(parsed.locked),
        holder: parsed.holder ?? null,
        heldSeconds: typeof parsed.heldSeconds === 'number' ? parsed.heldSeconds : 0,
        ttlSeconds: typeof parsed.ttlSeconds === 'number' ? parsed.ttlSeconds : null,
        remainingSeconds:
          typeof parsed.remainingSeconds === 'number' ? parsed.remainingSeconds : null,
        expired: Boolean(parsed.expired),
        pid: parsed.pid ?? null,
        waiters: Array.isArray(parsed.waiters) ? parsed.waiters : [],
        rawOutput,
      };
    } catch {
      // Fall through to plain-text parsing
    }
  }

  const lines = rawOutput
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);

  let parsedTarget = target;
  let locked = false;
  let holder: string | null = null;
  let heldSeconds = 0;
  let ttlSeconds: number | null = null;
  let remainingSeconds: number | null = null;
  let expired = false;
  const waiters: LockWaiter[] = [];

  if (lines.length > 0) {
    const first = lines[0]!.trim();
    const freeMatch = first.match(/^([^:]+):\s*free$/i);
    if (freeMatch) {
      parsedTarget = freeMatch[1]!.trim();
      locked = false;
    } else {
      const heldMatch = first.match(
        /^([^:]+):\s*held by\s+(.+?)\s+for\s+(\d+)\s+min\s*\((?:(\d+)\s+min left|expired)\)$/i,
      );
      if (heldMatch) {
        parsedTarget = heldMatch[1]!.trim();
        locked = true;
        holder = heldMatch[2]!.trim();
        const heldMin = Number.parseInt(heldMatch[3]!, 10);
        heldSeconds = heldMin * 60;
        if (heldMatch[4] !== undefined) {
          const leftMin = Number.parseInt(heldMatch[4], 10);
          remainingSeconds = leftMin * 60;
          ttlSeconds = (heldMin + leftMin) * 60;
          expired = false;
        } else {
          remainingSeconds = 0;
          ttlSeconds = null;
          expired = true;
        }
      } else {
        const genericHeld = first.match(/^([^:]+):\s*held by\s+(.+)$/i);
        if (genericHeld) {
          parsedTarget = genericHeld[1]!.trim();
          locked = true;
          holder = genericHeld[2]!.trim();
        }
      }
    }
  }

  for (const line of lines.slice(1)) {
    const waiterMatch = line
      .trim()
      .match(/^waiting\s+#(\d+):\s+(.+?)\s+\(starts in about\s+(\d+)\s+min\)$/i);
    if (waiterMatch) {
      const pos = Number.parseInt(waiterMatch[1]!, 10);
      waiters.push({
        ticket: `waiter-${pos}`,
        holder: waiterMatch[2]!.trim(),
        ahead: Math.max(0, pos - 1),
        etaMinutes: Number.parseInt(waiterMatch[3]!, 10),
      });
    }
  }

  return {
    target: parsedTarget,
    locked,
    holder,
    heldSeconds,
    ttlSeconds,
    remainingSeconds,
    expired,
    waiters,
    rawOutput,
  };
}

export class ExternalLockProvider implements LockProvider {
  readonly kind = 'external' as const;
  private readonly config: RexMobileConfig;
  private readonly hooks: ExternalLockHooksConfig;
  private readonly cwd?: string;

  constructor(config: RexMobileConfig, cwd?: string) {
    this.config = config;
    this.hooks = config.locks.external ?? {};
    this.cwd = cwd;
  }

  private requireHook(name: keyof ExternalLockHooksConfig): string {
    const tpl = this.hooks[name];
    if (typeof tpl !== 'string' || !tpl.trim()) {
      throw new Error(`External lock hook "locks.external.${String(name)}" is not configured`);
    }
    return tpl;
  }

  private async runHook(
    template: string,
    vars: Record<string, string | number | undefined>,
    timeoutMs?: number,
  ) {
    const rendered = renderTemplate(template, vars, RAW_TEMPLATE_KEYS);
    return exec('sh', ['-c', rendered], {
      cwd: this.cwd,
      timeoutMs: timeoutMs ?? this.hooks.timeoutMs ?? 30_000,
    });
  }

  async acquire(opts: LockAcquireOptions): Promise<LockAcquireResult> {
    const ttlMinutes = opts.ttlMinutes ?? this.config.locks.defaultTtlMinutes;
    const waitMinutes = opts.waitMinutes ?? this.config.locks.defaultWaitMinutes;
    const template =
      opts.noWait && this.hooks.take
        ? this.hooks.take
        : this.hooks.acquire ?? this.requireHook('take');

    const timeoutMs =
      this.hooks.timeoutMs ?? (opts.noWait ? 30_000 : waitMinutes * 60_000 + 10_000);

    const res = await this.runHook(
      template,
      {
        device: opts.target,
        target: opts.target,
        holder: opts.holder,
        ttl: ttlMinutes,
        waitMinutes,
      },
      timeoutMs,
    );

    const detail = res.stderr.trim() || res.stdout.trim() || undefined;
    return {
      target: opts.target,
      holder: opts.holder,
      acquired: res.exitCode === 0,
      ttlMinutes,
      message: detail,
    };
  }

  async release(target: string, holder: string): Promise<boolean> {
    const tpl = this.requireHook('release');
    const res = await this.runHook(tpl, { device: target, target, holder });
    return res.exitCode === 0;
  }

  async renew(target: string, holder: string, minutes?: number): Promise<boolean> {
    const tpl = this.requireHook('renew');
    const mins = minutes ?? this.config.locks.defaultTtlMinutes;
    const res = await this.runHook(tpl, {
      device: target,
      target,
      holder,
      minutes: mins,
      ttl: mins,
    });
    return res.exitCode === 0;
  }

  async check(target: string, holder: string): Promise<LockCheckResult> {
    const tpl = this.requireHook('check');
    const res = await this.runHook(tpl, { device: target, target, holder });
    const reason = res.exitCode === 0 ? undefined : res.stderr.trim() || res.stdout.trim() || undefined;
    return {
      ok: res.exitCode === 0,
      target,
      holder,
      reason,
    };
  }

  async status(target: string): Promise<LockStatus> {
    const tpl = this.requireHook('status');
    const res = await this.runHook(tpl, { device: target, target });
    if (res.stdout.trim()) {
      return parseExternalLockStatus(target, res.stdout);
    }
    return {
      target,
      locked: false,
      holder: null,
      heldSeconds: 0,
      ttlSeconds: null,
      remainingSeconds: null,
      expired: false,
      waiters: [],
      rawOutput: res.stderr || res.stdout,
    };
  }

  async slotsOf(holder: string): Promise<number[]> {
    if (this.hooks.slot) {
      const res = await this.runHook(this.hooks.slot, { holder });
      if (res.exitCode !== 0 && !res.stdout.trim()) {
        return [];
      }
      return parseSlotNumbers(res.stdout);
    }

    const count = getSimSlots(this.config.locks.simSlots);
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
    const ttlMinutes = opts.ttlMinutes ?? this.config.locks.defaultTtlMinutes;
    const waitMinutes = opts.waitMinutes ?? (opts.noWait ? 0 : 60);
    const exclusiveFlag = opts.exclusive ? '--exclusive' : '';

    if (this.hooks.slotAcquire) {
      const timeoutMs =
        this.hooks.timeoutMs ?? (opts.noWait ? 30_000 : waitMinutes * 60_000 + 10_000);
      const res = await this.runHook(
        this.hooks.slotAcquire,
        {
          device: GATE_TARGET,
          target: GATE_TARGET,
          holder: opts.holder,
          ttl: ttlMinutes,
          waitMinutes,
          exclusiveFlag,
        },
        timeoutMs,
      );
      const slots = parseSlotNumbers(res.stdout);
      const detail = res.stderr.trim() || res.stdout.trim() || undefined;
      return {
        target: GATE_TARGET,
        holder: opts.holder,
        acquired: res.exitCode === 0,
        slots: res.exitCode === 0 ? slots : undefined,
        ttlMinutes,
        message: detail,
      };
    }

    if (this.hooks.acquire || this.hooks.take) {
      const count = getSimSlots(this.config.locks.simSlots);
      if (opts.exclusive) {
        const taken: number[] = [];
        for (let k = 1; k <= count; k += 1) {
          const res = await this.acquire({
            target: `${GATE_TARGET}-${k}`,
            holder: opts.holder,
            ttlMinutes,
            waitMinutes,
            noWait: opts.noWait,
          });
          if (!res.acquired) {
            for (const slot of taken) {
              await this.release(`${GATE_TARGET}-${slot}`, opts.holder);
            }
            return {
              target: GATE_TARGET,
              holder: opts.holder,
              acquired: false,
              ttlMinutes,
              message: res.message,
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

      for (let k = 1; k <= count; k += 1) {
        const res = await this.acquire({
          target: `${GATE_TARGET}-${k}`,
          holder: opts.holder,
          ttlMinutes,
          waitMinutes,
          noWait: true,
        });
        if (res.acquired) {
          return {
            target: GATE_TARGET,
            holder: opts.holder,
            acquired: true,
            slots: [k],
            ttlMinutes,
          };
        }
      }
      return {
        target: GATE_TARGET,
        holder: opts.holder,
        acquired: false,
        ttlMinutes,
        message: `All ${count} Simulator slots are busy`,
      };
    }

    throw new Error('External lock hook "locks.external.slotAcquire" is not configured');
  }

  async releaseSlot(holder: string): Promise<boolean> {
    if (this.hooks.slotRelease) {
      const res = await this.runHook(this.hooks.slotRelease, {
        device: GATE_TARGET,
        target: GATE_TARGET,
        holder,
      });
      return res.exitCode === 0;
    }

    const held = await this.slotsOf(holder);
    if (held.length === 0) return false;
    let allOk = true;
    for (const k of held) {
      const ok = await this.release(`${GATE_TARGET}-${k}`, holder);
      if (!ok) allOk = false;
    }
    return allOk;
  }

  async renewSlot(holder: string, minutes?: number): Promise<boolean> {
    const mins = minutes ?? this.config.locks.defaultTtlMinutes;
    if (this.hooks.slotRenew) {
      const res = await this.runHook(this.hooks.slotRenew, {
        device: GATE_TARGET,
        target: GATE_TARGET,
        holder,
        minutes: mins,
        ttl: mins,
      });
      return res.exitCode === 0;
    }

    const held = await this.slotsOf(holder);
    if (held.length === 0) return false;
    let allOk = true;
    for (const k of held) {
      const ok = await this.renew(`${GATE_TARGET}-${k}`, holder, mins);
      if (!ok) allOk = false;
    }
    return allOk;
  }

  async checkSlot(holder: string): Promise<LockCheckResult> {
    if (this.hooks.slotCheck) {
      const res = await this.runHook(this.hooks.slotCheck, {
        device: GATE_TARGET,
        target: GATE_TARGET,
        holder,
      });
      const slots = res.exitCode === 0 ? await this.slotsOf(holder).catch(() => undefined) : undefined;
      return {
        ok: res.exitCode === 0,
        target: GATE_TARGET,
        holder,
        slots,
        reason:
          res.exitCode === 0 ? undefined : res.stderr.trim() || res.stdout.trim() || undefined,
      };
    }

    const held = await this.slotsOf(holder);
    if (held.length === 0) {
      return {
        ok: false,
        target: GATE_TARGET,
        holder,
        reason: `${holder} has no Simulator slot`,
      };
    }
    return {
      ok: true,
      target: GATE_TARGET,
      holder,
      slots: held,
    };
  }

  async slotStatus(): Promise<LockStatus[]> {
    if (this.hooks.slotStatus) {
      const res = await this.runHook(this.hooks.slotStatus, {
        device: GATE_TARGET,
        target: GATE_TARGET,
      });
      const raw = res.stdout;
      const trimmed = raw.trim();
      if (trimmed.startsWith('[')) {
        try {
          const arr = JSON.parse(trimmed) as Partial<LockStatus>[];
          return arr.map((item, idx) => ({
            target: item.target ?? `${GATE_TARGET}-${idx + 1}`,
            locked: Boolean(item.locked),
            holder: item.holder ?? null,
            heldSeconds: typeof item.heldSeconds === 'number' ? item.heldSeconds : 0,
            ttlSeconds: typeof item.ttlSeconds === 'number' ? item.ttlSeconds : null,
            remainingSeconds:
              typeof item.remainingSeconds === 'number' ? item.remainingSeconds : null,
            expired: Boolean(item.expired),
            pid: item.pid ?? null,
            waiters: Array.isArray(item.waiters) ? item.waiters : [],
            rawOutput: raw,
          }));
        } catch {
          // Fall through to line-by-line parsing
        }
      }

      const statuses: LockStatus[] = [];
      for (const line of raw.split(/\r?\n/)) {
        const clean = line.trim();
        if (
          !clean ||
          /^queue:/i.test(clean) ||
          /^next in line:/i.test(clean) ||
          /^waiting\s+#\d+:/i.test(clean)
        ) {
          continue;
        }
        const targetMatch = clean.match(/^([^:]+):/);
        const targetName = targetMatch?.[1]?.trim() ?? `${GATE_TARGET}-${statuses.length + 1}`;
        const parsed = parseExternalLockStatus(targetName, clean);
        parsed.rawOutput = raw;
        statuses.push(parsed);
      }
      return statuses;
    }

    const count = getSimSlots(this.config.locks.simSlots);
    const statuses: LockStatus[] = [];
    for (let k = 1; k <= count; k += 1) {
      statuses.push(await this.status(`${GATE_TARGET}-${k}`));
    }
    return statuses;
  }
}
