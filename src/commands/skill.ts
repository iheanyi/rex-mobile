import { existsSync } from 'node:fs';
import {
  cp,
  lstat,
  mkdir,
  readFile,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
  unlink,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Command } from 'commander';
import type { CommandDeps } from '../types.js';

export type SkillTargetId = 'claude' | 'agents' | 'gemini' | 'project';

export interface SkillTargetSpec {
  id: SkillTargetId;
  label: string;
  path: string;
}

export interface SkillSetupOptions {
  project?: boolean;
  copy?: boolean;
  cwd?: string;
  homeDir?: string;
}

export interface SkillStatusOptions {
  project?: boolean;
  cwd?: string;
  homeDir?: string;
}

export interface SkillRemoveOptions {
  project?: boolean;
  cwd?: string;
  homeDir?: string;
}

export interface SkillTargetSetupResult extends SkillTargetSpec {
  action: 'linked' | 'copied' | 'unchanged';
  sourceDir: string;
}

export interface SkillSetupResult {
  sourceDir: string;
  mode: 'symlink' | 'copy';
  targets: SkillTargetSetupResult[];
}

export type SkillInstallState = 'linked' | 'installed' | 'missing' | 'broken';

export interface SkillTargetStatus extends SkillTargetSpec {
  state: SkillInstallState;
  linkTarget: string | null;
  pointsToSource: boolean;
}

export interface SkillStatusReport {
  ok: boolean;
  sourceDir: string;
  targets: SkillTargetStatus[];
}

export interface SkillTargetRemoveResult extends SkillTargetSpec {
  removed: boolean;
  existed: boolean;
}

export interface SkillRemoveResult {
  targets: SkillTargetRemoveResult[];
}

export function resolveSkillSourceDir(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  while (true) {
    const pkgPath = path.join(dir, 'package.json');
    const candidate = path.join(dir, 'skills', 'rex-mobile');
    if (existsSync(pkgPath) && existsSync(path.join(candidate, 'SKILL.md'))) {
      return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }

  throw new Error(
    'Unable to locate skills/rex-mobile/SKILL.md inside the rex-mobile package directory',
  );
}

function resolveHomeDir(explicitHome?: string): string {
  if (explicitHome && explicitHome.trim()) {
    return path.resolve(explicitHome);
  }
  const envHome = process.env.HOME?.trim() || process.env.USERPROFILE?.trim();
  if (envHome) {
    return path.resolve(envHome);
  }
  return os.homedir();
}

export function getSkillTargets(opts?: {
  project?: boolean;
  cwd?: string;
  homeDir?: string;
}): SkillTargetSpec[] {
  if (opts?.project) {
    const cwd = path.resolve(opts.cwd ?? process.cwd());
    return [
      {
        id: 'project',
        label: 'Project (.agents/skills)',
        path: path.join(cwd, '.agents', 'skills', 'rex-mobile'),
      },
    ];
  }

  const home = resolveHomeDir(opts?.homeDir);
  return [
    {
      id: 'claude',
      label: 'Claude Code',
      path: path.join(home, '.claude', 'skills', 'rex-mobile'),
    },
    {
      id: 'agents',
      label: 'Codex / OpenCode / Pi',
      path: path.join(home, '.agents', 'skills', 'rex-mobile'),
    },
    {
      id: 'gemini',
      label: 'Antigravity / Gemini',
      path: path.join(home, '.gemini', 'skills', 'rex-mobile'),
    },
  ];
}

async function safeRealpath(p: string): Promise<string | null> {
  try {
    return await realpath(p);
  } catch {
    return null;
  }
}

async function isSamePath(a: string, b: string): Promise<boolean> {
  if (path.resolve(a) === path.resolve(b)) {
    return true;
  }
  const [ra, rb] = await Promise.all([safeRealpath(a), safeRealpath(b)]);
  return ra !== null && rb !== null && ra === rb;
}

async function isSymlinkFallbackError(err: unknown): Promise<boolean> {
  const code = (err as NodeJS.ErrnoException)?.code;
  return code === 'EPERM' || code === 'ENOTSUP' || code === 'EACCES' || code === 'ENOSYS';
}

export async function setupSkill(opts?: SkillSetupOptions): Promise<SkillSetupResult> {
  const sourceDir = resolveSkillSourceDir();
  const targets = getSkillTargets(opts);
  const copyMode = Boolean(opts?.copy);
  const results: SkillTargetSetupResult[] = [];
  let usedCopyFallback = false;

  for (const target of targets) {
    await mkdir(path.dirname(target.path), { recursive: true });

    let existingStats: Awaited<ReturnType<typeof lstat>> | null = null;
    try {
      existingStats = await lstat(target.path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err;
      }
    }

    if (existingStats) {
      if (!copyMode && existingStats.isSymbolicLink()) {
        const rawLink = await readlink(target.path);
        const resolvedLink = path.resolve(path.dirname(target.path), rawLink);
        if ((await isSamePath(resolvedLink, sourceDir)) && existsSync(path.join(resolvedLink, 'SKILL.md'))) {
          results.push({ ...target, action: 'unchanged', sourceDir });
          continue;
        }
        await unlink(target.path);
      } else if (existingStats.isSymbolicLink()) {
        await unlink(target.path);
      } else {
        await rm(target.path, { recursive: true, force: true });
      }
    }

    if (copyMode) {
      await cp(sourceDir, target.path, { recursive: true });
      results.push({ ...target, action: 'copied', sourceDir });
      continue;
    }

    try {
      await symlink(sourceDir, target.path, 'dir');
      results.push({ ...target, action: 'linked', sourceDir });
    } catch (err) {
      if (await isSymlinkFallbackError(err)) {
        usedCopyFallback = true;
        await cp(sourceDir, target.path, { recursive: true });
        results.push({ ...target, action: 'copied', sourceDir });
      } else {
        throw err;
      }
    }
  }

  return {
    sourceDir,
    mode: copyMode || usedCopyFallback ? 'copy' : 'symlink',
    targets: results,
  };
}

export async function getSkillStatus(opts?: SkillStatusOptions): Promise<SkillStatusReport> {
  const sourceDir = resolveSkillSourceDir();
  const targets = getSkillTargets(opts);
  const statuses: SkillTargetStatus[] = [];

  for (const target of targets) {
    let stats: Awaited<ReturnType<typeof lstat>> | null = null;
    try {
      stats = await lstat(target.path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        statuses.push({
          ...target,
          state: 'missing',
          linkTarget: null,
          pointsToSource: false,
        });
        continue;
      }
      throw err;
    }

    if (stats.isSymbolicLink()) {
      const rawLink = await readlink(target.path);
      const resolvedLink = path.resolve(path.dirname(target.path), rawLink);
      let validSkill = false;
      try {
        const skillStat = await stat(path.join(resolvedLink, 'SKILL.md'));
        validSkill = skillStat.isFile();
      } catch {
        validSkill = false;
      }
      const pointsToSource = validSkill && (await isSamePath(resolvedLink, sourceDir));
      statuses.push({
        ...target,
        state: validSkill ? 'linked' : 'broken',
        linkTarget: resolvedLink,
        pointsToSource,
      });
      continue;
    }

    if (stats.isDirectory()) {
      let validSkill = false;
      let matchesContent = false;
      const targetSkillMd = path.join(target.path, 'SKILL.md');
      try {
        const skillStat = await stat(targetSkillMd);
        validSkill = skillStat.isFile();
        if (validSkill) {
          const [srcContent, dstContent] = await Promise.all([
            readFile(path.join(sourceDir, 'SKILL.md'), 'utf8'),
            readFile(targetSkillMd, 'utf8'),
          ]);
          matchesContent = srcContent === dstContent;
        }
      } catch {
        validSkill = false;
      }
      statuses.push({
        ...target,
        state: validSkill ? 'installed' : 'broken',
        linkTarget: null,
        pointsToSource: matchesContent,
      });
      continue;
    }

    statuses.push({
      ...target,
      state: 'broken',
      linkTarget: null,
      pointsToSource: false,
    });
  }

  return {
    ok: statuses.every((s) => s.state === 'linked' || s.state === 'installed'),
    sourceDir,
    targets: statuses,
  };
}

export async function removeSkill(opts?: SkillRemoveOptions): Promise<SkillRemoveResult> {
  const targets = getSkillTargets(opts);
  const results: SkillTargetRemoveResult[] = [];

  for (const target of targets) {
    let stats: Awaited<ReturnType<typeof lstat>> | null = null;
    try {
      stats = await lstat(target.path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        results.push({ ...target, removed: false, existed: false });
        continue;
      }
      throw err;
    }

    if (stats.isSymbolicLink()) {
      await unlink(target.path);
    } else {
      await rm(target.path, { recursive: true, force: true });
    }
    results.push({ ...target, removed: true, existed: true });
  }

  return { targets: results };
}

export function registerSkillCommand(program: Command, _deps: CommandDeps): void {
  const skill = program
    .command('skill')
    .description('Install, inspect, or remove the portable rex-mobile agent skill');

  skill
    .command('setup')
    .description('Install rex-mobile SKILL.md for Claude Code, Codex/OpenCode/Pi, and Antigravity/Gemini')
    .option('--project', 'Install into <cwd>/.agents/skills/rex-mobile instead of global agent directories')
    .option('--copy', 'Copy skill directory instead of creating symlinks')
    .option('--json', 'Output JSON')
    .action(async (opts: { project?: boolean; copy?: boolean; json?: boolean }) => {
      const result = await setupSkill({
        project: Boolean(opts.project),
        copy: Boolean(opts.copy),
        cwd: process.cwd(),
      });
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        return;
      }
      process.stdout.write(`Skill source: ${result.sourceDir}\n`);
      for (const t of result.targets) {
        process.stdout.write(`  [${t.action}] ${t.label}: ${t.path}\n`);
      }
    });

  skill
    .command('status')
    .description('Check installation status of the rex-mobile agent skill')
    .option('--project', 'Check <cwd>/.agents/skills/rex-mobile instead of global agent directories')
    .option('--json', 'Output JSON')
    .action(async (opts: { project?: boolean; json?: boolean }) => {
      const report = await getSkillStatus({
        project: Boolean(opts.project),
        cwd: process.cwd(),
      });
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
        return;
      }
      process.stdout.write(`Skill source: ${report.sourceDir}\n`);
      for (const t of report.targets) {
        const extra = t.linkTarget ? ` -> ${t.linkTarget}` : '';
        process.stdout.write(`  [${t.state}] ${t.label}: ${t.path}${extra}\n`);
      }
    });

  skill
    .command('remove')
    .description('Remove installed rex-mobile agent skill links or copies')
    .option('--project', 'Remove from <cwd>/.agents/skills/rex-mobile instead of global agent directories')
    .option('--json', 'Output JSON')
    .action(async (opts: { project?: boolean; json?: boolean }) => {
      const result = await removeSkill({
        project: Boolean(opts.project),
        cwd: process.cwd(),
      });
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        return;
      }
      for (const t of result.targets) {
        const status = t.removed ? 'removed' : 'not-installed';
        process.stdout.write(`  [${status}] ${t.label}: ${t.path}\n`);
      }
    });
}
