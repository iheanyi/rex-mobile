import { spawn } from 'node:child_process';
import { closeSync, constants as fsConstants, existsSync, mkdirSync, openSync } from 'node:fs';
import { access, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BinaryResolution, ExecOptions, ExecResult } from '../types.js';

export class ExecError extends Error {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;

  constructor(cmd: string, args: string[], result: ExecResult) {
    const detail = result.stderr.trim() || result.stdout.trim() || `exit code ${result.exitCode}`;
    super(`Command failed (${cmd} ${args.join(' ')}): ${detail}`);
    this.name = 'ExecError';
    this.exitCode = result.exitCode;
    this.stdout = result.stdout;
    this.stderr = result.stderr;
    this.signal = result.signal;
    this.timedOut = result.timedOut;
  }
}

async function isExecutableFile(candidate: string): Promise<boolean> {
  try {
    const info = await stat(candidate);
    if (!info.isFile()) return false;
    await access(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findPackageRoot(): string | null {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  while (true) {
    const pkgPath = path.join(dir, 'package.json');
    if (existsSync(pkgPath)) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

async function findInPathEnv(name: string): Promise<string | null> {
  const pathEnv = process.env.PATH ?? '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    if (await isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

export async function resolveBinary(
  name: string,
  opts?: { cwd?: string; extraPaths?: string[]; allowNpx?: boolean },
): Promise<BinaryResolution | null> {
  // 1. Local node_modules/.bin walking up from cwd
  let dir = path.resolve(opts?.cwd ?? process.cwd());
  while (true) {
    const candidate = path.join(dir, 'node_modules', '.bin', name);
    if (await isExecutableFile(candidate)) {
      return { name, path: candidate, source: 'local-bin' };
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  // 2. rex-mobile's own package node_modules/.bin (including hoisted parent .bin)
  const pkgRoot = findPackageRoot();
  if (pkgRoot) {
    try {
      const rawPkg = await readFile(path.join(pkgRoot, 'package.json'), 'utf8');
      const parsedPkg = JSON.parse(rawPkg) as { name?: string };
      if (parsedPkg.name === 'rex-mobile' || existsSync(path.join(pkgRoot, 'node_modules'))) {
        const ownBin = path.join(pkgRoot, 'node_modules', '.bin', name);
        if (await isExecutableFile(ownBin)) {
          return { name, path: ownBin, source: 'package-bin' };
        }
        const hoistedBin = path.resolve(pkgRoot, '..', '.bin', name);
        if (await isExecutableFile(hoistedBin)) {
          return { name, path: hoistedBin, source: 'package-bin' };
        }
      }
    } catch {
      // Ignore malformed package.json during probe
    }
  }

  // 3. Global PATH
  const pathHit = await findInPathEnv(name);
  if (pathHit) {
    return { name, path: pathHit, source: 'path' };
  }

  // 4. Extra explicit paths
  if (opts?.extraPaths) {
    for (const extra of opts.extraPaths) {
      if (await isExecutableFile(extra)) {
        return { name, path: extra, source: 'extra-path' };
      }
    }
  }

  // 5. Optional npx fallback
  if (opts?.allowNpx) {
    const npxHit = await findInPathEnv('npx');
    if (npxHit) {
      return { name, path: npxHit, source: 'npx' };
    }
  }

  return null;
}

export async function exec(
  cmd: string,
  args: string[],
  opts?: ExecOptions,
): Promise<ExecResult> {
  return new Promise<ExecResult>((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let timeoutHandle: NodeJS.Timeout | undefined;
    let killHandle: NodeJS.Timeout | undefined;

    const child = spawn(cmd, args, {
      cwd: opts?.cwd,
      env: opts?.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const cleanup = () => {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (killHandle) clearTimeout(killHandle);
      if (opts?.signal) {
        opts.signal.removeEventListener('abort', onAbort);
      }
    };

    const finish = (result: ExecResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (opts?.reject && result.exitCode !== 0) {
        reject(new ExecError(cmd, args, result));
      } else {
        resolve(result);
      }
    };

    const terminateChild = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // Already exited
      }
      killHandle = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // Already exited
        }
      }, 2000);
      killHandle.unref();
    };

    const onAbort = () => {
      terminateChild();
    };

    if (opts?.signal) {
      if (opts.signal.aborted) {
        terminateChild();
      } else {
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    if (opts?.timeoutMs && opts.timeoutMs > 0) {
      timeoutHandle = setTimeout(() => {
        timedOut = true;
        terminateChild();
      }, opts.timeoutMs);
      timeoutHandle.unref();
    }

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      const result: ExecResult = {
        exitCode: 127,
        stdout,
        stderr: stderr ? `${stderr}\n${err.message}` : err.message,
        signal: null,
        timedOut,
      };
      if (opts?.reject) {
        reject(new ExecError(cmd, args, result));
      } else {
        resolve(result);
      }
    });

    child.on('close', (code, signal) => {
      finish({
        exitCode: code ?? (signal ? 1 : 0),
        stdout,
        stderr,
        signal,
        timedOut,
      });
    });

    child.stdin.on('error', () => {
      // Ignore EPIPE if child exits before stdin write/end completes
    });
    if (opts?.input !== undefined) {
      child.stdin.write(opts.input);
    }
    child.stdin.end();
  });
}

export async function spawnDetached(
  cmd: string,
  args: string[],
  opts: { logFile: string; env?: NodeJS.ProcessEnv; cwd?: string },
): Promise<{ pid: number }> {
  mkdirSync(path.dirname(opts.logFile), { recursive: true });
  const fd = openSync(opts.logFile, 'w');
  try {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env,
      detached: true,
      stdio: ['ignore', fd, fd],
    });

    const pid = await new Promise<number>((resolve, reject) => {
      child.once('error', (err) => {
        reject(err);
      });
      child.once('spawn', () => {
        if (child.pid === undefined) {
          reject(new Error(`Failed to obtain PID for detached process: ${cmd}`));
          return;
        }
        resolve(child.pid);
      });
    });

    child.unref();
    return { pid };
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Ignore close error
    }
  }
}

export function isPidAlive(pid: number | null | undefined): boolean {
  if (pid === null || pid === undefined || !Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

function sendSignalToGroupOrPid(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
    return;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ESRCH' && code !== 'EPERM') {
      throw err;
    }
  }
  try {
    process.kill(pid, signal);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ESRCH') {
      throw err;
    }
  }
}

export async function killProcessGroup(pid: number, graceMs = 5000): Promise<boolean> {
  if (!isPidAlive(pid)) {
    return true;
  }

  sendSignalToGroupOrPid(pid, 'SIGTERM');

  const deadline = Date.now() + Math.max(0, graceMs);
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  if (!isPidAlive(pid)) {
    return true;
  }

  sendSignalToGroupOrPid(pid, 'SIGKILL');
  const killDeadline = Date.now() + 500;
  while (Date.now() < killDeadline) {
    if (!isPidAlive(pid)) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  return !isPidAlive(pid);
}

export function sanitizeHolder(holder: string): string {
  return holder.replace(/[^a-zA-Z0-9._-]/g, '_');
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function renderTemplate(
  template: string,
  vars: Record<string, string | number | undefined>,
  rawKeys?: Set<string>,
): string {
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_match, key: string) => {
    const val = vars[key];
    if (val === undefined) {
      return '';
    }
    if (rawKeys?.has(key)) {
      return String(val);
    }
    if (typeof val === 'number') {
      if (!Number.isFinite(val)) {
        throw new Error(`Invalid numeric template variable "${key}": ${String(val)}`);
      }
      return String(val);
    }
    return shellQuote(val);
  });
}

// eslint-disable-next-line no-control-regex
const ESC_APC_REGEX = /\x1b_[^\x1b\x07]*(?:\x1b\\|\x07)/g;
// eslint-disable-next-line no-control-regex
const ESC_OSC_REGEX = /\x1b\][^\x1b\x07]*(?:\x1b\\|\x07)/g;
// eslint-disable-next-line no-control-regex
const ESC_CSI_REGEX = /\x1b\[[0-?]*[ -/]*[@-~]/g;
// eslint-disable-next-line no-control-regex
const ESC_SINGLE_REGEX = /\x1b[@-Z\\-_]/g;

export function stripTerminalEscapes(text: string): string {
  return text
    .replace(ESC_APC_REGEX, '')
    .replace(ESC_OSC_REGEX, '')
    .replace(ESC_CSI_REGEX, '')
    .replace(ESC_SINGLE_REGEX, '')
    .replace(/^(?:Gi=\d+[^\r\n]*?[;A-Za-z0-9+/=]+(?=\s*[\r\n{[]))/gm, '');
}

export function parseJsonSafe<T = unknown>(text: string): T {
  const cleaned = stripTerminalEscapes(text).trim();
  try {
    return JSON.parse(cleaned) as T;
  } catch {
    const objIdx = cleaned.indexOf('{');
    const arrIdx = cleaned.indexOf('[');
    let startIdx = -1;
    if (objIdx !== -1 && arrIdx !== -1) {
      startIdx = Math.min(objIdx, arrIdx);
    } else {
      startIdx = Math.max(objIdx, arrIdx);
    }
    if (startIdx === -1) {
      throw new SyntaxError(`No JSON object or array found in output: ${cleaned.slice(0, 120)}`);
    }
    const openChar = cleaned[startIdx];
    const closeChar = openChar === '{' ? '}' : ']';
    const endIdx = cleaned.lastIndexOf(closeChar);
    if (endIdx <= startIdx) {
      throw new SyntaxError(`Unterminated JSON payload in output: ${cleaned.slice(startIdx, startIdx + 120)}`);
    }
    return JSON.parse(cleaned.slice(startIdx, endIdx + 1)) as T;
  }
}
