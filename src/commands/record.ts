import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import type { Command } from 'commander';
import { loadConfig } from '../config/schema.js';
import { recordAvccStream } from '../runtime/avcc-recorder.js';
import { previewStatePath, readPreviewStateFile, resolveIosUdid } from '../runtime/ios.js';
import type { CommandDeps, PreviewState } from '../types.js';
import { isPidAlive, resolveBinary } from '../util/exec.js';
import { getAvccUrlOverride, getStateDir } from '../util/ports.js';

function parseDuration(value: string): number {
  const parsed = Number.parseFloat(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid --duration value: "${value}" (must be > 0 seconds)`);
  }
  return parsed;
}

function parseTimeout(value: string): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid --timeout value: "${value}" (must be positive milliseconds)`);
  }
  return parsed;
}

async function resolveAndroidAvccUrl(
  stateDir: string,
  opts: { avccUrl?: string; holder?: string },
): Promise<string> {
  if (opts.avccUrl) {
    return opts.avccUrl;
  }

  const envUrl = getAvccUrlOverride();
  if (envUrl) {
    return envUrl;
  }

  if (!opts.holder) {
    throw new Error(
      '--holder <task> or --avcc-url <url> is required to locate the Android AVCC stream.',
    );
  }

  const stateFile = previewStatePath(stateDir, 'android', opts.holder);
  if (!existsSync(stateFile)) {
    throw new Error(
      `No active Android preview for holder "${opts.holder}". Run \`rex-mobile start android --holder ${opts.holder}\` first, or pass --avcc-url.`,
    );
  }

  const state: PreviewState | null = await readPreviewStateFile(stateFile);
  if (!state || !isPidAlive(state.pid)) {
    throw new Error(
      `Android preview for "${opts.holder}" is not running (stale PID in ${stateFile}).`,
    );
  }

  if (state.codec === 'mjpeg') {
    throw new Error(
      `Android preview for "${opts.holder}" was started with --codec mjpeg; restart with --codec auto to record from /helper/<serial>/stream.avcc.`,
    );
  }

  if (!state.avcc_url) {
    throw new Error(`Preview state ${stateFile} has no avcc_url.`);
  }

  return state.avcc_url;
}

async function recordIosSimctlVideo(
  udid: string,
  outPath: string,
  durationSeconds?: number,
): Promise<string> {
  const resolvedOut = path.resolve(outPath);
  await mkdir(path.dirname(resolvedOut), { recursive: true });
  const xcrunBin = (await resolveBinary('xcrun'))?.path ?? 'xcrun';

  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      xcrunBin,
      ['simctl', 'io', udid, 'recordVideo', '--codec=h264', '--force', resolvedOut],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );

    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });

    let stopped = false;
    const stopChild = () => {
      if (stopped) return;
      stopped = true;
      try {
        child.kill('SIGINT');
      } catch {
        // Already exited
      }
    };

    process.once('SIGINT', stopChild);
    process.once('SIGTERM', stopChild);

    let timer: NodeJS.Timeout | undefined;
    if (durationSeconds !== undefined && durationSeconds > 0) {
      timer = setTimeout(stopChild, durationSeconds * 1000);
      timer.unref();
    }

    child.once('error', (err) => {
      if (timer) clearTimeout(timer);
      process.removeListener('SIGINT', stopChild);
      process.removeListener('SIGTERM', stopChild);
      reject(err);
    });

    child.once('close', (code) => {
      if (timer) clearTimeout(timer);
      process.removeListener('SIGINT', stopChild);
      process.removeListener('SIGTERM', stopChild);
      if (code === 0 || stopped) {
        resolve();
      } else {
        reject(new Error(`xcrun simctl recordVideo failed (${code}): ${stderr.trim()}`));
      }
    });
  });

  return resolvedOut;
}

export function registerRecordCommand(program: Command, deps: CommandDeps): void {
  program
    .command('record [platform]')
    .description('Record MP4 evidence from a live preview stream (android|ios)')
    .requiredOption('--out <path>', 'Destination MP4 file path')
    .option('--holder <task>', 'Holder whose preview is running')
    .option('--avcc-url <url>', 'Explicit AVCC stream URL')
    .option('--udid <udid>', 'Explicit iOS Simulator UDID (when recording ios)')
    .option('--duration <seconds>', 'Maximum recording duration in seconds', parseDuration)
    .option('--timeout <ms>', 'HTTP connection timeout in milliseconds', parseTimeout)
    .option('--config <path>', 'Path to .rex-mobile.json')
    .action(async (
      platformArg: string | undefined,
      opts: {
        out: string;
        holder?: string;
        avccUrl?: string;
        udid?: string;
        duration?: number;
        timeout?: number;
        config?: string;
      },
      cmd: Command,
    ) => {
      const platform = platformArg ?? 'android';
      if (platform !== 'android' && platform !== 'ios') {
        throw new Error(`Invalid platform "${platform}": expected android or ios.`);
      }

      const globals = cmd.optsWithGlobals<{ config?: string }>();
      const loaded = await loadConfig(process.cwd(), opts.config ?? globals.config);
      const stateDir = getStateDir(loaded.config.locks.dir);

      if (platform === 'ios' && !opts.avccUrl) {
        let udid = opts.udid;
        if (!udid && opts.holder) {
          const stateFile = previewStatePath(stateDir, 'ios', opts.holder);
          const state = await readPreviewStateFile(stateFile);
          if (state && isPidAlive(state.pid)) {
            udid = state.device;
          }
        }
        if (!udid) {
          udid = await resolveIosUdid(loaded.config, null);
        }
        const outFile = await recordIosSimctlVideo(udid, opts.out, opts.duration);
        console.log(outFile);
        return;
      }

      const avccUrl = await resolveAndroidAvccUrl(stateDir, {
        avccUrl: opts.avccUrl,
        holder: opts.holder,
      });

      const ac = new AbortController();
      const onStopSignal = () => {
        ac.abort();
      };
      process.once('SIGINT', onStopSignal);
      process.once('SIGTERM', onStopSignal);

      try {
        const recorder = deps.recordAvcc ?? recordAvccStream;
        const result = await recorder({
          avccUrl,
          outPath: opts.out,
          durationSeconds: opts.duration,
          timeoutMs: opts.timeout,
          signal: ac.signal,
        });
        console.log(result.outPath);
      } finally {
        process.removeListener('SIGINT', onStopSignal);
        process.removeListener('SIGTERM', onStopSignal);
      }
    });
}
