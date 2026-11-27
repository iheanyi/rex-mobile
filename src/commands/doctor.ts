import { constants as fsConstants } from 'node:fs';
import { access, lstat, mkdir, stat, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Command } from 'commander';
import type {
  CommandDeps,
  DoctorCheckGroup,
  DoctorReport,
  ToolCheckResult,
} from '../types.js';
import { exec, resolveBinary, stripTerminalEscapes } from '../util/exec.js';
import { getRexBinOverride, REX_APP_BIN } from '../util/ports.js';
import { resolveRexBinary } from '../viewport/rex.js';
import { buildTerminalBrowserEnv } from '../viewport/terminal-browser.js';

export interface RunDoctorOptions {
  fix?: boolean;
  cwd?: string;
  platform?: NodeJS.Platform;
  homeDir?: string;
  binDir?: string;
  rexAppBin?: string;
}

async function isExecutable(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return false;
    await access(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await lstat(filePath);
    return true;
  } catch {
    return false;
  }
}

async function probeVersion(
  binPath: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
): Promise<string | null> {
  const result = await exec(binPath, args, {
    env,
    timeoutMs: 3000,
    reject: false,
  });
  const combined = stripTerminalEscapes(result.stdout || result.stderr).trim();
  if (!combined) return null;
  const firstLine = combined.split(/\r?\n/).find((line) => line.trim().length > 0);
  return firstLine ? firstLine.trim() : null;
}

async function checkStandardTool(opts: {
  name: string;
  required: boolean;
  group: DoctorCheckGroup;
  versionArgs: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<ToolCheckResult> {
  const resolved = await resolveBinary(opts.name, { cwd: opts.cwd });
  if (!resolved) {
    return {
      name: opts.name,
      installed: false,
      required: opts.required,
      path: null,
      version: null,
      group: opts.group,
    };
  }
  const version = await probeVersion(resolved.path, opts.versionArgs, opts.env);
  return {
    name: opts.name,
    installed: true,
    required: opts.required,
    path: resolved.path,
    version,
    group: opts.group,
  };
}

export async function runDoctor(opts?: RunDoctorOptions): Promise<DoctorReport> {
  const platform = opts?.platform ?? process.platform;
  const cwd = opts?.cwd ?? process.cwd();
  const homeDir = opts?.homeDir ?? process.env.HOME ?? os.homedir();
  const targetBinDir = opts?.binDir ?? path.join(homeDir, '.local', 'bin');
  const rexAppBin = opts?.rexAppBin ?? REX_APP_BIN;
  const tbEnv = buildTerminalBrowserEnv(process.env);

  let rexFixNote: string | undefined;
  let tbFixNote: string | undefined;

  if (opts?.fix) {
    const rexLinkPath = path.join(targetBinDir, 'rex');
    if ((await isExecutable(rexAppBin)) && !(await pathExists(rexLinkPath))) {
      await mkdir(targetBinDir, { recursive: true });
      await symlink(rexAppBin, rexLinkPath);
      rexFixNote = `Symlinked ${rexLinkPath} -> ${rexAppBin}`;
    }

    const tbPre = await resolveBinary('terminal-browser', { cwd });
    if (tbPre) {
      const settings: Array<[string, string]> = [
        ['telemetry.usage', 'off'],
        ['telemetry.crashReports', 'off'],
        ['updates.check', 'off'],
      ];
      for (const [key, value] of settings) {
        await exec(tbPre.path, ['config', 'set', key, value], {
          cwd,
          env: tbEnv,
          timeoutMs: 5000,
          reject: false,
        });
      }
      tbFixNote = 'Disabled terminal-browser telemetry & update checks';
    }
  }

  const tools: Record<string, ToolCheckResult> = {};

  // 1. Control plane (required)
  tools['serve-sim'] = await checkStandardTool({
    name: 'serve-sim',
    required: platform === 'darwin',
    group: 'control-plane',
    versionArgs: ['--version'],
    cwd,
  });
  tools['serve-avd'] = await checkStandardTool({
    name: 'serve-avd',
    required: true,
    group: 'control-plane',
    versionArgs: ['--version'],
    cwd,
  });
  tools.ffmpeg = await checkStandardTool({
    name: 'ffmpeg',
    required: true,
    group: 'control-plane',
    versionArgs: ['-version'],
    cwd,
  });

  // 2. Platform SDKs
  tools.adb = await checkStandardTool({
    name: 'adb',
    required: false,
    group: 'platform',
    versionArgs: ['version'],
    cwd,
  });
  if (platform === 'darwin') {
    tools.xcrun = await checkStandardTool({
      name: 'xcrun',
      required: false,
      group: 'platform',
      versionArgs: ['--version'],
      cwd,
    });
  }

  // 3. Optional viewport / mux
  const rexOverride = getRexBinOverride();
  const rexOnPathRes = rexOverride
    ? await resolveRexBinary(cwd)
    : await resolveBinary('rex', { cwd });
  const rexRes = rexOnPathRes ?? (rexOverride ? null : await resolveRexBinary(cwd));
  const rexOnPath = rexOnPathRes !== null;

  if (rexRes) {
    const version = await probeVersion(rexRes.path, ['version']);
    const note =
      rexFixNote ??
      (!rexOnPath
        ? 'Found in Rex.app; run "rex-mobile doctor --fix" to symlink into ~/.local/bin/rex'
        : undefined);
    tools.rex = {
      name: 'rex',
      installed: true,
      required: false,
      path: rexRes.path,
      version,
      group: 'optional-viewport',
      ...(note ? { note } : {}),
    };
  } else {
    tools.rex = {
      name: 'rex',
      installed: false,
      required: false,
      path: null,
      version: null,
      group: 'optional-viewport',
      ...(rexFixNote ? { note: rexFixNote } : {}),
    };
  }

  const tbCheck = await checkStandardTool({
    name: 'terminal-browser',
    required: false,
    group: 'optional-viewport',
    versionArgs: ['--version'],
    cwd,
    env: tbEnv,
  });
  if (tbFixNote) {
    tbCheck.note = tbFixNote;
  }
  tools['terminal-browser'] = tbCheck;

  // 4. Optional web
  tools['agent-browser'] = await checkStandardTool({
    name: 'agent-browser',
    required: false,
    group: 'optional-web',
    versionArgs: ['--version'],
    cwd,
  });

  const controlPlaneOk = Object.values(tools)
    .filter((tool) => tool.group === 'control-plane' && tool.required)
    .every((tool) => tool.installed);

  const viewportOk = Boolean(tools.rex?.installed && tools['terminal-browser']?.installed);

  return {
    ok: controlPlaneOk,
    control_plane_ok: controlPlaneOk,
    viewport_ok: viewportOk,
    rex_on_path: rexOnPath,
    platform,
    tools,
  };
}

function formatDoctorReport(report: DoctorReport): string {
  const groups: Array<{ id: DoctorCheckGroup; title: string }> = [
    { id: 'control-plane', title: 'Control Plane (required)' },
    { id: 'platform', title: 'Platform SDKs' },
    { id: 'optional-viewport', title: 'Optional Viewport / Mux' },
    { id: 'optional-web', title: 'Optional Web' },
  ];

  const lines: string[] = [
    `rex-mobile doctor (${report.platform}) — control_plane_ok=${report.control_plane_ok} viewport_ok=${report.viewport_ok}`,
  ];

  for (const group of groups) {
    const entries = Object.values(report.tools).filter((t) => t.group === group.id);
    if (entries.length === 0) continue;
    lines.push('', `${group.title}:`);
    for (const tool of entries) {
      const icon = tool.installed ? 'OK' : tool.required ? 'MISSING (required)' : 'missing (optional)';
      const details = [tool.version, tool.path, tool.note].filter(Boolean).join(' — ');
      lines.push(`  - ${tool.name}: ${icon}${details ? ` (${details})` : ''}`);
    }
  }

  return lines.join('\n');
}

export function registerDoctorCommand(program: Command, _deps: CommandDeps): void {
  program
    .command('doctor')
    .description('Check required control-plane binaries, platform SDKs, and optional viewport tools')
    .option('--json', 'Output JSON report')
    .option('--fix', 'Symlink Rex.app CLI to ~/.local/bin/rex and disable terminal-browser telemetry')
    .action(async (opts: { json?: boolean; fix?: boolean }) => {
      const report = await runDoctor({ fix: Boolean(opts.fix) });
      if (opts.json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(formatDoctorReport(report));
      }
      if (!report.ok) {
        process.exitCode = 1;
      }
    });
}
