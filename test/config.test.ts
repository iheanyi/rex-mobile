import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_ANDROID_PORT,
  DEFAULT_IOS_BASE_PORT,
  DEFAULT_LOCK_DIR,
  detectProject,
  getAndroidPort,
  getIosBasePort,
  getIosSlotPort,
  getLockDir,
  getLockPollMs,
  getSimSlots,
  getStateDir,
  loadConfig,
  parseEnvPort,
  parseJsonSafe,
  renderTemplate,
  resolveBinary,
  resolveConfig,
  sanitizeHolder,
  shellQuote,
  waitForHttpReady,
} from '../src/sdk.js';

const ENV_KEYS = [
  'REX_MOBILE_IOS_BASE_PORT',
  'REX_MOBILE_ANDROID_PORT',
  'REX_MOBILE_LOCK_DIR',
  'REX_MOBILE_STATE_DIR',
  'REX_MOBILE_SIM_SLOTS',
  'REX_MOBILE_LOCK_POLL_MS',
  'REX_MOBILE_AVCC_URL',
  'REX_MOBILE_REX_BIN',
] as const;

describe('Stage 0 config, detection, exec, and ports', () => {
  const tempDirs: string[] = [];
  const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(async () => {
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

  async function makeTempDir(prefix = 'rex-mobile-test-'): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  describe('config discovery & schema validation', () => {
    it('loads .rex-mobile.json in current directory', async () => {
      const dir = await makeTempDir();
      await writeFile(
        path.join(dir, '.rex-mobile.json'),
        JSON.stringify({
          sessionName: 'my-mobile',
          ios: { basePort: 3300, slots: 2 },
          android: { port: 3310, codec: 'mjpeg' },
        }),
      );

      const loaded = await loadConfig(dir);
      expect(loaded.source).toBe('rex-mobile.json');
      expect(loaded.configPath).toBe(path.join(dir, '.rex-mobile.json'));
      expect(loaded.config.sessionName).toBe('my-mobile');
      expect(loaded.config.ios.basePort).toBe(3300);
      expect(loaded.config.ios.slots).toBe(2);
      expect(loaded.config.android.port).toBe(3310);
      expect(loaded.config.android.codec).toBe('mjpeg');
      expect(loaded.config.locks.provider).toBe('builtin');
      expect(loaded.config.viewport.defaultRatio).toBe(40);
    });

    it('falls back to package.json#rexMobile when .rex-mobile.json is absent', async () => {
      const dir = await makeTempDir();
      await writeFile(
        path.join(dir, 'package.json'),
        JSON.stringify({
          name: 'pkg-app',
          dependencies: { expo: '^52.0.0' },
          rexMobile: {
            android: { blockedDevices: ['pixel-daily'] },
          },
        }),
      );

      const loaded = await loadConfig(dir);
      expect(loaded.source).toBe('package.json');
      expect(loaded.configPath).toBe(path.join(dir, 'package.json'));
      expect(loaded.detected.type).toBe('expo');
      expect(loaded.config.sessionName).toBe('pkg-app');
      expect(loaded.config.android.blockedDevices).toEqual(['pixel-daily']);
    });

    it('prefers .rex-mobile.json over package.json#rexMobile in the same directory', async () => {
      const dir = await makeTempDir();
      await writeFile(
        path.join(dir, 'package.json'),
        JSON.stringify({
          name: 'app',
          rexMobile: { sessionName: 'from-pkg' },
        }),
      );
      await writeFile(
        path.join(dir, '.rex-mobile.json'),
        JSON.stringify({ sessionName: 'from-file' }),
      );

      const loaded = await loadConfig(dir);
      expect(loaded.source).toBe('rex-mobile.json');
      expect(loaded.config.sessionName).toBe('from-file');
    });

    it('walks up to parent directory and stops at .git root', async () => {
      const outer = await makeTempDir();
      await writeFile(
        path.join(outer, '.rex-mobile.json'),
        JSON.stringify({ sessionName: 'outer-should-not-win' }),
      );

      const repoRoot = path.join(outer, 'repo');
      const subPkg = path.join(repoRoot, 'packages', 'mobile');
      await mkdir(path.join(repoRoot, '.git'), { recursive: true });
      await mkdir(subPkg, { recursive: true });

      // Without config inside repoRoot, walking stops at .git and falls back to defaults
      const loadedWithoutRepoConfig = await loadConfig(subPkg);
      expect(loadedWithoutRepoConfig.source).toBe('defaults');
      expect(loadedWithoutRepoConfig.configPath).toBeNull();
      expect(loadedWithoutRepoConfig.config.sessionName).not.toBe('outer-should-not-win');

      // With config at repoRoot, walking up from subPkg finds repoRoot/.rex-mobile.json
      await writeFile(
        path.join(repoRoot, '.rex-mobile.json'),
        JSON.stringify({ sessionName: 'repo-root-session' }),
      );
      const loadedFromRepoRoot = await loadConfig(subPkg);
      expect(loadedFromRepoRoot.source).toBe('rex-mobile.json');
      expect(loadedFromRepoRoot.configPath).toBe(path.join(repoRoot, '.rex-mobile.json'));
      expect(loadedFromRepoRoot.config.sessionName).toBe('repo-root-session');
    });

    it('validates a full native builtin .rex-mobile.json configuration', async () => {
      const dir = await makeTempDir();
      const fullConfig = {
        $schema: 'https://unpkg.com/rex-mobile/schema.json',
        projectType: 'kmp',
        sessionName: 'sample-mobile',
        ios: {
          bundleId: 'com.example.app',
          testBundleId: 'com.example.app.tests',
          basePort: 3200,
          slots: 3,
          slotSimulators: ['Test iPhone 1', 'Test iPhone 2', 'Test iPhone 3'],
          spinCheck: {
            subsystem: 'com.example.app',
            category: 'Performance',
            message: 'Main thread spinning',
          },
        },
        android: {
          packageId: 'com.example.app.dev',
          mainActivity: 'com.example.app.MainActivity',
          port: 3210,
          defaultDevice: 'pixel-9',
          blockedDevices: ['personal-phone'],
          allowedAvds: ['ci-pixel'],
          codec: 'auto',
        },
        locks: {
          provider: 'builtin',
          dir: '/tmp/rex-mobile-locks',
          namedLocks: ['pixel-9', 'build-android', 'build-ios'],
        },
      };
      await writeFile(path.join(dir, '.rex-mobile.json'), JSON.stringify(fullConfig, null, 2));

      const loaded = await loadConfig(dir);
      expect(loaded.config.projectType).toBe('kmp');
      expect(loaded.config.locks.provider).toBe('builtin');
      expect(loaded.config.locks.dir).toBe('/tmp/rex-mobile-locks');
      expect(loaded.config.ios.slotSimulators).toHaveLength(3);
      expect(loaded.config.android.blockedDevices).toEqual(['personal-phone']);
      expect(loaded.config.android.allowedAvds).toEqual(['ci-pixel']);
      expect(loaded.config.pass.displayPresets.compact).toEqual({
        width: 1080,
        height: 2408,
        density: 445,
      });
    });

    it('rejects external lock provider, invalid configurations, and missing explicit config files', async () => {
      const dir = await makeTempDir();
      const detected = await detectProject(dir);

      expect(() =>
        resolveConfig({ locks: { provider: 'external' } }, detected),
      ).toThrow();
      expect(() =>
        resolveConfig({ locks: { provider: 'invalid-provider' } }, detected),
      ).toThrow();
      expect(() =>
        resolveConfig({ ios: { basePort: 99999 } }, detected),
      ).toThrow();
      expect(() =>
        resolveConfig({ android: { codec: 'h265' } }, detected),
      ).toThrow();
      expect(() =>
        resolveConfig({ unknownTopLevelKey: true }, detected),
      ).toThrow();

      await writeFile(path.join(dir, '.rex-mobile.json'), '{ invalid json');
      await expect(loadConfig(dir)).rejects.toThrow(/Invalid JSON/);
      await expect(loadConfig(dir, 'does-not-exist.json')).rejects.toThrow(/Config file not found/);
    });
  });

  describe('detectProject (all 7 project types)', () => {
    it('detects expo from package.json and app.json', async () => {
      const dir = await makeTempDir();
      await writeFile(
        path.join(dir, 'package.json'),
        JSON.stringify({ name: 'my-expo', dependencies: { expo: '~52.0.0', 'react-native': '0.76.0' } }),
      );
      await writeFile(
        path.join(dir, 'app.json'),
        JSON.stringify({
          expo: {
            name: 'MyExpo',
            ios: { bundleIdentifier: 'com.example.myexpo' },
            android: { package: 'com.example.myexpo.android' },
          },
        }),
      );

      const detected = await detectProject(dir);
      expect(detected.type).toBe('expo');
      expect(detected.platforms).toEqual(['ios', 'android']);
      expect(detected.ios?.bundleId).toBe('com.example.myexpo');
      expect(detected.android?.packageId).toBe('com.example.myexpo.android');
    });

    it('detects react-native (without expo)', async () => {
      const dir = await makeTempDir();
      await writeFile(
        path.join(dir, 'package.json'),
        JSON.stringify({ name: 'rn-app', dependencies: { 'react-native': '0.76.0' } }),
      );
      await mkdir(path.join(dir, 'ios'), { recursive: true });
      await mkdir(path.join(dir, 'android'), { recursive: true });

      const detected = await detectProject(dir);
      expect(detected.type).toBe('react-native');
      expect(detected.platforms).toEqual(['ios', 'android']);
    });

    it('detects flutter from pubspec.yaml', async () => {
      const dir = await makeTempDir();
      await writeFile(
        path.join(dir, 'pubspec.yaml'),
        'name: flutter_demo\ndependencies:\n  flutter:\n    sdk: flutter\n',
      );

      const detected = await detectProject(dir);
      expect(detected.type).toBe('flutter');
      expect(detected.name).toBe('flutter_demo');
      expect(detected.platforms).toEqual(['ios', 'android']);
    });

    it('detects kmp from composeApp/build.gradle.kts', async () => {
      const dir = await makeTempDir();
      await mkdir(path.join(dir, 'composeApp'), { recursive: true });
      await mkdir(path.join(dir, 'iosApp', 'SampleApp.xcodeproj'), { recursive: true });
      await writeFile(
        path.join(dir, 'composeApp', 'build.gradle.kts'),
        `plugins {\n  kotlin("multiplatform")\n  id("com.android.application")\n}\nandroid {\n  defaultConfig { applicationId = "com.example.kmp" }\n}\n`,
      );

      const detected = await detectProject(dir);
      expect(detected.type).toBe('kmp');
      expect(detected.platforms).toEqual(['ios', 'android']);
      expect(detected.android?.packageId).toBe('com.example.kmp');
      expect(detected.ios?.projectPath).toBe('iosApp/SampleApp.xcodeproj');
    });

    it('detects native-ios and extracts primary PRODUCT_BUNDLE_IDENTIFIER from pbxproj/project.yml/xcconfig', async () => {
      const dir = await makeTempDir();
      await mkdir(path.join(dir, 'App.xcodeproj'), { recursive: true });
      await writeFile(
        path.join(dir, 'App.xcodeproj', 'project.pbxproj'),
        [
          'buildSettings = {',
          '  PRODUCT_BUNDLE_IDENTIFIER = "$(CUSTOM_BUNDLE_ID)";',
          '  PRODUCT_BUNDLE_IDENTIFIER = com.acme.notes.UITests;',
          '  PRODUCT_BUNDLE_IDENTIFIER = com.acme.notes.WidgetExtension;',
          '  PRODUCT_BUNDLE_IDENTIFIER = "com.acme.notes";',
          '};',
        ].join('\n'),
      );

      const detected = await detectProject(dir);
      expect(detected.type).toBe('native-ios');
      expect(detected.platforms).toEqual(['ios']);
      expect(detected.ios?.projectPath).toBe('App.xcodeproj');
      expect(detected.ios?.bundleId).toBe('com.acme.notes');

      // Also extracts from XcodeGen project.yml / Config/*.xcconfig on KMP/Flutter repos
      const ymlDir = await makeTempDir();
      await mkdir(path.join(ymlDir, 'ios', 'Config'), { recursive: true });
      await writeFile(path.join(ymlDir, 'ios', 'project.yml'), 'name: Demo\n');
      await writeFile(
        path.join(ymlDir, 'ios', 'Config', 'App.xcconfig'),
        'PRODUCT_BUNDLE_IDENTIFIER = com.acme.demo\n',
      );
      const ymlDetected = await detectProject(ymlDir);
      expect(ymlDetected.type).toBe('native-ios');
      expect(ymlDetected.ios?.bundleId).toBe('com.acme.demo');
    });

    it('detects native-android', async () => {
      const dir = await makeTempDir();
      await mkdir(path.join(dir, 'app'), { recursive: true });
      await writeFile(
        path.join(dir, 'app', 'build.gradle.kts'),
        `plugins { id("com.android.application") }\nandroid {\n  namespace = "com.example.native"\n}\n`,
      );

      const detected = await detectProject(dir);
      expect(detected.type).toBe('native-android');
      expect(detected.platforms).toEqual(['android']);
      expect(detected.android?.packageId).toBe('com.example.native');
    });

    it('falls back to unknown for empty directory', async () => {
      const dir = await makeTempDir();
      const detected = await detectProject(dir);
      expect(detected.type).toBe('unknown');
      expect(detected.platforms).toEqual(['ios', 'android']);
      expect(detected.name).toBe(path.basename(dir));
    });
  });

  describe('exec helpers & resolveBinary', () => {
    it('resolves local node_modules/.bin before PATH and supports extraPaths/allowNpx', async () => {
      const dir = await makeTempDir();
      const binDir = path.join(dir, 'node_modules', '.bin');
      await mkdir(binDir, { recursive: true });
      const fakeBin = path.join(binDir, 'dummy-rex-tool');
      await writeFile(fakeBin, '#!/bin/sh\necho ok\n');
      await chmod(fakeBin, 0o755);

      const subDir = path.join(dir, 'packages', 'sub');
      await mkdir(subDir, { recursive: true });

      const localHit = await resolveBinary('dummy-rex-tool', { cwd: subDir });
      expect(localHit).toEqual({
        name: 'dummy-rex-tool',
        path: fakeBin,
        source: 'local-bin',
      });

      const extraDir = await makeTempDir();
      const extraBin = path.join(extraDir, 'custom-extra-bin');
      await writeFile(extraBin, '#!/bin/sh\necho extra\n');
      await chmod(extraBin, 0o755);

      const extraHit = await resolveBinary('nonexistent-binary-xyz', {
        cwd: dir,
        extraPaths: [extraBin],
      });
      expect(extraHit).toEqual({
        name: 'nonexistent-binary-xyz',
        path: extraBin,
        source: 'extra-path',
      });

      const nonExecFile = path.join(extraDir, 'not-executable');
      await writeFile(nonExecFile, 'plain text');
      await chmod(nonExecFile, 0o644);
      const nonExecHit = await resolveBinary('not-executable', {
        cwd: dir,
        extraPaths: [nonExecFile],
      });
      expect(nonExecHit).toBeNull();
    });

    it('shell-quotes template strings safely and preserves rawKeys', () => {
      expect(shellQuote("a'b; rm -rf /")).toBe("'a'\\''b; rm -rf /'");
      expect(sanitizeHolder('agent/1:foo bar')).toBe('agent_1_foo_bar');

      const rendered = renderTemplate(
        'scripts/sim-slot.sh take {holder} {exclusiveFlag} --ttl {ttl} {waitMinutes}',
        {
          holder: "alice'; echo pwned",
          exclusiveFlag: '--exclusive',
          ttl: 10,
          waitMinutes: 60,
        },
        new Set(['exclusiveFlag']),
      );
      expect(rendered).toBe(
        "scripts/sim-slot.sh take 'alice'\\''; echo pwned' --exclusive --ttl 10 60",
      );

      const withoutFlag = renderTemplate(
        'scripts/sim-slot.sh take {holder} {exclusiveFlag} --ttl {ttl}',
        { holder: 'bob', exclusiveFlag: undefined, ttl: 15 },
        new Set(['exclusiveFlag']),
      );
      expect(withoutFlag).toBe("scripts/sim-slot.sh take 'bob'  --ttl 15");
    });

    it('strips Kitty APC terminal probes in parseJsonSafe', () => {
      const kittyWrapped = '\x1b_Gi=4207,a=q,s=1,v=1;AAAA\x1b\\{"self":{"tab":"t1"},"browsers":[]}';
      expect(parseJsonSafe(kittyWrapped)).toEqual({
        self: { tab: 't1' },
        browsers: [],
      });

      const bareApc = 'Gi=4207,a=q;AAAA\n[{"key":"b1"}]';
      expect(parseJsonSafe(bareApc)).toEqual([{ key: 'b1' }]);
    });
  });

  describe('REX_MOBILE_* port and dir overrides', () => {
    it('computes deterministic ports and applies REX_MOBILE_* overrides', () => {
      expect(getIosBasePort()).toBe(DEFAULT_IOS_BASE_PORT);
      expect(getIosSlotPort(1)).toBe(3201);
      expect(getIosSlotPort(2)).toBe(3202);
      expect(getIosSlotPort(3)).toBe(3203);
      expect(getIosSlotPort(null)).toBe(3200);
      expect(getIosSlotPort(2, 3200, 3999)).toBe(3999);
      expect(getAndroidPort()).toBe(DEFAULT_ANDROID_PORT);
      expect(getLockDir()).toBe(DEFAULT_LOCK_DIR);
      expect(getStateDir()).toBe(DEFAULT_LOCK_DIR);
      expect(getSimSlots()).toBe(3);
      expect(getLockPollMs()).toBe(5000);

      process.env.REX_MOBILE_IOS_BASE_PORT = '4200';
      process.env.REX_MOBILE_ANDROID_PORT = '4210';
      process.env.REX_MOBILE_LOCK_DIR = '/tmp/custom-locks';
      process.env.REX_MOBILE_STATE_DIR = '/tmp/custom-state';
      process.env.REX_MOBILE_SIM_SLOTS = '5';
      process.env.REX_MOBILE_LOCK_POLL_MS = '75';

      expect(getIosBasePort(3200)).toBe(4200);
      expect(getIosSlotPort(2, 3200)).toBe(4202);
      expect(getAndroidPort(3210)).toBe(4210);
      expect(getLockDir('/tmp/other')).toBe('/tmp/custom-locks');
      expect(getStateDir('/tmp/other')).toBe('/tmp/custom-state');
      expect(getSimSlots(3)).toBe(5);
      expect(getLockPollMs(5000)).toBe(75);
    });

    it('rejects invalid port overrides', () => {
      process.env.REX_MOBILE_IOS_BASE_PORT = 'not-a-port';
      expect(() => parseEnvPort('REX_MOBILE_IOS_BASE_PORT')).toThrow(/Invalid port/);

      process.env.REX_MOBILE_ANDROID_PORT = '70000';
      expect(() => getAndroidPort()).toThrow(/between 1 and 65535/);
    });

    it('waitForHttpReady resolves on 200 and fails fast with log tail if process exits', async () => {
      const server = http.createServer((_req, res) => {
        res.statusCode = 200;
        res.end('ok');
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') {
        throw new Error('Unexpected server address');
      }
      try {
        await waitForHttpReady(`http://127.0.0.1:${address.port}/`, {
          timeoutMs: 2000,
          pollMs: 25,
        });
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }

      const dir = await makeTempDir();
      const logFile = path.join(dir, 'proc.log');
      await writeFile(logFile, 'booting...\nfatal: port already in use\n');

      const child = spawn(process.execPath, ['-e', 'process.exit(1)']);
      const deadPid = child.pid!;
      await new Promise<void>((resolve) => child.once('exit', () => resolve()));

      await expect(
        waitForHttpReady(`http://127.0.0.1:${address.port}/`, {
          timeoutMs: 5000,
          pollMs: 25,
          pid: deadPid,
          logFile,
        }),
      ).rejects.toThrow(/fatal: port already in use/);
    });
  });
});
