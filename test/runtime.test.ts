import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerStartCommand } from '../src/commands/start.js';
import { getPreviewStatus, registerStatusCommand } from '../src/commands/status.js';
import { registerStopCommand, stopPreviews } from '../src/commands/stop.js';
import { detectProject } from '../src/config/detect.js';
import { resolveConfig } from '../src/config/schema.js';
import { discoverAndroidDevices, startAndroidPreview } from '../src/runtime/android.js';
import {
  discoverIosSimulators,
  loadPreviewStates,
  startIosPreview,
} from '../src/runtime/ios.js';
import type {
  CommandDeps,
  LockCheckResult,
  LockProvider,
  LockStatus,
  RexMobileConfig,
  ViewportOpenOptions,
  ViewportOpenResult,
} from '../src/types.js';
import { isPidAlive } from '../src/util/exec.js';
import { getIosSlotPort } from '../src/util/ports.js';

const ENV_KEYS = [
  'PATH',
  'REX_MOBILE_IOS_BASE_PORT',
  'REX_MOBILE_ANDROID_PORT',
  'REX_MOBILE_LOCK_DIR',
  'REX_MOBILE_STATE_DIR',
  'FAKE_ADB_SERIAL',
  'FAKE_ADB_CODENAME',
  'FAKE_ADB_AVD',
  'FAKE_ADB_PIDOF_SCREENRECORD',
] as const;

async function getFreePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to get free port')));
        return;
      }
      const { port } = addr;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function createFakeLockProvider(opts?: {
  heldSlots?: Record<string, number[]>;
  heldDevices?: Record<string, string>;
}): LockProvider {
  const heldSlots = opts?.heldSlots ?? {};
  const heldDevices = opts?.heldDevices ?? {};

  const statusEntry = (target: string, holder: string | null): LockStatus => ({
    target,
    locked: holder !== null,
    holder,
    heldSeconds: holder ? 5 : 0,
    ttlSeconds: 600,
    remainingSeconds: holder ? 595 : null,
    expired: false,
    waiters: [],
  });

  return {
    kind: 'builtin',
    async acquire(a) {
      return { target: a.target, holder: a.holder, acquired: true, ttlMinutes: 10 };
    },
    async release() {
      return true;
    },
    async renew() {
      return true;
    },
    async check(target: string, holder: string): Promise<LockCheckResult> {
      const owner = heldDevices[target];
      return owner === holder
        ? { ok: true, target, holder }
        : {
            ok: false,
            target,
            holder,
            reason: owner ? `locked by ${owner}` : 'unlocked',
          };
    },
    async status(target: string): Promise<LockStatus> {
      return statusEntry(target, heldDevices[target] ?? null);
    },
    async acquireSlot(a) {
      return { target: 'mac-devices-1', holder: a.holder, acquired: true, slots: [1], ttlMinutes: 10 };
    },
    async releaseSlot() {
      return true;
    },
    async renewSlot() {
      return true;
    },
    async checkSlot(holder: string): Promise<LockCheckResult> {
      const slots = heldSlots[holder];
      if (slots && slots.length > 0) {
        return { ok: true, target: `mac-devices-${slots[0]}`, holder, slots };
      }
      return { ok: false, target: 'mac-devices', holder, reason: 'unlocked' };
    },
    async slotsOf(holder: string): Promise<number[]> {
      return heldSlots[holder] ?? [];
    },
    async slotStatus(): Promise<LockStatus[]> {
      return [1, 2, 3].map((slot) => {
        const entry = Object.entries(heldSlots).find(([, s]) => s.includes(slot));
        return statusEntry(`mac-devices-${slot}`, entry ? entry[0] : null);
      });
    },
  };
}

const FAKE_SERVE_SIM = `#!/usr/bin/env node
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const callsFile = path.join(process.env.REX_MOBILE_STATE_DIR || '.', 'calls.log');
fs.appendFileSync(callsFile, 'serve-sim ' + process.argv.slice(2).join(' ') + ' BUFFER=' + (process.env.SERVE_SIM_BUFFER || '') + '\\n');
if (process.argv.includes('--version')) { console.log('0.1.49'); process.exit(0); }
if (process.argv.includes('--kill')) { console.log('killed'); process.exit(0); }
const portIdx = process.argv.indexOf('--port');
const port = portIdx !== -1 ? Number(process.argv[portIdx + 1]) : 3200;
const srv = http.createServer((_req, res) => { res.writeHead(200); res.end('ok'); });
srv.listen(port, '127.0.0.1');
process.on('SIGTERM', () => srv.close(() => process.exit(0)));
`;

const FAKE_SERVE_AVD = `#!/usr/bin/env node
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const callsFile = path.join(process.env.REX_MOBILE_STATE_DIR || '.', 'calls.log');
fs.appendFileSync(callsFile, 'serve-avd ' + process.argv.slice(2).join(' ') + '\\n');
if (process.argv.includes('--version')) { console.log('0.1.3'); process.exit(0); }
if (process.argv.includes('--kill')) { console.log('killed'); process.exit(0); }
const portIdx = process.argv.indexOf('--port');
const port = portIdx !== -1 ? Number(process.argv[portIdx + 1]) : 3210;
const srv = http.createServer((_req, res) => { res.writeHead(200); res.end('ok'); });
srv.listen(port, '127.0.0.1');
process.on('SIGTERM', () => srv.close(() => process.exit(0)));
`;

const FAKE_XCRUN = `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('xcrun version 70'); process.exit(0); }
if (process.argv[2] === 'simctl' && process.argv[3] === 'list') {
  console.log(JSON.stringify({
    devices: {
      'com.apple.CoreSimulator.SimRuntime.iOS-27-0': [
        { name: 'Test iPhone 1', udid: 'UDID-SLOT-1', state: 'Booted', isAvailable: true },
        { name: 'Test iPhone 2', udid: 'UDID-SLOT-2', state: 'Booted', isAvailable: true },
        { name: 'Test iPhone 3', udid: 'UDID-SLOT-3', state: 'Shutdown', isAvailable: true }
      ]
    }
  }));
  process.exit(0);
}
process.exit(0);
`;

const FAKE_ADB = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const callsFile = path.join(process.env.REX_MOBILE_STATE_DIR || '.', 'adb_calls.log');
const args = process.argv.slice(2);
fs.appendFileSync(callsFile, args.join(' ') + '\\n');
const serial = process.env.FAKE_ADB_SERIAL || '3A201FDJG003KQ';
const codename = process.env.FAKE_ADB_CODENAME || 'husky';
const avd = process.env.FAKE_ADB_AVD || 'claude-pixel';
if (args[0] === 'devices' && args[1] === '-l') {
  console.log('List of devices attached');
  console.log(serial + '          device usb:1-1 product:' + codename + ' model:Pixel_Test device:' + codename);
  process.exit(0);
}
const sub = args[0] === '-s' ? args.slice(2) : args;
if (sub[0] === 'shell' && sub[1] === 'getprop') {
  const prop = sub[2];
  if (prop === 'ro.serialno') console.log(serial);
  else if (prop === 'ro.build.characteristics') console.log('phone');
  else if (prop === 'ro.product.device' || prop === 'ro.hardware') console.log(codename);
  else if (prop === 'ro.boot.qemu.avd_name') console.log(avd);
  process.exit(0);
}
if (sub[0] === 'shell' && sub[1] === 'pidof' && sub[2] === 'screenrecord') {
  if (process.env.FAKE_ADB_PIDOF_SCREENRECORD) {
    console.log(process.env.FAKE_ADB_PIDOF_SCREENRECORD);
    process.exit(0);
  }
  process.exit(1);
}
if (sub[0] === 'emu' && sub[1] === 'avd' && sub[2] === 'name') {
  console.log(avd + '\\nOK');
  process.exit(0);
}
process.exit(0);
`;

describe('runtime: iOS, Android, start/stop/status', () => {
  let tmpDir = '';
  let binDir = '';
  let origCwd = '';
  let config!: RexMobileConfig;
  const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

  beforeEach(async () => {
    origCwd = process.cwd();
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }

    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'rex-mobile-runtime-test-'));
    binDir = path.join(tmpDir, 'node_modules', '.bin');
    await mkdir(binDir, { recursive: true });

    const bins: Array<[string, string]> = [
      ['serve-sim', FAKE_SERVE_SIM],
      ['serve-avd', FAKE_SERVE_AVD],
      ['xcrun', FAKE_XCRUN],
      ['adb', FAKE_ADB],
    ];
    for (const [name, content] of bins) {
      const p = path.join(binDir, name);
      await writeFile(p, content, 'utf8');
      await chmod(p, 0o755);
    }

    process.chdir(tmpDir);
    process.env.PATH = `${binDir}:${savedEnv.PATH ?? '/usr/bin:/bin'}`;
    process.env.REX_MOBILE_LOCK_DIR = tmpDir;
    process.env.REX_MOBILE_STATE_DIR = tmpDir;

    const detected = await detectProject(tmpDir);
    config = resolveConfig(
      {
        ios: {
          basePort: 3200,
          slots: 3,
          slotSimulators: ['Test iPhone 1', 'Test iPhone 2', 'Test iPhone 3'],
        },
        android: {
          port: 3210,
          defaultDevice: 'husky',
          blockedDevices: ['grizzly'],
          allowedAvds: ['claude-pixel'],
          codec: 'auto',
        },
        locks: {
          dir: tmpDir,
          namedLocks: ['husky'],
        },
      },
      detected,
    );
  });

  afterEach(async () => {
    await stopPreviews(config, { all: true }).catch(() => {});
    process.chdir(origCwd);
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
    if (tmpDir) {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('discovers iOS simulators, enforces slot locks, maps slot->port with ephemeral overrides, and stops cleanly', async () => {
    const sims = await discoverIosSimulators();
    expect(sims).toHaveLength(3);
    expect(sims[1]).toMatchObject({ name: 'Test iPhone 2', udid: 'UDID-SLOT-2', state: 'Booted' });

    const basePort = (await getFreePort()) - 2;
    process.env.REX_MOBILE_IOS_BASE_PORT = String(basePort);
    expect(getIosSlotPort(2, config.ios.basePort)).toBe(basePort + 2);
    expect(getIosSlotPort(null, config.ios.basePort)).toBe(basePort);

    const unlockedLocks = createFakeLockProvider();
    await expect(
      startIosPreview(config, unlockedLocks, { holder: 'task-1', noWait: true }),
    ).rejects.toThrow(/does not hold an iOS Simulator slot/);

    const slotLocks = createFakeLockProvider({ heldSlots: { 'task-2': [2] } });
    const state = await startIosPreview(config, slotLocks, {
      holder: 'task-2',
      buffer: true,
      theme: 'dark',
    });

    expect(state.slot).toBe(2);
    expect(state.port).toBe(basePort + 2);
    expect(state.device).toBe('UDID-SLOT-2');
    expect(state.buffer).toBe(true);
    expect(state.url).toBe(`http://127.0.0.1:${basePort + 2}`);
    expect(isPidAlive(state.pid)).toBe(true);

    const calls = await readFile(path.join(tmpDir, 'calls.log'), 'utf8');
    expect(calls).toContain(
      `serve-sim UDID-SLOT-2 --port ${basePort + 2} --fit --theme dark BUFFER=1`,
    );
    expect(calls).not.toContain('--detach');

    const stateFile = path.join(tmpDir, 'rex-mobile-preview-ios-task-2.json');
    expect(existsSync(stateFile)).toBe(true);

    const statusBefore = await getPreviewStatus(config, slotLocks);
    expect(statusBefore.previews).toHaveLength(1);
    expect(statusBefore.previews[0]?.alive).toBe(true);

    const stopMessages = await stopPreviews(config, { platform: 'ios', holder: 'task-2' });
    expect(stopMessages[0]).toContain('stopped');
    expect(isPidAlive(state.pid)).toBe(false);
    expect(existsSync(stateFile)).toBe(false);

    const postCalls = await readFile(path.join(tmpDir, 'calls.log'), 'utf8');
    expect(postCalls).toContain('serve-sim --kill UDID-SLOT-2');

    // Ad-hoc unlocked iOS preview maps to basePort with slot: null
    const adhocState = await startIosPreview(config, unlockedLocks, {
      allowUnlocked: true,
    });
    expect(adhocState.holder).toBe('adhoc');
    expect(adhocState.slot).toBeNull();
    expect(adhocState.port).toBe(basePort);
    await stopPreviews(config, { platform: 'ios', holder: 'adhoc' });
  });

  it('rejects blockedDevices unless --owner-approved and approves with --owner-approved', async () => {
    process.env.FAKE_ADB_SERIAL = 'GRIZZLY123';
    process.env.FAKE_ADB_CODENAME = 'grizzly';
    const port = await getFreePort();
    process.env.REX_MOBILE_ANDROID_PORT = String(port);

    const locks = createFakeLockProvider({ heldDevices: { grizzly: 'task-g' } });

    await expect(
      startAndroidPreview(config, locks, {
        holder: 'task-g',
        device: 'grizzly',
        noWait: true,
      }),
    ).rejects.toThrow(/--owner-approved/);

    const approved = await startAndroidPreview(config, locks, {
      holder: 'task-g',
      device: 'grizzly',
      ownerApproved: true,
    });
    expect(approved.device).toBe('GRIZZLY123');
    expect(approved.codename).toBe('grizzly');
    expect(approved.port).toBe(port);
  });

  it('enforces allowedAvds on emulators and accepts matching AVDs', async () => {
    process.env.FAKE_ADB_SERIAL = 'emulator-5556';
    process.env.FAKE_ADB_CODENAME = 'emu64a';
    process.env.FAKE_ADB_AVD = 'other-project-pixel';
    const port = await getFreePort();
    process.env.REX_MOBILE_ANDROID_PORT = String(port);

    const locks = createFakeLockProvider({ heldSlots: { 'task-e': [1] } });

    await expect(
      startAndroidPreview(config, locks, {
        holder: 'task-e',
        device: 'emulator-5556',
        noWait: true,
      }),
    ).rejects.toThrow(/other-project-pixel/);

    process.env.FAKE_ADB_AVD = 'claude-pixel';
    const discovered = await discoverAndroidDevices();
    expect(discovered[0]).toMatchObject({
      serial: 'emulator-5556',
      kind: 'emulator',
      avdName: 'claude-pixel',
    });

    const state = await startAndroidPreview(config, locks, {
      holder: 'task-e',
      device: 'emulator-5556',
    });
    expect(state.avd).toBe('claude-pixel');
    expect(state.avcc_url).toBe(`http://127.0.0.1:${port}/helper/emulator-5556/stream.avcc`);
  });

  it('defaults Android to --codec auto and guards against ui-pass and active screenrecord collisions', async () => {
    const port = await getFreePort();
    process.env.REX_MOBILE_ANDROID_PORT = String(port);
    const locks = createFakeLockProvider({ heldDevices: { husky: 'task-h' } });

    const state = await startAndroidPreview(config, locks, {
      holder: 'task-h',
      device: 'husky',
    });
    expect(state.codec).toBe('auto');
    expect(state.avcc_url).toBe(`http://127.0.0.1:${port}/helper/3A201FDJG003KQ/stream.avcc`);
    const calls = await readFile(path.join(tmpDir, 'calls.log'), 'utf8');
    expect(calls).toContain(`serve-avd 3A201FDJG003KQ --port ${port} --codec auto`);
    expect(calls).not.toContain('--detach');

    await stopPreviews(config, { platform: 'android', holder: 'task-h' });

    // 1. Guard: pass state file without avcc_recorder blocks --codec auto
    const passFile = path.join(tmpDir, 'rex-mobile-pass-task-h.json');
    await writeFile(passFile, JSON.stringify({ task: 'task-h' }));
    await expect(
      startAndroidPreview(config, locks, {
        holder: 'task-h',
        device: 'husky',
        noWait: true,
      }),
    ).rejects.toThrow(/stream\.avcc/);

    // Explicit --codec mjpeg bypasses screenrecord collision
    const mjpegState = await startAndroidPreview(config, locks, {
      holder: 'task-h',
      device: 'husky',
      codec: 'mjpeg',
    });
    expect(mjpegState.codec).toBe('mjpeg');
    await stopPreviews(config, { platform: 'android', holder: 'task-h' });

    // If avcc_recorder is present, --codec auto is allowed
    await writeFile(passFile, JSON.stringify({ task: 'task-h', avcc_recorder: 12345 }));
    const allowedState = await startAndroidPreview(config, locks, {
      holder: 'task-h',
      device: 'husky',
    });
    expect(allowedState.codec).toBe('auto');
    await stopPreviews(config, { platform: 'android', holder: 'task-h' });
    await rm(passFile);

    // 1b. Guard: camper-ui-pass-<holder>.json without avcc_recorder also blocks --codec auto
    const camperPassFile = path.join(tmpDir, 'camper-ui-pass-task-h.json');
    await writeFile(camperPassFile, JSON.stringify({ task: 'task-h' }));
    await expect(
      startAndroidPreview(config, locks, {
        holder: 'task-h',
        device: 'husky',
        noWait: true,
      }),
    ).rejects.toThrow(/stream\.avcc/);
    await rm(camperPassFile);

    // 2. Guard: active on-device screenrecord blocks --codec auto
    process.env.FAKE_ADB_PIDOF_SCREENRECORD = '9876';
    await expect(
      startAndroidPreview(config, locks, {
        holder: 'task-h',
        device: 'husky',
        noWait: true,
      }),
    ).rejects.toThrow(/screenrecord is already active/);
  });

  it('wires start both --open --tabs, status --json, and stop CLI commands', async () => {
    const iosBasePort = (await getFreePort()) - 1;
    const androidPort = await getFreePort();
    process.env.REX_MOBILE_IOS_BASE_PORT = String(iosBasePort);
    process.env.REX_MOBILE_ANDROID_PORT = String(androidPort);

    const cwd = await mkdtemp(path.join(tmpDir, 'proj-'));
    await writeFile(
      path.join(cwd, '.rex-mobile.json'),
      JSON.stringify({
        ios: {
          basePort: iosBasePort,
          slots: 3,
          slotSimulators: ['Test iPhone 1', 'Test iPhone 2', 'Test iPhone 3'],
        },
        android: {
          port: androidPort,
          defaultDevice: 'husky',
          blockedDevices: ['grizzly'],
          allowedAvds: ['claude-pixel'],
          codec: 'auto',
        },
        locks: {
          dir: tmpDir,
          namedLocks: ['husky'],
        },
      }),
    );

    const locks = createFakeLockProvider({
      heldSlots: { 'task-both': [1] },
      heldDevices: { husky: 'task-both' },
    });

    const viewportCalls: ViewportOpenOptions[] = [];
    const deps: CommandDeps = {
      createLockProvider: () => locks,
      openViewport: async (_cfg, opts): Promise<ViewportOpenResult> => {
        viewportCalls.push(opts);
        return { method: opts.newTab ? 'terminal-browser-tab' : 'rex-split', url: opts.url };
      },
    };

    const origCwd = process.cwd();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    process.chdir(cwd);
    try {
      const program = new Command();
      registerStartCommand(program, deps);
      registerStatusCommand(program, deps);
      registerStopCommand(program, deps);

      await program.parseAsync([
        'node',
        'rex-mobile',
        'start',
        'both',
        '--holder',
        'task-both',
        '--open',
        '--tabs',
      ]);

      expect(viewportCalls).toHaveLength(2);
      expect(viewportCalls[0]).toMatchObject({
        url: `http://127.0.0.1:${iosBasePort + 1}`,
        newTab: false,
      });
      expect(viewportCalls[1]).toMatchObject({
        url: `http://127.0.0.1:${androidPort}`,
        newTab: true,
      });

      const states = await loadPreviewStates(tmpDir, { holder: 'task-both' });
      expect(states).toHaveLength(2);
      expect(states.every((s) => s.alive)).toBe(true);

      logSpy.mockClear();
      await program.parseAsync(['node', 'rex-mobile', 'status', '--json']);
      const statusJson = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
        previews: Array<{ platform: string; alive: boolean }>;
        simSlots: LockStatus[];
        locks: LockStatus[];
      };
      expect(statusJson.previews).toHaveLength(2);
      expect(statusJson.previews.every((p) => p.alive)).toBe(true);
      expect(statusJson.simSlots).toHaveLength(3);
      expect(statusJson.locks[0]?.holder).toBe('task-both');

      await program.parseAsync(['node', 'rex-mobile', 'stop', 'all', '--holder', 'task-both']);
      const afterStop = await loadPreviewStates(tmpDir, { holder: 'task-both' });
      expect(afterStop).toHaveLength(0);
    } finally {
      process.chdir(origCwd);
      logSpy.mockRestore();
    }
  });
});
