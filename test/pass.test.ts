import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { registerPassCommand } from '../src/commands/pass.js';
import { detectProject } from '../src/config/detect.js';
import { resolveConfig } from '../src/config/schema.js';
import { createLockProvider } from '../src/locks/provider.js';
import {
  addPassNote,
  capturePassShot,
  endPass,
  startPass,
  type PassDeps,
} from '../src/pass/envelope.js';
import type { ExecResult, RexMobileConfig } from '../src/types.js';

describe('pass envelope (pass.json, steps.log, earlier set-aside, display presets, AVCC tap)', () => {
  const tempDirs: string[] = [];
  let prevLockDir: string | undefined;
  let prevStateDir: string | undefined;
  let prevAvccUrl: string | undefined;

  beforeEach(() => {
    prevLockDir = process.env.REX_MOBILE_LOCK_DIR;
    prevStateDir = process.env.REX_MOBILE_STATE_DIR;
    prevAvccUrl = process.env.REX_MOBILE_AVCC_URL;
    delete process.env.REX_MOBILE_AVCC_URL;
  });

  afterEach(async () => {
    if (prevLockDir === undefined) delete process.env.REX_MOBILE_LOCK_DIR;
    else process.env.REX_MOBILE_LOCK_DIR = prevLockDir;

    if (prevStateDir === undefined) delete process.env.REX_MOBILE_STATE_DIR;
    else process.env.REX_MOBILE_STATE_DIR = prevStateDir;

    if (prevAvccUrl === undefined) delete process.env.REX_MOBILE_AVCC_URL;
    else process.env.REX_MOBILE_AVCC_URL = prevAvccUrl;

    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  async function makeTempDir(prefix = 'rex-mobile-pass-'): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  async function makeConfig(
    lockDir: string,
    overrides: Record<string, unknown> = {},
  ): Promise<RexMobileConfig> {
    process.env.REX_MOBILE_LOCK_DIR = lockDir;
    process.env.REX_MOBILE_STATE_DIR = lockDir;
    const detected = await detectProject(lockDir);
    return resolveConfig(
      {
        locks: { dir: lockDir },
        android: {
          packageId: 'com.example.app',
          blockedDevices: ['grizzly'],
          allowedAvds: ['claude-pixel'],
          ...(overrides.android as Record<string, unknown> | undefined),
        },
        ...overrides,
      },
      detected,
    );
  }

  function okResult(stdout = ''): ExecResult {
    return { exitCode: 0, stdout, stderr: '', signal: null, timedOut: false };
  }

  it('runs pass start/shot/note/end, writes pass.json + steps.log, and moves earlier run aside', async () => {
    const root = await makeTempDir();
    const lockDir = path.join(root, 'locks');
    const outDir = path.join(root, 'evidence');
    await mkdir(lockDir, { recursive: true });
    const config = await makeConfig(lockDir);
    const lockProvider = createLockProvider(config);

    // Acquire lock for husky
    await lockProvider.acquire({ target: 'husky', holder: 'task-1', noWait: true });

    // Simulate active Android preview streaming AVCC
    await writeFile(
      path.join(lockDir, 'rex-mobile-preview-android-preview.json'),
      JSON.stringify({
        holder: 'preview',
        platform: 'android',
        device: 'ADB123',
        codec: 'auto',
        port: 3210,
        url: 'http://127.0.0.1:3210',
        avcc_url: 'http://127.0.0.1:3210/helper/ADB123/stream.avcc',
        pid: process.pid,
        log: path.join(lockDir, 'preview.log'),
        started: new Date().toISOString(),
      }),
    );

    const calls: string[] = [];
    let recorderStarted = false;
    let recorderAborted = false;

    const deps: PassDeps = {
      lockProvider,
      cwd: root,
      now: () => new Date('2026-11-27T04:40:00Z'),
      exec: async (cmd, args) => {
        calls.push(`${cmd} ${args.join(' ')}`);
        if (cmd === 'adb' && args.includes('getprop ro.product.device')) {
          return okResult('husky\n');
        }
        if (cmd === 'adb' && args.some((a) => a.startsWith('dumpsys package'))) {
          return okResult('versionName=1.2.3\nversionCode=42\n');
        }
        if (cmd === 'git' && args.includes('rev-parse')) {
          return okResult('abc123def456\n');
        }
        if (cmd === 'git' && args.includes('status')) {
          return okResult(' M src/app.kt\n');
        }
        return okResult('');
      },
      execBinary: async (cmd, args) => {
        calls.push(`${cmd} ${args.join(' ')}`);
        return Buffer.from([0x89, 0x50, 0x4e, 0x47]);
      },
      recordAvcc: async ({ avccUrl, outPath, signal }) => {
        recorderStarted = true;
        expect(avccUrl).toBe('http://127.0.0.1:3210/helper/ADB123/stream.avcc');
        await writeFile(outPath, Buffer.from('fake-mp4-data'));
        await new Promise<void>((resolve) => {
          if (signal?.aborted) {
            recorderAborted = true;
            resolve();
            return;
          }
          signal?.addEventListener('abort', () => {
            recorderAborted = true;
            resolve();
          });
        });
        return { outPath, bytesWritten: 13 };
      },
    };

    const state = await startPass(
      config,
      { task: 'task-1', platform: 'android', device: 'ADB123', out: outDir },
      deps,
    );

    expect(recorderStarted).toBe(true);
    expect(state.avcc_url).toBe('http://127.0.0.1:3210/helper/ADB123/stream.avcc');
    expect(state.revision).toEqual({ commit: 'abc123def456', dirty: true });
    expect(state.build).toEqual({ versionName: '1.2.3', versionCode: '42' });

    // CRITICAL: zero adb shell screenrecord call when AVCC preview is active
    expect(calls.some((c) => c.includes('screenrecord'))).toBe(false);

    const shotPath = await capturePassShot(
      config,
      { task: 'task-1', name: 'home' },
      deps,
    );
    expect(existsSync(shotPath)).toBe(true);

    await addPassNote(config, { task: 'task-1', message: 'PASS home rendered' }, deps);

    const manifest = await endPass(config, { task: 'task-1' }, deps);
    expect(recorderAborted).toBe(true);
    expect(manifest.recordings).toEqual(['recording-0.mp4']);
    expect(manifest.screenshots).toEqual(['home.png']);
    expect(manifest.notes).toEqual(['PASS home rendered']);

    const passJson = JSON.parse(await readFile(path.join(outDir, 'pass.json'), 'utf8'));
    expect(passJson.ended).toBe('2026-11-27T04:40:00.000Z');
    expect(passJson.recordings).toEqual(['recording-0.mp4']);

    const stepsLog = await readFile(path.join(outDir, 'steps.log'), 'utf8');
    expect(stepsLog).toContain('04:40:00Z start android ADB123 commit abc123def');
    expect(stepsLog).toContain('04:40:00Z shot home.png');
    expect(stepsLog).toContain('04:40:00Z note: PASS home rendered');
    expect(stepsLog).toContain('04:40:00Z end: 1 recording(s), 1 screenshot(s)');

    // Second pass in same outDir moves previous artifacts to earlier-<UTC>/
    await writeFile(path.join(outDir, 'keep-me.txt'), 'unrelated');
    const deps2: PassDeps = {
      ...deps,
      now: () => new Date('2026-11-27T04:45:00Z'),
    };
    await startPass(
      config,
      { task: 'task-1', platform: 'android', device: 'ADB123', out: outDir, noRecord: true },
      deps2,
    );
    const outEntries = await readdir(outDir);
    const earlierDir = outEntries.find((e) => e.startsWith('earlier-20261127T'));
    expect(earlierDir).toBeDefined();
    expect(existsSync(path.join(outDir, 'keep-me.txt'))).toBe(true);
    const archivedFiles = await readdir(path.join(outDir, earlierDir!));
    expect(archivedFiles.sort()).toEqual(['home.png', 'pass.json', 'recording-0.mp4', 'steps.log']);

    await endPass(config, { task: 'task-1' }, deps2);
  });

  it('always restores wm size and wm density on failure during startPass and endPass', async () => {
    const root = await makeTempDir();
    const lockDir = path.join(root, 'locks');
    const outDir = path.join(root, 'evidence');
    await mkdir(lockDir, { recursive: true });
    const config = await makeConfig(lockDir);
    const lockProvider = createLockProvider(config);
    await lockProvider.acquire({ target: 'husky', holder: 'resize-task', noWait: true });

    const wmCalls: string[] = [];
    const failingStartDeps: PassDeps = {
      lockProvider,
      cwd: root,
      exec: async (cmd, args) => {
        const joined = `${cmd} ${args.join(' ')}`;
        if (joined.includes('wm size') || joined.includes('wm density')) {
          wmCalls.push(joined);
        }
        if (cmd === 'adb' && args.includes('getprop ro.product.device')) {
          return okResult('husky\n');
        }
        if (cmd === 'adb' && args.some((a) => a.includes('screenrecord'))) {
          return { exitCode: 1, stdout: '', stderr: 'simulated recording failure', signal: null, timedOut: false };
        }
        return okResult('');
      },
    };

    await expect(
      startPass(
        config,
        { task: 'resize-task', platform: 'android', device: 'ADB123', size: 'compact', out: outDir },
        failingStartDeps,
      ),
    ).rejects.toThrow(/simulated recording failure/);

    expect(wmCalls).toEqual([
      'adb -s ADB123 shell wm size 1080x2408',
      'adb -s ADB123 shell wm density 445',
      'adb -s ADB123 shell wm size reset',
      'adb -s ADB123 shell wm density reset',
    ]);

    // Also test restore when endPass fails while stopping recorder
    wmCalls.length = 0;
    const endFailureDeps: PassDeps = {
      lockProvider,
      cwd: root,
      exec: async (cmd, args) => {
        const joined = `${cmd} ${args.join(' ')}`;
        if (joined.includes('wm size') || joined.includes('wm density')) {
          wmCalls.push(joined);
        }
        if (cmd === 'adb' && args.includes('getprop ro.product.device')) {
          return okResult('husky\n');
        }
        return okResult('');
      },
      spawnRecorder: async () => ({ pid: 99999 }),
      stopProcess: async () => {
        throw new Error('stop recorder exploded');
      },
    };

    process.env.REX_MOBILE_AVCC_URL = 'http://127.0.0.1:3999/helper/ADB123/stream.avcc';
    await startPass(
      config,
      { task: 'resize-task', platform: 'android', device: 'ADB123', size: 'compact', out: outDir },
      endFailureDeps,
    );

    await expect(endPass(config, { task: 'resize-task' }, endFailureDeps)).rejects.toThrow(
      /stop recorder exploded/,
    );
    expect(wmCalls).toEqual([
      'adb -s ADB123 shell wm size 1080x2408',
      'adb -s ADB123 shell wm density 445',
      'adb -s ADB123 shell wm size reset',
      'adb -s ADB123 shell wm density reset',
    ]);
  });

  it('falls back to adb screenrecord when no AVCC preview is active', async () => {
    const root = await makeTempDir();
    const lockDir = path.join(root, 'locks');
    const outDir = path.join(root, 'evidence');
    await mkdir(lockDir, { recursive: true });
    const config = await makeConfig(lockDir);
    const lockProvider = createLockProvider(config);
    await lockProvider.acquire({ target: 'husky', holder: 'fallback-task', noWait: true });

    const adbCalls: string[] = [];
    const deps: PassDeps = {
      lockProvider,
      cwd: root,
      exec: async (cmd, args) => {
        const joined = `${cmd} ${args.join(' ')}`;
        adbCalls.push(joined);
        if (args.includes('getprop ro.product.device')) {
          return okResult('husky\n');
        }
        if (args.includes('ls /sdcard/rex-mobile-pass-*.mp4')) {
          return okResult('/sdcard/rex-mobile-pass-0.mp4\n');
        }
        if (args.includes('pull')) {
          const localPath = args[args.length - 1]!;
          await writeFile(localPath, Buffer.from('pulled-mp4'));
          return okResult('');
        }
        return okResult('');
      },
    };

    const state = await startPass(
      config,
      { task: 'fallback-task', platform: 'android', device: 'ADB123', out: outDir },
      deps,
    );
    expect(state.avcc_url).toBeUndefined();
    expect(adbCalls.some((c) => c.includes('screenrecord --time-limit 180'))).toBe(true);

    const manifest = await endPass(config, { task: 'fallback-task' }, deps);
    expect(manifest.recordings).toEqual(['recording-0.mp4']);
    expect(adbCalls.some((c) => c.includes('adb -s ADB123 pull /sdcard/rex-mobile-pass-0.mp4'))).toBe(
      true,
    );
  });

  it('enforces lock, blockedDevices, and allowedAvds guards', async () => {
    const root = await makeTempDir();
    const lockDir = path.join(root, 'locks');
    const outDir = path.join(root, 'evidence');
    await mkdir(lockDir, { recursive: true });
    const config = await makeConfig(lockDir);
    const lockProvider = createLockProvider(config);

    // Blocked personal device rejected without --owner-approved
    await expect(
      startPass(
        config,
        { task: 't1', platform: 'android', device: 'ADB-GRIZZLY', out: outDir, allowUnlocked: true },
        {
          lockProvider,
          exec: async (_cmd, args) =>
            args.includes('getprop ro.product.device') ? okResult('grizzly\n') : okResult(''),
        },
      ),
    ).rejects.toThrow(/blockedDevices/);

    // Wrong emulator AVD rejected
    await expect(
      startPass(
        config,
        { task: 't1', platform: 'android', device: 'emulator-5554', out: outDir, allowUnlocked: true },
        {
          lockProvider,
          exec: async (_cmd, args) => {
            if (args.includes('getprop ro.product.device')) return okResult('emu64a\n');
            if (args.includes('avd')) return okResult('other-project-avd\nOK\n');
            return okResult('');
          },
        },
      ),
    ).rejects.toThrow(/allowedAvds/);

    // Unlocked device rejected without --allow-unlocked
    await expect(
      startPass(
        config,
        { task: 't1', platform: 'android', device: 'ADB123', out: outDir },
        {
          lockProvider,
          exec: async (_cmd, args) =>
            args.includes('getprop ro.product.device') ? okResult('husky\n') : okResult(''),
        },
      ),
    ).rejects.toThrow(/Pass lock check failed/);
  });

  it('wires pass CLI commands via registerPassCommand', async () => {
    const root = await makeTempDir();
    const lockDir = path.join(root, 'locks');
    const outDir = path.join(root, 'cli-evidence');
    await mkdir(lockDir, { recursive: true });
    process.env.REX_MOBILE_LOCK_DIR = lockDir;
    process.env.REX_MOBILE_STATE_DIR = lockDir;

    const program = new Command();
    program.option('--config <path>');
    registerPassCommand(program, { createLockProvider });

    await program.parseAsync(
      [
        'pass',
        'start',
        'cli-pass',
        'ios',
        'SIM-UDID-1',
        '--out',
        outDir,
        '--no-record',
        '--allow-unlocked',
      ],
      { from: 'user' },
    );
    await program.parseAsync(['pass', 'note', 'cli-pass', 'CLI check ok', '--out', outDir], {
      from: 'user',
    });
    await program.parseAsync(['pass', 'end', 'cli-pass', '--out', outDir], { from: 'user' });

    const manifest = JSON.parse(await readFile(path.join(outDir, 'pass.json'), 'utf8'));
    expect(manifest.task).toBe('cli-pass');
    expect(manifest.notes).toEqual(['CLI check ok']);
  });

  it('runs ios.spinCheck on endPass and fails if spins or missing recordings are detected', async () => {
    const root = await makeTempDir();
    const lockDir = path.join(root, 'locks');
    const outDir = path.join(root, 'spin-evidence');
    await mkdir(lockDir, { recursive: true });
    const config = await makeConfig(lockDir, {
      ios: {
        bundleId: 'com.example.app',
        spinCheck: {
          subsystem: 'com.example.app',
          category: 'Performance',
          message: 'Main thread spinning',
        },
      },
    });
    const lockProvider = createLockProvider(config);

    await startPass(
      config,
      { task: 'spin-task', platform: 'ios', device: 'SIM-1', out: outDir, noRecord: true, allowUnlocked: true },
      {
        lockProvider,
        cwd: root,
        exec: async () => okResult(''),
      },
    );

    await expect(
      endPass(
        config,
        { task: 'spin-task', out: outDir },
        {
          lockProvider,
          cwd: root,
          exec: async (cmd, args) => {
            if (cmd === 'xcrun' && args.includes('log')) {
              return okResult('2026-11-28 16:00:01 Main thread spinning for 2.1s\n');
            }
            return okResult('');
          },
        },
      ),
    ).rejects.toThrow(/main-thread spin/);

    const passJson = JSON.parse(await readFile(path.join(outDir, 'pass.json'), 'utf8'));
    expect(passJson.main_thread_spins).toEqual(['2026-11-28 16:00:01 Main thread spinning for 2.1s']);
  });

  it('auto-detects a booted iOS Simulator and an eligible connected Android device when omitted', async () => {
    const root = await makeTempDir();
    const lockDir = path.join(root, 'locks');
    await mkdir(lockDir, { recursive: true });
    const config = await makeConfig(lockDir);
    const lockProvider = createLockProvider(config);

    // iOS: picks the booted simulator automatically with no device arg and no defaultSimulator
    const iosState = await startPass(
      config,
      { task: 'auto-ios', platform: 'ios', out: path.join(root, 'ios-ev'), noRecord: true, allowUnlocked: true },
      {
        lockProvider,
        cwd: root,
        exec: async () => okResult(''),
        discoverIosSimulators: async () => [
          { udid: 'SIM-OFF', name: 'iPhone 16', state: 'Shutdown', runtime: 'iOS-18' },
          { udid: 'SIM-BOOTED', name: 'iPhone 16 Pro', state: 'Booted', runtime: 'iOS-18' },
        ],
      },
    );
    expect(iosState.device).toBe('SIM-BOOTED');
    await endPass(config, { task: 'auto-ios' }, { lockProvider, cwd: root, exec: async () => okResult('') });

    // Android: skips blocked personal device and picks the eligible connected phone
    const androidState = await startPass(
      config,
      { task: 'auto-android', platform: 'android', out: path.join(root, 'and-ev'), noRecord: true, allowUnlocked: true },
      {
        lockProvider,
        cwd: root,
        exec: async (_cmd, args) => {
          if (args.includes('getprop ro.product.device')) return okResult('husky\n');
          return okResult('');
        },
        discoverAndroidDevices: async () => [
          { serial: 'PERSONAL1', codename: 'grizzly', model: 'Pixel_11', kind: 'phone', connection: 'usb' },
          { serial: 'EMU-OTHER', codename: 'emu64a', model: 'sdk', kind: 'emulator', connection: 'emulator', avdName: 'other-avd' },
          { serial: 'HUSKY123', codename: 'husky', model: 'Pixel_8_Pro', kind: 'phone', connection: 'usb' },
        ],
      },
    );
    expect(androidState.device).toBe('HUSKY123');
    await endPass(config, { task: 'auto-android' }, { lockProvider, cwd: root, exec: async () => okResult('') });
  });
});
