import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Command } from 'commander';
import { detectProject } from '../config/detect.js';
import { resolveConfig } from '../config/schema.js';
import type { CommandDeps, DetectedProject } from '../types.js';

export interface RunInitOptions {
  cwd?: string;
  force?: boolean;
  skills?: boolean;
  project?: boolean;
}

export interface RunInitResult {
  configPath: string;
  detected: DetectedProject;
  config: Record<string, unknown>;
}

export async function runInit(opts: RunInitOptions, deps?: CommandDeps): Promise<RunInitResult> {
  const cwd = path.resolve(opts.cwd ?? process.cwd());
  const configPath = path.join(cwd, '.rex-mobile.json');

  if (existsSync(configPath) && !opts.force) {
    throw new Error(`.rex-mobile.json already exists at ${configPath}. Pass --force to overwrite.`);
  }

  const detected = await detectProject(cwd);
  const resolved = resolveConfig(
    { $schema: 'https://unpkg.com/rex-mobile/schema.json' },
    detected,
  );

  const generated: Record<string, unknown> = {
    $schema: 'https://unpkg.com/rex-mobile/schema.json',
    projectType: resolved.projectType,
    sessionName: resolved.sessionName,
    ios: {
      ...(resolved.ios.bundleId ? { bundleId: resolved.ios.bundleId } : {}),
      basePort: resolved.ios.basePort,
      slots: resolved.ios.slots,
    },
    android: {
      ...(resolved.android.packageId ? { packageId: resolved.android.packageId } : {}),
      port: resolved.android.port,
      blockedDevices: resolved.android.blockedDevices,
      codec: resolved.android.codec,
    },
    locks: {
      provider: resolved.locks.provider,
      defaultTtlMinutes: resolved.locks.defaultTtlMinutes,
    },
    viewport: {
      defaultSplit: resolved.viewport.defaultSplit,
      defaultRatio: resolved.viewport.defaultRatio,
      rexSession: resolved.viewport.rexSession,
    },
  };

  await writeFile(configPath, `${JSON.stringify(generated, null, 2)}\n`, 'utf8');

  if (opts.skills !== false && deps?.setupSkill) {
    await deps.setupSkill({ project: Boolean(opts.project), cwd });
  }

  return {
    configPath,
    detected,
    config: generated,
  };
}

export function registerInitCommand(program: Command, deps: CommandDeps): void {
  program
    .command('init')
    .description('Auto-detect project and generate .rex-mobile.json')
    .option('--force', 'Overwrite existing .rex-mobile.json')
    .option('--no-skills', 'Skip setting up agent skill files')
    .option('--project', 'Install skill into project .agents/skills/rex-mobile')
    .option('--cwd <dir>', 'Target project directory')
    .option('--json', 'Output generated config as JSON')
    .action(
      async (opts: {
        force?: boolean;
        skills?: boolean;
        project?: boolean;
        cwd?: string;
        json?: boolean;
      }) => {
        const result = await runInit(
          {
            cwd: opts.cwd,
            force: Boolean(opts.force),
            skills: opts.skills,
            project: Boolean(opts.project),
          },
          deps,
        );

        if (opts.json) {
          console.log(JSON.stringify(result.config, null, 2));
          return;
        }

        console.log(
          `Initialized ${result.configPath} (detected: ${result.detected.type}, platforms: ${result.detected.platforms.join(', ')}).`,
        );
      },
    );
}
