import { spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { appendFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type {
  AndroidDeviceInfo,
  CommandDeps,
  ExecOptions,
  ExecResult,
  IosSimulatorDevice,
  LockProvider,
  PassEndOptions,
  PassGitRevision,
  PassManifest,
  PassNoteOptions,
  PassShotOptions,
  PassStartOptions,
  PassState,
  RexMobileConfig,
} from '../types.js';
import { createLockProvider } from '../locks/provider.js';
import { loadPreviewStates } from '../runtime/ios.js';
import {
  exec,
  isPidAlive,
  killProcessGroup,
  resolveBinary,
  sanitizeHolder,
  spawnDetached,
} from '../util/exec.js';
import { getAvccUrlOverride, getStateDir } from '../util/ports.js';

const SCREENRECORD_SEGMENT_SECONDS = 180;

export interface PassDeps {
  lockProvider?: LockProvider;
  exec?: (cmd: string, args: string[], opts?: ExecOptions) => Promise<ExecResult>;
  execBinary?: (cmd: string, args: string[], opts?: ExecOptions) => Promise<Buffer>;
  spawnRecorder?: (
    cmd: string,
    args: string[],
    opts: { logFile: string; env?: NodeJS.ProcessEnv; cwd?: string },
  ) => Promise<{ pid: number }>;
  stopProcess?: (pid: number, graceMs?: number) => Promise<boolean>;
  isPidAlive?: (pid: number | null | undefined) => boolean;
  recordAvcc?: CommandDeps['recordAvcc'];
  discoverIosSimulators?: () => Promise<IosSimulatorDevice[]>;
  discoverAndroidDevices?: () => Promise<AndroidDeviceInfo[]>;
  cwd?: string;
  now?: () => Date;
}

interface StoredPassState extends PassState {
  noRecord?: boolean;
  screenrecord?: boolean;
  allowUnlocked?: boolean;
}

interface InProcessRecorderHandle {
  controller: AbortController;
  promise: Promise<unknown>;
}

const inProcessRecorders = new Map<string, InProcessRecorderHandle>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatTimeUtc(date: Date): string {
  return date.toISOString().slice(11, 19) + 'Z';
}

function formatCompactUtc(date: Date): string {
  const iso = date.toISOString();
  return (
    iso.slice(0, 4) +
    iso.slice(5, 7) +
    iso.slice(8, 10) +
    'T' +
    iso.slice(11, 13) +
    iso.slice(14, 16) +
    iso.slice(17, 19)
  );
}

export function getPassStatePath(config: RexMobileConfig, task: string): string {
  const stateDir = getStateDir(config.locks.dir);
  return path.join(stateDir, `rex-mobile-pass-${sanitizeHolder(task)}.json`);
}

export async function loadPassState(
  config: RexMobileConfig,
  task: string,
): Promise<StoredPassState | null> {
  const stateFile = getPassStatePath(config, task);
  try {
    const raw = await readFile(stateFile, 'utf8');
    return JSON.parse(raw) as StoredPassState;
  } catch {
    return null;
  }
}

async function savePassState(config: RexMobileConfig, state: StoredPassState): Promise<void> {
  const stateFile = getPassStatePath(config, state.task);
  await mkdir(path.dirname(stateFile), { recursive: true });
  await writeFile(stateFile, JSON.stringify(state, null, 2), 'utf8');
}

async function appendStepLog(outDir: string, line: string, now: () => Date): Promise<void> {
  await mkdir(outDir, { recursive: true });
  const stamp = formatTimeUtc(now());
  await appendFile(path.join(outDir, 'steps.log'), `${stamp} ${line}\n`, 'utf8');
}

async function execBinaryDefault(cmd: string, args: string[], opts?: ExecOptions): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let stderr = '';
    const child = spawn(cmd, args, {
      cwd: opts?.cwd,
      env: opts?.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`Command failed (${cmd} ${args.join(' ')}): ${stderr || `exit ${code}`}`));
        return;
      }
      resolve(Buffer.concat(chunks));
    });
  });
}

export async function setAsideEarlier(outDir: string, now: () => Date = () => new Date()): Promise<string | null> {
  if (!existsSync(outDir)) {
    return null;
  }
  const entries = await readdir(outDir);
  const toMove = entries.filter(
    (name) =>
      /^recording-.*\.mp4$/.test(name) ||
      name.endsWith('.png') ||
      name === 'steps.log' ||
      name === 'pass.json',
  );

  if (toMove.length === 0) {
    return null;
  }

  const baseName = `earlier-${formatCompactUtc(now())}`;
  let asideDir = path.join(outDir, baseName);
  let suffix = 1;
  while (existsSync(asideDir)) {
    asideDir = path.join(outDir, `${baseName}-${suffix}`);
    suffix += 1;
  }
  await mkdir(asideDir, { recursive: true });

  for (const name of toMove) {
    await rename(path.join(outDir, name), path.join(asideDir, name));
  }

  return asideDir;
}

export async function findActiveAvccUrl(
  config: RexMobileConfig,
  device: string,
  pidAliveFn: (pid: number | null | undefined) => boolean = isPidAlive,
): Promise<string | undefined> {
  const override = getAvccUrlOverride();
  if (override) {
    return override;
  }

  const stateDir = getStateDir(config.locks.dir);
  if (!existsSync(stateDir)) {
    return undefined;
  }

  let entries: string[];
  try {
    entries = (await readdir(stateDir)).sort();
  } catch {
    return undefined;
  }

  const previewFiles = entries.filter(
    (name) => name.startsWith('rex-mobile-preview-android-') && name.endsWith('.json'),
  );

  for (const file of previewFiles) {
    try {
      const raw = await readFile(path.join(stateDir, file), 'utf8');
      const preview = JSON.parse(raw) as {
        device?: string;
        codec?: string;
        pid?: number;
        avcc_url?: string;
      };
      if (preview.device !== device || preview.codec === 'mjpeg') {
        continue;
      }
      if (!preview.pid || !preview.avcc_url) {
        continue;
      }
      if (!pidAliveFn(preview.pid)) {
        continue;
      }
      return preview.avcc_url;
    } catch {
      // Ignore malformed preview state file
    }
  }

  return undefined;
}

async function getGitRevision(
  execFn: (cmd: string, args: string[], opts?: ExecOptions) => Promise<ExecResult>,
  cwd: string,
): Promise<PassGitRevision> {
  const head = await execFn('git', ['-C', cwd, 'rev-parse', 'HEAD'], { reject: false });
  if (head.exitCode !== 0) {
    return { commit: 'unknown', dirty: false };
  }
  const status = await execFn(
    'git',
    ['-C', cwd, 'status', '--porcelain', '--untracked-files=no'],
    { reject: false },
  );
  return {
    commit: head.stdout.trim() || 'unknown',
    dirty: status.stdout.trim().length > 0,
  };
}

async function getAndroidBuildInfo(
  execFn: (cmd: string, args: string[], opts?: ExecOptions) => Promise<ExecResult>,
  serial: string,
  packageId?: string,
): Promise<Record<string, string>> {
  if (!packageId) return {};
  const res = await execFn('adb', ['-s', serial, 'shell', `dumpsys package ${packageId}`], {
    reject: false,
  });
  const fields: Record<string, string> = {};
  for (const key of ['versionName', 'versionCode', 'lastUpdateTime']) {
    const m = res.stdout.match(new RegExp(`${key}=(\\S+)`));
    if (m?.[1]) {
      fields[key] = m[1];
    }
  }
  return fields;
}

async function getIosBuildInfo(
  execFn: (cmd: string, args: string[], opts?: ExecOptions) => Promise<ExecResult>,
  udid: string,
  bundleId?: string,
): Promise<Record<string, string>> {
  if (!bundleId) return {};
  const res = await execFn('xcrun', ['simctl', 'appinfo', udid, bundleId], { reject: false });
  const fields: Record<string, string> = {};
  for (const key of ['CFBundleShortVersionString', 'CFBundleVersion']) {
    const m = res.stdout.match(new RegExp(`${key}\\s*=\\s*"?([^";\\n]+)"?;`));
    if (m?.[1]) {
      fields[key] = m[1].trim();
    }
  }
  return fields;
}

function formatLocalTimestamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    return iso;
  }
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

async function wakeAndroidDevice(
  execFn: (cmd: string, args: string[], opts?: ExecOptions) => Promise<ExecResult>,
  serial: string,
): Promise<void> {
  await execFn('adb', ['-s', serial, 'shell', 'input keyevent KEYCODE_WAKEUP'], { reject: false });
  await execFn('adb', ['-s', serial, 'shell', 'wm dismiss-keyguard'], { reject: false });
}

async function checkIosMainThreadSpins(
  execFn: (cmd: string, args: string[], opts?: ExecOptions) => Promise<ExecResult>,
  udid: string,
  startedIso: string,
  spinCheck: NonNullable<RexMobileConfig['ios']['spinCheck']>,
): Promise<string[]> {
  const startLocal = formatLocalTimestamp(startedIso);
  const predicate = `subsystem == "${spinCheck.subsystem}" AND category == "${spinCheck.category}"`;
  const res = await execFn(
    'xcrun',
    ['simctl', 'spawn', udid, 'log', 'show', '--style', 'compact', '--start', startLocal, '--predicate', predicate],
    { reject: false },
  );
  if (!res.stdout) {
    return [];
  }
  return res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.includes(spinCheck.message));
}

async function restoreAndroidDisplaySize(
  execFn: (cmd: string, args: string[], opts?: ExecOptions) => Promise<ExecResult>,
  serial: string,
): Promise<void> {
  await execFn('adb', ['-s', serial, 'shell', 'wm size reset'], { reject: false });
  await execFn('adb', ['-s', serial, 'shell', 'wm density reset'], { reject: false });
}

async function stopAndroidScreenrecord(
  execFn: (cmd: string, args: string[], opts?: ExecOptions) => Promise<ExecResult>,
  serial: string,
): Promise<void> {
  const pidRes = await execFn('adb', ['-s', serial, 'shell', 'pidof screenrecord'], {
    reject: false,
  });
  if (!pidRes.stdout.trim()) {
    return;
  }
  await execFn(
    'adb',
    ['-s', serial, 'shell', 'touch /sdcard/rex-mobile-pass.stop; pkill -INT screenrecord'],
    { reject: false },
  );
  for (let i = 0; i < 15; i += 1) {
    const check = await execFn('adb', ['-s', serial, 'shell', 'pidof screenrecord'], {
      reject: false,
    });
    if (!check.stdout.trim()) {
      break;
    }
    await sleep(250);
  }
}

async function resolveCliRecordInvocation(): Promise<{ cmd: string; prefixArgs: string[] }> {
  const entry = process.argv[1];
  if (entry) {
    let resolvedEntry = entry;
    try {
      resolvedEntry = realpathSync(entry);
    } catch {
      // Keep raw entry if realpath fails
    }
    if (resolvedEntry.endsWith('cli.js') || resolvedEntry.endsWith('cli.ts')) {
      return { cmd: process.execPath, prefixArgs: [resolvedEntry] };
    }
  }
  const bin = await resolveBinary('rex-mobile');
  if (bin) {
    return { cmd: bin.path, prefixArgs: [] };
  }
  return { cmd: 'rex-mobile', prefixArgs: [] };
}

async function autoDetectIosDevice(
  config: RexMobileConfig,
  task: string,
  lockProvider: LockProvider,
  execFn: (cmd: string, args: string[], opts?: ExecOptions) => Promise<ExecResult>,
  discoverFn?: () => Promise<IosSimulatorDevice[]>,
): Promise<string> {
  const stateDir = getStateDir(config.locks.dir);
  const previews = await loadPreviewStates(stateDir, { platform: 'ios', holder: task });
  const activePreview = previews.find((p) => p.alive && p.device);
  if (activePreview) {
    return activePreview.device;
  }

  let sims: IosSimulatorDevice[] = [];
  if (discoverFn) {
    sims = await discoverFn();
  } else {
    const res = await execFn('xcrun', ['simctl', 'list', 'devices', 'available', '-j'], {
      timeoutMs: 15_000,
      reject: false,
    });
    if (res.exitCode === 0 && res.stdout.trim()) {
      try {
        const parsed = JSON.parse(res.stdout) as {
          devices?: Record<string, Array<{ udid?: string; name?: string; state?: string; isAvailable?: boolean }>>;
        };
        for (const [runtime, group] of Object.entries(parsed.devices ?? {})) {
          for (const d of group) {
            if (!d.udid || !d.name) continue;
            sims.push({
              udid: d.udid,
              name: d.name,
              state: d.state ?? 'Unknown',
              runtime,
              isAvailable: d.isAvailable ?? true,
            });
          }
        }
      } catch {
        // Fall through to error below
      }
    }
  }

  const slots = await lockProvider.slotsOf(task).catch(() => []);
  const primarySlot = slots[0];
  if (primarySlot && config.ios.slotSimulators?.[primarySlot - 1]) {
    const slotName = config.ios.slotSimulators[primarySlot - 1]!;
    const slotMatch =
      sims.find((s) => (s.udid === slotName || s.name === slotName) && s.state === 'Booted') ??
      sims.find((s) => s.udid === slotName || s.name === slotName);
    if (slotMatch) {
      return slotMatch.udid;
    }
  }

  const booted = sims.filter((s) => s.state === 'Booted');
  if (booted.length > 0) {
    return booted[0]!.udid;
  }

  throw new Error(
    'No booted iOS Simulator found. Boot a Simulator, configure ios.defaultSimulator, or pass a Simulator UDID.',
  );
}

async function autoDetectAndroidDevice(
  config: RexMobileConfig,
  task: string,
  ownerApproved: boolean | undefined,
  execFn: (cmd: string, args: string[], opts?: ExecOptions) => Promise<ExecResult>,
  discoverFn?: () => Promise<AndroidDeviceInfo[]>,
): Promise<string> {
  const stateDir = getStateDir(config.locks.dir);
  const previews = await loadPreviewStates(stateDir, { platform: 'android', holder: task });
  const activePreview = previews.find((p) => p.alive && p.device);
  if (activePreview) {
    return activePreview.device;
  }

  let devices: Array<{
    serial: string;
    codename?: string;
    avdName?: string;
    kind?: AndroidDeviceInfo['kind'];
  }> = [];
  if (discoverFn) {
    devices = await discoverFn();
  } else {
    const res = await execFn('adb', ['devices', '-l'], { timeoutMs: 10_000, reject: false });
    if (res.exitCode === 0) {
      for (const rawLine of res.stdout.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('List of devices')) continue;
        const parts = line.split(/\s+/);
        const serial = parts[0];
        const state = parts[1];
        if (!serial || state !== 'device') continue;
        const deviceToken = parts.find((p) => p.startsWith('device:'));
        const codename = deviceToken ? deviceToken.slice('device:'.length) : undefined;
        devices.push({ serial, codename });
      }
    }
  }

  const blocked = new Set(config.android.blockedDevices);
  const allowedAvds = config.android.allowedAvds ? new Set(config.android.allowedAvds) : null;

  const eligible: string[] = [];
  for (const dev of devices) {
    let codename = dev.codename;
    if (!codename) {
      const prop = await execFn('adb', ['-s', dev.serial, 'shell', 'getprop ro.product.device'], {
        reject: false,
      });
      codename = prop.stdout.trim() || undefined;
    }
    if (!ownerApproved && (blocked.has(dev.serial) || (codename && blocked.has(codename)))) {
      continue;
    }
    const isEmulator = dev.serial.startsWith('emulator-') || dev.kind === 'emulator';
    if (isEmulator && allowedAvds !== null) {
      let avd = dev.avdName;
      if (!avd) {
        const avdRes = await execFn('adb', ['-s', dev.serial, 'emu', 'avd', 'name'], {
          reject: false,
        });
        avd = avdRes.stdout.split(/\r?\n/, 1)[0]?.trim() || undefined;
      }
      if (!avd || !allowedAvds.has(avd)) {
        continue;
      }
    }
    eligible.push(dev.serial);
  }

  if (eligible.length > 0) {
    return eligible[0]!;
  }

  throw new Error(
    'No eligible connected Android device found via `adb devices -l`. Connect a device/emulator, configure android.defaultDevice, or pass a serial.',
  );
}

function toPassManifestBase(state: StoredPassState): PassState {
  const { noRecord: _n, screenrecord: _s, allowUnlocked: _a, ...rest } = state;
  return rest;
}

export async function startPass(
  config: RexMobileConfig,
  opts: PassStartOptions,
  deps: PassDeps = {},
): Promise<PassState> {
  const execFn = deps.exec ?? exec;
  const spawnFn = deps.spawnRecorder ?? spawnDetached;
  const pidAliveFn = deps.isPidAlive ?? isPidAlive;
  const lockProvider = deps.lockProvider ?? createLockProvider(config);
  const cwd = deps.cwd ?? process.cwd();
  const now = deps.now ?? (() => new Date());

  const outDir = path.resolve(
    opts.out ?? path.join(config.pass.outDir, sanitizeHolder(opts.task)),
  );
  await mkdir(outDir, { recursive: true });

  let device =
    opts.device ??
    (opts.platform === 'android' ? config.android.defaultDevice : config.ios.defaultSimulator);
  if (!device) {
    device =
      opts.platform === 'android'
        ? await autoDetectAndroidDevice(
            config,
            opts.task,
            opts.ownerApproved,
            execFn,
            deps.discoverAndroidDevices,
          )
        : await autoDetectIosDevice(
            config,
            opts.task,
            lockProvider,
            execFn,
            deps.discoverIosSimulators,
          );
  }

  let lockTarget: string;
  let codename: string | undefined;
  let avdName: string | undefined;

  if (opts.platform === 'android') {
    const propRes = await execFn(
      'adb',
      ['-s', device, 'shell', 'getprop ro.product.device'],
      { reject: false },
    );
    codename = propRes.stdout.trim() || undefined;

    if (
      !opts.ownerApproved &&
      (config.android.blockedDevices.includes(device) ||
        (codename !== undefined && config.android.blockedDevices.includes(codename)))
    ) {
      throw new Error(
        `Device "${codename ?? device}" is in android.blockedDevices; pass --owner-approved to override`,
      );
    }

    if (device.startsWith('emulator-')) {
      const avdRes = await execFn('adb', ['-s', device, 'emu', 'avd', 'name'], { reject: false });
      avdName = avdRes.stdout.split(/\r?\n/, 1)[0]?.trim() || undefined;
      if (config.android.allowedAvds !== undefined) {
        if (!avdName || !config.android.allowedAvds.includes(avdName)) {
          throw new Error(
            `Emulator ${device} runs AVD "${avdName ?? 'unknown'}", which is not in android.allowedAvds (${config.android.allowedAvds.join(', ')})`,
          );
        }
      }
      const slots = await lockProvider.slotsOf(opts.task);
      lockTarget = slots.length > 0 ? `mac-devices-${slots[0]}` : 'mac-devices-1';
    } else {
      lockTarget = codename ?? device;
    }
  } else {
    const slots = await lockProvider.slotsOf(opts.task);
    lockTarget = slots.length > 0 ? `mac-devices-${slots[0]}` : 'mac-devices-1';
  }

  if (!opts.allowUnlocked) {
    const chk = await lockProvider.check(lockTarget, opts.task);
    if (!chk.ok) {
      throw new Error(
        `Pass lock check failed for ${lockTarget} (holder "${opts.task}"): ${chk.reason ?? 'not locked'}`,
      );
    }
  }

  await setAsideEarlier(outDir, now);

  let sizeApplied = false;
  if (opts.platform === 'android' && opts.size) {
    const preset = config.pass.displayPresets[opts.size];
    if (!preset) {
      const available = Object.keys(config.pass.displayPresets).join(', ') || '(none)';
      throw new Error(`Unknown display preset "${opts.size}". Available: ${available}`);
    }
    const sizeRes = await execFn('adb', [
      '-s',
      device,
      'shell',
      `wm size ${preset.width}x${preset.height}`,
    ]);
    if (sizeRes.exitCode !== 0) {
      throw new Error(`Failed to set Android display size: ${sizeRes.stderr || sizeRes.stdout}`);
    }
    sizeApplied = true;
    const densityRes = await execFn('adb', [
      '-s',
      device,
      'shell',
      `wm density ${preset.density}`,
    ]);
    if (densityRes.exitCode !== 0) {
      await restoreAndroidDisplaySize(execFn, device);
      throw new Error(
        `Failed to set Android display density: ${densityRes.stderr || densityRes.stdout}`,
      );
    }
  }

  const state: StoredPassState = {
    task: opts.task,
    platform: opts.platform,
    device,
    lock: lockTarget,
    model: codename,
    avd: avdName,
    bundle: opts.platform === 'ios' ? opts.bundle ?? config.ios.bundleId : undefined,
    package: opts.platform === 'android' ? opts.packageId ?? config.android.packageId : undefined,
    size: opts.size,
    out: outDir,
    revision: { commit: 'unknown', dirty: false },
    build: {},
    started: now().toISOString(),
    noRecord: opts.noRecord,
    allowUnlocked: opts.allowUnlocked,
  };

  try {
    if (opts.platform === 'android') {
      await wakeAndroidDevice(execFn, device);
    }
    state.revision = await getGitRevision(execFn, cwd);
    state.build =
      opts.platform === 'android'
        ? await getAndroidBuildInfo(execFn, device, state.package)
        : await getIosBuildInfo(execFn, device, state.bundle);

    if (!opts.noRecord) {
      if (opts.platform === 'android') {
        const avccUrl = await findActiveAvccUrl(config, device, pidAliveFn);
        if (avccUrl) {
          const outMp4 = path.join(outDir, 'recording-0.mp4');
          state.avcc_url = avccUrl;
          if (deps.recordAvcc) {
            const controller = new AbortController();
            const safeTask = sanitizeHolder(opts.task);
            const promise = deps.recordAvcc({
              avccUrl,
              outPath: outMp4,
              signal: controller.signal,
            });
            inProcessRecorders.set(safeTask, { controller, promise });
          } else {
            const cli = await resolveCliRecordInvocation();
            const spawned = await spawnFn(
              cli.cmd,
              [...cli.prefixArgs, 'record', '--avcc-url', avccUrl, '--out', outMp4],
              { logFile: path.join(outDir, 'avcc-recorder.log'), cwd },
            );
            state.avcc_recorder = spawned.pid;
          }
        } else {
          await stopAndroidScreenrecord(execFn, device);
          await execFn(
            'adb',
            ['-s', device, 'shell', 'rm -f /sdcard/rex-mobile-pass-*.mp4 /sdcard/rex-mobile-pass.stop'],
            { reject: false },
          );
          const loopCmd =
            `i=0; while [ ! -f /sdcard/rex-mobile-pass.stop ]; do ` +
            `screenrecord --time-limit ${SCREENRECORD_SEGMENT_SECONDS} /sdcard/rex-mobile-pass-$i.mp4 || break; ` +
            `i=$((i+1)); done`;
          const startRec = await execFn(
            'adb',
            ['-s', device, 'shell', `nohup sh -c '${loopCmd}' > /dev/null 2>&1 &`],
            { reject: false },
          );
          if (startRec.exitCode !== 0) {
            throw new Error(`Failed to start screenrecord: ${startRec.stderr || startRec.stdout}`);
          }
          state.screenrecord = true;
        }
      } else {
        await execFn('pkill', ['-INT', '-f', `simctl io ${device} recordVideo`], {
          reject: false,
        });
        const outMp4 = path.join(outDir, 'recording-0.mp4');
        const spawned = await spawnFn(
          'xcrun',
          ['simctl', 'io', device, 'recordVideo', '--codec', 'h264', '--force', outMp4],
          { logFile: path.join(outDir, 'simctl-record.log'), cwd },
        );
        state.recorderPid = spawned.pid;
      }
    }

    await savePassState(config, state);
    const initialManifest: PassManifest = {
      ...toPassManifestBase(state),
      ended: '',
      recordings: [],
      screenshots: [],
    };
    await writeFile(path.join(outDir, 'pass.json'), JSON.stringify(initialManifest, null, 2), 'utf8');
    await appendStepLog(
      outDir,
      `start ${opts.platform} ${device} commit ${state.revision.commit.slice(0, 9)}`,
      now,
    );
  } catch (err) {
    const safeTask = sanitizeHolder(opts.task);
    const active = inProcessRecorders.get(safeTask);
    if (active) {
      active.controller.abort();
      await active.promise.catch(() => undefined);
      inProcessRecorders.delete(safeTask);
    }
    if (sizeApplied) {
      await restoreAndroidDisplaySize(execFn, device);
    }
    throw err;
  }

  return toPassManifestBase(state);
}

export async function capturePassShot(
  config: RexMobileConfig,
  opts: PassShotOptions,
  deps: PassDeps = {},
): Promise<string> {
  const execFn = deps.exec ?? exec;
  const execBinFn = deps.execBinary ?? execBinaryDefault;
  const lockProvider = deps.lockProvider ?? createLockProvider(config);
  const now = deps.now ?? (() => new Date());

  const state = await loadPassState(config, opts.task);
  if (!state) {
    throw new Error(`No active pass named "${opts.task}"; run pass start first`);
  }

  if (!state.allowUnlocked) {
    const chk = await lockProvider.check(state.lock, state.task);
    if (!chk.ok) {
      throw new Error(
        `Pass lock check failed for ${state.lock} (holder "${state.task}"): ${chk.reason ?? 'not locked'}`,
      );
    }
  }

  const outDir = path.resolve(opts.out ?? state.out);
  await mkdir(outDir, { recursive: true });
  const rawName = opts.name ?? `shot-${formatCompactUtc(now())}`;
  const cleanName = sanitizeHolder(rawName.replace(/\.png$/i, '')) || 'shot';
  const fileName = `${cleanName}.png`;
  const targetPath = path.join(outDir, fileName);

  if (state.platform === 'android') {
    if (deps.exec && !deps.execBinary) {
      const res = await execFn('adb', ['-s', state.device, 'exec-out', 'screencap', '-p']);
      if (res.exitCode !== 0) {
        throw new Error(`Screenshot failed: ${res.stderr || res.stdout}`);
      }
      await writeFile(targetPath, Buffer.from(res.stdout, 'binary'));
    } else {
      const png = await execBinFn('adb', ['-s', state.device, 'exec-out', 'screencap', '-p']);
      await writeFile(targetPath, png);
    }
  } else {
    const res = await execFn('xcrun', ['simctl', 'io', state.device, 'screenshot', targetPath]);
    if (res.exitCode !== 0) {
      throw new Error(`iOS screenshot failed: ${res.stderr || res.stdout}`);
    }
  }

  await appendStepLog(outDir, `shot ${fileName}`, now);
  return targetPath;
}

export async function addPassNote(
  config: RexMobileConfig,
  opts: PassNoteOptions,
  deps: PassDeps = {},
): Promise<void> {
  const now = deps.now ?? (() => new Date());
  const state = await loadPassState(config, opts.task);
  const outDir = path.resolve(
    opts.out ?? state?.out ?? path.join(config.pass.outDir, sanitizeHolder(opts.task)),
  );
  await appendStepLog(outDir, `note: ${opts.message}`, now);
}

async function collectPassNotes(outDir: string): Promise<string[]> {
  try {
    const content = await readFile(path.join(outDir, 'steps.log'), 'utf8');
    const notes: string[] = [];
    for (const line of content.split(/\r?\n/)) {
      const match = line.match(/^\S+\s+note:\s+(.*)$/);
      if (match?.[1]) {
        notes.push(match[1]);
      }
    }
    return notes;
  } catch {
    return [];
  }
}

export async function endPass(
  config: RexMobileConfig,
  opts: PassEndOptions,
  deps: PassDeps = {},
): Promise<PassManifest> {
  const execFn = deps.exec ?? exec;
  const stopProcessFn = deps.stopProcess ?? killProcessGroup;
  const lockProvider = deps.lockProvider ?? createLockProvider(config);
  const now = deps.now ?? (() => new Date());

  const state = await loadPassState(config, opts.task);
  if (!state) {
    throw new Error(`No active pass named "${opts.task}"; run pass start first`);
  }

  if (!state.allowUnlocked) {
    const st = await lockProvider.status(state.lock);
    if (st.locked && st.holder && st.holder !== state.task) {
      throw new Error(
        `${state.lock} is held by ${st.holder}, not ${state.task}; leaving it alone`,
      );
    }
  }

  const outDir = path.resolve(opts.out ?? state.out);
  await mkdir(outDir, { recursive: true });
  const safeTask = sanitizeHolder(state.task);

  try {
    const inProcess = inProcessRecorders.get(safeTask);
    if (inProcess) {
      inProcess.controller.abort();
      await inProcess.promise.catch(() => undefined);
      inProcessRecorders.delete(safeTask);
    } else if (state.avcc_recorder) {
      await stopProcessFn(state.avcc_recorder, 10_000);
    } else if (state.recorderPid) {
      await stopProcessFn(state.recorderPid, 15_000);
    } else if (state.platform === 'android' && state.screenrecord) {
      await stopAndroidScreenrecord(execFn, state.device);
      const lsRes = await execFn(
        'adb',
        ['-s', state.device, 'shell', 'ls /sdcard/rex-mobile-pass-*.mp4'],
        { reject: false },
      );
      const remoteFiles = lsRes.stdout
        .split(/\s+/)
        .map((s) => s.trim())
        .filter((s) => s.endsWith('.mp4'));
      for (const remote of remoteFiles) {
        const localName = path.basename(remote).replace('rex-mobile-pass-', 'recording-');
        await execFn('adb', ['-s', state.device, 'pull', remote, path.join(outDir, localName)], {
          reject: false,
        });
      }
      await execFn(
        'adb',
        ['-s', state.device, 'shell', 'rm -f /sdcard/rex-mobile-pass-*.mp4 /sdcard/rex-mobile-pass.stop'],
        { reject: false },
      );
    }
  } finally {
    if (state.platform === 'android' && state.size) {
      await restoreAndroidDisplaySize(execFn, state.device);
    }
  }

  const entries = (await readdir(outDir)).sort();
  const recordings: string[] = [];
  for (const name of entries) {
    if (/^recording-.*\.mp4$/.test(name)) {
      const info = await stat(path.join(outDir, name));
      if (info.size > 0) {
        recordings.push(name);
      }
    }
  }
  const screenshots = entries.filter((name) => name.endsWith('.png'));
  const notes = await collectPassNotes(outDir);
  const spins =
    state.platform === 'ios' && config.ios.spinCheck && state.started
      ? await checkIosMainThreadSpins(execFn, state.device, state.started, config.ios.spinCheck)
      : undefined;

  const cleanBase = toPassManifestBase(state);
  delete cleanBase.recorderPid;
  delete cleanBase.avcc_recorder;

  const manifest: PassManifest = {
    ...cleanBase,
    ended: now().toISOString(),
    recordings,
    screenshots,
    notes: notes.length > 0 ? notes : undefined,
    ...(spins !== undefined ? { main_thread_spins: spins } : {}),
  };

  await writeFile(path.join(outDir, 'pass.json'), JSON.stringify(manifest, null, 2), 'utf8');
  await rm(getPassStatePath(config, state.task), { force: true });
  await appendStepLog(
    outDir,
    `end: ${recordings.length} recording(s), ${screenshots.length} screenshot(s)`,
    now,
  );

  if (spins && spins.length > 0) {
    throw new Error(
      `Pass "${state.task}" detected ${spins.length} main-thread spin(s):\n  ${spins.join('\n  ')}`,
    );
  }
  if (!state.noRecord && recordings.length === 0) {
    throw new Error(`Pass "${state.task}" ended with no recording; evidence has no video.`);
  }

  return manifest;
}
