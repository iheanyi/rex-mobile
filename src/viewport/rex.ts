import { constants as fsConstants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import path from 'node:path';
import type { BinaryResolution, WorkspaceOptions, WorkspaceResult } from '../types.js';
import { exec, parseJsonSafe, resolveBinary, shellQuote } from '../util/exec.js';
import { getRexBinOverride, REX_APP_BIN } from '../util/ports.js';

export interface RexSessionSummary {
  session_id?: string;
  label?: string;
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

export async function resolveRexBinary(cwd?: string): Promise<BinaryResolution | null> {
  const override = getRexBinOverride();
  if (override) {
    if (await isExecutable(override)) {
      return { name: 'rex', path: override, source: 'extra-path' };
    }
    return null;
  }
  return resolveBinary('rex', { cwd, extraPaths: [REX_APP_BIN] });
}

function formatCommand(binPath: string, args: string[]): string {
  const parts = [binPath, ...args].map((part) =>
    /^[a-zA-Z0-9._/:=@-]+$/.test(part) ? part : shellQuote(part),
  );
  return parts.join(' ');
}

export async function listRexSessions(
  rexBin?: string,
  cwd?: string,
): Promise<RexSessionSummary[]> {
  const bin = rexBin ?? (await resolveRexBinary(cwd))?.path;
  if (!bin) {
    return [];
  }
  const result = await exec(bin, ['ls', '--json'], { cwd, timeoutMs: 5000, reject: false });
  if (result.exitCode !== 0 || !result.stdout.trim()) {
    return [];
  }
  try {
    const parsed = parseJsonSafe<RexSessionSummary[] | { sessions?: RexSessionSummary[] }>(
      result.stdout,
    );
    if (Array.isArray(parsed)) {
      return parsed;
    }
    return Array.isArray(parsed.sessions) ? parsed.sessions : [];
  } catch {
    return [];
  }
}

export function buildRexWorkspaceArgs(sessionName: string, cwd: string): string[][] {
  return [
    // Window 1 (code): 60% editor/shell | 40% live viewport
    ['new', sessionName, '--cwd', cwd, '--window', 'code', '--json'],
    [
      'split',
      '-s',
      sessionName,
      '-w',
      'code',
      '--split=right',
      '--ratio',
      '40',
      '--cwd',
      cwd,
      '--label',
      'viewport',
      '--focus=false',
      '--json',
    ],
    // Window 2 (devices): build shell | iOS serve-sim | Android serve-avd
    ['window', 'new', '-s', sessionName, 'devices', '--cwd', cwd, '--focus=false', '--json'],
    [
      'split',
      '-s',
      sessionName,
      '-w',
      'devices',
      '--split=below',
      '--ratio',
      '66',
      '--cwd',
      cwd,
      '--label',
      'ios-preview',
      '--focus=false',
      '--json',
    ],
    [
      'split',
      '-s',
      sessionName,
      '-w',
      'devices',
      '-b',
      'ios-preview',
      '--split=below',
      '--ratio',
      '50',
      '--cwd',
      cwd,
      '--label',
      'android-preview',
      '--focus=false',
      '--json',
    ],
    // Window 3 (monitor): status dashboard | device logs
    ['window', 'new', '-s', sessionName, 'monitor', '--cwd', cwd, '--focus=false', '--json'],
    [
      'split',
      '-s',
      sessionName,
      '-w',
      'monitor',
      '--split=right',
      '--ratio',
      '50',
      '--cwd',
      cwd,
      '--label',
      'logs',
      '--focus=false',
      '--json',
    ],
  ];
}

export async function createRexWorkspace(opts: WorkspaceOptions): Promise<WorkspaceResult> {
  const cwd = path.resolve(opts.cwd);
  const dryRun = Boolean(opts.dryRun);
  const rex = await resolveRexBinary(cwd);
  if (!rex) {
    throw new Error(
      'Rex CLI not found. Install Rex.app or run "rex-mobile doctor --fix" to symlink ~/.local/bin/rex.',
    );
  }

  const sessions = await listRexSessions(rex.path, cwd);
  const exists = sessions.some((s) => s.label === opts.sessionName);
  if (exists) {
    return {
      sessionName: opts.sessionName,
      created: false,
      dryRun,
      commands: [],
    };
  }

  const argList = buildRexWorkspaceArgs(opts.sessionName, cwd);
  const commands = argList.map((args) => formatCommand(rex.path, args));

  if (dryRun) {
    return {
      sessionName: opts.sessionName,
      created: false,
      dryRun: true,
      commands,
    };
  }

  for (const args of argList) {
    await exec(rex.path, args, { cwd, timeoutMs: 15000, reject: true });
  }

  return {
    sessionName: opts.sessionName,
    created: true,
    dryRun: false,
    commands,
  };
}
