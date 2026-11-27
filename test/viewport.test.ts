import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerDoctorCommand, runDoctor } from '../src/commands/doctor.js';
import { registerInitCommand, runInit } from '../src/commands/init.js';
import { registerOpenCommand } from '../src/commands/open.js';
import { registerWorkspaceCommand } from '../src/commands/workspace.js';
import { detectProject } from '../src/config/detect.js';
import { loadConfig, resolveConfig } from '../src/config/schema.js';
import type { CommandDeps, LockProvider } from '../src/types.js';
import { createRexWorkspace, resolveRexBinary } from '../src/viewport/rex.js';
import { openViewport, supportsKittyGraphics } from '../src/viewport/router.js';
import { openTerminalBrowserTab } from '../src/viewport/terminal-browser.js';

const ENV_KEYS = [
  'PATH',
  'HOME',
  'REX_MOBILE_REX_BIN',
  'REX_BLOCK',
  'GHOSTTY_RESOURCES_DIR',
  'KITTY_WINDOW_ID',
  'TERM_PROGRAM',
  'TERMINAL_BROWSER_NO_TELEMETRY',
] as const;

function dummyDeps(overrides?: Partial<CommandDeps>): CommandDeps {
  return {
    createLockProvider: () => ({}) as LockProvider,
    ...overrides,
  };
}

describe('Stage 1 viewport, rex workspace, doctor, and init', () => {
  const tempDirs: string[] = [];
  const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};
  let savedExitCode: string | number | null | undefined;

  beforeEach(() => {
    savedExitCode = process.exitCode;
    process.exitCode = undefined;
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
    }
  });

  afterEach(async () => {
    process.exitCode = savedExitCode;
    vi.restoreAllMocks();
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  async function makeTempDir(prefix = 'rex-mobile-vp-'): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  async function writeExecutable(filePath: string, body: string): Promise<void> {
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, body, 'utf8');
    await chmod(filePath, 0o755);
  }

  describe('createRexWorkspace & resolveRexBinary', () => {
    it('returns idempotent no-op when session already exists', async () => {
      const binDir = await makeTempDir();
      const projDir = await makeTempDir();
      const logFile = path.join(binDir, 'rex.log');
      const mockRex = path.join(binDir, 'rex');

      await writeExecutable(
        mockRex,
        `#!/bin/sh
echo "CALL:$*" >> "${logFile}"
if [ "$1" = "ls" ]; then
  echo '{"sessions":[{"session_id":"s-1","label":"demo-mobile"}]}'
  exit 0
fi
exit 0
`,
      );

      process.env.PATH = `${binDir}:/usr/bin:/bin`;
      process.env.REX_MOBILE_REX_BIN = mockRex;

      const resolved = await resolveRexBinary(projDir);
      expect(resolved?.path).toBe(mockRex);

      const res = await createRexWorkspace({
        sessionName: 'demo-mobile',
        cwd: projDir,
      });

      expect(res).toEqual({
        sessionName: 'demo-mobile',
        created: false,
        dryRun: false,
        commands: [],
      });

      const logged = await readFile(logFile, 'utf8');
      expect(logged.trim().split('\n')).toEqual(['CALL:ls --json']);
    });

    it('creates exact 3-window / 7-block layout with integer ratios (40, 66, 50)', async () => {
      const binDir = await makeTempDir();
      const projDir = await makeTempDir();
      const logFile = path.join(binDir, 'rex.log');
      const mockRex = path.join(binDir, 'rex');

      await writeExecutable(
        mockRex,
        `#!/bin/sh
echo "$*" >> "${logFile}"
if [ "$1" = "ls" ]; then
  echo '[]'
  exit 0
fi
echo '{"ok":true}'
`,
      );

      process.env.REX_MOBILE_REX_BIN = mockRex;

      const dryRes = await createRexWorkspace({
        sessionName: 'my-app',
        cwd: projDir,
        dryRun: true,
      });
      expect(dryRes.created).toBe(false);
      expect(dryRes.dryRun).toBe(true);
      expect(dryRes.commands).toHaveLength(7);

      // Dry-run only invoked `ls --json`, never created panes
      const dryLogged = (await readFile(logFile, 'utf8')).trim().split('\n');
      expect(dryLogged).toEqual(['ls --json']);

      await rm(logFile, { force: true });

      const realRes = await createRexWorkspace({
        sessionName: 'my-app',
        cwd: projDir,
      });
      expect(realRes.created).toBe(true);
      expect(realRes.dryRun).toBe(false);
      expect(realRes.commands).toHaveLength(7);

      const lines = (await readFile(logFile, 'utf8')).trim().split('\n');
      expect(lines).toHaveLength(8);
      expect(lines[0]).toBe('ls --json');
      expect(lines[1]).toBe(`new my-app --cwd ${projDir} --window code --json`);
      expect(lines[2]).toBe(
        `split -s my-app -w code --split=right --ratio 40 --cwd ${projDir} --label viewport --focus=false --json`,
      );
      expect(lines[3]).toBe(
        `window new -s my-app devices --cwd ${projDir} --focus=false --json`,
      );
      expect(lines[4]).toBe(
        `split -s my-app -w devices --split=below --ratio 66 --cwd ${projDir} --label ios-preview --focus=false --json`,
      );
      expect(lines[5]).toBe(
        `split -s my-app -w devices -b ios-preview --split=below --ratio 50 --cwd ${projDir} --label android-preview --focus=false --json`,
      );
      expect(lines[6]).toBe(
        `window new -s my-app monitor --cwd ${projDir} --focus=false --json`,
      );
      expect(lines[7]).toBe(
        `split -s my-app -w monitor --split=right --ratio 50 --cwd ${projDir} --label logs --focus=false --json`,
      );
    });
  });

  describe('openTerminalBrowserTab', () => {
    it('polls ls --json (stripping Kitty APC prefix), enforces no-telemetry, and passes --browser <key>', async () => {
      const binDir = await makeTempDir();
      const countFile = path.join(binDir, 'count');
      const logFile = path.join(binDir, 'tb.log');
      const mockTb = path.join(binDir, 'terminal-browser');

      await writeExecutable(
        mockTb,
        `#!/bin/sh
echo "ENV=$TERMINAL_BROWSER_NO_TELEMETRY ARGS=$*" >> "${logFile}"
if [ "$1" = "ls" ]; then
  n=0
  if [ -f "${countFile}" ]; then
    n=$(cat "${countFile}")
  fi
  n=$((n + 1))
  echo "$n" > "${countFile}"
  if [ "$n" -eq 1 ]; then
    printf '{"self":{"tab":"tab-a","pane":"pane-1"},"browsers":[]}\\n'
    exit 0
  fi
  printf '\\033_Gi=4207,a=q,s=1,v=1;AAAA\\033\\\\{"self":{"tab":"tab-a","pane":"pane-1"},"browsers":[{"key":"other-1","tab":"tab-z"},{"key":"90107-1","tab":"tab-a"}]}\\n'
  exit 0
fi
exit 0
`,
      );

      process.env.PATH = `${binDir}:/usr/bin:/bin`;
      delete process.env.TERMINAL_BROWSER_NO_TELEMETRY;

      const res = await openTerminalBrowserTab('http://127.0.0.1:3210', {
        retries: 5,
        pollMs: 10,
      });

      expect(res).toEqual({
        browserKey: '90107-1',
        fallbackToOpen: false,
      });

      const logged = (await readFile(logFile, 'utf8')).trim().split('\n');
      expect(logged).toEqual([
        'ENV=1 ARGS=ls --json',
        'ENV=1 ARGS=ls --json',
        'ENV=1 ARGS=new-tab --browser 90107-1 http://127.0.0.1:3210',
      ]);
    });

    it('falls back to open when no browser registers within retries', async () => {
      const binDir = await makeTempDir();
      const logFile = path.join(binDir, 'tb.log');
      const mockTb = path.join(binDir, 'terminal-browser');

      await writeExecutable(
        mockTb,
        `#!/bin/sh
echo "ENV=$TERMINAL_BROWSER_NO_TELEMETRY ARGS=$*" >> "${logFile}"
if [ "$1" = "ls" ]; then
  echo '{"self":{"tab":"t1"},"browsers":[]}'
  exit 0
fi
exit 0
`,
      );

      process.env.PATH = `${binDir}:/usr/bin:/bin`;

      const res = await openTerminalBrowserTab('http://127.0.0.1:3201', {
        retries: 2,
        pollMs: 5,
        split: 'right',
      });

      expect(res).toEqual({ fallbackToOpen: true });
      const logged = (await readFile(logFile, 'utf8')).trim().split('\n');
      expect(logged.at(-1)).toBe('ENV=1 ARGS=open --split right http://127.0.0.1:3201');
    });
  });

  describe('openViewport & supportsKittyGraphics', () => {
    it('detects Kitty graphics terminals accurately', () => {
      expect(supportsKittyGraphics({ REX_BLOCK: 'b1' })).toBe(true);
      expect(supportsKittyGraphics({ GHOSTTY_RESOURCES_DIR: '/app' })).toBe(true);
      expect(supportsKittyGraphics({ KITTY_WINDOW_ID: '1' })).toBe(true);
      expect(supportsKittyGraphics({ TERM_PROGRAM: 'WezTerm' })).toBe(true);
      expect(supportsKittyGraphics({ TERM_PROGRAM: 'iTerm.app' })).toBe(true);
      expect(supportsKittyGraphics({ TERM_PROGRAM: 'vscode' })).toBe(false);
      expect(supportsKittyGraphics({})).toBe(false);
    });

    it('routes through rex-split inside Rex, terminal-browser in Kitty, and URL fallback outside', async () => {
      const binDir = await makeTempDir();
      const rexLog = path.join(binDir, 'rex.log');
      const tbLog = path.join(binDir, 'tb.log');
      const mockRex = path.join(binDir, 'rex');
      const mockTb = path.join(binDir, 'terminal-browser');

      await writeExecutable(
        mockRex,
        `#!/bin/sh
echo "REX:$*" >> "${rexLog}"
exit 0
`,
      );
      await writeExecutable(
        mockTb,
        `#!/bin/sh
echo "ENV=$TERMINAL_BROWSER_NO_TELEMETRY ARGS=$*" >> "${tbLog}"
if [ "$1" = "ls" ]; then
  echo '{"self":{"tab":"t1"},"browsers":[{"key":"k-1","tab":"t1"}]}'
fi
exit 0
`,
      );

      const detected = await detectProject(binDir);
      const config = resolveConfig({}, detected);

      process.env.PATH = `${binDir}:/usr/bin:/bin`;
      process.env.REX_MOBILE_REX_BIN = mockRex;

      // 1. Inside Rex split
      const rexRes = await openViewport(
        config,
        { url: 'http://127.0.0.1:3201', split: 'right', ratio: 40, label: 'preview' },
        { ...process.env, REX_BLOCK: 'blk-42' },
      );
      expect(rexRes).toEqual({ method: 'rex-split', url: 'http://127.0.0.1:3201' });
      const rexLogged = await readFile(rexLog, 'utf8');
      expect(rexLogged.trim()).toBe(
        `REX:split -b blk-42 --split=right --ratio 40 --label preview -- env TERMINAL_BROWSER_NO_TELEMETRY=1 ${mockTb} open http://127.0.0.1:3201`,
      );

      // 2. New tab inside Rex/Kitty
      const tabRes = await openViewport(
        config,
        { url: 'http://127.0.0.1:3210', newTab: true },
        { ...process.env, REX_BLOCK: 'blk-42' },
      );
      expect(tabRes).toEqual({
        method: 'terminal-browser-tab',
        url: 'http://127.0.0.1:3210',
        browserKey: 'k-1',
      });

      // 3. SSH proxy
      const sshRes = await openViewport(
        config,
        { url: 'http://127.0.0.1:3201', sshHost: 'dev@mac-mini' },
        { ...process.env },
      );
      expect(sshRes).toEqual({
        method: 'terminal-browser-ssh',
        url: 'http://127.0.0.1:3201',
      });

      // 4. Outside Rex with Kitty terminal (Ghostty)
      const kittyRes = await openViewport(
        config,
        { url: 'http://127.0.0.1:3201' },
        { PATH: `${binDir}:/usr/bin:/bin`, GHOSTTY_RESOURCES_DIR: '/tmp/ghostty' },
      );
      expect(kittyRes).toEqual({
        method: 'terminal-browser',
        url: 'http://127.0.0.1:3201',
      });

      const tbLogged = (await readFile(tbLog, 'utf8')).trim().split('\n');
      expect(tbLogged).toContain('ENV=1 ARGS=open --ssh dev@mac-mini http://127.0.0.1:3201');
      expect(tbLogged).toContain('ENV=1 ARGS=open http://127.0.0.1:3201');

      // 5. Headless / non-Rex / non-Kitty fallback
      const stderrSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const fallbackRes = await openViewport(
        config,
        { url: 'http://127.0.0.1:3201' },
        { PATH: `${binDir}:/usr/bin:/bin`, TERM_PROGRAM: 'Apple_Terminal' },
      );
      expect(fallbackRes).toEqual({
        method: 'url',
        url: 'http://127.0.0.1:3201',
      });
      expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining('http://127.0.0.1:3201'));
      stderrSpy.mockRestore();
    });

    it('launches terminal-browser into an existing Rex session when called from outside Rex', async () => {
      const binDir = await makeTempDir();
      const rexLog = path.join(binDir, 'rex.log');
      const mockRex = path.join(binDir, 'rex');
      const mockTb = path.join(binDir, 'terminal-browser');

      await writeExecutable(
        mockRex,
        `#!/bin/sh
echo "REX:$*" >> "${rexLog}"
if [ "$1" = "ls" ]; then
  echo '{"sessions":[{"session_id":"s-9","label":"camper-mobile"}]}'
  exit 0
fi
exit 0
`,
      );
      await writeExecutable(mockTb, '#!/bin/sh\nexit 0\n');

      const detected = await detectProject(binDir);
      const config = resolveConfig({ viewport: { rexSession: 'camper-mobile' } }, detected);

      process.env.PATH = `${binDir}:/usr/bin:/bin`;
      process.env.REX_MOBILE_REX_BIN = mockRex;

      const res = await openViewport(
        config,
        { url: 'http://127.0.0.1:3201' },
        { PATH: `${binDir}:/usr/bin:/bin`, TERM_PROGRAM: 'Apple_Terminal' },
      );

      expect(res).toEqual({
        method: 'rex-session',
        url: 'http://127.0.0.1:3201',
        session: 'camper-mobile',
      });

      const logged = (await readFile(rexLog, 'utf8')).trim().split('\n');
      expect(logged[0]).toBe('REX:ls --json');
      expect(logged[1]).toContain('REX:send -s camper-mobile -w code -b viewport');
      expect(logged[1]).toContain('http://127.0.0.1:3201');
    });
  });

  describe('runDoctor & doctor command', () => {
    it('passes control_plane_ok and ok=true even without rex or terminal-browser', async () => {
      const binDir = await makeTempDir();
      await writeExecutable(path.join(binDir, 'serve-sim'), '#!/bin/sh\necho "0.1.49"\n');
      await writeExecutable(path.join(binDir, 'serve-avd'), '#!/bin/sh\necho "0.1.3"\n');
      await writeExecutable(path.join(binDir, 'ffmpeg'), '#!/bin/sh\necho "ffmpeg version 9.0.1"\n');

      process.env.PATH = binDir;
      process.env.REX_MOBILE_REX_BIN = path.join(binDir, 'missing-rex');

      const report = await runDoctor({ platform: 'darwin', cwd: binDir });
      expect(report.control_plane_ok).toBe(true);
      expect(report.ok).toBe(true);
      expect(report.viewport_ok).toBe(false);
      expect(report.rex_on_path).toBe(false);
      expect(report.tools['serve-sim']?.installed).toBe(true);
      expect(report.tools['serve-avd']?.installed).toBe(true);
      expect(report.tools.ffmpeg?.installed).toBe(true);
      expect(report.tools.rex?.installed).toBe(false);
      expect(report.tools['terminal-browser']?.installed).toBe(false);

      // Verify CLI command sets exitCode 0 when control plane is healthy
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const program = new Command();
      registerDoctorCommand(program, dummyDeps());
      await program.parseAsync(['node', 'rex-mobile', 'doctor', '--json']);
      expect(process.exitCode).toBeUndefined();
      const printed = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as typeof report;
      expect(printed.ok).toBe(true);
      expect(printed.control_plane_ok).toBe(true);
    });

    it('fails control_plane_ok when a required control-plane binary is missing', async () => {
      const binDir = await makeTempDir();
      await writeExecutable(path.join(binDir, 'serve-sim'), '#!/bin/sh\necho "0.1.49"\n');
      await writeExecutable(path.join(binDir, 'serve-avd'), '#!/bin/sh\necho "0.1.3"\n');

      process.env.PATH = binDir;
      process.env.REX_MOBILE_REX_BIN = path.join(binDir, 'missing-rex');

      const report = await runDoctor({ platform: 'darwin', cwd: binDir });
      expect(report.control_plane_ok).toBe(false);
      expect(report.ok).toBe(false);
      expect(report.tools.ffmpeg?.installed).toBe(false);
    });

    it('--fix symlinks Rex.app binary into temp $HOME/.local/bin/rex and disables terminal-browser telemetry', async () => {
      const tempHome = await makeTempDir();
      const appDir = await makeTempDir();
      const binDir = await makeTempDir();
      const tbLog = path.join(binDir, 'tb-fix.log');

      const fakeRexAppBin = path.join(appDir, 'rex');
      await writeExecutable(fakeRexAppBin, '#!/bin/sh\necho "rex 0.1.0-preview.23"\n');

      await writeExecutable(path.join(binDir, 'serve-avd'), '#!/bin/sh\necho "0.1.3"\n');
      await writeExecutable(path.join(binDir, 'ffmpeg'), '#!/bin/sh\necho "ffmpeg 9"\n');
      await writeExecutable(
        path.join(binDir, 'terminal-browser'),
        `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "terminal-browser v0.16.3"
  exit 0
fi
echo "ENV=$TERMINAL_BROWSER_NO_TELEMETRY ARGS=$*" >> "${tbLog}"
exit 0
`,
      );

      const localBin = path.join(tempHome, '.local', 'bin');
      process.env.HOME = tempHome;
      process.env.PATH = `${localBin}:${binDir}`;
      delete process.env.REX_MOBILE_REX_BIN;

      const report = await runDoctor({
        fix: true,
        platform: 'linux',
        cwd: binDir,
        homeDir: tempHome,
        rexAppBin: fakeRexAppBin,
      });

      const symlinkPath = path.join(localBin, 'rex');
      const st = await lstat(symlinkPath);
      expect(st.isSymbolicLink()).toBe(true);
      expect(await readlink(symlinkPath)).toBe(fakeRexAppBin);
      expect(report.rex_on_path).toBe(true);
      expect(report.viewport_ok).toBe(true);

      const tbLines = (await readFile(tbLog, 'utf8')).trim().split('\n');
      expect(tbLines).toEqual([
        'ENV=1 ARGS=config set telemetry.usage off',
        'ENV=1 ARGS=config set telemetry.crashReports off',
        'ENV=1 ARGS=config set updates.check off',
      ]);
    });
  });

  describe('runInit & workspace/open commands', () => {
    it('generates .rex-mobile.json in detected project dir and respects --no-skills and --force', async () => {
      const projDir = await makeTempDir();
      await writeFile(
        path.join(projDir, 'package.json'),
        JSON.stringify({ name: '@acme/mobile-app', dependencies: { expo: '~52.0.0' } }),
      );
      await writeFile(
        path.join(projDir, 'app.json'),
        JSON.stringify({
          expo: {
            name: 'AcmeMobile',
            ios: { bundleIdentifier: 'com.acme.mobile' },
            android: { package: 'com.acme.mobile.android' },
          },
        }),
      );

      const setupSkill = vi.fn(async () => {});
      const result = await runInit(
        { cwd: projDir, skills: true, project: true },
        dummyDeps({ setupSkill }),
      );

      expect(result.configPath).toBe(path.join(projDir, '.rex-mobile.json'));
      expect(setupSkill).toHaveBeenCalledWith({ project: true, cwd: projDir });

      const loaded = await loadConfig(projDir);
      expect(loaded.source).toBe('rex-mobile.json');
      expect(loaded.config.$schema).toBe('https://unpkg.com/rex-mobile/schema.json');
      expect(loaded.config.projectType).toBe('expo');
      expect(loaded.config.ios.bundleId).toBe('com.acme.mobile');
      expect(loaded.config.android.packageId).toBe('com.acme.mobile.android');

      // Refuses overwrite without --force
      await expect(runInit({ cwd: projDir, skills: false }, dummyDeps({ setupSkill }))).rejects.toThrow(
        /already exists/,
      );

      // Overwrites with --force and skips setupSkill when skills=false
      setupSkill.mockClear();
      const program = new Command();
      registerInitCommand(program, dummyDeps({ setupSkill }));
      vi.spyOn(console, 'log').mockImplementation(() => {});
      await program.parseAsync([
        'node',
        'rex-mobile',
        'init',
        '--cwd',
        projDir,
        '--force',
        '--no-skills',
      ]);
      expect(setupSkill).not.toHaveBeenCalled();
    });

    it('wires workspace and open CLI commands cleanly', async () => {
      const binDir = await makeTempDir();
      const projDir = await makeTempDir();
      const mockRex = path.join(binDir, 'rex');
      await writeExecutable(mockRex, '#!/bin/sh\nif [ "$1" = "ls" ]; then echo "[]"; fi\nexit 0\n');
      process.env.REX_MOBILE_REX_BIN = mockRex;

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const openViewportSpy = vi.fn(async () => ({
        method: 'url' as const,
        url: 'http://127.0.0.1:3201',
      }));

      const program = new Command();
      registerWorkspaceCommand(program, dummyDeps());
      registerOpenCommand(program, dummyDeps({ openViewport: openViewportSpy }));

      await program.parseAsync([
        'node',
        'rex-mobile',
        'workspace',
        'test-sess',
        '--cwd',
        projDir,
        '--dry-run',
        '--json',
      ]);
      const wsOut = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
        sessionName: string;
        dryRun: boolean;
        commands: string[];
      };
      expect(wsOut.sessionName).toBe('test-sess');
      expect(wsOut.dryRun).toBe(true);
      expect(wsOut.commands).toHaveLength(7);

      await program.parseAsync([
        'node',
        'rex-mobile',
        'open',
        'http://127.0.0.1:3201',
        '--split',
        'below',
        '--ratio',
        '50',
        '--label',
        'ios',
      ]);
      expect(openViewportSpy).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          url: 'http://127.0.0.1:3201',
          split: 'below',
          ratio: 50,
          label: 'ios',
        }),
      );
    });
  });
});
