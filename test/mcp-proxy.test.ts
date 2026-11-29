import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { registerMcpCommand } from '../src/commands/mcp.js';
import {
  getSkillStatus,
  registerSkillCommand,
  removeSkill,
  resolveSkillSourceDir,
  setupSkill,
} from '../src/commands/skill.js';
import { detectProject } from '../src/config/detect.js';
import { resolveConfig } from '../src/config/schema.js';
import { AndroidMcpProxy, MCP_GUARD_ERROR_CODE } from '../src/mcp/android-proxy.js';
import { getMcpStatus, removeMcp, setupMcp } from '../src/mcp/setup.js';
import type {
  CommandDeps,
  LockAcquireOptions,
  LockAcquireResult,
  LockCheckResult,
  LockProvider,
  LockStatus,
  RexMobileConfig,
  SlotAcquireOptions,
} from '../src/types.js';

function createStubLockProvider(opts: {
  slotOk?: boolean;
  lockedTargets?: Set<string>;
} = {}): LockProvider {
  const lockedTargets = opts.lockedTargets ?? new Set<string>();
  let slotOk = opts.slotOk ?? false;

  const emptyStatus = (target: string): LockStatus => ({
    target,
    locked: lockedTargets.has(target),
    holder: lockedTargets.has(target) ? 'test-holder' : null,
    heldSeconds: 0,
    ttlSeconds: 600,
    remainingSeconds: 600,
    expired: false,
    waiters: [],
  });

  return {
    kind: 'builtin',
    async acquire(a: LockAcquireOptions): Promise<LockAcquireResult> {
      lockedTargets.add(a.target);
      return { target: a.target, holder: a.holder, acquired: true, ttlMinutes: a.ttlMinutes ?? 10 };
    },
    async release(target: string): Promise<boolean> {
      return lockedTargets.delete(target);
    },
    async renew(): Promise<boolean> {
      return true;
    },
    async check(target: string, holder: string): Promise<LockCheckResult> {
      const ok = lockedTargets.has(target);
      return {
        ok,
        target,
        holder,
        reason: ok ? undefined : `lock "${target}" is free`,
      };
    },
    async status(target: string): Promise<LockStatus> {
      return emptyStatus(target);
    },
    async acquireSlot(s: SlotAcquireOptions): Promise<LockAcquireResult> {
      slotOk = true;
      return { target: 'mac-devices', holder: s.holder, acquired: true, slots: [1], ttlMinutes: 10 };
    },
    async releaseSlot(): Promise<boolean> {
      slotOk = false;
      return true;
    },
    async renewSlot(): Promise<boolean> {
      return slotOk;
    },
    async checkSlot(holder: string): Promise<LockCheckResult> {
      return {
        ok: slotOk,
        target: 'mac-devices',
        holder,
        slots: slotOk ? [1] : undefined,
        reason: slotOk ? undefined : 'no simulator/emulator slot held',
      };
    },
    async slotsOf(): Promise<number[]> {
      return slotOk ? [1] : [];
    },
    async slotStatus(): Promise<LockStatus[]> {
      return [];
    },
  };
}

class JsonRpcTestClient {
  private readonly input = new PassThrough();
  private readonly output = new PassThrough();
  private readonly err = new PassThrough();
  private readonly pending = new Map<string | number, (msg: Record<string, unknown>) => void>();
  private buffer = '';

  constructor() {
    this.output.setEncoding('utf8');
    this.output.on('data', (chunk: string) => {
      this.buffer += chunk;
      let idx: number;
      while ((idx = this.buffer.indexOf('\n')) !== -1) {
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as Record<string, unknown>;
        const id = msg.id as string | number | undefined;
        if (id !== undefined && this.pending.has(id)) {
          const resolve = this.pending.get(id)!;
          this.pending.delete(id);
          resolve(msg);
        }
      }
    });
  }

  get streams() {
    return {
      input: this.input,
      output: this.output,
      errStream: this.err,
    };
  }

  sendRaw(line: string): void {
    this.input.write(`${line}\n`);
  }

  async request(
    id: number,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const responsePromise = new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for response id=${id} (${method})`));
      }, 5000);
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
    });

    this.input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return responsePromise;
  }

  close(): void {
    this.input.end();
  }
}

describe('AndroidMcpProxy, skill commands, schema.json', () => {
  const tempDirs: string[] = [];
  let savedHome: string | undefined;

  beforeEach(() => {
    savedHome = process.env.HOME;
  });

  afterEach(async () => {
    if (savedHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = savedHome;
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  async function makeTempDir(prefix = 'rex-mobile-m1d-'): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  async function createMockServeAvd(dir: string): Promise<{ scriptPath: string; logPath: string }> {
    const logPath = path.join(dir, 'forwarded-calls.log');
    const scriptPath = path.join(dir, 'mock-serve-avd.mjs');
    const script = `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const logPath = process.env.MOCK_MCP_LOG;
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === 'tools/call') {
    appendFileSync(logPath, JSON.stringify({ name: msg.params?.name, args: msg.params?.arguments ?? {} }) + '\\n');
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { content: [{ type: 'text', text: 'executed:' + msg.params?.name }] }
    }) + '\\n');
    return;
  }
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: '2024-11-05', serverInfo: { name: 'mock-serve-avd', version: '0.1.3' } }
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { tools: [{ name: 'ui_tree' }, { name: 'tap' }] }
    }) + '\\n');
    return;
  }
  if (msg.id !== undefined) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
  }
});
`;
    await writeFile(scriptPath, script, 'utf8');
    return { scriptPath, logPath };
  }

  async function makeConfig(dir: string, overrides?: Partial<RexMobileConfig>): Promise<RexMobileConfig> {
    const detected = await detectProject(dir);
    const base = resolveConfig({}, detected);
    return {
      ...base,
      ...overrides,
      android: { ...base.android, ...overrides?.android },
      mcp: { ...base.mcp, ...overrides?.mcp },
    };
  }

  async function readForwardedCalls(logPath: string): Promise<Array<{ name: string; args: Record<string, unknown> }>> {
    if (!existsSync(logPath)) return [];
    const content = await readFile(logPath, 'utf8');
    return content
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { name: string; args: Record<string, unknown> });
  }

  describe('AndroidMcpProxy', () => {
    it('allows read-only tools without lock and blocks mutating tools with -32001 without forwarding', async () => {
      const dir = await makeTempDir();
      const { scriptPath, logPath } = await createMockServeAvd(dir);
      const config = await makeConfig(dir);
      const locks = createStubLockProvider({ slotOk: false });
      const client = new JsonRpcTestClient();

      const proxy = new AndroidMcpProxy({
        config,
        locks,
        holder: 'agent-1',
        device: 'emulator-5554',
        ...client.streams,
        childCommand: process.execPath,
        childArgs: [scriptPath],
        spawnFn: (cmd, args) =>
          spawn(cmd, args, {
            stdio: ['pipe', 'pipe', 'pipe'],
            env: { ...process.env, MOCK_MCP_LOG: logPath },
          }),
      });

      await proxy.start();
      try {
        const initResp = await client.request(1, 'initialize', { protocolVersion: '2024-11-05' });
        expect((initResp.result as { serverInfo: { name: string } }).serverInfo.name).toBe(
          'rex-mobile-android',
        );

        const listResp = await client.request(2, 'tools/list');
        const listedNames = (listResp.result as { tools: Array<{ name: string }> }).tools.map(
          (t) => t.name,
        );
        expect(listedNames).toEqual(
          expect.arrayContaining(['ui_tree', 'tap', 'lock_status', 'lock_acquire', 'lock_renew', 'lock_release']),
        );

        // Read-only tools succeed without lock
        const uiTreeResp = await client.request(3, 'tools/call', { name: 'ui_tree', arguments: {} });
        expect((uiTreeResp.result as { content: Array<{ text: string }> }).content[0]?.text).toBe(
          'executed:ui_tree',
        );

        const snapListResp = await client.request(4, 'tools/call', {
          name: 'snapshot',
          arguments: { op: 'list' },
        });
        expect(
          (snapListResp.result as { content: Array<{ text: string }> }).content[0]?.text,
        ).toBe('executed:snapshot');

        // Mutating tools are blocked with -32001 and NEVER reach mock serve-avd
        const blockedTools: Array<{ name: string; args: Record<string, unknown> }> = [
          { name: 'tap', args: { x: 0.5, y: 0.5 } },
          { name: 'type_text', args: { text: 'hello' } },
          { name: 'launch_app', args: { package: 'com.example.app' } },
          { name: 'install_apk', args: { path: '/tmp/app.apk' } },
          { name: 'device_action', args: { action: 'battery', params: { level: 50 } } },
          { name: 'snapshot', args: { op: 'save', name: 'clean' } },
        ];

        let reqId = 10;
        for (const tool of blockedTools) {
          const resp = await client.request(reqId++, 'tools/call', {
            name: tool.name,
            arguments: tool.args,
          });
          expect(resp.error).toBeDefined();
          const err = resp.error as { code: number; message: string };
          expect(err.code).toBe(MCP_GUARD_ERROR_CODE);
          expect(err.message).toContain(tool.name);
        }

        const forwarded = await readForwardedCalls(logPath);
        expect(forwarded.map((c) => c.name)).toEqual(['ui_tree', 'snapshot']);
      } finally {
        client.close();
        await proxy.stop();
      }
    });

    it('forwards mutating tools when lock is held for emulator slot or physical device', async () => {
      const dir = await makeTempDir();
      const { scriptPath, logPath } = await createMockServeAvd(dir);
      const config = await makeConfig(dir);
      const locks = createStubLockProvider({
        slotOk: true,
        lockedTargets: new Set(['husky']),
      });
      const client = new JsonRpcTestClient();

      const proxy = new AndroidMcpProxy({
        config,
        locks,
        holder: 'agent-1',
        device: 'emulator-5554',
        ...client.streams,
        childCommand: process.execPath,
        childArgs: [scriptPath],
        spawnFn: (cmd, args) =>
          spawn(cmd, args, {
            stdio: ['pipe', 'pipe', 'pipe'],
            env: { ...process.env, MOCK_MCP_LOG: logPath },
          }),
      });

      await proxy.start();
      try {
        const tapResp = await client.request(1, 'tools/call', {
          name: 'tap',
          arguments: { x: 0.2, y: 0.4 },
        });
        expect((tapResp.result as { content: Array<{ text: string }> }).content[0]?.text).toBe(
          'executed:tap',
        );

        const typeResp = await client.request(2, 'tools/call', {
          name: 'type_text',
          arguments: { text: 'hello' },
        });
        expect((typeResp.result as { content: Array<{ text: string }> }).content[0]?.text).toBe(
          'executed:type_text',
        );

        // Physical device with held lock succeeds
        const physicalLocked = await client.request(3, 'tools/call', {
          name: 'launch_app',
          arguments: { device: 'husky', package: 'com.example.app' },
        });
        expect(
          (physicalLocked.result as { content: Array<{ text: string }> }).content[0]?.text,
        ).toBe('executed:launch_app');

        // Different unlocked physical device is still rejected
        const physicalUnlocked = await client.request(4, 'tools/call', {
          name: 'launch_app',
          arguments: { device: 'other-phone', package: 'com.example.app' },
        });
        expect((physicalUnlocked.error as { code: number }).code).toBe(MCP_GUARD_ERROR_CODE);

        const forwarded = await readForwardedCalls(logPath);
        expect(forwarded.map((c) => c.name)).toEqual(['tap', 'type_text', 'launch_app']);
      } finally {
        client.close();
        await proxy.stop();
      }
    });

    it('rejects blockedDevices even when locked unless ownerApproved is true', async () => {
      const dir = await makeTempDir();
      const { scriptPath, logPath } = await createMockServeAvd(dir);
      const config = await makeConfig(dir, {
        android: {
          port: 3210,
          blockedDevices: ['grizzly'],
          codec: 'auto',
        },
      });
      const locks = createStubLockProvider({
        slotOk: true,
        lockedTargets: new Set(['grizzly']),
      });

      // Without ownerApproved: both read-only and mutating calls on grizzly are rejected
      const client1 = new JsonRpcTestClient();
      const proxyBlocked = new AndroidMcpProxy({
        config,
        locks,
        holder: 'agent-1',
        device: 'grizzly',
        ownerApproved: false,
        ...client1.streams,
        childCommand: process.execPath,
        childArgs: [scriptPath],
        spawnFn: (cmd, args) =>
          spawn(cmd, args, {
            stdio: ['pipe', 'pipe', 'pipe'],
            env: { ...process.env, MOCK_MCP_LOG: logPath },
          }),
      });

      await proxyBlocked.start();
      try {
        const readResp = await client1.request(1, 'tools/call', {
          name: 'ui_tree',
          arguments: {},
        });
        expect((readResp.error as { code: number; message: string }).code).toBe(
          MCP_GUARD_ERROR_CODE,
        );
        expect((readResp.error as { message: string }).message).toContain('blockedDevices');

        const tapResp = await client1.request(2, 'tools/call', {
          name: 'tap',
          arguments: { x: 0.5, y: 0.5 },
        });
        expect((tapResp.error as { code: number }).code).toBe(MCP_GUARD_ERROR_CODE);
        expect(await readForwardedCalls(logPath)).toEqual([]);
      } finally {
        client1.close();
        await proxyBlocked.stop();
      }

      // With ownerApproved: true, locked grizzly calls pass through
      const client2 = new JsonRpcTestClient();
      const proxyApproved = new AndroidMcpProxy({
        config,
        locks,
        holder: 'agent-1',
        device: 'grizzly',
        ownerApproved: true,
        ...client2.streams,
        childCommand: process.execPath,
        childArgs: [scriptPath],
        spawnFn: (cmd, args) =>
          spawn(cmd, args, {
            stdio: ['pipe', 'pipe', 'pipe'],
            env: { ...process.env, MOCK_MCP_LOG: logPath },
          }),
      });

      await proxyApproved.start();
      try {
        const tapResp = await client2.request(1, 'tools/call', {
          name: 'tap',
          arguments: { x: 0.5, y: 0.5 },
        });
        expect((tapResp.result as { content: Array<{ text: string }> }).content[0]?.text).toBe(
          'executed:tap',
        );
        expect((await readForwardedCalls(logPath)).map((c) => c.name)).toEqual(['tap']);
      } finally {
        client2.close();
        await proxyApproved.stop();
      }
    });

    it('enforces android.allowedAvds for emulator targets', async () => {
      const dir = await makeTempDir();
      const { scriptPath, logPath } = await createMockServeAvd(dir);
      const config = await makeConfig(dir, {
        android: {
          port: 3210,
          blockedDevices: [],
          allowedAvds: ['claude-pixel'],
          codec: 'auto',
        },
      });
      const locks = createStubLockProvider({ slotOk: true });
      const client = new JsonRpcTestClient();

      let currentAvd = 'birdshot-pixel';
      const proxy = new AndroidMcpProxy({
        config,
        locks,
        holder: 'agent-1',
        device: 'emulator-5554',
        resolveAvdName: async () => currentAvd,
        ...client.streams,
        childCommand: process.execPath,
        childArgs: [scriptPath],
        spawnFn: (cmd, args) =>
          spawn(cmd, args, {
            stdio: ['pipe', 'pipe', 'pipe'],
            env: { ...process.env, MOCK_MCP_LOG: logPath },
          }),
      });

      await proxy.start();
      try {
        const blockedAvdResp = await client.request(1, 'tools/call', {
          name: 'tap',
          arguments: { x: 0.5, y: 0.5 },
        });
        expect((blockedAvdResp.error as { code: number; message: string }).code).toBe(
          MCP_GUARD_ERROR_CODE,
        );
        expect((blockedAvdResp.error as { message: string }).message).toContain('allowedAvds');

        currentAvd = 'claude-pixel';
        const allowedAvdResp = await client.request(2, 'tools/call', {
          name: 'tap',
          arguments: { x: 0.5, y: 0.5 },
        });
        expect(
          (allowedAvdResp.result as { content: Array<{ text: string }> }).content[0]?.text,
        ).toBe('executed:tap');
      } finally {
        client.close();
        await proxy.stop();
      }
    });

    it('registers mcp command cleanly via registerMcpCommand', () => {
      const program = new Command();
      const deps: CommandDeps = {
        createLockProvider: () => createStubLockProvider(),
      };
      registerMcpCommand(program, deps);
      const mcpCmd = program.commands.find((c) => c.name() === 'mcp');
      expect(mcpCmd).toBeDefined();
      const optionFlags = mcpCmd?.options.map((o) => o.long) ?? [];
      expect(optionFlags).toEqual(
        expect.arrayContaining(['--holder', '--device', '--owner-approved', '--allow-unlocked']),
      );
    });

    it('supports allowUnlocked, custom readOnlyTools/mutatingTools, and batch requests', async () => {
      const dir = await makeTempDir();
      const { scriptPath, logPath } = await createMockServeAvd(dir);
      const config = await makeConfig(dir, {
        android: {
          port: 3210,
          blockedDevices: ['grizzly'],
          codec: 'auto',
        },
        mcp: {
          requireLock: true,
          readOnlyTools: ['custom_read'],
          mutatingTools: ['ui_tree'],
        },
      });
      const locks = createStubLockProvider({ slotOk: false });
      const client = new JsonRpcTestClient();

      const proxy = new AndroidMcpProxy({
        config,
        locks,
        holder: 'agent-1',
        device: 'emulator-5554',
        ...client.streams,
        childCommand: process.execPath,
        childArgs: [scriptPath],
        spawnFn: (cmd, args) =>
          spawn(cmd, args, {
            stdio: ['pipe', 'pipe', 'pipe'],
            env: { ...process.env, MOCK_MCP_LOG: logPath },
          }),
      });

      await proxy.start();
      try {
        // ui_tree overridden as mutating -> blocked when unlocked
        const overriddenBlocked = await client.request(1, 'tools/call', {
          name: 'ui_tree',
          arguments: {},
        });
        expect((overriddenBlocked.error as { code: number }).code).toBe(MCP_GUARD_ERROR_CODE);

        // custom_read overridden as readOnly -> allowed when unlocked
        const customRead = await client.request(2, 'tools/call', {
          name: 'custom_read',
          arguments: {},
        });
        expect(
          (customRead.result as { content: Array<{ text: string }> }).content[0]?.text,
        ).toBe('executed:custom_read');

        // Batch containing one read-only (screenshot) and one mutating (tap)
        const batchResps = await new Promise<Record<string, unknown>[]>((resolve, reject) => {
          const collected: Record<string, unknown>[] = [];
          const timer = setTimeout(() => reject(new Error('Batch timeout')), 5000);
          const onData = (chunk: string) => {
            for (const line of chunk.split('\n')) {
              const trimmed = line.trim();
              if (!trimmed) continue;
              const parsed = JSON.parse(trimmed) as Record<string, unknown>;
              if (parsed.id === 101 || parsed.id === 102) {
                collected.push(parsed);
                if (collected.length === 2) {
                  clearTimeout(timer);
                  client.streams.output.off('data', onData);
                  resolve(collected);
                }
              }
            }
          };
          client.streams.output.on('data', onData);
          client.sendRaw(
            JSON.stringify([
              { jsonrpc: '2.0', id: 101, method: 'tools/call', params: { name: 'screenshot', arguments: {} } },
              { jsonrpc: '2.0', id: 102, method: 'tools/call', params: { name: 'tap', arguments: { x: 0.5, y: 0.5 } } },
            ]),
          );
        });
        const shotBatch = batchResps.find((r) => r.id === 101)!;
        const tapBatch = batchResps.find((r) => r.id === 102)!;
        expect((shotBatch.result as { content: Array<{ text: string }> }).content[0]?.text).toBe(
          'executed:screenshot',
        );
        expect((tapBatch.error as { code: number }).code).toBe(MCP_GUARD_ERROR_CODE);
        expect((await readForwardedCalls(logPath)).map((c) => c.name)).toEqual([
          'custom_read',
          'screenshot',
        ]);
      } finally {
        client.close();
        await proxy.stop();
      }

      // allowUnlocked forwards mutating calls without lock, but still blocks blockedDevices
      const clientUnlocked = new JsonRpcTestClient();
      const proxyUnlocked = new AndroidMcpProxy({
        config,
        locks,
        holder: 'agent-1',
        device: 'emulator-5554',
        allowUnlocked: true,
        ...clientUnlocked.streams,
        childCommand: process.execPath,
        childArgs: [scriptPath],
        spawnFn: (cmd, args) =>
          spawn(cmd, args, {
            stdio: ['pipe', 'pipe', 'pipe'],
            env: { ...process.env, MOCK_MCP_LOG: logPath },
          }),
      });

      await proxyUnlocked.start();
      try {
        const tapResp = await clientUnlocked.request(1, 'tools/call', {
          name: 'tap',
          arguments: { x: 0.1, y: 0.2 },
        });
        expect((tapResp.result as { content: Array<{ text: string }> }).content[0]?.text).toBe(
          'executed:tap',
        );

        const blockedEvenUnlocked = await clientUnlocked.request(2, 'tools/call', {
          name: 'tap',
          arguments: { device: 'grizzly', x: 0.1, y: 0.2 },
        });
        expect((blockedEvenUnlocked.error as { code: number }).code).toBe(MCP_GUARD_ERROR_CODE);
      } finally {
        clientUnlocked.close();
        await proxyUnlocked.stop();
      }
    });

    it('supports lock tools and per-call holder override while stripping holder before forwarding', async () => {
      const dir = await makeTempDir();
      const { scriptPath, logPath } = await createMockServeAvd(dir);
      const config = await makeConfig(dir, {
        android: {
          port: 3210,
          defaultDevice: 'husky',
          blockedDevices: ['grizzly'],
          codec: 'auto',
        },
      });
      const heldTargets = new Map<string, string>();
      const locks: LockProvider = {
        kind: 'builtin',
        acquire: async (opts) => {
          heldTargets.set(opts.target, opts.holder);
          return { target: opts.target, holder: opts.holder, acquired: true, ttlMinutes: 10 };
        },
        release: async (target, holder) => {
          if (heldTargets.get(target) !== holder) return false;
          heldTargets.delete(target);
          return true;
        },
        renew: async (target, holder) => heldTargets.get(target) === holder,
        check: async (target, holder) => ({
          ok: heldTargets.get(target) === holder,
          target,
          holder,
          reason: heldTargets.get(target) === holder ? undefined : `${target} not held by ${holder}`,
        }),
        status: async (target) => ({
          target,
          locked: heldTargets.has(target),
          holder: heldTargets.get(target) ?? null,
          heldSeconds: 0,
          ttlSeconds: 600,
          remainingSeconds: 600,
          expired: false,
          waiters: [],
        }),
        acquireSlot: async (opts) => ({
          target: 'mac-devices',
          holder: opts.holder,
          acquired: true,
          slots: [1],
          ttlMinutes: 10,
        }),
        releaseSlot: async () => true,
        renewSlot: async () => true,
        checkSlot: async (holder) => ({ ok: false, target: 'mac-devices', holder }),
        slotsOf: async () => [],
        slotStatus: async () => [],
      };

      const client = new JsonRpcTestClient();
      const proxy = new AndroidMcpProxy({
        config,
        locks,
        holder: 'default-agent',
        device: 'husky',
        resolveDeviceCodename: async () => 'husky',
        ...client.streams,
        childCommand: process.execPath,
        childArgs: [scriptPath],
        spawnFn: (cmd, args) =>
          spawn(cmd, args, {
            stdio: ['pipe', 'pipe', 'pipe'],
            env: { ...process.env, MOCK_MCP_LOG: logPath },
          }),
      });

      await proxy.start();
      try {
        const acqResp = await client.request(1, 'tools/call', {
          name: 'lock_acquire',
          arguments: { device: 'husky', holder: 'pr-99' },
        });
        expect((acqResp.result as { isError?: boolean }).isError).toBeUndefined();

        // default-agent cannot drive while pr-99 holds husky
        const denied = await client.request(2, 'tools/call', {
          name: 'tap',
          arguments: { x: 0.5, y: 0.5 },
        });
        expect((denied.error as { code: number }).code).toBe(MCP_GUARD_ERROR_CODE);

        // pr-99 can drive, and `holder` is stripped before forwarding to serve-avd
        const allowed = await client.request(3, 'tools/call', {
          name: 'tap',
          arguments: { x: 0.5, y: 0.5, holder: 'pr-99' },
        });
        expect((allowed.result as { content: Array<{ text: string }> }).content[0]?.text).toBe(
          'executed:tap',
        );

        const forwarded = await readForwardedCalls(logPath);
        expect(forwarded).toEqual([{ name: 'tap', args: { x: 0.5, y: 0.5 } }]);

        // Blocked device rejected by lock_acquire too
        const blockedAcq = await client.request(4, 'tools/call', {
          name: 'lock_acquire',
          arguments: { device: 'grizzly', holder: 'pr-99' },
        });
        expect((blockedAcq.result as { isError?: boolean }).isError).toBe(true);

        const relResp = await client.request(5, 'tools/call', {
          name: 'lock_release',
          arguments: { device: 'husky', holder: 'pr-99' },
        });
        expect((relResp.result as { isError?: boolean }).isError).toBeUndefined();
      } finally {
        client.close();
        await proxy.stop();
      }
    });
  });

  describe('mcp setup / status / remove', () => {
    it('installs, inspects, updates idempotently, and removes MCP configs across JSON and TOML clients', async () => {
      const tmpHome = await makeTempDir('rex-mcp-home-');
      const tmpProj = await makeTempDir('rex-mcp-proj-');

      // Seed existing client dirs/configs to ensure non-destructive edits
      await writeFile(
        path.join(tmpHome, '.claude.json'),
        JSON.stringify({ mcpServers: { existing: { command: 'keep-me' } }, otherSetting: true }, null, 2),
      );
      await mkdir(path.join(tmpHome, '.codex'), { recursive: true });
      await writeFile(
        path.join(tmpHome, '.codex', 'config.toml'),
        'model = "gpt-5"\n\n[mcp_servers.existing]\ncommand = "keep-me"\n',
      );
      await mkdir(path.join(tmpHome, '.gemini', 'config'), { recursive: true });

      // Dry-run does not write files
      const dry = await setupMcp({ homeDir: tmpHome, command: '/usr/local/bin/rex-mobile', dryRun: true, platform: 'darwin' });
      expect(dry.targets.map((t) => t.id)).toEqual(['claude', 'codex', 'gemini']);
      expect(dry.targets.every((t) => t.action === 'would-install')).toBe(true);
      expect((await getMcpStatus({ homeDir: tmpHome, platform: 'darwin' })).ok).toBe(false);

      // Install into detected clients
      const installed = await setupMcp({ homeDir: tmpHome, command: '/usr/local/bin/rex-mobile', platform: 'darwin' });
      expect(installed.targets.every((t) => t.action === 'installed')).toBe(true);

      // Existing settings preserved in both JSON and TOML
      const claudeJson = JSON.parse(await readFile(path.join(tmpHome, '.claude.json'), 'utf8')) as {
        otherSetting: boolean;
        mcpServers: Record<string, { command: string; args: string[] }>;
      };
      expect(claudeJson.otherSetting).toBe(true);
      expect(claudeJson.mcpServers.existing).toEqual({ command: 'keep-me' });
      expect(claudeJson.mcpServers['rex-mobile-ios']).toEqual({
        command: '/usr/local/bin/rex-mobile',
        args: ['mcp', 'ios'],
      });

      const codexToml = await readFile(path.join(tmpHome, '.codex', 'config.toml'), 'utf8');
      expect(codexToml).toContain('model = "gpt-5"');
      expect(codexToml).toContain('[mcp_servers.existing]');
      expect(codexToml).toContain('[mcp_servers.rex-mobile-ios]');
      expect(codexToml).toContain('[mcp_servers.rex-mobile-android]');

      // Second run is idempotent
      const second = await setupMcp({ homeDir: tmpHome, command: '/usr/local/bin/rex-mobile', platform: 'darwin' });
      expect(second.targets.every((t) => t.action === 'unchanged')).toBe(true);
      expect((await getMcpStatus({ homeDir: tmpHome, platform: 'darwin' })).ok).toBe(true);

      // Remove cleans only rex-mobile entries
      const removed = await removeMcp({ homeDir: tmpHome, platform: 'darwin' });
      expect(removed.targets.filter((t) => t.action === 'removed').map((t) => t.id)).toEqual([
        'claude',
        'codex',
        'gemini',
      ]);
      const claudeAfter = JSON.parse(await readFile(path.join(tmpHome, '.claude.json'), 'utf8')) as {
        mcpServers: Record<string, unknown>;
      };
      expect(Object.keys(claudeAfter.mcpServers)).toEqual(['existing']);
      const codexAfter = await readFile(path.join(tmpHome, '.codex', 'config.toml'), 'utf8');
      expect(codexAfter).toContain('[mcp_servers.existing]');
      expect(codexAfter).not.toContain('rex-mobile-ios');

      // --project writes portable .mcp.json
      const projRes = await setupMcp({ project: true, cwd: tmpProj });
      expect(projRes.targets).toHaveLength(1);
      expect(projRes.targets[0]?.action).toBe('installed');
      const projJson = JSON.parse(await readFile(path.join(tmpProj, '.mcp.json'), 'utf8')) as {
        mcpServers: Record<string, { command: string; args: string[] }>;
      };
      expect(projJson.mcpServers['rex-mobile-ios']).toEqual({
        command: 'rex-mobile',
        args: ['mcp', 'ios'],
      });
    });
  });

  describe('skill setup / status / remove', () => {
    it('resolves package skills/rex-mobile source directory', () => {
      const sourceDir = resolveSkillSourceDir();
      expect(existsSync(path.join(sourceDir, 'SKILL.md'))).toBe(true);
    });

    it('installs symlinks, reports status, handles broken links, and removes cleanly in temp HOME', async () => {
      const tmpHome = await makeTempDir('rex-skill-home-');
      process.env.HOME = tmpHome;

      // Verify CommandDeps['setupSkill'] compatibility at compile time
      const setupHook: CommandDeps['setupSkill'] = setupSkill;
      expect(typeof setupHook).toBe('function');

      const initialStatus = await getSkillStatus();
      expect(initialStatus.ok).toBe(false);
      expect(initialStatus.targets).toHaveLength(3);
      expect(initialStatus.targets.every((t) => t.state === 'missing')).toBe(true);

      const setupRes = await setupSkill();
      expect(setupRes.mode).toBe('symlink');
      expect(setupRes.targets.map((t) => t.action)).toEqual(['linked', 'linked', 'linked']);

      const linkedStatus = await getSkillStatus();
      expect(linkedStatus.ok).toBe(true);
      expect(linkedStatus.targets.every((t) => t.state === 'linked' && t.pointsToSource)).toBe(true);
      for (const t of linkedStatus.targets) {
        const st = await lstat(t.path);
        expect(st.isSymbolicLink()).toBe(true);
      }

      // Idempotent second run
      const secondSetup = await setupSkill();
      expect(secondSetup.targets.map((t) => t.action)).toEqual([
        'unchanged',
        'unchanged',
        'unchanged',
      ]);

      // Simulate a broken symlink on claude target -> status reports broken -> setup repairs it
      const claudeTarget = linkedStatus.targets.find((t) => t.id === 'claude')!;
      await rm(claudeTarget.path);
      await symlink(path.join(tmpHome, 'nonexistent-skill-dir'), claudeTarget.path, 'dir');

      const brokenStatus = await getSkillStatus();
      expect(brokenStatus.ok).toBe(false);
      expect(brokenStatus.targets.find((t) => t.id === 'claude')?.state).toBe('broken');

      const repaired = await setupSkill();
      expect(repaired.targets.find((t) => t.id === 'claude')?.action).toBe('linked');
      expect((await getSkillStatus()).ok).toBe(true);

      // Copy mode replaces symlinks with real directories
      const copied = await setupSkill({ copy: true });
      expect(copied.mode).toBe('copy');
      const copiedStatus = await getSkillStatus();
      expect(copiedStatus.ok).toBe(true);
      expect(copiedStatus.targets.every((t) => t.state === 'installed' && t.pointsToSource)).toBe(
        true,
      );

      // Remove cleans up all targets without touching source SKILL.md
      const removed = await removeSkill();
      expect(removed.targets.every((t) => t.removed && t.existed)).toBe(true);
      const afterRemove = await getSkillStatus();
      expect(afterRemove.ok).toBe(false);
      expect(afterRemove.targets.every((t) => t.state === 'missing')).toBe(true);
      expect(existsSync(path.join(resolveSkillSourceDir(), 'SKILL.md'))).toBe(true);
    });

    it('supports --project install/status/remove without touching global HOME', async () => {
      const tmpHome = await makeTempDir('rex-skill-home-');
      const tmpProject = await makeTempDir('rex-skill-proj-');
      process.env.HOME = tmpHome;

      const setupRes = await setupSkill({ project: true, cwd: tmpProject });
      expect(setupRes.targets).toHaveLength(1);
      expect(setupRes.targets[0]?.path).toBe(
        path.join(tmpProject, '.agents', 'skills', 'rex-mobile'),
      );

      const projStatus = await getSkillStatus({ project: true, cwd: tmpProject });
      expect(projStatus.ok).toBe(true);
      expect(projStatus.targets[0]?.state).toBe('linked');

      // Global targets remain untouched
      const globalStatus = await getSkillStatus();
      expect(globalStatus.targets.every((t) => t.state === 'missing')).toBe(true);
      expect(existsSync(path.join(tmpHome, '.claude'))).toBe(false);

      await removeSkill({ project: true, cwd: tmpProject });
      const afterProjRemove = await getSkillStatus({ project: true, cwd: tmpProject });
      expect(afterProjRemove.ok).toBe(false);
      expect(afterProjRemove.targets[0]?.state).toBe('missing');
    });

    it('registers skill setup|status|remove subcommands cleanly', () => {
      const program = new Command();
      const deps: CommandDeps = {
        createLockProvider: () => createStubLockProvider(),
      };
      registerSkillCommand(program, deps);
      const skillCmd = program.commands.find((c) => c.name() === 'skill');
      expect(skillCmd).toBeDefined();
      const subNames = skillCmd?.commands.map((c) => c.name()) ?? [];
      expect(subNames).toEqual(expect.arrayContaining(['setup', 'status', 'remove']));
    });
  });

  describe('schema.json validation', () => {
    it('is valid JSON Schema covering RexMobileConfig sections', async () => {
      const schemaPath = path.resolve(path.dirname(resolveSkillSourceDir()), '..', 'schema.json');
      const raw = await readFile(schemaPath, 'utf8');
      const schema = JSON.parse(raw) as {
        $schema?: string;
        properties?: Record<string, unknown>;
      };
      expect(schema.$schema).toContain('json-schema.org');
      expect(Object.keys(schema.properties ?? {})).toEqual(
        expect.arrayContaining([
          '$schema',
          'projectType',
          'sessionName',
          'ios',
          'android',
          'locks',
          'viewport',
          'pass',
          'mcp',
        ]),
      );
    });
  });
});
