import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { Transform, type TransformCallback } from 'node:stream';
import type { RecordOptions, RecordResult } from '../types.js';
import { resolveBinary } from '../util/exec.js';

export const ANNEX_B_START = Buffer.from([0x00, 0x00, 0x00, 0x01]);
export const AVCC_TAG_DESCRIPTION = 1;
export const AVCC_TAG_KEYFRAME = 2;
export const AVCC_TAG_DELTA = 3;
export const AVCC_TAG_SEED = 4;

export function parseAvccDescription(payload: Uint8Array): Buffer {
  if (payload.length < 7) {
    return Buffer.alloc(0);
  }

  const parts: Buffer[] = [];
  let offset = 5;
  const numSps = payload[offset]! & 0x1f;
  offset += 1;

  for (let i = 0; i < numSps; i += 1) {
    if (offset + 2 > payload.length) {
      return Buffer.concat(parts);
    }
    const spsLen = (payload[offset]! << 8) | payload[offset + 1]!;
    offset += 2;
    if (offset + spsLen > payload.length) {
      return Buffer.concat(parts);
    }
    if (spsLen > 0) {
      parts.push(ANNEX_B_START, Buffer.from(payload.subarray(offset, offset + spsLen)));
    }
    offset += spsLen;
  }

  if (offset >= payload.length) {
    return Buffer.concat(parts);
  }

  const numPps = payload[offset]!;
  offset += 1;

  for (let i = 0; i < numPps; i += 1) {
    if (offset + 2 > payload.length) {
      return Buffer.concat(parts);
    }
    const ppsLen = (payload[offset]! << 8) | payload[offset + 1]!;
    offset += 2;
    if (offset + ppsLen > payload.length) {
      return Buffer.concat(parts);
    }
    if (ppsLen > 0) {
      parts.push(ANNEX_B_START, Buffer.from(payload.subarray(offset, offset + ppsLen)));
    }
    offset += ppsLen;
  }

  return Buffer.concat(parts);
}

export function avccNalsToAnnexB(payload: Uint8Array): Buffer {
  const parts: Buffer[] = [];
  let offset = 0;
  const total = payload.length;

  while (offset + 4 <= total) {
    const nalLen =
      ((payload[offset]! << 24) >>> 0) +
      (payload[offset + 1]! << 16) +
      (payload[offset + 2]! << 8) +
      payload[offset + 3]!;
    offset += 4;
    if (nalLen === 0 || offset + nalLen > total) {
      break;
    }
    parts.push(ANNEX_B_START, Buffer.from(payload.subarray(offset, offset + nalLen)));
    offset += nalLen;
  }

  return Buffer.concat(parts);
}

export class AvccToAnnexBTransform extends Transform {
  private buffer: Buffer = Buffer.alloc(0);
  private lastDescription: Buffer | null = null;
  private sentDescription = false;

  override _transform(
    chunk: Buffer | Uint8Array | string,
    _encoding: BufferEncoding,
    callback: TransformCallback,
  ): void {
    const incoming = Buffer.isBuffer(chunk)
      ? chunk
      : typeof chunk === 'string'
        ? Buffer.from(chunk)
        : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);

    if (incoming.length === 0) {
      callback();
      return;
    }

    this.buffer =
      this.buffer.length === 0 ? incoming : Buffer.concat([this.buffer, incoming]);

    let offset = 0;
    while (offset + 4 <= this.buffer.length) {
      const bodyLen = this.buffer.readUInt32BE(offset);
      if (bodyLen === 0) {
        offset += 4;
        continue;
      }
      if (offset + 4 + bodyLen > this.buffer.length) {
        break;
      }

      const tag = this.buffer[offset + 4]!;
      const payload = this.buffer.subarray(offset + 5, offset + 4 + bodyLen);
      offset += 4 + bodyLen;

      if (tag === AVCC_TAG_DESCRIPTION) {
        const spsPps = parseAvccDescription(payload);
        if (spsPps.length > 0) {
          this.lastDescription = Buffer.from(spsPps);
          this.sentDescription = true;
          this.push(spsPps);
        }
      } else if (tag === AVCC_TAG_KEYFRAME) {
        const frame = avccNalsToAnnexB(payload);
        if (frame.length > 0) {
          if (this.lastDescription && !this.sentDescription) {
            this.push(this.lastDescription);
            this.sentDescription = true;
          }
          this.push(frame);
        }
      } else if (tag === AVCC_TAG_DELTA) {
        if (!this.sentDescription) {
          continue;
        }
        const frame = avccNalsToAnnexB(payload);
        if (frame.length > 0) {
          this.push(frame);
        }
      } else if (tag === AVCC_TAG_SEED) {
        continue;
      }
    }

    if (offset > 0) {
      this.buffer =
        offset >= this.buffer.length
          ? Buffer.alloc(0)
          : Buffer.from(this.buffer.subarray(offset));
    }

    callback();
  }

  override _flush(callback: TransformCallback): void {
    this.buffer = Buffer.alloc(0);
    callback();
  }
}

export async function recordAvccStream(opts: RecordOptions): Promise<RecordResult> {
  if (opts.signal?.aborted) {
    throw new Error('Recording aborted before start.');
  }

  const ffmpegBin = opts.ffmpegPath ?? (await resolveBinary('ffmpeg'))?.path;
  if (!ffmpegBin) {
    throw new Error('ffmpeg is not installed on PATH.');
  }

  const outPath = path.resolve(opts.outPath);
  await mkdir(path.dirname(outPath), { recursive: true });

  const connectTimeoutMs = opts.timeoutMs ?? 15_000;
  const ac = new AbortController();
  let stopRequested = false;
  let timedOutConnect = false;

  const onExternalAbort = () => {
    stopRequested = true;
    ac.abort();
  };
  opts.signal?.addEventListener('abort', onExternalAbort, { once: true });

  const connectTimer = setTimeout(() => {
    timedOutConnect = true;
    ac.abort(new Error(`Timed out connecting to ${opts.avccUrl} after ${connectTimeoutMs}ms`));
  }, connectTimeoutMs);
  connectTimer.unref();

  let resp: Response;
  try {
    resp = await fetch(opts.avccUrl, {
      headers: { Accept: 'application/octet-stream' },
      signal: ac.signal,
    });
  } catch (err) {
    clearTimeout(connectTimer);
    opts.signal?.removeEventListener('abort', onExternalAbort);
    if (timedOutConnect) {
      throw new Error(`Timed out connecting to ${opts.avccUrl} after ${connectTimeoutMs}ms`);
    }
    if (stopRequested) {
      throw new Error(`Recording aborted before receiving data from ${opts.avccUrl}`);
    }
    throw new Error(
      `Failed connecting to AVCC stream ${opts.avccUrl}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  clearTimeout(connectTimer);

  if (!resp.ok || !resp.body) {
    opts.signal?.removeEventListener('abort', onExternalAbort);
    throw new Error(
      `Failed to fetch AVCC stream (${resp.status} ${resp.statusText}) from ${opts.avccUrl}`,
    );
  }

  const ffmpegProc = spawn(
    ffmpegBin,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'h264',
      '-i',
      'pipe:0',
      '-c:v',
      'copy',
      '-movflags',
      '+faststart',
      outPath,
    ],
    { detached: true, stdio: ['pipe', 'ignore', 'pipe'] },
  );

  let stderrText = '';
  ffmpegProc.stderr?.setEncoding('utf8');
  ffmpegProc.stderr?.on('data', (chunk: string) => {
    stderrText += chunk;
  });

  let ffmpegExited = false;
  let ffmpegExitCode: number | null = null;
  let ffmpegError: Error | null = null;

  const ffmpegClosePromise = new Promise<number>((resolve, reject) => {
    ffmpegProc.once('error', (err) => {
      ffmpegError = err;
      ffmpegExited = true;
      reject(err);
    });
    ffmpegProc.once('close', (code, signal) => {
      ffmpegExited = true;
      ffmpegExitCode = code ?? (signal ? 1 : 0);
      resolve(ffmpegExitCode);
    });
  });
  ffmpegClosePromise.catch(() => {
    // Prevent unhandled rejection if thrown earlier
  });

  ffmpegProc.stdin?.on('error', () => {
    // Ignore EPIPE on early ffmpeg shutdown; exit code & stderr handle diagnostics
  });

  const transform = new AvccToAnnexBTransform();
  let bytesWritten = 0;
  transform.on('data', (annexBChunk: Buffer) => {
    bytesWritten += annexBChunk.length;
  });

  if (ffmpegProc.stdin) {
    transform.pipe(ffmpegProc.stdin);
  }

  let durationTimer: NodeJS.Timeout | undefined;
  if (opts.durationSeconds !== undefined && opts.durationSeconds > 0) {
    durationTimer = setTimeout(() => {
      stopRequested = true;
      ac.abort();
    }, opts.durationSeconds * 1000);
    durationTimer.unref();
  }

  const reader = resp.body.getReader();

  try {
    while (!stopRequested && !ffmpegExited) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value && value.length > 0 && !ffmpegExited) {
        const ok = transform.write(value);
        if (!ok && !stopRequested && !ffmpegExited) {
          await Promise.race([
            once(transform, 'drain'),
            new Promise<void>((resolve) => {
              ac.signal.addEventListener('abort', () => resolve(), { once: true });
            }),
          ]);
        }
      }
    }
  } catch (err) {
    if (!stopRequested) {
      throw new Error(
        `Failed reading AVCC stream ${opts.avccUrl}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  } finally {
    if (durationTimer) {
      clearTimeout(durationTimer);
    }
    opts.signal?.removeEventListener('abort', onExternalAbort);
    try {
      await reader.cancel();
    } catch {
      // Ignore reader cancel errors
    }

    const transformEnded = once(transform, 'end').catch(() => {});
    transform.end();
    await transformEnded;

    if (ffmpegProc.stdin && !ffmpegProc.stdin.destroyed && !ffmpegProc.stdin.writableEnded) {
      ffmpegProc.stdin.end();
    }

    let killTimer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        ffmpegClosePromise,
        new Promise<void>((resolve) => {
          killTimer = setTimeout(() => {
            if (!ffmpegExited) {
              try {
                ffmpegProc.kill('SIGKILL');
              } catch {
                // Already exited
              }
            }
            resolve();
          }, 15_000);
          killTimer.unref();
        }),
      ]);
      if (!ffmpegExited) {
        await ffmpegClosePromise;
      }
    } finally {
      if (killTimer) {
        clearTimeout(killTimer);
      }
    }
  }

  if (ffmpegError) {
    await rm(outPath, { force: true }).catch(() => {});
    throw ffmpegError;
  }

  if (bytesWritten === 0) {
    await rm(outPath, { force: true }).catch(() => {});
    throw new Error(`Stream closed before any H.264 frames arrived from ${opts.avccUrl}`);
  }

  if (ffmpegExitCode !== 0) {
    throw new Error(
      `ffmpeg exited with code ${String(ffmpegExitCode)}: ${stderrText.trim() || 'unknown error'}`,
    );
  }

  return {
    outPath,
    bytesWritten,
  };
}
