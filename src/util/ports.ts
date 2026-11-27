import { readFile } from 'node:fs/promises';
import type { DisplayPreset } from '../types.js';
import { isPidAlive } from './exec.js';

export const REX_APP_BIN =
  '/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex';

export const DEFAULT_IOS_BASE_PORT = 3200;
export const DEFAULT_ANDROID_PORT = 3210;
export const DEFAULT_LOCK_DIR = '/tmp/rex-mobile-locks';
export const DEFAULT_SIM_SLOTS = 3;

export const DEFAULT_DISPLAY_PRESETS: Record<string, DisplayPreset> = {
  compact: { width: 1080, height: 2408, density: 445 },
};

export function parseEnvPort(envKey: string): number | undefined {
  const raw = process.env[envKey];
  if (raw === undefined || raw.trim() === '') {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid port in ${envKey}="${raw}": expected integer between 1 and 65535`);
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (parsed < 1 || parsed > 65535) {
    throw new Error(`Invalid port in ${envKey}="${raw}": must be between 1 and 65535`);
  }
  return parsed;
}

function parseEnvPositiveInt(envKey: string): number | undefined {
  const raw = process.env[envKey];
  if (raw === undefined || raw.trim() === '') {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid positive integer in ${envKey}="${raw}"`);
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (parsed < 1) {
    throw new Error(`Invalid positive integer in ${envKey}="${raw}": must be >= 1`);
  }
  return parsed;
}

export function getIosBasePort(configBase?: number): number {
  return parseEnvPort('REX_MOBILE_IOS_BASE_PORT') ?? configBase ?? DEFAULT_IOS_BASE_PORT;
}

export function getIosSlotPort(
  slot?: number | null,
  configBase?: number,
  explicitPort?: number,
): number {
  if (explicitPort !== undefined) {
    return explicitPort;
  }
  const base = getIosBasePort(configBase);
  return slot !== null && slot !== undefined ? base + slot : base;
}

export function getAndroidPort(configPort?: number, explicitPort?: number): number {
  if (explicitPort !== undefined) {
    return explicitPort;
  }
  return parseEnvPort('REX_MOBILE_ANDROID_PORT') ?? configPort ?? DEFAULT_ANDROID_PORT;
}

export function getLockDir(configDir?: string): string {
  const envDir = process.env.REX_MOBILE_LOCK_DIR?.trim();
  if (envDir) return envDir;
  return configDir || DEFAULT_LOCK_DIR;
}

export function getStateDir(configDir?: string): string {
  const envDir = process.env.REX_MOBILE_STATE_DIR?.trim();
  if (envDir) return envDir;
  return getLockDir(configDir);
}

export function getSimSlots(configSlots?: number): number {
  return parseEnvPositiveInt('REX_MOBILE_SIM_SLOTS') ?? configSlots ?? DEFAULT_SIM_SLOTS;
}

export function getLockPollMs(defaultMs = 5000): number {
  return parseEnvPositiveInt('REX_MOBILE_LOCK_POLL_MS') ?? defaultMs;
}

export function getAvccUrlOverride(): string | undefined {
  const val = process.env.REX_MOBILE_AVCC_URL?.trim();
  return val || undefined;
}

export function getRexBinOverride(): string | undefined {
  const val = process.env.REX_MOBILE_REX_BIN?.trim();
  return val || undefined;
}

async function readLogTail(logFile: string | undefined, lines = 15): Promise<string> {
  if (!logFile) return '';
  try {
    const content = await readFile(logFile, 'utf8');
    const tail = content.trimEnd().split(/\r?\n/).slice(-lines).join('\n');
    return tail;
  } catch {
    return '';
  }
}

export async function waitForHttpReady(
  url: string,
  opts: { timeoutMs: number; pollMs?: number; pid?: number; logFile?: string },
): Promise<void> {
  const pollMs = opts.pollMs ?? 250;
  const deadline = Date.now() + opts.timeoutMs;

  while (true) {
    if (opts.pid !== undefined && !isPidAlive(opts.pid)) {
      const tail = await readLogTail(opts.logFile, 15);
      const detail = tail ? `\nLast log lines (${opts.logFile}):\n${tail}` : '';
      throw new Error(
        `Process ${opts.pid} exited before ${url} became ready.${detail}`,
      );
    }

    try {
      const resp = await fetch(url, { signal: AbortSignal.timeout(1500) });
      if (resp.status >= 200 && resp.status < 500) {
        return;
      }
    } catch {
      // Server not listening yet
    }

    if (opts.pid !== undefined && !isPidAlive(opts.pid)) {
      const tail = await readLogTail(opts.logFile, 15);
      const detail = tail ? `\nLast log lines (${opts.logFile}):\n${tail}` : '';
      throw new Error(
        `Process ${opts.pid} exited before ${url} became ready.${detail}`,
      );
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      const tail = await readLogTail(opts.logFile, 15);
      const detail = tail ? `\nLast log lines (${opts.logFile}):\n${tail}` : '';
      throw new Error(
        `Timed out after ${opts.timeoutMs}ms waiting for ${url} to become ready.${detail}`,
      );
    }

    await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, remaining)));
  }
}
