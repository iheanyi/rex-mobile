import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type {
  AndroidDeviceInfo,
  LockProvider,
  PreviewState,
  RexMobileConfig,
  StartAndroidOptions,
} from '../types.js';
import {
  exec,
  isPidAlive,
  resolveBinary,
  sanitizeHolder,
  spawnDetached,
} from '../util/exec.js';
import { getAndroidPort, getLockDir, getStateDir, waitForHttpReady } from '../util/ports.js';
import {
  buildBinaryCommand,
  previewLogPath,
  previewStatePath,
  readPreviewStateFile,
  stopPreview,
} from './ios.js';

function inferAndroidConnection(serial: string): AndroidDeviceInfo['connection'] {
  if (serial.startsWith('emulator-')) {
    return 'emulator';
  }
  if (serial.includes(':') || serial.includes('._adb-tls-connect.')) {
    const host = serial.split(':')[0] ?? '';
    if (host.startsWith('100.')) {
      return 'tailscale';
    }
    return 'wireless';
  }
  return 'usb';
}

async function getAdbProp(adbBin: string, serial: string, prop: string): Promise<string> {
  const res = await exec(adbBin, ['-s', serial, 'shell', 'getprop', prop], {
    timeoutMs: 5000,
    reject: false,
  });
  if (res.exitCode !== 0) {
    return '';
  }
  return res.stdout.trim();
}

async function getEmulatorAvdName(adbBin: string, serial: string): Promise<string | undefined> {
  const emuRes = await exec(adbBin, ['-s', serial, 'emu', 'avd', 'name'], {
    timeoutMs: 5000,
    reject: false,
  });
  if (emuRes.exitCode === 0) {
    const firstLine = emuRes.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0 && line !== 'OK' && !line.startsWith('KO:'));
    if (firstLine) {
      return firstLine;
    }
  }
  const propAvd = await getAdbProp(adbBin, serial, 'ro.boot.qemu.avd_name');
  return propAvd || undefined;
}

export async function discoverAndroidDevices(): Promise<AndroidDeviceInfo[]> {
  const adbBin = (await resolveBinary('adb'))?.path ?? 'adb';
  const res = await exec(adbBin, ['devices', '-l'], {
    timeoutMs: 10_000,
    reject: false,
  });

  if (res.exitCode !== 0) {
    const detail = res.stderr.trim() || res.stdout.trim() || `exit code ${res.exitCode}`;
    throw new Error(`adb devices -l failed: ${detail}`);
  }

  const devices: AndroidDeviceInfo[] = [];
  for (const rawLine of res.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('List of devices')) {
      continue;
    }
    const parts = line.split(/\s+/);
    const serial = parts[0];
    const state = parts[1];
    if (!serial || state !== 'device') {
      continue;
    }

    const kv = new Map<string, string>();
    for (const token of parts.slice(2)) {
      const idx = token.indexOf(':');
      if (idx > 0) {
        kv.set(token.slice(0, idx), token.slice(idx + 1));
      }
    }

    const connection = inferAndroidConnection(serial);
    const [deviceProp, hardwareProp, serialNoProp, characteristics] = await Promise.all([
      getAdbProp(adbBin, serial, 'ro.product.device'),
      getAdbProp(adbBin, serial, 'ro.hardware'),
      getAdbProp(adbBin, serial, 'ro.serialno'),
      getAdbProp(adbBin, serial, 'ro.build.characteristics'),
    ]);

    const codename =
      deviceProp || hardwareProp || kv.get('device') || kv.get('product') || serial;
    const model = kv.get('model') || codename;
    const kind: AndroidDeviceInfo['kind'] =
      connection === 'emulator'
        ? 'emulator'
        : characteristics.toLowerCase().includes('watch')
          ? 'watch'
          : 'phone';
    const avdName =
      connection === 'emulator' ? await getEmulatorAvdName(adbBin, serial) : undefined;

    devices.push({
      serial,
      ...(serialNoProp ? { hardwareSerial: serialNoProp } : {}),
      codename,
      model,
      kind,
      connection,
      ...(avdName ? { avdName } : {}),
    });
  }

  return devices;
}

function selectAndroidDevice(
  devices: AndroidDeviceInfo[],
  target: string | undefined,
  blockedDevices: string[],
): AndroidDeviceInfo {
  if (devices.length === 0) {
    throw new Error('No connected Android devices found via `adb devices -l`.');
  }

  if (target) {
    const match = devices.find(
      (d) =>
        d.serial === target ||
        d.codename === target ||
        d.avdName === target ||
        d.hardwareSerial === target ||
        d.model === target,
    );
    if (!match) {
      const available = devices
        .map((d) => `${d.serial} (${d.codename}${d.avdName ? `, avd=${d.avdName}` : ''})`)
        .join(', ');
      throw new Error(`Android device "${target}" not found among connected devices: ${available}`);
    }
    return match;
  }

  if (devices.length === 1) {
    return devices[0]!;
  }

  const nonBlocked = devices.find(
    (d) => !blockedDevices.includes(d.codename) && !blockedDevices.includes(d.serial),
  );
  return nonBlocked ?? devices[0]!;
}

async function checkUiPassAndScreenrecordCollision(
  adbBin: string,
  serial: string,
  holder: string,
  dirs: string[],
): Promise<void> {
  const safeHolder = sanitizeHolder(holder);
  const passNames = [`rex-mobile-pass-${safeHolder}.json`];

  for (const dir of dirs) {
    for (const fileName of passNames) {
      const passFile = path.join(dir, fileName);
      if (!existsSync(passFile)) {
        continue;
      }
      let passState: Record<string, unknown> = {};
      try {
        passState = JSON.parse(await readFile(passFile, 'utf8')) as Record<string, unknown>;
      } catch {
        passState = {};
      }
      if (!passState.avcc_recorder) {
        throw new Error(
          `Pass session (${fileName}) already owns on-device screenrecord for "${holder}". Start Android preview BEFORE starting pass so pass taps serve-avd's /helper/<serial>/stream.avcc, or pass --codec mjpeg.`,
        );
      }
    }
  }

  const pidRes = await exec(adbBin, ['-s', serial, 'shell', 'pidof', 'screenrecord'], {
    timeoutMs: 5000,
    reject: false,
  });
  if (pidRes.exitCode === 0) {
    const pids = pidRes.stdout.trim();
    if (/^\d+(\s+\d+)*$/.test(pids)) {
      throw new Error(
        `On-device screenrecord is already active on ${serial} (PID ${pids}). Stop existing screenrecord before starting --codec auto, or pass --codec mjpeg.`,
      );
    }
  }
}

export const stopAndroidPreview = stopPreview;

async function waitForServeAvdAttached(
  baseUrl: string,
  serial: string,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + Math.min(timeoutMs, 10_000);
  let attachRequested = false;

  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api`);
      if (!res.ok) {
        // Non-serve-avd HTTP server (e.g. test stub) — nothing more to wait for.
        return;
      }
      const data = (await res.json()) as {
        devices?: Array<{ serial?: string }>;
        gridStartEndpoint?: string;
      };
      if (!Array.isArray(data.devices)) {
        return;
      }
      if (data.devices.some((d) => d.serial === serial) || data.devices.length > 0) {
        return;
      }
      if (!attachRequested && data.gridStartEndpoint) {
        attachRequested = true;
        const startUrl = new URL(data.gridStartEndpoint, baseUrl).toString();
        await fetch(startUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ device: serial }),
        }).catch(() => {});
      }
    } catch {
      return;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}

export async function startAndroidPreview(
  config: RexMobileConfig,
  locks: LockProvider,
  opts: StartAndroidOptions = {},
): Promise<PreviewState> {
  const holder = opts.holder || 'adhoc';
  const devices = await discoverAndroidDevices();
  const target = opts.device ?? config.android.defaultDevice;
  const device = selectAndroidDevice(devices, target, config.android.blockedDevices);

  const isBlocked =
    config.android.blockedDevices.includes(device.codename) ||
    config.android.blockedDevices.includes(device.serial);
  if (isBlocked && !opts.ownerApproved) {
    throw new Error(
      `Android device "${device.codename}" (${device.serial}) is in blockedDevices; pass --owner-approved only with owner approval.`,
    );
  }

  if (device.kind === 'emulator' && config.android.allowedAvds !== undefined) {
    const avd = device.avdName ?? '';
    if (!avd || !config.android.allowedAvds.includes(avd)) {
      throw new Error(
        `Emulator ${device.serial} runs AVD "${avd || '(unknown)'}", which is not in allowedAvds (${config.android.allowedAvds.join(', ') || 'none'}). Refusing to touch another project's emulator.`,
      );
    }
  }

  if (!opts.allowUnlocked) {
    if (!opts.holder) {
      throw new Error('--holder <task> is required (or pass --allow-unlocked).');
    }
    if (device.kind === 'emulator') {
      const check = await locks.checkSlot(opts.holder);
      if (!check.ok) {
        throw new Error(
          `Holder "${opts.holder}" does not hold an emulator slot lock (${check.reason ?? 'unlocked'}). Acquire a slot lock first or pass --allow-unlocked.`,
        );
      }
    } else {
      const check = await locks.check(device.codename, opts.holder);
      if (!check.ok) {
        throw new Error(
          `Holder "${opts.holder}" does not hold Android lock "${device.codename}" (${check.reason ?? 'unlocked'}). Acquire the lock first or pass --allow-unlocked.`,
        );
      }
    }
  }

  const codec = opts.codec ?? config.android.codec ?? 'auto';
  const stateDir = getStateDir(config.locks.dir);
  const lockDir = getLockDir(config.locks.dir);
  const adbBin = (await resolveBinary('adb'))?.path ?? 'adb';

  if (codec === 'auto') {
    await checkUiPassAndScreenrecordCollision(
      adbBin,
      device.serial,
      holder,
      Array.from(new Set([stateDir, lockDir])),
    );
  }

  const bin = await resolveBinary('serve-avd', { allowNpx: true });
  if (!bin) {
    throw new Error('serve-avd is not installed; run `npm install -g serve-avd`.');
  }

  const port = getAndroidPort(config.android.port, opts.port);
  const url = `http://127.0.0.1:${port}`;
  const avccUrl = `${url}/helper/${encodeURIComponent(device.serial)}/stream.avcc`;
  const stateFile = previewStatePath(stateDir, 'android', holder);
  const logFile = previewLogPath(stateDir, 'android', holder);

  if (existsSync(stateFile)) {
    const existing = await readPreviewStateFile(stateFile);
    if (existing && isPidAlive(existing.pid)) {
      await stopPreview(existing, stateFile);
    }
  }

  const rawArgs = [device.serial, '--port', String(port), '--codec', codec];
  if (opts.theme) {
    rawArgs.push('--theme', opts.theme);
  }
  if (opts.panes) {
    rawArgs.push('--panes', opts.panes);
  }

  const { cmd, args } = buildBinaryCommand(bin, rawArgs);
  const { pid } = await spawnDetached(cmd, args, { logFile });

  if (!opts.noWait) {
    const waitMs = opts.waitMs ?? 20_000;
    await waitForHttpReady(url, {
      timeoutMs: waitMs,
      pid,
      logFile,
    });
    await waitForServeAvdAttached(url, device.serial, waitMs);
  }

  const state: PreviewState = {
    holder,
    platform: 'android',
    device: device.serial,
    codename: device.codename,
    ...(device.avdName ? { avd: device.avdName } : {}),
    codec,
    port,
    url,
    avcc_url: avccUrl,
    pid,
    log: logFile,
    started: new Date().toISOString(),
  };

  await mkdir(path.dirname(stateFile), { recursive: true });
  await writeFile(stateFile, JSON.stringify(state, null, 2), 'utf8');
  return state;
}
