import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Command } from 'commander';
import { afterEach, describe, expect, it } from 'vitest';
import { registerRecordCommand } from '../src/commands/record.js';
import {
  ANNEX_B_START,
  AVCC_TAG_DELTA,
  AVCC_TAG_DESCRIPTION,
  AVCC_TAG_KEYFRAME,
  AVCC_TAG_SEED,
  AvccToAnnexBTransform,
  avccNalsToAnnexB,
  parseAvccDescription,
  recordAvccStream,
} from '../src/runtime/avcc-recorder.js';
import type { CommandDeps, LockProvider } from '../src/types.js';
import { resolveBinary } from '../src/util/exec.js';

function wrapAvccEnvelope(tag: number, payload: Buffer): Buffer {
  const header = Buffer.allocUnsafe(5);
  header.writeUInt32BE(payload.length + 1, 0);
  header.writeUInt8(tag, 4);
  return Buffer.concat([header, payload]);
}

function buildAvccDescription(sps: Buffer, pps: Buffer): Buffer {
  const spsLen = Buffer.allocUnsafe(2);
  spsLen.writeUInt16BE(sps.length, 0);
  const ppsLen = Buffer.allocUnsafe(2);
  ppsLen.writeUInt16BE(pps.length, 0);
  return Buffer.concat([
    Buffer.from([1, sps[1] ?? 0x42, sps[2] ?? 0xe0, sps[3] ?? 0x1e, 0xff, 0xe1]),
    spsLen,
    sps,
    Buffer.from([1]),
    ppsLen,
    pps,
  ]);
}

function avccLengthPrefixed(nals: Buffer[]): Buffer {
  const parts: Buffer[] = [];
  for (const nal of nals) {
    const lenBuf = Buffer.allocUnsafe(4);
    lenBuf.writeUInt32BE(nal.length, 0);
    parts.push(lenBuf, nal);
  }
  return Buffer.concat(parts);
}

function splitAnnexBNals(annexB: Buffer): Buffer[] {
  const nals: Buffer[] = [];
  let i = 0;
  let start = -1;
  while (i < annexB.length - 2) {
    if (annexB[i] === 0 && annexB[i + 1] === 0 && annexB[i + 2] === 1) {
      const sc = i > 0 && annexB[i - 1] === 0 ? i - 1 : i;
      if (start >= 0 && sc > start) {
        nals.push(annexB.subarray(start, sc));
      }
      start = i + 3;
      i += 3;
    } else {
      i += 1;
    }
  }
  if (start >= 0 && annexB.length > start) {
    nals.push(annexB.subarray(start));
  }
  return nals;
}

function annexBToAvccEnvelopes(annexB: Buffer): {
  headerEnvelopes: Buffer;
  frameEnvelopes: Buffer[];
} {
  const nals = splitAnnexBNals(annexB);
  let sps: Buffer | null = null;
  let pps: Buffer | null = null;
  let descSent = false;
  const headerParts: Buffer[] = [
    wrapAvccEnvelope(AVCC_TAG_SEED, Buffer.from('\x89PNG\r\n\x1a\nseed')),
    // Pre-description delta that MUST be dropped by AvccToAnnexBTransform
    wrapAvccEnvelope(AVCC_TAG_DELTA, avccLengthPrefixed([Buffer.from([0x41, 0x9a, 0x00])])),
  ];
  const frameEnvelopes: Buffer[] = [];

  for (const nal of nals) {
    const nalType = (nal[0] ?? 0) & 0x1f;
    if (nalType === 7) {
      sps = nal;
    } else if (nalType === 8) {
      pps = nal;
    } else if (nalType === 5 || nalType === 1) {
      if (sps && pps && !descSent) {
        headerParts.push(
          wrapAvccEnvelope(AVCC_TAG_DESCRIPTION, buildAvccDescription(sps, pps)),
        );
        descSent = true;
      }
      const tag = nalType === 5 ? AVCC_TAG_KEYFRAME : AVCC_TAG_DELTA;
      frameEnvelopes.push(wrapAvccEnvelope(tag, avccLengthPrefixed([nal])));
    }
  }

  return {
    headerEnvelopes: Buffer.concat(headerParts),
    frameEnvelopes,
  };
}

async function runTransform(chunks: Buffer[]): Promise<Buffer> {
  const transform = new AvccToAnnexBTransform();
  const out: Buffer[] = [];
  transform.on('data', (chunk: Buffer) => out.push(chunk));
  for (const chunk of chunks) {
    transform.write(chunk);
  }
  transform.end();
  await new Promise<void>((resolve) => transform.once('end', resolve));
  return Buffer.concat(out);
}

describe('avcc-recorder', () => {
  const tempDirs: string[] = [];
  const servers: http.Server[] = [];
  const savedEnv: Record<string, string | undefined> = {};

  async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'rex-mobile-avcc-test-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const key of ['REX_MOBILE_STATE_DIR', 'REX_MOBILE_LOCK_DIR', 'REX_MOBILE_AVCC_URL']) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
    while (servers.length > 0) {
      const srv = servers.pop();
      if (srv) {
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  describe('AvccToAnnexBTransform unit tests', () => {
    it('unpacks tag 1/2/3, skips tag 4 seed, drops pre-description deltas, and handles multi-NAL frames', async () => {
      const sps = Buffer.from([0x67, 0x42, 0xe0, 0x1e, 0xaa]);
      const pps = Buffer.from([0x68, 0xce, 0x3c, 0x80]);
      const idr1 = Buffer.from([0x65, 0x88, 0x84, 0x01]);
      const idr2 = Buffer.from([0x65, 0x02, 0x03]);
      const delta = Buffer.from([0x41, 0x9a, 0x22]);

      const wire = Buffer.concat([
        wrapAvccEnvelope(AVCC_TAG_SEED, Buffer.from('png-seed-bytes')),
        wrapAvccEnvelope(AVCC_TAG_DELTA, avccLengthPrefixed([delta])),
        wrapAvccEnvelope(AVCC_TAG_DESCRIPTION, buildAvccDescription(sps, pps)),
        wrapAvccEnvelope(AVCC_TAG_KEYFRAME, avccLengthPrefixed([idr1, idr2])),
        wrapAvccEnvelope(AVCC_TAG_DELTA, avccLengthPrefixed([delta])),
      ]);

      const expected = Buffer.concat([
        ANNEX_B_START,
        sps,
        ANNEX_B_START,
        pps,
        ANNEX_B_START,
        idr1,
        ANNEX_B_START,
        idr2,
        ANNEX_B_START,
        delta,
      ]);

      expect(await runTransform([wire])).toEqual(expected);
      expect(parseAvccDescription(Buffer.from([1, 2]))).toEqual(Buffer.alloc(0));
      expect(avccNalsToAnnexB(avccLengthPrefixed([idr1, idr2]))).toEqual(
        Buffer.concat([ANNEX_B_START, idr1, ANNEX_B_START, idr2]),
      );
    });

    it('reassembles envelopes cleanly across arbitrary 1-byte and 3-byte TCP chunk splits', async () => {
      const sps = Buffer.from([0x67, 0x42, 0xe0, 0x1e, 0x99, 0x88]);
      const pps = Buffer.from([0x68, 0xce, 0x3c, 0x80]);
      const idr = Buffer.from([0x65, 0x88, 0x84, 0x01, 0x02, 0x03]);
      const delta = Buffer.from([0x41, 0x9a, 0x22, 0x33]);

      const wire = Buffer.concat([
        wrapAvccEnvelope(AVCC_TAG_SEED, Buffer.from('seed')),
        wrapAvccEnvelope(AVCC_TAG_DESCRIPTION, buildAvccDescription(sps, pps)),
        wrapAvccEnvelope(AVCC_TAG_KEYFRAME, avccLengthPrefixed([idr])),
        wrapAvccEnvelope(AVCC_TAG_DELTA, avccLengthPrefixed([delta])),
      ]);

      const whole = await runTransform([wire]);

      const singleBytes: Buffer[] = [];
      for (let i = 0; i < wire.length; i += 1) {
        singleBytes.push(wire.subarray(i, i + 1));
      }
      expect(await runTransform(singleBytes)).toEqual(whole);

      const threeBytes: Buffer[] = [];
      for (let i = 0; i < wire.length; i += 3) {
        threeBytes.push(wire.subarray(i, Math.min(i + 3, wire.length)));
      }
      expect(await runTransform(threeBytes)).toEqual(whole);
    });
  });

  describe('real ffmpeg + ffprobe integration', () => {
    it('muxes valid H.264 MP4 from /helper/emulator-5554/stream.avcc for both natural EOF and mid-stream AbortSignal', async () => {
      const ffmpeg = (await resolveBinary('ffmpeg'))?.path;
      const ffprobe = (await resolveBinary('ffprobe'))?.path;
      expect(ffmpeg, 'ffmpeg must be installed for integration test').toBeTruthy();
      expect(ffprobe, 'ffprobe must be installed for integration test').toBeTruthy();

      const rawH264 = execFileSync(ffmpeg!, [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=c=teal:s=64x64:d=0.8:r=15',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-g',
        '5',
        '-f',
        'h264',
        'pipe:1',
      ]);

      const { headerEnvelopes, frameEnvelopes } = annexBToAvccEnvelopes(rawH264);
      expect(frameEnvelopes.length).toBeGreaterThan(2);

      let abortReadyResolve: (() => void) | null = null;
      let abortReady = new Promise<void>((resolve) => {
        abortReadyResolve = resolve;
      });
      let openHoldRes: http.ServerResponse | null = null;

      const srv = http.createServer((req, res) => {
        if (req.url?.startsWith('/helper/emulator-5554/stream.avcc')) {
          const urlObj = new URL(req.url, 'http://127.0.0.1');
          const mode = urlObj.searchParams.get('mode') ?? 'eof';

          if (mode === 'empty') {
            res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
            res.end(wrapAvccEnvelope(AVCC_TAG_SEED, Buffer.from('only-seed')));
            return;
          }

          res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
          res.write(headerEnvelopes);
          for (const frame of frameEnvelopes) {
            res.write(frame);
          }

          if (mode === 'hold') {
            openHoldRes = res;
            abortReadyResolve?.();
            req.on('close', () => {
              openHoldRes = null;
            });
            return;
          }

          res.end();
          return;
        }

        res.writeHead(404);
        res.end('not found');
      });
      servers.push(srv);

      await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        throw new Error('Unexpected HTTP server address');
      }
      const baseAvccUrl = `http://127.0.0.1:${addr.port}/helper/emulator-5554/stream.avcc`;

      const dir = await makeTempDir();

      // 1. Natural EOF
      const eofMp4 = path.join(dir, 'eof.mp4');
      const eofResult = await recordAvccStream({
        avccUrl: `${baseAvccUrl}?mode=eof`,
        outPath: eofMp4,
        ffmpegPath: ffmpeg!,
      });
      expect(eofResult.bytesWritten).toBeGreaterThan(0);
      expect(existsSync(eofMp4)).toBe(true);
      const eofBytes = await readFile(eofMp4);
      expect(eofBytes.subarray(0, 32).includes(Buffer.from('ftyp'))).toBe(true);

      const eofProbe = JSON.parse(
        execFileSync(ffprobe!, [
          '-v',
          'error',
          '-show_entries',
          'stream=codec_name',
          '-show_entries',
          'format=duration',
          '-of',
          'json',
          eofMp4,
        ]).toString('utf8'),
      ) as { streams: Array<{ codec_name: string }>; format: { duration: string } };
      expect(eofProbe.streams[0]?.codec_name).toBe('h264');
      expect(Number(eofProbe.format.duration)).toBeGreaterThan(0);

      // 2. Mid-stream AbortSignal (moov atom still written cleanly!)
      const abortMp4 = path.join(dir, 'abort.mp4');
      const ac = new AbortController();
      const abortPromise = recordAvccStream({
        avccUrl: `${baseAvccUrl}?mode=hold`,
        outPath: abortMp4,
        ffmpegPath: ffmpeg!,
        signal: ac.signal,
      });

      await abortReady;
      // Give the stream reader a brief moment to pipe the buffered frames to ffmpeg
      await new Promise((resolve) => setTimeout(resolve, 150));
      ac.abort();

      const abortResult = await abortPromise;
      if (openHoldRes) {
        (openHoldRes as http.ServerResponse).end();
      }
      expect(abortResult.bytesWritten).toBeGreaterThan(0);
      expect(existsSync(abortMp4)).toBe(true);
      const abortBytes = await readFile(abortMp4);
      expect(abortBytes.subarray(0, 32).includes(Buffer.from('ftyp'))).toBe(true);

      const abortProbe = JSON.parse(
        execFileSync(ffprobe!, [
          '-v',
          'error',
          '-show_entries',
          'stream=codec_name',
          '-show_entries',
          'format=duration',
          '-of',
          'json',
          abortMp4,
        ]).toString('utf8'),
      ) as { streams: Array<{ codec_name: string }>; format: { duration: string } };
      expect(abortProbe.streams[0]?.codec_name).toBe('h264');
      expect(Number(abortProbe.format.duration)).toBeGreaterThan(0);

      // 3. Empty / seed-only stream unlinks empty output & rejects
      const emptyMp4 = path.join(dir, 'empty.mp4');
      await expect(
        recordAvccStream({
          avccUrl: `${baseAvccUrl}?mode=empty`,
          outPath: emptyMp4,
          ffmpegPath: ffmpeg!,
        }),
      ).rejects.toThrow(/before any H\.264 frames arrived/);
      expect(existsSync(emptyMp4)).toBe(false);

      // 4. CLI `record android --holder ... --duration ...` resolving from preview state file
      savedEnv.REX_MOBILE_STATE_DIR = process.env.REX_MOBILE_STATE_DIR;
      savedEnv.REX_MOBILE_LOCK_DIR = process.env.REX_MOBILE_LOCK_DIR;
      process.env.REX_MOBILE_STATE_DIR = dir;
      process.env.REX_MOBILE_LOCK_DIR = dir;

      abortReady = new Promise<void>((resolve) => {
        abortReadyResolve = resolve;
      });

      await writeFile(
        path.join(dir, 'rex-mobile-preview-android-e2e-rec.json'),
        JSON.stringify({
          holder: 'e2e-rec',
          platform: 'android',
          device: 'emulator-5554',
          codec: 'auto',
          port: addr.port,
          url: `http://127.0.0.1:${addr.port}`,
          avcc_url: `${baseAvccUrl}?mode=hold`,
          pid: process.pid,
          log: path.join(dir, 'preview.log'),
          started: new Date().toISOString(),
        }),
      );

      const program = new Command();
      const dummyLocks = {} as LockProvider;
      const deps: CommandDeps = { createLockProvider: () => dummyLocks };
      registerRecordCommand(program, deps);

      const cliMp4 = path.join(dir, 'cli-duration.mp4');
      await program.parseAsync([
        'node',
        'rex-mobile',
        'record',
        'android',
        '--holder',
        'e2e-rec',
        '--out',
        cliMp4,
        '--duration',
        '0.25',
      ]);
      expect(existsSync(cliMp4)).toBe(true);
      const cliProbe = JSON.parse(
        execFileSync(ffprobe!, [
          '-v',
          'error',
          '-show_entries',
          'stream=codec_name',
          '-show_entries',
          'format=duration',
          '-of',
          'json',
          cliMp4,
        ]).toString('utf8'),
      ) as { streams: Array<{ codec_name: string }>; format: { duration: string } };
      expect(cliProbe.streams[0]?.codec_name).toBe('h264');
      expect(Number(cliProbe.format.duration)).toBeGreaterThan(0);
    });
  });
});
