import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { exec, resolveBinary } from '../util/exec.js';
import type { LockCheckResult, LockProvider, RexMobileConfig } from '../types.js';

export const DEFAULT_READ_ONLY_TOOLS = new Set<string>([
  'screenshot',
  'ui_tree',
  'find',
  'wait_for',
  'foreground',
  'event_log',
  'list_apps',
  'list_devices',
  'lock_status',
]);

export const ANDROID_MCP_LOCK_TOOLS = new Set<string>([
  'lock_status',
  'lock_acquire',
  'lock_renew',
  'lock_release',
]);

const HOLDER_PROPERTY_SCHEMA = {
  type: 'string',
  description:
    'Optional lock holder identity override for this call (defaults to server --holder). Use a unique task/branch name when multiple agents share one MCP server.',
};

const ANDROID_LOCK_TOOL_DEFINITIONS = [
  {
    name: 'lock_status',
    description:
      'Inspect Android device locks and emulator/Simulator slot locks (holders, remaining TTLs, waiters). Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        device: {
          type: 'string',
          description: 'Optional Android device serial, codename, or named lock to inspect.',
        },
        holder: HOLDER_PROPERTY_SCHEMA,
      },
    },
  },
  {
    name: 'lock_acquire',
    description:
      'Acquire a lock on an Android physical device (or an emulator slot for emulator-*) so mutating tools are allowed.',
    inputSchema: {
      type: 'object',
      properties: {
        device: {
          type: 'string',
          description: 'Target Android device serial/codename or emulator serial (defaults to configured device or slot).',
        },
        exclusive: {
          type: 'boolean',
          description: 'For emulators, acquire all slots exclusively (default false).',
        },
        ttlMinutes: {
          type: 'number',
          description: 'Lock TTL in minutes (defaults to config locks.defaultTtlMinutes).',
        },
        waitSeconds: {
          type: 'number',
          description: 'Optional seconds to wait if busy (0..30, default 0 for immediate fail).',
        },
        holder: HOLDER_PROPERTY_SCHEMA,
      },
    },
  },
  {
    name: 'lock_renew',
    description: 'Extend the TTL of a held Android device lock or emulator slot lock (when no waiter is queued).',
    inputSchema: {
      type: 'object',
      properties: {
        device: {
          type: 'string',
          description: 'Target Android device serial/codename or emulator serial.',
        },
        minutes: {
          type: 'number',
          description: 'Additional minutes to extend (defaults to config locks.defaultTtlMinutes).',
        },
        holder: HOLDER_PROPERTY_SCHEMA,
      },
    },
  },
  {
    name: 'lock_release',
    description: 'Release a held Android device lock or emulator slot lock owned by this holder.',
    inputSchema: {
      type: 'object',
      properties: {
        device: {
          type: 'string',
          description: 'Target Android device serial/codename or emulator serial.',
        },
        holder: HOLDER_PROPERTY_SCHEMA,
      },
    },
  },
];

export const DEFAULT_MUTATING_TOOLS = new Set<string>([
  // CLI-named actions
  'tap',
  'swipe',
  'text',
  'key',
  'button',
  'rotate',
  'debug',
  'theme',
  'scroll',
  'memory-warning',
  'geo',
  'network',
  'battery',
  'fingerprint',
  'call',
  'sms',
  'font-scale',
  'density',
  'locale',
  'talkback',
  'install',
  'launch',
  'stop',
  'clear-data',
  'uninstall',
  'open',
  'shell',
  // MCP-aliased tools
  'type_text',
  'press_button',
  'press_key',
  'open_url',
  'launch_app',
  'install_apk',
  'set_location',
  'snapshot',
  'device_action',
]);

export const MCP_GUARD_ERROR_CODE = -32001;

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface JsonRpcErrorResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  error: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export type SpawnMcpChildFn = (
  command: string,
  args: string[],
) => ChildProcessByStdio<Writable, Readable, Readable>;

export interface AndroidMcpProxyOptions {
  config: RexMobileConfig;
  locks: LockProvider;
  holder: string;
  device?: string;
  ownerApproved?: boolean;
  allowUnlocked?: boolean;
  serve?: boolean;
  port?: number;
  cwd?: string;
  input?: Readable;
  output?: Writable;
  errStream?: Writable;
  childCommand?: string;
  childArgs?: string[];
  spawnFn?: SpawnMcpChildFn;
  resolveAvdName?: (serial: string) => Promise<string | null>;
  resolveDeviceCodename?: (serial: string) => Promise<string | null>;
}

export interface GuardDecision {
  allowed: boolean;
  reason?: string;
}

function defaultSpawnChild(
  command: string,
  args: string[],
): ChildProcessByStdio<Writable, Readable, Readable> {
  return spawn(command, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

async function defaultResolveAvdName(serial: string): Promise<string | null> {
  const adb = await resolveBinary('adb');
  const adbCmd = adb?.path ?? 'adb';
  const result = await exec(adbCmd, ['-s', serial, 'emu', 'avd', 'name'], {
    timeoutMs: 5000,
  });
  if (result.exitCode !== 0) {
    return null;
  }
  const firstLine = result.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0 && l.toUpperCase() !== 'OK');
  return firstLine ?? null;
}

async function defaultResolveDeviceCodename(serial: string): Promise<string | null> {
  const adb = await resolveBinary('adb');
  const adbCmd = adb?.path ?? 'adb';
  const result = await exec(adbCmd, ['-s', serial, 'shell', 'getprop', 'ro.product.device'], {
    timeoutMs: 5000,
  });
  if (result.exitCode !== 0) {
    return null;
  }
  const val = result.stdout.trim();
  return val || null;
}

export function isMutatingMcpTool(
  toolName: string,
  args: Record<string, unknown>,
  config: RexMobileConfig,
): boolean {
  const customMutating = new Set(config.mcp.mutatingTools ?? []);
  const customReadOnly = new Set(config.mcp.readOnlyTools ?? []);

  if (customMutating.has(toolName)) {
    return true;
  }
  if (customReadOnly.has(toolName)) {
    return false;
  }
  if (toolName === 'snapshot') {
    return args.op !== 'list';
  }
  if (DEFAULT_READ_ONLY_TOOLS.has(toolName)) {
    return false;
  }
  if (DEFAULT_MUTATING_TOOLS.has(toolName)) {
    return true;
  }
  // Fail closed on unrecognized tool names.
  return true;
}

export class AndroidMcpProxy {
  private readonly options: AndroidMcpProxyOptions;
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly errStream: Writable;
  private readonly spawnFn: SpawnMcpChildFn;
  private readonly resolveAvdName: (serial: string) => Promise<string | null>;
  private readonly resolveDeviceCodename: (serial: string) => Promise<string | null>;

  private child: ChildProcessByStdio<Writable, Readable, Readable> | null = null;
  private started = false;
  private stopped = false;
  private exitPromise: Promise<number> | null = null;
  private readonly initRequestIds = new Set<string | number>();
  private readonly listToolsRequestIds = new Set<string | number>();

  constructor(options: AndroidMcpProxyOptions) {
    this.options = options;
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
    this.errStream = options.errStream ?? process.stderr;
    this.spawnFn = options.spawnFn ?? defaultSpawnChild;
    this.resolveAvdName = options.resolveAvdName ?? defaultResolveAvdName;
    this.resolveDeviceCodename = options.resolveDeviceCodename ?? defaultResolveDeviceCodename;
  }

  private async resolveChildInvocation(): Promise<{ command: string; args: string[] }> {
    const baseArgs: string[] = [];
    if (this.options.device) {
      baseArgs.push('--device', this.options.device);
    }
    if (this.options.serve) {
      baseArgs.push('--serve');
    }
    if (this.options.port !== undefined) {
      baseArgs.push('--port', String(this.options.port));
    }

    if (this.options.childCommand) {
      return {
        command: this.options.childCommand,
        args: this.options.childArgs ?? ['mcp', ...baseArgs],
      };
    }

    const resolved = await resolveBinary('serve-avd', {
      cwd: this.options.cwd,
      allowNpx: true,
    });
    if (!resolved) {
      throw new Error(
        'Unable to locate serve-avd binary (checked local node_modules/.bin, package bin, PATH, and npx)',
      );
    }

    if (resolved.source === 'npx') {
      return {
        command: resolved.path,
        args: ['--yes', 'serve-avd', 'mcp', ...baseArgs],
      };
    }

    return {
      command: resolved.path,
      args: ['mcp', ...baseArgs],
    };
  }

  private writeOutput(message: unknown): void {
    if (this.stopped || this.output.destroyed || this.output.writableEnded) {
      return;
    }
    this.output.write(`${JSON.stringify(message)}\n`);
  }

  private forwardToChild(message: unknown): void {
    if (!this.child || this.child.stdin.destroyed || this.child.stdin.writableEnded) {
      return;
    }
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private async isDeviceBlocked(target: string): Promise<boolean> {
    const blocked = this.options.config.android.blockedDevices;
    if (blocked.length === 0) {
      return false;
    }
    const blockedLower = new Set(blocked.map((d) => d.toLowerCase()));
    if (blockedLower.has(target.toLowerCase())) {
      return true;
    }
    if (!target.startsWith('emulator-')) {
      const codename = await this.resolveDeviceCodename(target);
      if (codename && blockedLower.has(codename.toLowerCase())) {
        return true;
      }
    }
    return false;
  }

  private async checkAllowedAvd(target: string): Promise<string | null> {
    const allowedAvds = this.options.config.android.allowedAvds;
    if (allowedAvds === undefined) {
      return null;
    }
    if (!target.startsWith('emulator-')) {
      return null;
    }
    const allowedLower = new Set(allowedAvds.map((a) => a.toLowerCase()));
    const avdName = await this.resolveAvdName(target);
    if (!avdName) {
      return `Unable to verify AVD name for emulator "${target}" against allowedAvds (${allowedAvds.join(', ') || 'none'})`;
    }
    if (!allowedLower.has(avdName.toLowerCase())) {
      return `Emulator "${target}" runs AVD "${avdName}", which is not in android.allowedAvds (${allowedAvds.join(', ') || 'none'})`;
    }
    return null;
  }

  private resolveHolder(args?: Record<string, unknown>): string {
    if (args && typeof args.holder === 'string' && args.holder.trim()) {
      return args.holder.trim();
    }
    return this.options.holder;
  }

  private async checkLockForTarget(
    target: string | undefined,
    holder: string,
  ): Promise<LockCheckResult> {
    const { locks } = this.options;
    if (!target || target.startsWith('emulator-')) {
      return locks.checkSlot(holder);
    }

    const direct = await locks.check(target, holder);
    if (direct.ok) {
      return direct;
    }

    const codename = await this.resolveDeviceCodename(target);
    if (codename && codename !== target) {
      const byCodename = await locks.check(codename, holder);
      if (byCodename.ok) {
        return byCodename;
      }
    }

    return direct;
  }

  private async resolveLockTarget(device?: string): Promise<{ isSlot: boolean; target: string }> {
    const raw = device?.trim() || this.options.device?.trim() || this.options.config.android.defaultDevice?.trim();
    if (!raw || raw.startsWith('emulator-')) {
      return { isSlot: true, target: raw || 'mac-devices' };
    }
    const codename = await this.resolveDeviceCodename(raw);
    return { isSlot: false, target: codename ?? raw };
  }

  private async executeLockTool(
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<{ content: Array<Record<string, unknown>>; isError?: boolean }> {
    const effectiveHolder = this.resolveHolder(args);
    const callDevice =
      typeof args.device === 'string' && args.device.trim()
        ? args.device.trim()
        : this.options.device ?? this.options.config.android.defaultDevice;

    switch (toolName) {
      case 'lock_status': {
        if (typeof args.device === 'string' && args.device.trim()) {
          const { isSlot, target } = await this.resolveLockTarget(args.device.trim());
          if (isSlot) {
            const slots = await this.options.locks.slotStatus();
            return { content: [{ type: 'text', text: JSON.stringify({ slots }, null, 2) }] };
          }
          const st = await this.options.locks.status(target);
          return { content: [{ type: 'text', text: JSON.stringify(st, null, 2) }] };
        }
        const targets = new Set<string>(this.options.config.locks.namedLocks ?? []);
        if (callDevice && !callDevice.startsWith('emulator-')) {
          const { target } = await this.resolveLockTarget(callDevice);
          targets.add(target);
        }
        const locks = [];
        for (const t of targets) {
          locks.push(await this.options.locks.status(t));
        }
        const slots = await this.options.locks.slotStatus();
        return {
          content: [{ type: 'text', text: JSON.stringify({ locks, slots }, null, 2) }],
        };
      }

      case 'lock_acquire': {
        if (callDevice && !this.options.ownerApproved && (await this.isDeviceBlocked(callDevice))) {
          return {
            content: [
              {
                type: 'text',
                text: `Device "${callDevice}" is in android.blockedDevices; pass --owner-approved to override.`,
              },
            ],
            isError: true,
          };
        }
        if (callDevice) {
          const avdError = await this.checkAllowedAvd(callDevice);
          if (avdError) {
            return {
              content: [{ type: 'text', text: avdError }],
              isError: true,
            };
          }
        }
        const ttlMinutes =
          typeof args.ttlMinutes === 'number' && Number.isFinite(args.ttlMinutes)
            ? Math.floor(args.ttlMinutes)
            : undefined;
        const waitSecondsRaw =
          typeof args.waitSeconds === 'number' && Number.isFinite(args.waitSeconds)
            ? Math.max(0, Math.min(30, args.waitSeconds))
            : 0;
        const { isSlot, target } = await this.resolveLockTarget(callDevice);
        const res = isSlot
          ? await this.options.locks.acquireSlot({
              holder: effectiveHolder,
              exclusive: Boolean(args.exclusive),
              ttlMinutes,
              noWait: waitSecondsRaw === 0,
              waitMinutes: waitSecondsRaw > 0 ? waitSecondsRaw / 60 : undefined,
            })
          : await this.options.locks.acquire({
              target,
              holder: effectiveHolder,
              ttlMinutes,
              noWait: waitSecondsRaw === 0,
              waitMinutes: waitSecondsRaw > 0 ? waitSecondsRaw / 60 : undefined,
            });
        return {
          content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
          ...(res.acquired ? {} : { isError: true }),
        };
      }

      case 'lock_renew': {
        const minutes =
          typeof args.minutes === 'number' && Number.isFinite(args.minutes)
            ? Math.floor(args.minutes)
            : undefined;
        const { isSlot, target } = await this.resolveLockTarget(callDevice);
        const renewed = isSlot
          ? await this.options.locks.renewSlot(effectiveHolder, minutes)
          : await this.options.locks.renew(target, effectiveHolder, minutes);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ target, holder: effectiveHolder, renewed }, null, 2),
            },
          ],
          ...(renewed ? {} : { isError: true }),
        };
      }

      case 'lock_release': {
        const { isSlot, target } = await this.resolveLockTarget(callDevice);
        const released = isSlot
          ? await this.options.locks.releaseSlot(effectiveHolder)
          : await this.options.locks.release(target, effectiveHolder);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ target, holder: effectiveHolder, released }, null, 2),
            },
          ],
        };
      }

      default:
        throw new Error(`Unknown lock tool "${toolName}"`);
    }
  }

  async evaluateToolCall(
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<GuardDecision> {
    if (ANDROID_MCP_LOCK_TOOLS.has(toolName)) {
      return { allowed: true };
    }

    const callDevice =
      typeof args.device === 'string' && args.device.trim()
        ? args.device.trim()
        : this.options.device ?? this.options.config.android.defaultDevice;

    if (callDevice && !this.options.ownerApproved) {
      if (await this.isDeviceBlocked(callDevice)) {
        return {
          allowed: false,
          reason: `Device "${callDevice}" is in android.blockedDevices; pass --owner-approved to override.`,
        };
      }
    }

    const mutating = isMutatingMcpTool(toolName, args, this.options.config);
    if (!mutating) {
      return { allowed: true };
    }

    if (callDevice) {
      const avdError = await this.checkAllowedAvd(callDevice);
      if (avdError) {
        return { allowed: false, reason: avdError };
      }
    }

    const effectiveHolder = this.resolveHolder(args);
    if (this.options.config.mcp.requireLock && !this.options.allowUnlocked) {
      const lockCheck = await this.checkLockForTarget(callDevice, effectiveHolder);
      if (!lockCheck.ok) {
        const targetLabel = lockCheck.target || callDevice || 'mac-devices';
        const detail = lockCheck.reason ? ` (${lockCheck.reason})` : '';
        return {
          allowed: false,
          reason: `Lock required for mutating MCP tool "${toolName}" on "${targetLabel}" by holder "${effectiveHolder}"${detail}. Call \`lock_acquire\` or acquire a lock before invoking mutating tools.`,
        };
      }
    }

    return { allowed: true };
  }

  private makeErrorResponse(
    id: string | number | null,
    code: number,
    message: string,
  ): JsonRpcErrorResponse {
    return {
      jsonrpc: '2.0',
      id,
      error: {
        code,
        message,
      },
    };
  }

  private rewriteChildLine(line: string): string {
    if (this.initRequestIds.size === 0 && this.listToolsRequestIds.size === 0) {
      return line;
    }
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return line;
    }
    const id = parsed.id;
    if (typeof id !== 'string' && typeof id !== 'number') {
      return line;
    }

    if (this.initRequestIds.delete(id)) {
      const result = parsed.result;
      if (result && typeof result === 'object' && !Array.isArray(result)) {
        const resultObj = result as Record<string, unknown>;
        resultObj.serverInfo = {
          name: 'rex-mobile-android',
          version: '0.3.1',
        };
        return JSON.stringify(parsed);
      }
      return line;
    }

    if (this.listToolsRequestIds.delete(id)) {
      const result = parsed.result;
      if (result && typeof result === 'object' && !Array.isArray(result)) {
        const resultObj = result as Record<string, unknown>;
        const existingTools = Array.isArray(resultObj.tools)
          ? (resultObj.tools as Array<Record<string, unknown>>)
          : [];
        const seenNames = new Set<string>();
        const enhanced = existingTools.map((tool) => {
          if (typeof tool.name === 'string') {
            seenNames.add(tool.name);
          }
          const schema = tool.inputSchema;
          if (schema && typeof schema === 'object' && !Array.isArray(schema)) {
            const schemaObj = schema as Record<string, unknown>;
            if (schemaObj.type === 'object') {
              const props =
                schemaObj.properties && typeof schemaObj.properties === 'object'
                  ? (schemaObj.properties as Record<string, unknown>)
                  : {};
              if (!('holder' in props)) {
                return {
                  ...tool,
                  inputSchema: {
                    ...schemaObj,
                    properties: {
                      ...props,
                      holder: HOLDER_PROPERTY_SCHEMA,
                    },
                  },
                };
              }
            }
          }
          return tool;
        });
        for (const lockTool of ANDROID_LOCK_TOOL_DEFINITIONS) {
          if (!seenNames.has(lockTool.name)) {
            enhanced.push(lockTool);
          }
        }
        resultObj.tools = enhanced;
        return JSON.stringify(parsed);
      }
      return line;
    }

    return line;
  }

  private async handleSingleMessage(msg: JsonRpcRequest): Promise<void> {
    if (!msg || typeof msg !== 'object') {
      return;
    }

    if (msg.method !== 'tools/call') {
      if (msg.id !== undefined && msg.id !== null) {
        if (msg.method === 'initialize') {
          this.initRequestIds.add(msg.id);
        } else if (msg.method === 'tools/list') {
          this.listToolsRequestIds.add(msg.id);
        }
      }
      this.forwardToChild(msg);
      return;
    }

    const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
    const toolName = typeof params.name === 'string' ? params.name : '';
    const args =
      params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
        ? (params.arguments as Record<string, unknown>)
        : {};

    if (ANDROID_MCP_LOCK_TOOLS.has(toolName)) {
      try {
        const result = await this.executeLockTool(toolName, args);
        if (msg.id !== undefined) {
          this.writeOutput({ jsonrpc: '2.0', id: msg.id, result });
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (msg.id !== undefined) {
          this.writeOutput({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              content: [{ type: 'text', text: message }],
              isError: true,
            },
          });
        }
      }
      return;
    }

    const decision = await this.evaluateToolCall(toolName, args);
    if (decision.allowed) {
      if ('holder' in args) {
        const { holder: _stripped, ...restArgs } = args;
        this.forwardToChild({
          ...msg,
          params: {
            ...params,
            arguments: restArgs,
          },
        });
      } else {
        this.forwardToChild(msg);
      }
      return;
    }

    if (msg.id !== undefined) {
      this.writeOutput(
        this.makeErrorResponse(
          msg.id,
          MCP_GUARD_ERROR_CODE,
          decision.reason ?? `MCP tool "${toolName}" blocked by rex-mobile guardrail`,
        ),
      );
    }
  }

  async start(): Promise<void> {
    if (this.started) {
      return;
    }
    this.started = true;

    const { command, args } = await this.resolveChildInvocation();
    const child = this.spawnFn(command, args);
    this.child = child;

    const childReady = new Promise<void>((resolve, reject) => {
      child.once('spawn', () => resolve());
      child.once('error', (err) => reject(err));
    });

    this.exitPromise = new Promise<number>((resolve) => {
      child.once('close', (code, signal) => {
        resolve(code ?? (signal ? 1 : 0));
      });
      child.once('error', () => {
        resolve(1);
      });
    });

    await childReady;

    const childOutRl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    childOutRl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed || this.stopped) return;
      const outLine = this.rewriteChildLine(trimmed);
      if (!this.output.destroyed && !this.output.writableEnded) {
        this.output.write(`${outLine}\n`);
      }
    });

    child.stderr.on('data', (chunk: Buffer | string) => {
      if (!this.errStream.destroyed && !this.errStream.writableEnded) {
        this.errStream.write(chunk);
      }
    });

    const inputRl = createInterface({ input: this.input, crlfDelay: Infinity });
    let chain = Promise.resolve();

    child.once('close', () => {
      inputRl.close();
      childOutRl.close();
    });

    inputRl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;

      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        this.writeOutput(this.makeErrorResponse(null, -32700, 'Parse error'));
        return;
      }

      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        chain = chain
          .then(() => this.handleSingleMessage(item as JsonRpcRequest))
          .catch((err) => {
            const message = err instanceof Error ? err.message : String(err);
            const reqId =
              item && typeof item === 'object' && 'id' in item
                ? ((item as JsonRpcRequest).id ?? null)
                : null;
            if (reqId !== undefined) {
              this.writeOutput(this.makeErrorResponse(reqId, MCP_GUARD_ERROR_CODE, message));
            }
          });
      }
    });

    inputRl.on('close', () => {
      chain = chain.finally(() => {
        if (this.child && !this.child.stdin.destroyed && !this.child.stdin.writableEnded) {
          this.child.stdin.end();
        }
      });
    });
  }

  async waitForExit(): Promise<number> {
    if (!this.exitPromise) {
      return 0;
    }
    return this.exitPromise;
  }

  async stop(): Promise<void> {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    const child = this.child;
    if (!child) {
      return;
    }

    if (!child.stdin.destroyed && !child.stdin.writableEnded) {
      child.stdin.end();
    }

    const exited = await Promise.race([
      this.waitForExit().then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1500)),
    ]);

    if (!exited) {
      try {
        child.kill('SIGTERM');
      } catch {
        // Already exited
      }
      const exitedAfterTerm = await Promise.race([
        this.waitForExit().then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1500)),
      ]);
      if (!exitedAfterTerm) {
        try {
          child.kill('SIGKILL');
        } catch {
          // Already exited
        }
      }
    }
  }
}
