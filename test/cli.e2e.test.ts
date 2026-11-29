import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  AVCC_TAG_DELTA,
  AVCC_TAG_DESCRIPTION,
  AVCC_TAG_KEYFRAME,
  AVCC_TAG_SEED,
  exec,
  resolveBinary,
} from '../src/sdk.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_CLI = path.join(REPO_ROOT, 'dist', 'cli.js');
const DIST_SDK = path.join(REPO_ROOT, 'dist', 'sdk.js');

function wrapAvccEnvelope(tag: number, payload: Buffer): Buffer {
  const header = Buffer.allocUnsafe(5);
  header.writeUInt32BE(payload.length + 1, 0);
  header.writeUInt8(tag, 4);
  return Buffer.concat([header, payload]);
}

function buildAvccDescription(sps: Buffer, pps: Buffer): Buffer {
  const spsLen = Buffer.allocUnsafe(2);
  spsLen.writeUInt16BE(sps.length, 0);
  const ppsLen = Buffer.allocUnsafe(2);
  ppsLen.writeUInt16BE(pps.length, 0);
  return Buffer.concat([
    Buffer.from([1, sps[1] ?? 0x42, sps[2] ?? 0xe0, sps[3] ?? 0x1e, 0xff, 0xe1]),
    spsLen,
    sps,
    Buffer.from([1]),
    ppsLen,
    pps,
  ]);
}

function avccLengthPrefixed(nals: Buffer[]): Buffer {
  const parts: Buffer[] = [];
  for (const nal of nals) {
    const lenBuf = Buffer.allocUnsafe(4);
    lenBuf.writeUInt32BE(nal.length, 0);
    parts.push(lenBuf, nal);
  }
  return Buffer.concat(parts);
}

function splitAnnexBNals(annexB: Buffer): Buffer[] {
  const nals: Buffer[] = [];
  let i = 0;
  let start = -1;
  while (i < annexB.length - 2) {
    if (annexB[i] === 0 && annexB[i + 1] === 0 && annexB[i + 2] === 1) {
      const sc = i > 0 && annexB[i - 1] === 0 ? i - 1 : i;
      if (start >= 0 && sc > start) {
        nals.push(annexB.subarray(start, sc));
      }
      start = i + 3;
      i += 3;
    } else {
      i += 1;
    }
  }
  if (start >= 0 && annexB.length > start) {
    nals.push(annexB.subarray(start));
  }
  return nals;
}

function annexBToAvccEnvelopes(annexB: Buffer): {
  headerEnvelopes: Buffer;
  frameEnvelopes: Buffer[];
} {
  const nals = splitAnnexBNals(annexB);
  let sps: Buffer | null = null;
  let pps: Buffer | null = null;
  let descSent = false;
  const headerParts: Buffer[] = [wrapAvccEnvelope(AVCC_TAG_SEED, Buffer.from('seed-png'))];
  const frameEnvelopes: Buffer[] = [];

  for (const nal of nals) {
    const nalType = (nal[0] ?? 0) & 0x1f;
    if (nalType === 7) {
      sps = nal;
    } else if (nalType === 8) {
      pps = nal;
    } else if (nalType === 5 || nalType === 1) {
      if (sps && pps && !descSent) {
        headerParts.push(
          wrapAvccEnvelope(AVCC_TAG_DESCRIPTION, buildAvccDescription(sps, pps)),
        );
        descSent = true;
      }
      const tag = nalType === 5 ? AVCC_TAG_KEYFRAME : AVCC_TAG_DELTA;
      frameEnvelopes.push(wrapAvccEnvelope(tag, avccLengthPrefixed([nal])));
    }
  }

  return {
    headerEnvelopes: Buffer.concat(headerParts),
    frameEnvelopes,
  };
}

describe('CLI & SDK end-to-end', () => {
  const tempDirs: string[] = [];
  const servers: http.Server[] = [];

  beforeAll(() => {
    expect(existsSync(DIST_CLI), 'dist/cli.js must be built before running e2e tests').toBe(true);
    expect(existsSync(DIST_SDK), 'dist/sdk.js must be built before running e2e tests').toBe(true);
  });

  afterEach(async () => {
    while (servers.length > 0) {
      const srv = servers.pop();
      if (srv) {
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  async function makeTempDir(prefix = 'rex-mobile-e2e-'): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  async function runCli(
    args: string[],
    opts: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number },
  ) {
    return exec(process.execPath, [DIST_CLI, ...args], {
      cwd: opts.cwd,
      env: opts.env,
      timeoutMs: opts.timeoutMs ?? 20_000,
    });
  }

  function makeIsolatedEnv(
    root: string,
    extraEnv: Record<string, string | undefined> = {},
  ): NodeJS.ProcessEnv {
    const lockDir = path.join(root, 'locks');
    const stateDir = path.join(root, 'state');
    const homeDir = path.join(root, 'home');
    return {
      ...process.env,
      HOME: homeDir,
      REX_MOBILE_LOCK_DIR: lockDir,
      REX_MOBILE_STATE_DIR: stateDir,
      REX_MOBILE_LOCK_POLL_MS: '50',
      ...extraEnv,
    };
  }

  it('prints --version and --help listing all 12 subcommands', async () => {
    const root = await makeTempDir();
    const env = makeIsolatedEnv(root);

    const verRes = await runCli(['--version'], { cwd: root, env });
    expect(verRes.exitCode).toBe(0);
    expect(verRes.stdout.trim()).toBe('0.3.1');

    const helpRes = await runCli(['--help'], { cwd: root, env });
    expect(helpRes.exitCode).toBe(0);
    for (const sub of [
      'init',
      'doctor',
      'workspace',
      'lock',
      'start',
      'stop',
      'status',
      'open',
      'record',
      'pass',
      'skill',
      'mcp',
    ]) {
      expect(helpRes.stdout).toMatch(new RegExp(`\\b${sub}\\b`));
    }
  });

  it('runs doctor --json, init --no-skills --json, and status --json cleanly in isolation', async () => {
    const root = await makeTempDir();
    const projectDir = path.join(root, 'app');
    const binDir = path.join(root, 'bin');
    await mkdir(projectDir, { recursive: true });
    await mkdir(binDir, { recursive: true });
    await mkdir(path.join(root, 'locks'), { recursive: true });
    await mkdir(path.join(root, 'state'), { recursive: true });

    await writeFile(
      path.join(projectDir, 'package.json'),
      JSON.stringify({ name: 'e2e-expo-app', dependencies: { expo: '^52.0.0' } }),
      'utf8',
    );

    // Ensure serve-sim/serve-avd/ffmpeg mocks exist if not on Linux CI or PATH, while still letting real ffmpeg/serve-avd work
    const realFfmpeg = await resolveBinary('ffmpeg');
    if (!realFfmpeg) {
      const mockFfmpeg = path.join(binDir, 'ffmpeg');
      await writeFile(mockFfmpeg, '#!/bin/sh\necho "ffmpeg version 7.0"\n', 'utf8');
      await chmod(mockFfmpeg, 0o755);
    }
    if (process.platform === 'darwin') {
      const realServeSim = await resolveBinary('serve-sim');
      if (!realServeSim) {
        const mockServeSim = path.join(binDir, 'serve-sim');
        await writeFile(mockServeSim, '#!/bin/sh\necho "0.1.49"\n', 'utf8');
        await chmod(mockServeSim, 0o755);
      }
    }

    const env = makeIsolatedEnv(root, {
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
    });

    const docRes = await runCli(['doctor', '--json'], { cwd: projectDir, env });
    expect(docRes.exitCode).toBe(0);
    const docJson = JSON.parse(docRes.stdout) as {
      ok: boolean;
      control_plane_ok: boolean;
      tools: Record<string, { installed: boolean }>;
    };
    expect(docJson.control_plane_ok).toBe(true);
    expect(docJson.ok).toBe(true);
    expect(docJson.tools['serve-avd']?.installed).toBe(true);
    expect(docJson.tools.ffmpeg?.installed).toBe(true);

    const initRes = await runCli(['init', '--no-skills', '--json', '--cwd', projectDir], {
      cwd: projectDir,
      env,
    });
    expect(initRes.exitCode).toBe(0);
    const configPath = path.join(projectDir, '.rex-mobile.json');
    expect(existsSync(configPath)).toBe(true);
    const writtenConfig = JSON.parse(await readFile(configPath, 'utf8')) as {
      projectType: string;
      sessionName: string;
    };
    expect(writtenConfig.projectType).toBe('expo');
    expect(writtenConfig.sessionName).toBe('e2e-expo-app');

    const statusRes = await runCli(['status', '--json'], { cwd: projectDir, env });
    expect(statusRes.exitCode).toBe(0);
    const statusJson = JSON.parse(statusRes.stdout) as {
      previews: unknown[];
      simSlots: Array<{ target: string; locked: boolean }>;
      locks: unknown[];
    };
    expect(statusJson.previews).toEqual([]);
    expect(statusJson.simSlots).toHaveLength(3);
    expect(statusJson.simSlots.every((s) => !s.locked)).toBe(true);

    // Verify global --config works both before and after subcommand
    const customCfgPath = path.join(root, 'custom-config.json');
    await writeFile(
      customCfgPath,
      JSON.stringify({
        locks: {
          provider: 'builtin',
          simSlots: 2,
          namedLocks: ['pixel-9', 'build-android'],
        },
      }),
      'utf8',
    );

    for (const args of [
      ['--config', customCfgPath, 'status', '--json'],
      ['status', '--config', customCfgPath, '--json'],
    ]) {
      const cfgRes = await runCli(args, { cwd: projectDir, env });
      expect(cfgRes.exitCode).toBe(0);
      const cfgJson = JSON.parse(cfgRes.stdout) as {
        simSlots: Array<{ target: string }>;
        locks: Array<{ target: string; locked: boolean }>;
      };
      expect(cfgJson.simSlots.map((s) => s.target)).toEqual(['mac-devices-1', 'mac-devices-2']);
      expect(cfgJson.locks.map((l) => l.target)).toEqual(['pixel-9', 'build-android']);
    }
  });

  it('exercises lock take/check/status/renew/release and lock slot take/of/release via CLI', async () => {
    const root = await makeTempDir();
    await mkdir(path.join(root, 'locks'), { recursive: true });
    await mkdir(path.join(root, 'state'), { recursive: true });
    const env = makeIsolatedEnv(root);

    const takeRes = await runCli(['lock', 'take', 'husky', 'agent-a', '--ttl', '5', '--json'], {
      cwd: root,
      env,
    });
    expect(takeRes.exitCode).toBe(0);
    expect(JSON.parse(takeRes.stdout)).toMatchObject({
      target: 'husky',
      holder: 'agent-a',
      acquired: true,
      ttlMinutes: 5,
    });

    const checkOk = await runCli(['lock', 'check', 'husky', 'agent-a', '--json'], {
      cwd: root,
      env,
    });
    expect(checkOk.exitCode).toBe(0);
    expect(JSON.parse(checkOk.stdout)).toMatchObject({ ok: true, target: 'husky', holder: 'agent-a' });

    const checkWrong = await runCli(['lock', 'check', 'husky', 'agent-b', '--json'], {
      cwd: root,
      env,
    });
    expect(checkWrong.exitCode).toBe(75);
    expect(JSON.parse(checkWrong.stdout)).toMatchObject({ ok: false });

    const statusRes = await runCli(['lock', 'status', 'husky', '--json'], { cwd: root, env });
    expect(statusRes.exitCode).toBe(0);
    expect(JSON.parse(statusRes.stdout)).toMatchObject({
      target: 'husky',
      locked: true,
      holder: 'agent-a',
    });

    const renewRes = await runCli(['lock', 'renew', 'husky', 'agent-a', '10', '--json'], {
      cwd: root,
      env,
    });
    expect(renewRes.exitCode).toBe(0);
    expect(JSON.parse(renewRes.stdout)).toMatchObject({ renewed: true });

    const releaseRes = await runCli(['lock', 'release', 'husky', 'agent-a', '--json'], {
      cwd: root,
      env,
    });
    expect(releaseRes.exitCode).toBe(0);
    expect(JSON.parse(releaseRes.stdout)).toMatchObject({ released: true });

    // Simulator slot pool
    const slotTake = await runCli(['lock', 'slot', 'take', 'sim-agent', '--no-wait', '--json'], {
      cwd: root,
      env,
    });
    expect(slotTake.exitCode).toBe(0);
    const slotTakeJson = JSON.parse(slotTake.stdout) as { acquired: boolean; slots: number[] };
    expect(slotTakeJson.acquired).toBe(true);
    expect(slotTakeJson.slots).toEqual([1]);

    const slotOf = await runCli(['lock', 'slot', 'of', 'sim-agent', '--json'], { cwd: root, env });
    expect(slotOf.exitCode).toBe(0);
    expect(JSON.parse(slotOf.stdout)).toEqual({ holder: 'sim-agent', slots: [1] });

    const slotRelease = await runCli(['lock', 'slot', 'release', 'sim-agent', '--json'], {
      cwd: root,
      env,
    });
    expect(slotRelease.exitCode).toBe(0);
    expect(JSON.parse(slotRelease.stdout)).toEqual({ holder: 'sim-agent', released: true });
  });

  it('creates 3-window / 7-block workspace --dry-run --json with mock rex on PATH', async () => {
    const root = await makeTempDir();
    const binDir = path.join(root, 'bin');
    await mkdir(binDir, { recursive: true });
    const mockRex = path.join(binDir, 'rex');
    await writeFile(
      mockRex,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'ls') {
  console.log(JSON.stringify({ sessions: [] }));
  process.exit(0);
}
if (args[0] === 'version') {
  console.log('rex 0.1.0');
  process.exit(0);
}
process.exit(0);
`,
      'utf8',
    );
    await chmod(mockRex, 0o755);

    const env = makeIsolatedEnv(root, {
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
    });

    const res = await runCli(
      ['workspace', 'rex-mobile-e2e-test', '--dry-run', '--json', '--cwd', root],
      { cwd: root, env },
    );
    expect(res.exitCode).toBe(0);
    const parsed = JSON.parse(res.stdout) as {
      sessionName: string;
      created: boolean;
      dryRun: boolean;
      commands: string[];
    };
    expect(parsed.sessionName).toBe('rex-mobile-e2e-test');
    expect(parsed.dryRun).toBe(true);
    expect(parsed.commands).toHaveLength(7);
    expect(parsed.commands.some((c) => c.includes('--window code'))).toBe(true);
    expect(parsed.commands.some((c) => c.includes('devices'))).toBe(true);
    expect(parsed.commands.some((c) => c.includes('monitor'))).toBe(true);
    expect(parsed.commands.some((c) => c.includes('--ratio 40'))).toBe(true);
  });

  it('runs pass start|shot|note|end via CLI spawning real record + ffmpeg and verifies MP4 with ffprobe', async () => {
    const ffmpeg = (await resolveBinary('ffmpeg'))?.path;
    const ffprobe = (await resolveBinary('ffprobe'))?.path;
    expect(ffmpeg, 'ffmpeg must be installed for e2e pass test').toBeTruthy();
    expect(ffprobe, 'ffprobe must be installed for e2e pass test').toBeTruthy();

    const rawH264 = execFileSync(ffmpeg!, [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=c=navy:s=64x64:d=0.6:r=15',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-g',
      '5',
      '-f',
      'h264',
      'pipe:1',
    ]);
    const { headerEnvelopes, frameEnvelopes } = annexBToAvccEnvelopes(rawH264);

    const srv = http.createServer((req, res) => {
      if (req.url === '/helper/ADB-E2E/stream.avcc') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.write(headerEnvelopes);
        for (const frame of frameEnvelopes) {
          res.write(frame);
        }
        // Keep stream open until pass end aborts the spawned recorder
        const keepAlive = setInterval(() => {
          if (!res.writableEnded) {
            res.write(frameEnvelopes[frameEnvelopes.length - 1]!);
          }
        }, 120);
        req.on('close', () => clearInterval(keepAlive));
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    servers.push(srv);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to bind mock AVCC server');
    }
    const avccUrl = `http://127.0.0.1:${addr.port}/helper/ADB-E2E/stream.avcc`;

    const root = await makeTempDir();
    const binDir = path.join(root, 'bin');
    const outDir = path.join(root, 'evidence');
    await mkdir(binDir, { recursive: true });
    await mkdir(path.join(root, 'locks'), { recursive: true });
    await mkdir(path.join(root, 'state'), { recursive: true });

    const mockAdb = path.join(binDir, 'adb');
    await writeFile(
      mockAdb,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
const joined = args.join(' ');
if (joined.includes('getprop ro.product.device')) {
  console.log('husky');
  process.exit(0);
}
if (joined.includes('exec-out screencap -p')) {
  // Minimal 1x1 PNG bytes
  process.stdout.write(Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8cfc000000301010018dd8d200000000049454e44ae426082', 'hex'));
  process.exit(0);
}
process.exit(0);
`,
      'utf8',
    );
    await chmod(mockAdb, 0o755);

    const env = makeIsolatedEnv(root, {
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      REX_MOBILE_AVCC_URL: avccUrl,
    });

    // Lock the device first
    const lockRes = await runCli(['lock', 'take', 'husky', 'e2e-pass', '--json'], {
      cwd: root,
      env,
    });
    expect(lockRes.exitCode).toBe(0);

    // Start pass (spawns detached `rex-mobile record --avcc-url ... --out ...`)
    const startRes = await runCli(
      ['pass', 'start', 'e2e-pass', 'android', 'ADB-E2E', '--out', outDir, '--json'],
      { cwd: root, env },
    );
    expect(startRes.exitCode).toBe(0);
    const startState = JSON.parse(startRes.stdout) as {
      task: string;
      avcc_url?: string;
      avcc_recorder?: number;
    };
    expect(startState.task).toBe('e2e-pass');
    expect(startState.avcc_url).toBe(avccUrl);
    expect(typeof startState.avcc_recorder).toBe('number');

    // Allow spawned recorder + ffmpeg to receive initial frames
    await new Promise((resolve) => setTimeout(resolve, 600));

    const shotRes = await runCli(
      ['pass', 'shot', 'e2e-pass', 'screen-1', '--out', outDir, '--json'],
      { cwd: root, env },
    );
    expect(shotRes.exitCode).toBe(0);
    expect(existsSync(path.join(outDir, 'screen-1.png'))).toBe(true);

    const noteRes = await runCli(
      ['pass', 'note', 'e2e-pass', 'PASS e2e flow', '--out', outDir, '--json'],
      { cwd: root, env },
    );
    expect(noteRes.exitCode).toBe(0);

    const endRes = await runCli(['pass', 'end', 'e2e-pass', '--out', outDir, '--json'], {
      cwd: root,
      env,
    });
    expect(endRes.exitCode).toBe(0);
    const manifest = JSON.parse(endRes.stdout) as {
      task: string;
      recordings: string[];
      screenshots: string[];
      notes?: string[];
    };
    expect(manifest.task).toBe('e2e-pass');
    expect(manifest.recordings).toEqual(['recording-0.mp4']);
    expect(manifest.screenshots).toEqual(['screen-1.png']);
    expect(manifest.notes).toEqual(['PASS e2e flow']);

    const passJson = JSON.parse(await readFile(path.join(outDir, 'pass.json'), 'utf8')) as {
      recordings: string[];
      ended: string;
    };
    expect(passJson.ended).toBeTruthy();
    expect(passJson.recordings).toEqual(['recording-0.mp4']);

    const stepsLog = await readFile(path.join(outDir, 'steps.log'), 'utf8');
    expect(stepsLog).toContain('shot screen-1.png');
    expect(stepsLog).toContain('note: PASS e2e flow');
    expect(stepsLog).toContain('end: 1 recording(s), 1 screenshot(s)');

    const mp4Path = path.join(outDir, 'recording-0.mp4');
    const probe = JSON.parse(
      execFileSync(ffprobe!, [
        '-v',
        'error',
        '-show_entries',
        'stream=codec_name',
        '-show_entries',
        'format=duration',
        '-of',
        'json',
        mp4Path,
      ]).toString('utf8'),
    ) as { streams: Array<{ codec_name: string }>; format: { duration: string } };
    expect(probe.streams[0]?.codec_name).toBe('h264');
    expect(Number(probe.format.duration)).toBeGreaterThan(0);
  });

  it('installs, inspects, and removes skill in an isolated temp HOME', async () => {
    const root = await makeTempDir();
    const env = makeIsolatedEnv(root);

    const setupRes = await runCli(['skill', 'setup', '--json'], { cwd: root, env });
    expect(setupRes.exitCode).toBe(0);
    const setupJson = JSON.parse(setupRes.stdout) as {
      targets: Array<{ id: string; path: string; action: string }>;
    };
    expect(setupJson.targets.map((t) => t.id)).toEqual(['claude', 'agents', 'gemini']);
    for (const target of setupJson.targets) {
      expect(target.path.startsWith(path.join(root, 'home'))).toBe(true);
      expect(existsSync(path.join(target.path, 'SKILL.md'))).toBe(true);
    }

    const statusRes = await runCli(['skill', 'status', '--json'], { cwd: root, env });
    expect(statusRes.exitCode).toBe(0);
    const statusJson = JSON.parse(statusRes.stdout) as { ok: boolean };
    expect(statusJson.ok).toBe(true);

    const removeRes = await runCli(['skill', 'remove', '--json'], { cwd: root, env });
    expect(removeRes.exitCode).toBe(0);
    const removeJson = JSON.parse(removeRes.stdout) as {
      targets: Array<{ removed: boolean }>;
    };
    expect(removeJson.targets.every((t) => t.removed)).toBe(true);

    const afterStatus = await runCli(['skill', 'status', '--json'], { cwd: root, env });
    expect(afterStatus.exitCode).toBe(0);
    expect((JSON.parse(afterStatus.stdout) as { ok: boolean }).ok).toBe(false);

    // MCP setup / status / print / remove via CLI
    const mcpSetup = await runCli(['mcp', 'setup', '--project', '--json'], { cwd: root, env });
    expect(mcpSetup.exitCode).toBe(0);
    expect(existsSync(path.join(root, '.mcp.json'))).toBe(true);

    const mcpStatus = await runCli(['mcp', 'status', '--project', '--json'], { cwd: root, env });
    expect(mcpStatus.exitCode).toBe(0);
    expect((JSON.parse(mcpStatus.stdout) as { ok: boolean }).ok).toBe(true);

    const mcpPrint = await runCli(['mcp', 'setup', '--print', '--npx'], { cwd: root, env });
    expect(mcpPrint.exitCode).toBe(0);
    expect(mcpPrint.stdout).toContain('rex-mobile-ios');
    expect(mcpPrint.stdout).toContain('[mcp_servers.rex-mobile-android]');

    const mcpRemove = await runCli(['mcp', 'remove', '--project', '--json'], { cwd: root, env });
    expect(mcpRemove.exitCode).toBe(0);
    const mcpAfter = await runCli(['mcp', 'status', '--project', '--json'], { cwd: root, env });
    expect((JSON.parse(mcpAfter.stdout) as { ok: boolean }).ok).toBe(false);
  });

  it('exports full programmatic SDK from dist/sdk.js without side effects', async () => {
    const sdk = (await import(pathToFileURL(DIST_SDK).href)) as Record<string, unknown>;

    const expectedFunctionsAndClasses = [
      'ExecError',
      'exec',
      'resolveBinary',
      'loadConfig',
      'resolveConfig',
      'detectProject',
      'createLockProvider',
      'BuiltinLockProvider',
      'IosMcpServer',
      'discoverIosSimulators',
      'startIosPreview',
      'stopIosPreview',
      'stopPreview',
      'loadPreviewStates',
      'discoverAndroidDevices',
      'startAndroidPreview',
      'stopAndroidPreview',
      'AvccToAnnexBTransform',
      'recordAvccStream',
      'createRexWorkspace',
      'resolveRexBinary',
      'listRexSessions',
      'openTerminalBrowser',
      'openTerminalBrowserTab',
      'listTerminalBrowsers',
      'openViewport',
      'supportsKittyGraphics',
      'startPass',
      'capturePassShot',
      'addPassNote',
      'endPass',
      'AndroidMcpProxy',
      'isMutatingMcpTool',
      'runDoctor',
      'runInit',
      'startBothPreviews',
      'stopPreviews',
      'getPreviewStatus',
      'setupSkill',
      'getSkillStatus',
      'removeSkill',
      'resolveSkillSourceDir',
      'getSkillTargets',
      'setupMcp',
      'getMcpStatus',
      'removeMcp',
      'formatMcpSnippets',
    ];

    for (const symbol of expectedFunctionsAndClasses) {
      expect(typeof sdk[symbol], `dist/sdk.js missing export "${symbol}"`).toBe('function');
    }
    expect(sdk.MCP_GUARD_ERROR_CODE).toBe(-32001);

    const cliMod = (await import(pathToFileURL(DIST_CLI).href)) as {
      createProgram?: () => { commands: Array<{ name(): string }> };
    };
    expect(typeof cliMod.createProgram).toBe('function');
    const program = cliMod.createProgram!();
    expect(program.commands.map((c) => c.name())).toHaveLength(12);
  });
});
