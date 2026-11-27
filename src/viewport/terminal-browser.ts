import { spawn } from 'node:child_process';
import type {
  BinaryResolution,
  SplitDirection,
  TerminalBrowserInstance,
  TerminalBrowserListOutput,
} from '../types.js';
import { exec, parseJsonSafe, resolveBinary } from '../util/exec.js';

export function buildTerminalBrowserEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...baseEnv,
    TERMINAL_BROWSER_NO_TELEMETRY: '1',
  };
}

export async function resolveTerminalBrowserBinary(cwd?: string): Promise<BinaryResolution | null> {
  return resolveBinary('terminal-browser', { cwd });
}

function mapSplitForTerminalBrowser(split?: SplitDirection): string | undefined {
  if (!split || split === 'none') return undefined;
  if (split === 'below') return 'down';
  if (split === 'above') return 'up';
  return split;
}

export async function listTerminalBrowsers(opts?: {
  binPath?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<TerminalBrowserListOutput> {
  const binPath = opts?.binPath ?? (await resolveTerminalBrowserBinary(opts?.cwd))?.path;
  if (!binPath) {
    throw new Error('terminal-browser CLI not found on PATH.');
  }

  const result = await exec(binPath, ['ls', '--json'], {
    cwd: opts?.cwd,
    env: buildTerminalBrowserEnv(opts?.env),
    timeoutMs: 5000,
    reject: true,
  });

  const parsed = parseJsonSafe<TerminalBrowserListOutput | TerminalBrowserInstance[]>(
    result.stdout,
  );
  if (Array.isArray(parsed)) {
    return { browsers: parsed };
  }
  return {
    self: parsed.self,
    browsers: Array.isArray(parsed.browsers) ? parsed.browsers : [],
  };
}

export interface OpenTerminalBrowserOptions {
  url: string;
  split?: SplitDirection;
  size?: number;
  sshHost?: string;
  binPath?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export async function openTerminalBrowser(opts: OpenTerminalBrowserOptions): Promise<void> {
  const binPath = opts.binPath ?? (await resolveTerminalBrowserBinary(opts.cwd))?.path;
  if (!binPath) {
    throw new Error('terminal-browser CLI not found on PATH.');
  }

  const args: string[] = ['open'];
  const mappedSplit = mapSplitForTerminalBrowser(opts.split);
  if (mappedSplit) {
    args.push('--split', mappedSplit);
  }
  if (opts.size !== undefined) {
    const clamped = Math.min(0.95, Math.max(0.2, opts.size));
    args.push('--size', String(clamped));
  }
  if (opts.sshHost) {
    args.push('--ssh', opts.sshHost);
  }
  args.push(opts.url);

  const env = buildTerminalBrowserEnv(opts.env);

  await new Promise<void>((resolve, reject) => {
    const child = spawn(binPath, args, {
      cwd: opts.cwd,
      env,
      detached: true,
      stdio: 'ignore',
    });

    let settled = false;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(detachTimer);
      fn();
    };

    const detachTimer = setTimeout(() => {
      child.unref();
      settle(() => resolve());
    }, 150);

    child.once('error', (err) => {
      settle(() => reject(err));
    });

    child.once('exit', (code) => {
      if (code !== null && code !== 0) {
        settle(() =>
          reject(
            new Error(`terminal-browser open exited with code ${code}: ${binPath} ${args.join(' ')}`),
          ),
        );
        return;
      }
      settle(() => resolve());
    });
  });
}

export interface OpenTerminalBrowserTabOptions {
  binPath?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  retries?: number;
  pollMs?: number;
  browserKey?: string;
  split?: SplitDirection;
  size?: number;
  sshHost?: string;
}

export async function openTerminalBrowserTab(
  url: string,
  opts?: OpenTerminalBrowserTabOptions,
): Promise<{ browserKey?: string; fallbackToOpen: boolean }> {
  const binPath = opts?.binPath ?? (await resolveTerminalBrowserBinary(opts?.cwd))?.path;
  if (!binPath) {
    throw new Error('terminal-browser CLI not found on PATH.');
  }

  const env = buildTerminalBrowserEnv(opts?.env);
  const retries = opts?.retries ?? 10;
  const pollMs = opts?.pollMs ?? 150;

  let matchedKey = opts?.browserKey;
  if (!matchedKey) {
    for (let attempt = 0; attempt < retries; attempt++) {
      try {
        const listed = await listTerminalBrowsers({ binPath, cwd: opts?.cwd, env });
        const selfTab = listed.self?.tab;
        const selfPane = listed.self?.pane;
        const match =
          (selfTab ? listed.browsers.find((b) => b.tab === selfTab) : undefined) ??
          (selfPane ? listed.browsers.find((b) => b.pane === selfPane) : undefined) ??
          listed.browsers[0];
        if (match?.key) {
          matchedKey = match.key;
          break;
        }
      } catch {
        // Ignore transient ls errors while browser registers
      }
      if (attempt + 1 < retries && pollMs > 0) {
        await new Promise((r) => setTimeout(r, pollMs));
      }
    }
  }

  if (matchedKey) {
    await exec(binPath, ['new-tab', '--browser', matchedKey, url], {
      cwd: opts?.cwd,
      env,
      timeoutMs: 10000,
      reject: true,
    });
    return { browserKey: matchedKey, fallbackToOpen: false };
  }

  await openTerminalBrowser({
    url,
    split: opts?.split,
    size: opts?.size,
    sshHost: opts?.sshHost,
    binPath,
    cwd: opts?.cwd,
    env,
  });
  return { fallbackToOpen: true };
}
