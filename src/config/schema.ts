import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { DetectedProject, LoadedConfig, RexMobileConfig } from '../types.js';
import {
  DEFAULT_ANDROID_PORT,
  DEFAULT_DISPLAY_PRESETS,
  DEFAULT_IOS_BASE_PORT,
  DEFAULT_LOCK_DIR,
  DEFAULT_SIM_SLOTS,
} from '../util/ports.js';
import { detectProject } from './detect.js';

export const ProjectTypeSchema = z.enum([
  'native-ios',
  'native-android',
  'kmp',
  'expo',
  'react-native',
  'flutter',
  'unknown',
]);

export const LockProviderTypeSchema = z.enum(['builtin', 'external']);
export const PreviewCodecSchema = z.enum(['auto', 'mjpeg']);
export const SplitDirectionSchema = z.enum(['right', 'below', 'left', 'above', 'none']);

export const DisplayPresetSchema = z.object({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  density: z.number().int().positive(),
});

export const SpinCheckSchema = z.object({
  subsystem: z.string().min(1),
  category: z.string().min(1),
  message: z.string().min(1),
});

export const ExternalLockHooksSchema = z.object({
  check: z.string().optional(),
  acquire: z.string().optional(),
  take: z.string().optional(),
  release: z.string().optional(),
  renew: z.string().optional(),
  status: z.string().optional(),
  slot: z.string().optional(),
  slotCheck: z.string().optional(),
  slotAcquire: z.string().optional(),
  slotRelease: z.string().optional(),
  slotRenew: z.string().optional(),
  slotStatus: z.string().optional(),
  timeoutMs: z.number().int().positive().optional(),
});

export const PartialIosConfigSchema = z.object({
  bundleId: z.string().min(1).optional(),
  testBundleId: z.string().min(1).optional(),
  basePort: z.number().int().min(1).max(65535).optional(),
  slots: z.number().int().min(1).optional(),
  slotSimulators: z.array(z.string().min(1)).optional(),
  defaultSimulator: z.string().min(1).optional(),
  spinCheck: SpinCheckSchema.optional(),
});

export const PartialAndroidConfigSchema = z.object({
  packageId: z.string().min(1).optional(),
  mainActivity: z.string().min(1).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  defaultDevice: z.string().min(1).optional(),
  blockedDevices: z.array(z.string()).optional(),
  allowedAvds: z.array(z.string()).optional(),
  codec: PreviewCodecSchema.optional(),
});

export const PartialLocksConfigSchema = z.object({
  provider: LockProviderTypeSchema.optional(),
  dir: z.string().min(1).optional(),
  defaultTtlMinutes: z.number().int().min(1).max(60).optional(),
  maxTtlMinutes: z.number().int().min(1).max(120).optional(),
  defaultWaitMinutes: z.number().int().min(0).optional(),
  abandonedSeconds: z.number().int().min(0).optional(),
  simSlots: z.number().int().min(1).optional(),
  namedLocks: z.array(z.string().min(1)).optional(),
  external: ExternalLockHooksSchema.optional(),
});

export const PartialViewportConfigSchema = z.object({
  defaultSplit: SplitDirectionSchema.optional(),
  defaultRatio: z.number().min(0).max(100).optional(),
  rexSession: z.string().min(1).optional(),
});

export const PartialPassConfigSchema = z.object({
  outDir: z.string().min(1).optional(),
  displayPresets: z.record(z.string(), DisplayPresetSchema).optional(),
});

export const PartialMcpConfigSchema = z.object({
  requireLock: z.boolean().optional(),
  mutatingTools: z.array(z.string()).optional(),
  readOnlyTools: z.array(z.string()).optional(),
});

export const PartialRexMobileConfigSchema = z
  .object({
    $schema: z.string().optional(),
    projectType: ProjectTypeSchema.optional(),
    sessionName: z.string().min(1).optional(),
    ios: PartialIosConfigSchema.optional(),
    android: PartialAndroidConfigSchema.optional(),
    locks: PartialLocksConfigSchema.optional(),
    viewport: PartialViewportConfigSchema.optional(),
    pass: PartialPassConfigSchema.optional(),
    mcp: PartialMcpConfigSchema.optional(),
  })
  .strict();

export const RexMobileConfigSchema = z.object({
  $schema: z.string().optional(),
  projectType: ProjectTypeSchema.optional(),
  sessionName: z.string().min(1).optional(),
  ios: z.object({
    bundleId: z.string().min(1).optional(),
    testBundleId: z.string().min(1).optional(),
    basePort: z.number().int().min(1).max(65535),
    slots: z.number().int().min(1),
    slotSimulators: z.array(z.string().min(1)).optional(),
    defaultSimulator: z.string().min(1).optional(),
    spinCheck: SpinCheckSchema.optional(),
  }),
  android: z.object({
    packageId: z.string().min(1).optional(),
    mainActivity: z.string().min(1).optional(),
    port: z.number().int().min(1).max(65535),
    defaultDevice: z.string().min(1).optional(),
    blockedDevices: z.array(z.string()),
    allowedAvds: z.array(z.string()).optional(),
    codec: PreviewCodecSchema,
  }),
  locks: z.object({
    provider: LockProviderTypeSchema,
    dir: z.string().min(1),
    defaultTtlMinutes: z.number().int().min(1).max(60),
    maxTtlMinutes: z.number().int().min(1).max(120),
    defaultWaitMinutes: z.number().int().min(0),
    abandonedSeconds: z.number().int().min(0),
    simSlots: z.number().int().min(1),
    namedLocks: z.array(z.string().min(1)).optional(),
    external: ExternalLockHooksSchema.optional(),
  }),
  viewport: z.object({
    defaultSplit: SplitDirectionSchema,
    defaultRatio: z.number().min(0).max(100),
    rexSession: z.string().min(1).optional(),
  }),
  pass: z.object({
    outDir: z.string().min(1),
    displayPresets: z.record(z.string(), DisplayPresetSchema),
  }),
  mcp: z.object({
    requireLock: z.boolean(),
    mutatingTools: z.array(z.string()).optional(),
    readOnlyTools: z.array(z.string()).optional(),
  }),
});

function sanitizeSessionName(name: string): string {
  const withoutScope = name.startsWith('@') ? name.replace(/^@[^/]+\//, '') : name;
  const cleaned = withoutScope.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned || 'rex-mobile';
}

export function resolveConfig(raw: unknown, detected: DetectedProject): RexMobileConfig {
  const parsed = PartialRexMobileConfigSchema.parse(raw ?? {});

  const sessionName = parsed.sessionName ?? sanitizeSessionName(detected.name);
  const simSlots = parsed.locks?.simSlots ?? parsed.ios?.slots ?? DEFAULT_SIM_SLOTS;
  const iosSlots = parsed.ios?.slots ?? simSlots;

  const resolved: RexMobileConfig = {
    $schema: parsed.$schema,
    projectType: parsed.projectType ?? detected.type,
    sessionName,
    ios: {
      bundleId: parsed.ios?.bundleId ?? detected.ios?.bundleId,
      testBundleId: parsed.ios?.testBundleId,
      basePort: parsed.ios?.basePort ?? DEFAULT_IOS_BASE_PORT,
      slots: iosSlots,
      slotSimulators: parsed.ios?.slotSimulators,
      defaultSimulator: parsed.ios?.defaultSimulator,
      spinCheck: parsed.ios?.spinCheck,
    },
    android: {
      packageId: parsed.android?.packageId ?? detected.android?.packageId,
      mainActivity: parsed.android?.mainActivity,
      port: parsed.android?.port ?? DEFAULT_ANDROID_PORT,
      defaultDevice: parsed.android?.defaultDevice,
      blockedDevices: parsed.android?.blockedDevices ?? [],
      allowedAvds: parsed.android?.allowedAvds,
      codec: parsed.android?.codec ?? 'auto',
    },
    locks: {
      provider: parsed.locks?.provider ?? 'builtin',
      dir: parsed.locks?.dir ?? DEFAULT_LOCK_DIR,
      defaultTtlMinutes: parsed.locks?.defaultTtlMinutes ?? 10,
      maxTtlMinutes: parsed.locks?.maxTtlMinutes ?? 30,
      defaultWaitMinutes: parsed.locks?.defaultWaitMinutes ?? 30,
      abandonedSeconds: parsed.locks?.abandonedSeconds ?? 900,
      simSlots,
      namedLocks: parsed.locks?.namedLocks,
      external: parsed.locks?.external,
    },
    viewport: {
      defaultSplit: parsed.viewport?.defaultSplit ?? 'right',
      defaultRatio: parsed.viewport?.defaultRatio ?? 40,
      rexSession: parsed.viewport?.rexSession ?? sessionName,
    },
    pass: {
      outDir: parsed.pass?.outDir ?? '/tmp/rex-mobile-pass',
      displayPresets: {
        ...DEFAULT_DISPLAY_PRESETS,
        ...(parsed.pass?.displayPresets ?? {}),
      },
    },
    mcp: {
      requireLock: parsed.mcp?.requireLock ?? true,
      mutatingTools: parsed.mcp?.mutatingTools,
      readOnlyTools: parsed.mcp?.readOnlyTools,
    },
  };

  return RexMobileConfigSchema.parse(resolved);
}

async function readJsonFile(filePath: string): Promise<unknown> {
  const raw = await readFile(filePath, 'utf8');
  try {
    return JSON.parse(raw) as unknown;
  } catch (err) {
    throw new Error(
      `Invalid JSON in ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export async function loadConfig(
  cwd = process.cwd(),
  explicitPath?: string,
): Promise<LoadedConfig> {
  const startDir = path.resolve(cwd);

  if (explicitPath) {
    const resolvedExplicit = path.resolve(startDir, explicitPath);
    if (!existsSync(resolvedExplicit)) {
      throw new Error(`Config file not found: ${resolvedExplicit}`);
    }
    const raw = await readJsonFile(resolvedExplicit);
    const detected = await detectProject(startDir);
    return {
      config: resolveConfig(raw, detected),
      configPath: resolvedExplicit,
      source: 'rex-mobile.json',
      detected,
    };
  }

  let dir = startDir;
  while (true) {
    const rexMobilePath = path.join(dir, '.rex-mobile.json');
    if (existsSync(rexMobilePath)) {
      const raw = await readJsonFile(rexMobilePath);
      const detected = await detectProject(dir);
      return {
        config: resolveConfig(raw, detected),
        configPath: rexMobilePath,
        source: 'rex-mobile.json',
        detected,
      };
    }

    const pkgPath = path.join(dir, 'package.json');
    if (existsSync(pkgPath)) {
      const pkg = await readJsonFile(pkgPath);
      if (pkg && typeof pkg === 'object' && 'rexMobile' in pkg && pkg.rexMobile !== undefined) {
        const detected = await detectProject(dir);
        return {
          config: resolveConfig(pkg.rexMobile, detected),
          configPath: pkgPath,
          source: 'package.json',
          detected,
        };
      }
    }

    if (existsSync(path.join(dir, '.git'))) {
      break;
    }

    const parent = path.dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }

  const detected = await detectProject(startDir);
  return {
    config: resolveConfig({}, detected),
    configPath: null,
    source: 'defaults',
    detected,
  };
}
