import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { resolveConfig } from '../src/config/schema.js';
import { MCP_GUARD_ERROR_CODE } from '../src/mcp/android-proxy.js';
import {
  IosMcpServer,
  isIosMutatingMcpTool,
  normalizeIosAxTree,
  parseServeSimListOutput,
  type RawIosAxNode,
} from '../src/mcp/ios-server.js';
import type { ExecResult, LockCheckResult, LockProvider } from '../src/types.js';

function makeStubLocks(slotOk: boolean, slotReason?: string): LockProvider {
  return {
    acquire: async () => ({ acquired: true, target: 'x', holder: 'h', ttlMinutes: 10 }),
    release: async () => true,
    renew: async () => true,
    check: async (target, holder): Promise<LockCheckResult> => ({
      ok: slotOk,
      target,
      holder,
      reason: slotReason,
    }),
    status: async (target) => ({
      target,
      locked: slotOk,
      holder: slotOk ? 'agent-1' : null,
      heldSeconds: 0,
      ttlSeconds: 600,
      remainingSeconds: 600,
      expired: false,
      waiters: [],
    }),
    acquireSlot: async () => ({ acquired: true, target: 'mac-devices-1', holder: 'agent-1', ttlMinutes: 10, slots: [1] }),
    releaseSlot: async () => true,
    renewSlot: async () => true,
    checkSlot: async (holder): Promise<LockCheckResult> => ({
      ok: slotOk,
      target: 'mac-devices-1',
      holder,
      slots: slotOk ? [1] : [],
      reason: slotReason,
    }),
    slotsOf: async () => (slotOk ? [1] : []),
    slotStatus: async () => [],
  };
}

function makeConfig() {
  return resolveConfig(
    {
      ios: { bundleId: 'com.example.app' },
      mcp: { requireLock: true },
    },
    {
      type: 'native-ios',
      platforms: ['ios'],
      name: 'demo',
      rootDir: '/tmp/demo',
      signals: [],
    },
  );
}

async function rpcRoundTrip(
  server: IosMcpServer,
  input: PassThrough,
  output: PassThrough,
  messages: unknown[],
  expectedResponses: number,
): Promise<Array<Record<string, unknown>>> {
  const responses: Array<Record<string, unknown>> = [];
  let buf = '';
  const done = new Promise<void>((resolve) => {
    output.on('data', (chunk: Buffer | string) => {
      buf += chunk.toString();
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        responses.push(JSON.parse(trimmed) as Record<string, unknown>);
        if (responses.length >= expectedResponses) {
          resolve();
        }
      }
    });
  });

  await server.start();
  for (const msg of messages) {
    input.write(`${JSON.stringify(msg)}\n`);
  }
  await done;
  input.end();
  await server.waitForExit();
  return responses;
}

describe('iOS MCP server (serve-sim + simctl)', () => {
  it('classifies read-only vs mutating tools accurately', () => {
    const config = makeConfig();
    expect(isIosMutatingMcpTool('list_devices', {}, config)).toBe(false);
    expect(isIosMutatingMcpTool('screenshot', {}, config)).toBe(false);
    expect(isIosMutatingMcpTool('ui_tree', {}, config)).toBe(false);
    expect(isIosMutatingMcpTool('find', {}, config)).toBe(false);
    expect(isIosMutatingMcpTool('foreground', {}, config)).toBe(false);
    expect(isIosMutatingMcpTool('event_log', {}, config)).toBe(false);
    expect(isIosMutatingMcpTool('get_ui', {}, config)).toBe(false);
    expect(isIosMutatingMcpTool('permissions', { action: 'list' }, config)).toBe(false);

    expect(isIosMutatingMcpTool('tap', { x: 0.5, y: 0.5 }, config)).toBe(true);
    expect(isIosMutatingMcpTool('swipe', {}, config)).toBe(true);
    expect(isIosMutatingMcpTool('type_text', { text: 'hi' }, config)).toBe(true);
    expect(isIosMutatingMcpTool('launch_app', {}, config)).toBe(true);
    expect(isIosMutatingMcpTool('permissions', { action: 'grant' }, config)).toBe(true);
    expect(isIosMutatingMcpTool('unknown_tool', {}, config)).toBe(true);
  });

  it('normalizes raw serve-sim AX trees into @eN refs with normalized 0..1 centers', () => {
    const raw: RawIosAxNode[] = [
      {
        type: 'Application',
        role_description: 'application',
        AXLabel: 'Settings',
        frame: { x: 0, y: 0, width: 400, height: 800 },
        children: [
          {
            AXUniqueId: 'general-cell',
            AXLabel: 'General',
            role_description: 'button',
            type: 'Button',
            enabled: true,
            frame: { x: 0, y: 200, width: 400, height: 100 },
            children: [],
          },
          {
            AXLabel: 'Privacy',
            role_description: 'button',
            type: 'Button',
            enabled: true,
            frame: { x: 20, y: 360, width: 360, height: 80 },
            children: [],
          },
        ],
      },
    ];

    const normalized = normalizeIosAxTree(raw);
    expect(normalized.screen).toEqual({ width: 400, height: 800 });
    expect(normalized.elements).toHaveLength(2);
    expect(normalized.elements[0]).toMatchObject({
      ref: '@e1',
      id: 'general-cell',
      label: 'General',
      center: { x: 0.5, y: 0.3125 },
    });
    expect(normalized.elements[1]).toMatchObject({
      ref: '@e2',
      label: 'Privacy',
      center: { x: 0.5, y: 0.5 },
    });
  });

  it('parses serve-sim --list NDJSON output', () => {
    const out = [
      '{"running":true,"url":"http://127.0.0.1:3201","port":3201,"device":"UDID-1","pid":123}',
      'not json',
      '{"running":true,"url":"http://127.0.0.1:3202","port":3202,"device":"UDID-2","pid":456}',
    ].join('\n');
    const parsed = parseServeSimListOutput(out);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]?.url).toBe('http://127.0.0.1:3201');
    expect(parsed[1]?.device).toBe('UDID-2');
  });

  it('handles initialize, tools/list, read-only screenshot, and blocks unlocked mutating tap with -32001', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const calls: string[] = [];

    const server = new IosMcpServer({
      config: makeConfig(),
      locks: makeStubLocks(false, 'no simulator slot held'),
      holder: 'agent-1',
      udid: 'SIM-UDID-1',
      previewUrl: 'http://127.0.0.1:3201',
      input,
      output,
      execFn: async (cmd, args): Promise<ExecResult> => {
        calls.push(`${cmd} ${args.join(' ')}`);
        return { stdout: '', stderr: '', exitCode: 0, signal: null, timedOut: false };
      },
      execBinaryFn: async () => Buffer.from('PNGDATA'),
    });

    const responses = await rpcRoundTrip(
      server,
      input,
      output,
      [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'screenshot', arguments: {} } },
        {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'tap', arguments: { x: 0.5, y: 0.5 } },
        },
      ],
      4,
    );

    expect(responses[0]?.result).toMatchObject({
      serverInfo: { name: 'rex-mobile-ios' },
    });
    const toolsList = (responses[1]?.result as { tools: Array<{ name: string }> }).tools;
    expect(toolsList.map((t) => t.name)).toContain('ui_tree');
    expect(toolsList.map((t) => t.name)).toContain('tap');
    expect(toolsList.map((t) => t.name)).toContain('swipe');

    const shotContent = (responses[2]?.result as { content: Array<Record<string, unknown>> }).content;
    expect(shotContent[0]).toMatchObject({
      type: 'image',
      mimeType: 'image/png',
      data: Buffer.from('PNGDATA').toString('base64'),
    });

    expect(responses[3]?.error).toMatchObject({
      code: MCP_GUARD_ERROR_CODE,
    });
    expect(String((responses[3]?.error as { message: string }).message)).toContain(
      'Simulator slot lock required',
    );
    expect(calls).toHaveLength(0);
  });

  it('resolves ui_tree refs and executes tap, swipe, and launch_app when slot lock is held', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const execCalls: Array<{ cmd: string; args: string[] }> = [];

    const mockAx: RawIosAxNode[] = [
      {
        type: 'Application',
        role_description: 'application',
        frame: { x: 0, y: 0, width: 400, height: 800 },
        children: [
          {
            AXUniqueId: 'btn-play',
            AXLabel: 'Play Album',
            role_description: 'button',
            type: 'Button',
            enabled: true,
            frame: { x: 100, y: 350, width: 200, height: 100 },
            children: [],
          },
        ],
      },
    ];

    const server = new IosMcpServer({
      config: makeConfig(),
      locks: makeStubLocks(true),
      holder: 'agent-1',
      udid: 'SIM-UDID-1',
      previewUrl: 'http://127.0.0.1:3201',
      input,
      output,
      execFn: async (cmd, args): Promise<ExecResult> => {
        execCalls.push({ cmd, args });
        return { stdout: 'ok', stderr: '', exitCode: 0, signal: null, timedOut: false };
      },
      fetchFn: (async () =>
        new Response(JSON.stringify(mockAx), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })) as typeof fetch,
    });

    const responses = await rpcRoundTrip(
      server,
      input,
      output,
      [
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ui_tree', arguments: {} } },
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'tap', arguments: { ref: '@e1' } },
        },
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'swipe', arguments: { x1: 0.5, y1: 0.8, x2: 0.5, y2: 0.2, steps: 2 } },
        },
        {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'launch_app', arguments: {} },
        },
      ],
      4,
    );

    const treeText = (responses[0]?.result as { content: Array<{ text: string }> }).content[0]!.text;
    expect(JSON.parse(treeText).elements[0]).toMatchObject({
      ref: '@e1',
      label: 'Play Album',
      center: { x: 0.5, y: 0.5 },
    });

    expect((responses[1]?.result as { isError?: boolean }).isError).toBeUndefined();
    expect((responses[2]?.result as { isError?: boolean }).isError).toBeUndefined();
    expect((responses[3]?.result as { isError?: boolean }).isError).toBeUndefined();

    // tap @e1 -> serve-sim tap 0.5 0.5 -d SIM-UDID-1 --url http://127.0.0.1:3201
    expect(execCalls[0]?.args).toEqual(
      expect.arrayContaining(['tap', '0.5', '0.5', '-d', 'SIM-UDID-1', '--url', 'http://127.0.0.1:3201']),
    );
    // swipe (begin + 2 moves + end = 4 gesture calls)
    const gestureCalls = execCalls.filter((c) => c.args.includes('gesture'));
    expect(gestureCalls).toHaveLength(4);
    // launch_app uses default config ios.bundleId
    expect(execCalls.at(-1)?.args).toEqual(['simctl', 'launch', 'SIM-UDID-1', 'com.example.app']);
  });

  it('supports built-in lock tools and per-call holder override for multi-agent isolation', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const heldBy = new Set<string>();
    const execCalls: Array<{ cmd: string; args: string[] }> = [];

    const locks: LockProvider = {
      kind: 'builtin',
      acquire: async () => ({ acquired: true, target: 'x', holder: 'h', ttlMinutes: 10 }),
      release: async () => true,
      renew: async () => true,
      check: async (target, holder) => ({ ok: heldBy.has(holder), target, holder }),
      status: async (target) => ({
        target,
        locked: false,
        holder: null,
        heldSeconds: 0,
        ttlSeconds: null,
        remainingSeconds: null,
        expired: false,
        waiters: [],
      }),
      acquireSlot: async (opts) => {
        heldBy.add(opts.holder);
        return { target: 'mac-devices', holder: opts.holder, acquired: true, slots: [1], ttlMinutes: 10 };
      },
      releaseSlot: async (holder) => heldBy.delete(holder),
      renewSlot: async (holder) => heldBy.has(holder),
      checkSlot: async (holder) => ({
        ok: heldBy.has(holder),
        target: 'mac-devices-1',
        holder,
        slots: heldBy.has(holder) ? [1] : [],
        reason: heldBy.has(holder) ? undefined : `${holder} has no Simulator slot`,
      }),
      slotsOf: async (holder) => (heldBy.has(holder) ? [1] : []),
      slotStatus: async () => [
        {
          target: 'mac-devices-1',
          locked: heldBy.size > 0,
          holder: [...heldBy][0] ?? null,
          heldSeconds: 0,
          ttlSeconds: 600,
          remainingSeconds: 600,
          expired: false,
          waiters: [],
        },
      ],
    };

    const server = new IosMcpServer({
      config: makeConfig(),
      locks,
      holder: 'default-agent',
      udid: 'SIM-UDID-1',
      previewUrl: 'http://127.0.0.1:3201',
      input,
      output,
      execFn: async (cmd, args): Promise<ExecResult> => {
        execCalls.push({ cmd, args });
        return { stdout: 'ok', stderr: '', exitCode: 0, signal: null, timedOut: false };
      },
    });

    const responses = await rpcRoundTrip(
      server,
      input,
      output,
      [
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'lock_acquire', arguments: { holder: 'pr-42' } } },
        // default-agent does NOT hold the slot, so tap without holder is blocked
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'tap', arguments: { x: 0.5, y: 0.5 } } },
        // pr-42 holds the slot, so tap with holder="pr-42" succeeds
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'tap', arguments: { x: 0.5, y: 0.5, holder: 'pr-42' } } },
        { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'lock_release', arguments: { holder: 'pr-42' } } },
        // After release, pr-42 is blocked again
        { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'tap', arguments: { x: 0.5, y: 0.5, holder: 'pr-42' } } },
      ],
      5,
    );

    expect((responses[0]?.result as { isError?: boolean }).isError).toBeUndefined();
    expect((responses[1]?.error as { code: number }).code).toBe(MCP_GUARD_ERROR_CODE);
    expect((responses[2]?.result as { isError?: boolean }).isError).toBeUndefined();
    expect((responses[3]?.result as { isError?: boolean }).isError).toBeUndefined();
    expect((responses[4]?.error as { code: number }).code).toBe(MCP_GUARD_ERROR_CODE);
    expect(execCalls).toHaveLength(1);
  });
});
