import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type {
  BinaryResolution,
  IosSimulatorDevice,
  LockProvider,
  Platform,
  PreviewState,
  PreviewStatusEntry,
  RexMobileConfig,
  StartIosOptions,
} from '../types.js';
import {
  exec,
  isPidAlive,
  killProcessGroup,
  resolveBinary,
  sanitizeHolder,
  spawnDetached,
} from '../util/exec.js';
import { getIosSlotPort, getLockDir, getStateDir, waitForHttpReady } from '../util/ports.js';

export function buildBinaryCommand(
  bin: BinaryResolution,
  args: string[],
): { cmd: string; args: string[] } {
  if (bin.source === 'npx') {
    return { cmd: bin.path, args: ['--yes', bin.name, ...args] };
  }
  return { cmd: bin.path, args };
}

export function previewStatePath(stateDir: string, platform: Platform, holder: string): string {
  return path.join(stateDir, `rex-mobile-preview-${platform}-${sanitizeHolder(holder)}.json`);
}

export function previewLogPath(stateDir: string, platform: Platform, holder: string): string {
  return path.join(stateDir, `rex-mobile-preview-${platform}-${sanitizeHolder(holder)}.log`);
}

export async function readPreviewStateFile(filePath: string): Promise<PreviewState | null> {
  try {
    const raw = await readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as PreviewState;
    if (!parsed || typeof parsed !== 'object' || typeof parsed.platform !== 'string') {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export async function loadPreviewStates(
  stateDir: string,
  opts?: { platform?: Platform | 'all'; holder?: string; device?: string },
): Promise<PreviewStatusEntry[]> {
  if (!existsSync(stateDir)) {
    return [];
  }

  let files: string[];
  try {
    files = await readdir(stateDir);
  } catch {
    return [];
  }

  const platform = opts?.platform ?? 'all';
  const prefix =
    platform === 'all' ? 'rex-mobile-preview-' : `rex-mobile-preview-${platform}-`;

  const entries: PreviewStatusEntry[] = [];
  for (const name of files.sort()) {
    if (!name.startsWith(prefix) || !name.endsWith('.json')) {
      continue;
    }
    const stateFile = path.join(stateDir, name);
    const data = await readPreviewStateFile(stateFile);
    if (!data) {
      continue;
    }
    if (platform !== 'all' && data.platform !== platform) {
      continue;
    }
    if (opts?.holder && data.holder !== opts.holder) {
      continue;
    }
    if (opts?.device && data.device !== opts.device) {
      continue;
    }
    entries.push({
      ...data,
      alive: isPidAlive(data.pid),
      stateFile,
    });
  }
  return entries;
}

interface SimctlListJson {
  devices?: Record<
    string,
    Array<{
      udid?: string;
      name?: string;
      state?: string;
      isAvailable?: boolean;
    }>
  >;
}

export async function discoverIosSimulators(): Promise<IosSimulatorDevice[]> {
  const xcrunBin = (await resolveBinary('xcrun'))?.path ?? 'xcrun';
  const res = await exec(xcrunBin, ['simctl', 'list', 'devices', 'available', '-j'], {
    timeoutMs: 15_000,
    reject: false,
  });

  if (res.exitCode !== 0) {
    const detail = res.stderr.trim() || res.stdout.trim() || `exit code ${res.exitCode}`;
    throw new Error(`xcrun simctl list failed: ${detail}`);
  }

  if (!res.stdout.trim()) {
    return [];
  }

  let parsed: SimctlListJson;
  try {
    parsed = JSON.parse(res.stdout) as SimctlListJson;
  } catch (err) {
    throw new Error(
      `Failed to parse xcrun simctl JSON output: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const devices: IosSimulatorDevice[] = [];
  for (const [runtime, group] of Object.entries(parsed.devices ?? {})) {
    for (const dev of group) {
      if (!dev.udid || !dev.name) continue;
      devices.push({
        udid: dev.udid,
        name: dev.name,
        state: dev.state ?? 'Unknown',
        runtime,
        isAvailable: dev.isAvailable ?? true,
      });
    }
  }
  return devices;
}

async function readBootedFileUdid(
  dirs: string[],
  slot: number,
): Promise<string | undefined> {
  const names = [
    `rex-mobile-mac-devices-${slot}.booted`,
    `camper-mac-devices-${slot}.booted`,
  ];
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (!existsSync(candidate)) continue;
      try {
        const content = await readFile(candidate, 'utf8');
        for (const line of content.split(/\r?\n/)) {
          const parts = line.trim().split(/\s+/);
          if (parts.length >= 2 && parts[0] === 'ios' && parts[1]) {
            return parts[1];
          }
        }
      } catch {
        // Ignore unreadable booted marker
      }
    }
  }
  return undefined;
}

export async function resolveIosUdid(
  config: RexMobileConfig,
  slot: number | null,
  explicitUdid?: string,
): Promise<string> {
  if (explicitUdid) {
    return explicitUdid;
  }

  const stateDir = getStateDir(config.locks.dir);
  const lockDir = getLockDir(config.locks.dir);
  if (slot !== null) {
    const fromBootedFile = await readBootedFileUdid(
      Array.from(new Set([stateDir, lockDir])),
      slot,
    );
    if (fromBootedFile) {
      return fromBootedFile;
    }
  }

  const devices = await discoverIosSimulators();
  if (devices.length === 0) {
    throw new Error('xcrun simctl returned no available iOS simulators; pass --udid explicitly.');
  }

  const findByNameOrUdid = (target: string): IosSimulatorDevice | undefined => {
    const matches = devices.filter((d) => d.udid === target || d.name === target);
    return matches.find((d) => d.state === 'Booted') ?? matches[0];
  };

  if (slot !== null && config.ios.slotSimulators && slot >= 1) {
    const slotSimName = config.ios.slotSimulators[slot - 1];
    if (slotSimName) {
      const match = findByNameOrUdid(slotSimName);
      if (match) {
        return match.udid;
      }
    }
  }

  if (config.ios.defaultSimulator) {
    const match = findByNameOrUdid(config.ios.defaultSimulator);
    if (match) {
      return match.udid;
    }
  }

  const booted = devices.filter((d) => d.state === 'Booted');
  if (booted.length > 0) {
    if (slot !== null && booted[slot - 1]) {
      return booted[slot - 1]!.udid;
    }
    return booted[0]!.udid;
  }

  throw new Error(
    'No booted iOS Simulator found; boot one first or pass --udid explicitly.',
  );
}

export async function stopPreview(
  state: PreviewState,
  stateFile?: string,
): Promise<{ stopped: boolean; killedPid: boolean; message: string }> {
  let killedPid = false;
  if (isPidAlive(state.pid)) {
    await killProcessGroup(state.pid, 5000);
    killedPid = true;
  }

  if (state.platform === 'ios' && state.device) {
    const bin = await resolveBinary('serve-sim');
    if (bin) {
      await exec(bin.path, ['--kill', state.device], { timeoutMs: 10_000, reject: false });
    }
  } else if (state.platform === 'android' && state.device) {
    const bin = await resolveBinary('serve-avd');
    if (bin) {
      await exec(bin.path, ['--kill', state.device], { timeoutMs: 10_000, reject: false });
    }
  }

  if (stateFile) {
    await unlink(stateFile).catch(() => {});
  }

  const statusText = killedPid ? 'stopped' : 'cleaned stale state';
  return {
    stopped: true,
    killedPid,
    message: `${state.platform} (${state.holder}, ${state.device}, :${state.port}): ${statusText}`,
  };
}

export const stopIosPreview = stopPreview;

export async function startIosPreview(
  config: RexMobileConfig,
  locks: LockProvider,
  opts: StartIosOptions = {},
): Promise<PreviewState> {
  const holder = opts.holder || 'adhoc';
  let slot: number | null = null;

  if (!opts.allowUnlocked) {
    if (!opts.holder) {
      throw new Error('--holder <task> is required (or pass --allow-unlocked).');
    }
    const check = await locks.checkSlot(opts.holder);
    if (!check.ok) {
      throw new Error(
        `Holder "${opts.holder}" does not hold an iOS Simulator slot (${check.reason ?? 'unlocked'}). Acquire a slot lock first or pass --allow-unlocked.`,
      );
    }
    const slots = check.slots && check.slots.length > 0 ? check.slots : await locks.slotsOf(opts.holder);
    slot = slots[0] ?? 1;
  }

  const bin = await resolveBinary('serve-sim', { allowNpx: true });
  if (!bin) {
    throw new Error('serve-sim is not installed; run `npm install -g serve-sim`.');
  }

  const udid = await resolveIosUdid(config, slot, opts.udid);
  const port = getIosSlotPort(slot, config.ios.basePort, opts.port);
  const url = `http://127.0.0.1:${port}`;
  const stateDir = getStateDir(config.locks.dir);
  const stateFile = previewStatePath(stateDir, 'ios', holder);
  const logFile = previewLogPath(stateDir, 'ios', holder);

  if (existsSync(stateFile)) {
    const existing = await readPreviewStateFile(stateFile);
    if (existing && isPidAlive(existing.pid)) {
      await stopPreview(existing, stateFile);
    }
  }

  const rawArgs = [udid, '--port', String(port), '--fit'];
  if (opts.theme) {
    rawArgs.push('--theme', opts.theme);
  }
  if (opts.panes) {
    rawArgs.push('--panes', opts.panes);
  }

  const env: NodeJS.ProcessEnv = { ...process.env };
  if (opts.buffer) {
    env.SERVE_SIM_BUFFER = '1';
  }

  const { cmd, args } = buildBinaryCommand(bin, rawArgs);
  const { pid } = await spawnDetached(cmd, args, { logFile, env });

  if (!opts.noWait) {
    await waitForHttpReady(url, {
      timeoutMs: opts.waitMs ?? 20_000,
      pid,
      logFile,
    });
  }

  const state: PreviewState = {
    holder,
    platform: 'ios',
    device: udid,
    slot,
    port,
    url,
    pid,
    buffer: Boolean(opts.buffer),
    log: logFile,
    started: new Date().toISOString(),
  };

  await mkdir(path.dirname(stateFile), { recursive: true });
  await writeFile(stateFile, JSON.stringify(state, null, 2), 'utf8');
  return state;
}
