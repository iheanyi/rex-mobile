import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { discoverIosSimulators, loadPreviewStates, resolveIosUdid } from '../runtime/ios.js';
import type { ExecOptions, ExecResult, LockProvider, RexMobileConfig } from '../types.js';
import { exec, resolveBinary } from '../util/exec.js';
import { getStateDir } from '../util/ports.js';
import { MCP_GUARD_ERROR_CODE, type GuardDecision } from './android-proxy.js';

export const IOS_MCP_READ_ONLY_TOOLS = new Set<string>([
  'list_devices',
  'screenshot',
  'ui_tree',
  'find',
  'foreground',
  'event_log',
  'get_ui',
  'lock_status',
]);

export const IOS_MCP_LOCK_TOOLS = new Set<string>([
  'lock_status',
  'lock_acquire',
  'lock_renew',
  'lock_release',
]);

export const IOS_MCP_MUTATING_TOOLS = new Set<string>([
  'tap',
  'swipe',
  'gesture',
  'type_text',
  'press_button',
  'rotate',
  'launch_app',
  'terminate_app',
  'open_url',
  'set_ui',
  'permissions',
  'ca_debug',
  'memory_warning',
]);

export interface IosAxRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface RawIosAxNode {
  AXUniqueId?: string | null;
  AXLabel?: string | null;
  AXValue?: string | null;
  enabled?: boolean;
  frame?: IosAxRect;
  role_description?: string;
  type?: string;
  children?: RawIosAxNode[];
}

export interface IosAxElementRef {
  ref: string;
  id: string;
  path: string;
  label: string;
  value: string;
  role: string;
  type: string;
  enabled: boolean;
  frame: IosAxRect;
  center: { x: number; y: number };
}

export interface NormalizedIosAxTree {
  screen: { width: number; height: number };
  elements: IosAxElementRef[];
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface IosMcpServerOptions {
  config: RexMobileConfig;
  locks: LockProvider;
  holder: string;
  udid?: string;
  previewUrl?: string;
  allowUnlocked?: boolean;
  cwd?: string;
  input?: Readable;
  output?: Writable;
  errStream?: Writable;
  execFn?: (cmd: string, args: string[], opts?: ExecOptions) => Promise<ExecResult>;
  execBinaryFn?: (cmd: string, args: string[], opts?: ExecOptions) => Promise<Buffer>;
  fetchFn?: typeof fetch;
}

interface ServeSimListEntry {
  running?: boolean;
  url?: string;
  port?: number;
  device?: string;
  pid?: number;
}

const IOS_MCP_TOOLS: McpToolDefinition[] = [
  {
    name: 'list_devices',
    description:
      'List available iOS Simulators and any running serve-sim preview URLs (read-only, no lock required).',
    inputSchema: {
      type: 'object',
      properties: {
        bootedOnly: {
          type: 'boolean',
          description: 'Return only currently booted simulators (default false).',
        },
      },
    },
  },
  {
    name: 'screenshot',
    description:
      'Capture a PNG screenshot from the target iOS Simulator via xcrun simctl (read-only, no lock required).',
    inputSchema: {
      type: 'object',
      properties: {
        device: { type: 'string', description: 'Optional Simulator UDID or name.' },
      },
    },
  },
  {
    name: 'ui_tree',
    description:
      'Fetch the live accessibility hierarchy from serve-sim (/helper/<udid>/ax) with @eN refs and normalized 0..1 centers (read-only).',
    inputSchema: {
      type: 'object',
      properties: {
        device: { type: 'string', description: 'Optional Simulator UDID or name.' },
        url: { type: 'string', description: 'Optional explicit serve-sim preview base URL.' },
        limit: {
          type: 'number',
          description: 'Maximum number of elements to return (default 150, max 500).',
        },
      },
    },
  },
  {
    name: 'find',
    description:
      'Find accessibility elements on the iOS Simulator by label, text/value, role, or identifier (read-only).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Case-insensitive substring to match label, value, or id.' },
        role: { type: 'string', description: 'Optional case-insensitive substring to match role or type.' },
        device: { type: 'string', description: 'Optional Simulator UDID or name.' },
        url: { type: 'string', description: 'Optional explicit serve-sim preview base URL.' },
      },
    },
  },
  {
    name: 'foreground',
    description:
      'Inspect the frontmost application on the target iOS Simulator via serve-sim (/helper/<udid>/foreground, read-only).',
    inputSchema: {
      type: 'object',
      properties: {
        device: { type: 'string', description: 'Optional Simulator UDID or name.' },
        url: { type: 'string', description: 'Optional explicit serve-sim preview base URL.' },
      },
    },
  },
  {
    name: 'event_log',
    description: 'Read recent simulator input/lifecycle events via serve-sim event-log (read-only).',
    inputSchema: {
      type: 'object',
      properties: {
        device: { type: 'string', description: 'Optional Simulator UDID or name.' },
        limit: { type: 'number', description: 'Maximum number of events (default 25).' },
        url: { type: 'string', description: 'Optional explicit serve-sim preview base URL.' },
      },
    },
  },
  {
    name: 'get_ui',
    description:
      'Read current Simulator UI settings (appearance, text size, reduce motion, color filter) via serve-sim ui status (read-only).',
    inputSchema: {
      type: 'object',
      properties: {
        device: { type: 'string', description: 'Optional Simulator UDID or name.' },
      },
    },
  },
  {
    name: 'tap',
    description:
      'Tap the iOS Simulator by @eN accessibility ref, element label substring, or normalized 0..1 coordinates (requires Simulator slot lock).',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'Element ref from ui_tree/find (e.g. "@e4").' },
        label: { type: 'string', description: 'Find and tap the first AX element matching this text/label.' },
        x: { type: 'number', description: 'Normalized X coordinate (0..1).' },
        y: { type: 'number', description: 'Normalized Y coordinate (0..1).' },
        raw: { type: 'boolean', description: 'Send coords in native portrait frame (--raw).' },
        device: { type: 'string', description: 'Optional Simulator UDID or name.' },
        url: { type: 'string', description: 'Optional explicit serve-sim preview base URL.' },
      },
    },
  },
  {
    name: 'swipe',
    description:
      'Perform a touch swipe between two normalized 0..1 coordinates using serve-sim gesture (requires Simulator slot lock).',
    inputSchema: {
      type: 'object',
      properties: {
        x1: { type: 'number', description: 'Start normalized X (0..1).' },
        y1: { type: 'number', description: 'Start normalized Y (0..1).' },
        x2: { type: 'number', description: 'End normalized X (0..1).' },
        y2: { type: 'number', description: 'End normalized Y (0..1).' },
        steps: { type: 'number', description: 'Intermediate move steps (default 6, range 1..30).' },
        device: { type: 'string', description: 'Optional Simulator UDID or name.' },
        url: { type: 'string', description: 'Optional explicit serve-sim preview base URL.' },
      },
      required: ['x1', 'y1', 'x2', 'y2'],
    },
  },
  {
    name: 'gesture',
    description:
      'Send a single raw touch gesture event (begin, move, or end) via serve-sim gesture (requires Simulator slot lock).',
    inputSchema: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['begin', 'move', 'end'] },
        x: { type: 'number', description: 'Normalized X (0..1).' },
        y: { type: 'number', description: 'Normalized Y (0..1).' },
        device: { type: 'string', description: 'Optional Simulator UDID or name.' },
        url: { type: 'string', description: 'Optional explicit serve-sim preview base URL.' },
      },
      required: ['type', 'x', 'y'],
    },
  },
  {
    name: 'type_text',
    description:
      'Type US-keyboard text into the focused Simulator input via serve-sim type (requires Simulator slot lock).',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Text to type.' },
        device: { type: 'string', description: 'Optional Simulator UDID or name.' },
        url: { type: 'string', description: 'Optional explicit serve-sim preview base URL.' },
      },
      required: ['text'],
    },
  },
  {
    name: 'press_button',
    description:
      'Press a Simulator hardware button (e.g. home, lock, siri) via serve-sim button (requires Simulator slot lock).',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Button name (default "home").' },
        device: { type: 'string', description: 'Optional Simulator UDID or name.' },
        url: { type: 'string', description: 'Optional explicit serve-sim preview base URL.' },
      },
    },
  },
  {
    name: 'rotate',
    description:
      'Set Simulator orientation (portrait, portrait_upside_down, landscape_left, landscape_right) via serve-sim rotate (requires Simulator slot lock).',
    inputSchema: {
      type: 'object',
      properties: {
        orientation: {
          type: 'string',
          enum: ['portrait', 'portrait_upside_down', 'landscape_left', 'landscape_right'],
        },
        device: { type: 'string', description: 'Optional Simulator UDID or name.' },
        url: { type: 'string', description: 'Optional explicit serve-sim preview base URL.' },
      },
      required: ['orientation'],
    },
  },
  {
    name: 'launch_app',
    description:
      'Launch an iOS app by bundle ID via xcrun simctl launch (requires Simulator slot lock).',
    inputSchema: {
      type: 'object',
      properties: {
        bundleId: {
          type: 'string',
          description: 'Bundle ID (defaults to ios.bundleId in .rex-mobile.json if configured).',
        },
        args: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional launch arguments.',
        },
        device: { type: 'string', description: 'Optional Simulator UDID or name.' },
      },
    },
  },
  {
    name: 'terminate_app',
    description:
      'Terminate a running iOS app by bundle ID via xcrun simctl terminate (requires Simulator slot lock).',
    inputSchema: {
      type: 'object',
      properties: {
        bundleId: {
          type: 'string',
          description: 'Bundle ID (defaults to ios.bundleId in .rex-mobile.json if configured).',
        },
        device: { type: 'string', description: 'Optional Simulator UDID or name.' },
      },
    },
  },
  {
    name: 'open_url',
    description:
      'Open a URL or deep link on the Simulator via xcrun simctl openurl (requires Simulator slot lock).',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'URL or deep link to open.' },
        device: { type: 'string', description: 'Optional Simulator UDID or name.' },
      },
      required: ['url'],
    },
  },
  {
    name: 'set_ui',
    description:
      'Set a Simulator-wide UI option (appearance, text-size, reduce-motion, increase-contrast, color-filter, show-borders, reduce-transparency, voiceover, liquid-glass) via serve-sim ui (requires Simulator slot lock).',
    inputSchema: {
      type: 'object',
      properties: {
        option: { type: 'string', description: 'UI option name (e.g. "appearance", "text-size").' },
        value: { type: 'string', description: 'Option value (e.g. "dark", "light", "on", "off").' },
        device: { type: 'string', description: 'Optional Simulator UDID or name.' },
      },
      required: ['option', 'value'],
    },
  },
  {
    name: 'permissions',
    description:
      'Grant, revoke, reset, or list app permissions via serve-sim permissions (requires Simulator slot lock).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['grant', 'revoke', 'reset', 'list'] },
        permission: {
          type: 'string',
          description: 'Permission name (e.g. notifications, location, camera, photos, all). Required for grant/revoke/reset.',
        },
        bundleId: {
          type: 'string',
          description: 'Bundle ID (defaults to ios.bundleId in .rex-mobile.json if configured).',
        },
        value: { type: 'string', description: 'Optional --value for grant.' },
        device: { type: 'string', description: 'Optional Simulator UDID or name.' },
      },
      required: ['action'],
    },
  },
  {
    name: 'ca_debug',
    description:
      'Toggle a CoreAnimation debug render flag (blended, copies, misaligned, offscreen, slow-animations) via serve-sim ca-debug (requires Simulator slot lock).',
    inputSchema: {
      type: 'object',
      properties: {
        option: {
          type: 'string',
          enum: ['blended', 'copies', 'misaligned', 'offscreen', 'slow-animations'],
        },
        state: { type: 'string', enum: ['on', 'off'] },
        device: { type: 'string', description: 'Optional Simulator UDID or name.' },
        url: { type: 'string', description: 'Optional explicit serve-sim preview base URL.' },
      },
      required: ['option', 'state'],
    },
  },
  {
    name: 'memory_warning',
    description: 'Simulate a memory warning on the Simulator via serve-sim memory-warning (requires Simulator slot lock).',
    inputSchema: {
      type: 'object',
      properties: {
        device: { type: 'string', description: 'Optional Simulator UDID or name.' },
        url: { type: 'string', description: 'Optional explicit serve-sim preview base URL.' },
      },
    },
  },
  {
    name: 'lock_status',
    description:
      'Inspect all iOS Simulator slot locks, current holders, remaining TTLs, and queued waiters (read-only).',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'lock_acquire',
    description:
      'Acquire an iOS Simulator slot lock (or all slots with exclusive=true) for a holder so mutating tools are allowed.',
    inputSchema: {
      type: 'object',
      properties: {
        exclusive: {
          type: 'boolean',
          description: 'Acquire every Simulator slot exclusively (default false).',
        },
        ttlMinutes: {
          type: 'number',
          description: 'Lock TTL in minutes (defaults to config locks.defaultTtlMinutes).',
        },
        waitSeconds: {
          type: 'number',
          description: 'Optional seconds to wait if busy (0..30, default 0 for immediate fail).',
        },
      },
    },
  },
  {
    name: 'lock_renew',
    description: 'Extend the TTL of Simulator slot lock(s) currently held by this holder (when no waiter is queued).',
    inputSchema: {
      type: 'object',
      properties: {
        minutes: {
          type: 'number',
          description: 'Additional minutes to extend (defaults to config locks.defaultTtlMinutes).',
        },
      },
    },
  },
  {
    name: 'lock_release',
    description: 'Release all Simulator slot lock(s) held by this holder.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
].map((tool) => ({
  ...tool,
  inputSchema: {
    ...tool.inputSchema,
    properties: {
      ...((tool.inputSchema.properties as Record<string, unknown> | undefined) ?? {}),
      holder: {
        type: 'string',
        description:
          'Optional lock holder identity override for this call (defaults to server --holder). Use a unique task/branch name when multiple agents share one MCP server.',
      },
    },
  },
}));

function defaultExecBinary(cmd: string, args: string[], opts?: ExecOptions): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let stderr = '';
    const child = spawn(cmd, args, {
      cwd: opts?.cwd,
      env: opts?.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`${cmd} ${args.join(' ')} failed (${code}): ${stderr.trim()}`));
        return;
      }
      resolve(Buffer.concat(chunks));
    });
  });
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0.5;
  return Math.max(0, Math.min(1, Number(n.toFixed(4))));
}

function sameRect(a: IosAxRect, b: IosAxRect): boolean {
  return (
    Math.abs(a.x - b.x) < 0.5 &&
    Math.abs(a.y - b.y) < 0.5 &&
    Math.abs(a.width - b.width) < 0.5 &&
    Math.abs(a.height - b.height) < 0.5
  );
}

export function normalizeIosAxTree(rawRoots: RawIosAxNode[], maxElements = 500): NormalizedIosAxTree {
  const roots = Array.isArray(rawRoots) ? rawRoots : [];
  const screenRect: IosAxRect = roots[0]?.frame ?? { x: 0, y: 0, width: 1, height: 1 };
  const screenW = screenRect.width > 0 ? screenRect.width : 1;
  const screenH = screenRect.height > 0 ? screenRect.height : 1;
  const elements: IosAxElementRef[] = [];

  const visit = (node: RawIosAxNode, nodePath: string): void => {
    if (elements.length >= maxElements) return;
    const frame: IosAxRect = node.frame ?? { x: 0, y: 0, width: 0, height: 0 };
    const isScreenSized = sameRect(frame, screenRect);
    if (!isScreenSized && frame.width > 0 && frame.height > 0) {
      const idx = elements.length + 1;
      elements.push({
        ref: `@e${idx}`,
        id: node.AXUniqueId ?? nodePath,
        path: nodePath,
        label: node.AXLabel ?? '',
        value: node.AXValue ?? '',
        role: node.role_description ?? '',
        type: node.type ?? '',
        enabled: node.enabled !== false,
        frame,
        center: {
          x: clamp01((frame.x + frame.width / 2) / screenW),
          y: clamp01((frame.y + frame.height / 2) / screenH),
        },
      });
    }
    const children = Array.isArray(node.children) ? node.children : [];
    for (let i = 0; i < children.length && elements.length < maxElements; i++) {
      visit(children[i]!, `${nodePath}.${i}`);
    }
  };

  for (let i = 0; i < roots.length && elements.length < maxElements; i++) {
    visit(roots[i]!, String(i));
  }

  return {
    screen: { width: screenW, height: screenH },
    elements,
  };
}

export function isIosMutatingMcpTool(
  toolName: string,
  args: Record<string, unknown>,
  config: RexMobileConfig,
): boolean {
  const customMutating = new Set(config.mcp.mutatingTools ?? []);
  const customReadOnly = new Set(config.mcp.readOnlyTools ?? []);

  if (customMutating.has(toolName)) return true;
  if (customReadOnly.has(toolName)) return false;
  if (toolName === 'permissions' && args.action === 'list') {
    return false;
  }
  if (IOS_MCP_READ_ONLY_TOOLS.has(toolName)) return false;
  if (IOS_MCP_MUTATING_TOOLS.has(toolName)) return true;
  return true;
}

export function parseServeSimListOutput(stdout: string): ServeSimListEntry[] {
  const entries: ServeSimListEntry[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as ServeSimListEntry;
      if (parsed && typeof parsed === 'object') {
        entries.push(parsed);
      }
    } catch {
      // Skip non-JSON diagnostic lines
    }
  }
  return entries;
}

export class IosMcpServer {
  private readonly options: IosMcpServerOptions;
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly errStream: Writable;
  private readonly execFn: (cmd: string, args: string[], opts?: ExecOptions) => Promise<ExecResult>;
  private readonly execBinaryFn: (cmd: string, args: string[], opts?: ExecOptions) => Promise<Buffer>;
  private readonly fetchFn: typeof fetch;
  private readonly refCache = new Map<string, Map<string, IosAxElementRef>>();

  private started = false;
  private stopped = false;
  private donePromise: Promise<number> | null = null;
  private rl: ReturnType<typeof createInterface> | null = null;

  constructor(options: IosMcpServerOptions) {
    this.options = options;
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
    this.errStream = options.errStream ?? process.stderr;
    this.execFn = options.execFn ?? exec;
    this.execBinaryFn = options.execBinaryFn ?? defaultExecBinary;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  getToolDefinitions(): McpToolDefinition[] {
    return IOS_MCP_TOOLS;
  }

  private writeOutput(message: unknown): void {
    if (this.stopped || this.output.destroyed || this.output.writableEnded) {
      return;
    }
    this.output.write(`${JSON.stringify(message)}\n`);
  }

  private async resolveServeSimCommand(): Promise<{ command: string; prefixArgs: string[] }> {
    const resolved = await resolveBinary('serve-sim', {
      cwd: this.options.cwd,
      allowNpx: true,
    });
    if (!resolved) {
      throw new Error(
        'Unable to locate serve-sim binary (checked local node_modules/.bin, package bin, PATH, and npx).',
      );
    }
    if (resolved.source === 'npx') {
      return { command: resolved.path, prefixArgs: ['--yes', 'serve-sim'] };
    }
    return { command: resolved.path, prefixArgs: [] };
  }

  private async runServeSim(args: string[], timeoutMs = 20_000): Promise<ExecResult> {
    const { command, prefixArgs } = await this.resolveServeSimCommand();
    const res = await this.execFn(command, [...prefixArgs, ...args], {
      cwd: this.options.cwd,
      timeoutMs,
      reject: false,
    });
    if (res.exitCode !== 0) {
      const detail = res.stderr.trim() || res.stdout.trim() || `exit ${res.exitCode}`;
      throw new Error(`serve-sim ${args[0] ?? ''} failed: ${detail}`);
    }
    return res;
  }

  private async runXcrun(args: string[], timeoutMs = 20_000): Promise<ExecResult> {
    const xcrun = (await resolveBinary('xcrun'))?.path ?? 'xcrun';
    const res = await this.execFn(xcrun, args, {
      cwd: this.options.cwd,
      timeoutMs,
      reject: false,
    });
    if (res.exitCode !== 0) {
      const detail = res.stderr.trim() || res.stdout.trim() || `exit ${res.exitCode}`;
      throw new Error(`xcrun ${args.join(' ')} failed: ${detail}`);
    }
    return res;
  }

  private async listRunningServeSims(): Promise<ServeSimListEntry[]> {
    try {
      const { command, prefixArgs } = await this.resolveServeSimCommand();
      const res = await this.execFn(command, [...prefixArgs, '--list'], {
        cwd: this.options.cwd,
        timeoutMs: 5000,
        reject: false,
      });
      if (res.exitCode !== 0) return [];
      return parseServeSimListOutput(res.stdout);
    } catch {
      return [];
    }
  }

  private resolveHolder(args?: Record<string, unknown>): string {
    if (args && typeof args.holder === 'string' && args.holder.trim()) {
      return args.holder.trim();
    }
    return this.options.holder;
  }

  private async resolveTargetUdid(explicitDevice?: string, holder?: string): Promise<string> {
    const requested = explicitDevice?.trim() || this.options.udid?.trim();
    if (requested) {
      return resolveIosUdid(this.options.config, null, requested);
    }

    const effectiveHolder = holder ?? this.options.holder;
    const stateDir = getStateDir(this.options.config.locks.dir);
    const previews = await loadPreviewStates(stateDir);
    const activeForHolder = previews.find(
      (p) => p.platform === 'ios' && p.holder === effectiveHolder && p.device,
    );
    if (activeForHolder) {
      return activeForHolder.device;
    }

    const slots = await this.options.locks.slotsOf(effectiveHolder).catch(() => []);
    const primarySlot = slots.length > 0 ? slots[0]! : null;
    return resolveIosUdid(this.options.config, primarySlot);
  }

  private async resolveServeSimBaseUrl(
    udid: string,
    explicitUrl?: string,
    holder?: string,
  ): Promise<string> {
    const provided = explicitUrl?.trim() || this.options.previewUrl?.trim();
    if (provided) {
      return provided.replace(/\/+$/, '');
    }

    const running = await this.listRunningServeSims();
    const match = running.find((entry) => entry.running && entry.device === udid && entry.url);
    if (match?.url) {
      return match.url.replace(/\/+$/, '');
    }

    const stateDir = getStateDir(this.options.config.locks.dir);
    const previews = await loadPreviewStates(stateDir);
    const previewMatch = previews.find((p) => p.platform === 'ios' && p.device === udid && p.url);
    if (previewMatch?.url) {
      return previewMatch.url.replace(/\/+$/, '');
    }

    const effectiveHolder = holder ?? this.options.holder;
    throw new Error(
      `No running serve-sim preview found for Simulator "${udid}". Start one with \`rex-mobile start ios --holder ${effectiveHolder}\` or pass --url.`,
    );
  }

  async evaluateToolCall(
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<GuardDecision> {
    if (IOS_MCP_LOCK_TOOLS.has(toolName)) {
      return { allowed: true };
    }

    const mutating = isIosMutatingMcpTool(toolName, args, this.options.config);
    if (!mutating) {
      return { allowed: true };
    }

    const effectiveHolder = this.resolveHolder(args);
    if (this.options.config.mcp.requireLock && !this.options.allowUnlocked) {
      const slotCheck = await this.options.locks.checkSlot(effectiveHolder);
      if (!slotCheck.ok) {
        const targetLabel = slotCheck.target || 'mac-devices';
        const detail = slotCheck.reason ? ` (${slotCheck.reason})` : '';
        return {
          allowed: false,
          reason: `Simulator slot lock required for mutating iOS MCP tool "${toolName}" on "${targetLabel}" by holder "${effectiveHolder}"${detail}. Call \`lock_acquire\` or run \`rex-mobile lock slot take ${effectiveHolder}\` first.`,
        };
      }
    }

    return { allowed: true };
  }

  private async fetchAxTree(
    udid: string,
    explicitUrl?: string,
    holder?: string,
  ): Promise<NormalizedIosAxTree> {
    const baseUrl = await this.resolveServeSimBaseUrl(udid, explicitUrl, holder);
    const endpoint = `${baseUrl}/helper/${encodeURIComponent(udid)}/ax`;
    const response = await this.fetchFn(endpoint, {
      headers: { Accept: 'application/json' },
    });
    const bodyText = await response.text();
    if (!response.ok) {
      throw new Error(`serve-sim AX endpoint returned HTTP ${response.status}: ${bodyText}`);
    }
    const parsed = JSON.parse(bodyText) as RawIosAxNode[] | { elements?: RawIosAxNode[] };
    const roots = Array.isArray(parsed) ? parsed : [];
    const normalized = normalizeIosAxTree(roots);

    const byRef = new Map<string, IosAxElementRef>();
    for (const el of normalized.elements) {
      byRef.set(el.ref, el);
    }
    this.refCache.set(udid, byRef);
    return normalized;
  }

  private async executeTool(
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<{ content: Array<Record<string, unknown>>; isError?: boolean }> {
    const explicitDevice = typeof args.device === 'string' ? args.device : undefined;
    const explicitUrl = typeof args.url === 'string' ? args.url : undefined;
    const effectiveHolder = this.resolveHolder(args);

    switch (toolName) {
      case 'lock_status': {
        const slots = await this.options.locks.slotStatus();
        return {
          content: [{ type: 'text', text: JSON.stringify({ slots }, null, 2) }],
        };
      }

      case 'lock_acquire': {
        const exclusive = Boolean(args.exclusive);
        const ttlMinutes =
          typeof args.ttlMinutes === 'number' && Number.isFinite(args.ttlMinutes)
            ? Math.floor(args.ttlMinutes)
            : undefined;
        const waitSecondsRaw =
          typeof args.waitSeconds === 'number' && Number.isFinite(args.waitSeconds)
            ? Math.max(0, Math.min(30, args.waitSeconds))
            : 0;
        const res = await this.options.locks.acquireSlot({
          holder: effectiveHolder,
          exclusive,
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
        const renewed = await this.options.locks.renewSlot(effectiveHolder, minutes);
        return {
          content: [
            { type: 'text', text: JSON.stringify({ holder: effectiveHolder, renewed }, null, 2) },
          ],
          ...(renewed ? {} : { isError: true }),
        };
      }

      case 'lock_release': {
        const released = await this.options.locks.releaseSlot(effectiveHolder);
        return {
          content: [
            { type: 'text', text: JSON.stringify({ holder: effectiveHolder, released }, null, 2) },
          ],
        };
      }

      case 'list_devices': {
        const bootedOnly = Boolean(args.bootedOnly);
        const [sims, running] = await Promise.all([
          discoverIosSimulators(),
          this.listRunningServeSims(),
        ]);
        const byUdid = new Map<string, ServeSimListEntry>();
        for (const r of running) {
          if (r.device) byUdid.set(r.device, r);
        }
        const filtered = bootedOnly ? sims.filter((s) => s.state === 'Booted') : sims;
        const payload = filtered.map((s) => ({
          ...s,
          previewUrl: byUdid.get(s.udid)?.url ?? null,
        }));
        return {
          content: [{ type: 'text', text: JSON.stringify({ devices: payload }, null, 2) }],
        };
      }

      case 'screenshot': {
        const udid = await this.resolveTargetUdid(explicitDevice, effectiveHolder);
        const xcrun = (await resolveBinary('xcrun'))?.path ?? 'xcrun';
        let png: Buffer;
        if (this.options.execBinaryFn) {
          png = await this.execBinaryFn(
            xcrun,
            ['simctl', 'io', udid, 'screenshot', '--type=png', '-'],
            { cwd: this.options.cwd, timeoutMs: 15_000 },
          );
        } else {
          // `xcrun simctl io screenshot` treats `-` as a literal filename on macOS;
          // capture to a temp file and read its PNG bytes cleanly.
          const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'rex-mobile-ios-shot-'));
          const tmpFile = path.join(tmpDir, 'shot.png');
          try {
            await this.runXcrun(['simctl', 'io', udid, 'screenshot', '--type=png', tmpFile], 15_000);
            png = await readFile(tmpFile);
          } finally {
            await rm(tmpDir, { recursive: true, force: true });
          }
        }
        return {
          content: [
            { type: 'image', data: png.toString('base64'), mimeType: 'image/png' },
            { type: 'text', text: `Captured PNG screenshot (${png.length} bytes) from Simulator ${udid}.` },
          ],
        };
      }

      case 'ui_tree': {
        const udid = await this.resolveTargetUdid(explicitDevice, effectiveHolder);
        const tree = await this.fetchAxTree(udid, explicitUrl, effectiveHolder);
        const limitRaw = typeof args.limit === 'number' ? args.limit : 150;
        const limit = Math.max(1, Math.min(500, Math.floor(limitRaw)));
        const elements = tree.elements.slice(0, limit);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  device: udid,
                  screen: tree.screen,
                  totalElements: tree.elements.length,
                  returnedElements: elements.length,
                  elements,
                },
                null,
                2,
              ),
            },
          ],
        };
      }

      case 'find': {
        const udid = await this.resolveTargetUdid(explicitDevice, effectiveHolder);
        const tree = await this.fetchAxTree(udid, explicitUrl, effectiveHolder);
        const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
        const role = typeof args.role === 'string' ? args.role.trim().toLowerCase() : '';
        const matches = tree.elements.filter((el) => {
          const textOk =
            !query ||
            el.label.toLowerCase().includes(query) ||
            el.value.toLowerCase().includes(query) ||
            el.id.toLowerCase().includes(query);
          const roleOk =
            !role ||
            el.role.toLowerCase().includes(role) ||
            el.type.toLowerCase().includes(role);
          return textOk && roleOk;
        });
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ device: udid, count: matches.length, matches }, null, 2),
            },
          ],
        };
      }

      case 'foreground': {
        const udid = await this.resolveTargetUdid(explicitDevice, effectiveHolder);
        const baseUrl = await this.resolveServeSimBaseUrl(udid, explicitUrl, effectiveHolder);
        const response = await this.fetchFn(
          `${baseUrl}/helper/${encodeURIComponent(udid)}/foreground`,
          { headers: { Accept: 'application/json' } },
        );
        const bodyText = await response.text();
        if (!response.ok) {
          throw new Error(`serve-sim foreground endpoint returned HTTP ${response.status}: ${bodyText}`);
        }
        return {
          content: [{ type: 'text', text: bodyText }],
        };
      }

      case 'event_log': {
        const udid = await this.resolveTargetUdid(explicitDevice, effectiveHolder);
        const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.floor(args.limit) : 25;
        const cmdArgs = ['event-log', '--json', '-n', String(limit), '-d', udid];
        if (explicitUrl || this.options.previewUrl) {
          cmdArgs.push('--url', explicitUrl ?? this.options.previewUrl!);
        }
        const res = await this.runServeSim(cmdArgs);
        return { content: [{ type: 'text', text: res.stdout.trim() || '[]' }] };
      }

      case 'get_ui': {
        const udid = await this.resolveTargetUdid(explicitDevice, effectiveHolder);
        const res = await this.runServeSim(['ui', 'status', '--json', '-d', udid]);
        return { content: [{ type: 'text', text: res.stdout.trim() }] };
      }

      case 'tap': {
        const udid = await this.resolveTargetUdid(explicitDevice, effectiveHolder);
        let x: number | undefined = typeof args.x === 'number' ? args.x : undefined;
        let y: number | undefined = typeof args.y === 'number' ? args.y : undefined;
        let resolvedNote = '';

        if (typeof args.ref === 'string' && args.ref.trim()) {
          const refKey = args.ref.trim().startsWith('@') ? args.ref.trim() : `@${args.ref.trim()}`;
          let cached = this.refCache.get(udid)?.get(refKey);
          if (!cached) {
            await this.fetchAxTree(udid, explicitUrl, effectiveHolder);
            cached = this.refCache.get(udid)?.get(refKey);
          }
          if (!cached) {
            throw new Error(`Element ref "${refKey}" not found on Simulator ${udid}. Run ui_tree first.`);
          }
          x = cached.center.x;
          y = cached.center.y;
          resolvedNote = ` (${refKey} "${cached.label || cached.id}")`;
        } else if (typeof args.label === 'string' && args.label.trim()) {
          const needle = args.label.trim().toLowerCase();
          const tree = await this.fetchAxTree(udid, explicitUrl, effectiveHolder);
          const match = tree.elements.find(
            (el) =>
              el.label.toLowerCase().includes(needle) ||
              el.value.toLowerCase().includes(needle) ||
              el.id.toLowerCase().includes(needle),
          );
          if (!match) {
            throw new Error(`No AX element matching "${args.label}" found on Simulator ${udid}.`);
          }
          x = match.center.x;
          y = match.center.y;
          resolvedNote = ` (${match.ref} "${match.label || match.id}")`;
        }

        if (x === undefined || y === undefined || !Number.isFinite(x) || !Number.isFinite(y)) {
          throw new Error('tap requires either ref, label, or numeric x and y (0..1).');
        }

        const cmdArgs = ['tap', String(clamp01(x)), String(clamp01(y)), '-d', udid];
        if (args.raw) cmdArgs.push('--raw');
        if (explicitUrl || this.options.previewUrl) {
          cmdArgs.push('--url', explicitUrl ?? this.options.previewUrl!);
        }
        await this.runServeSim(cmdArgs);
        return {
          content: [
            {
              type: 'text',
              text: `Tapped (${clamp01(x)}, ${clamp01(y)})${resolvedNote} on Simulator ${udid}.`,
            },
          ],
        };
      }

      case 'swipe': {
        const udid = await this.resolveTargetUdid(explicitDevice, effectiveHolder);
        const x1 = Number(args.x1);
        const y1 = Number(args.y1);
        const x2 = Number(args.x2);
        const y2 = Number(args.y2);
        if (![x1, y1, x2, y2].every(Number.isFinite)) {
          throw new Error('swipe requires numeric x1, y1, x2, y2 (0..1).');
        }
        const stepsRaw = typeof args.steps === 'number' ? args.steps : 6;
        const steps = Math.max(1, Math.min(30, Math.floor(stepsRaw)));
        const urlArgs =
          explicitUrl || this.options.previewUrl
            ? ['--url', explicitUrl ?? this.options.previewUrl!]
            : [];

        await this.runServeSim([
          'gesture',
          JSON.stringify({ type: 'begin', x: clamp01(x1), y: clamp01(y1) }),
          '-d',
          udid,
          ...urlArgs,
        ]);
        for (let i = 1; i <= steps; i++) {
          const t = i / steps;
          const mx = clamp01(x1 + (x2 - x1) * t);
          const my = clamp01(y1 + (y2 - y1) * t);
          await this.runServeSim([
            'gesture',
            JSON.stringify({ type: 'move', x: mx, y: my }),
            '-d',
            udid,
            ...urlArgs,
          ]);
        }
        await this.runServeSim([
          'gesture',
          JSON.stringify({ type: 'end', x: clamp01(x2), y: clamp01(y2) }),
          '-d',
          udid,
          ...urlArgs,
        ]);
        return {
          content: [
            {
              type: 'text',
              text: `Swiped (${clamp01(x1)}, ${clamp01(y1)}) -> (${clamp01(x2)}, ${clamp01(y2)}) in ${steps} steps on Simulator ${udid}.`,
            },
          ],
        };
      }

      case 'gesture': {
        const udid = await this.resolveTargetUdid(explicitDevice, effectiveHolder);
        const type = typeof args.type === 'string' ? args.type : '';
        const x = Number(args.x);
        const y = Number(args.y);
        if (!['begin', 'move', 'end'].includes(type) || !Number.isFinite(x) || !Number.isFinite(y)) {
          throw new Error('gesture requires type (begin|move|end) and numeric x, y.');
        }
        const cmdArgs = [
          'gesture',
          JSON.stringify({ type, x: clamp01(x), y: clamp01(y) }),
          '-d',
          udid,
        ];
        if (explicitUrl || this.options.previewUrl) {
          cmdArgs.push('--url', explicitUrl ?? this.options.previewUrl!);
        }
        await this.runServeSim(cmdArgs);
        return {
          content: [{ type: 'text', text: `Sent gesture ${type} (${clamp01(x)}, ${clamp01(y)}) to Simulator ${udid}.` }],
        };
      }

      case 'type_text': {
        const udid = await this.resolveTargetUdid(explicitDevice, effectiveHolder);
        const text = typeof args.text === 'string' ? args.text : '';
        if (!text) {
          throw new Error('type_text requires non-empty text.');
        }
        const cmdArgs = ['type', '-d', udid];
        if (explicitUrl || this.options.previewUrl) {
          cmdArgs.push('--url', explicitUrl ?? this.options.previewUrl!);
        }
        cmdArgs.push('--', text);
        await this.runServeSim(cmdArgs);
        return { content: [{ type: 'text', text: `Typed ${text.length} character(s) on Simulator ${udid}.` }] };
      }

      case 'press_button': {
        const udid = await this.resolveTargetUdid(explicitDevice, effectiveHolder);
        const name = typeof args.name === 'string' && args.name.trim() ? args.name.trim() : 'home';
        const cmdArgs = ['button', name, '-d', udid];
        if (explicitUrl || this.options.previewUrl) {
          cmdArgs.push('--url', explicitUrl ?? this.options.previewUrl!);
        }
        await this.runServeSim(cmdArgs);
        return { content: [{ type: 'text', text: `Pressed "${name}" button on Simulator ${udid}.` }] };
      }

      case 'rotate': {
        const udid = await this.resolveTargetUdid(explicitDevice, effectiveHolder);
        const orientation = typeof args.orientation === 'string' ? args.orientation : '';
        if (!orientation) {
          throw new Error('rotate requires orientation.');
        }
        const cmdArgs = ['rotate', orientation, '-d', udid];
        if (explicitUrl || this.options.previewUrl) {
          cmdArgs.push('--url', explicitUrl ?? this.options.previewUrl!);
        }
        await this.runServeSim(cmdArgs);
        return { content: [{ type: 'text', text: `Rotated Simulator ${udid} to ${orientation}.` }] };
      }

      case 'launch_app': {
        const udid = await this.resolveTargetUdid(explicitDevice, effectiveHolder);
        const bundleId =
          (typeof args.bundleId === 'string' && args.bundleId.trim()) ||
          this.options.config.ios.bundleId;
        if (!bundleId) {
          throw new Error('launch_app requires bundleId (or ios.bundleId in .rex-mobile.json).');
        }
        const launchArgs = Array.isArray(args.args)
          ? args.args.filter((a): a is string => typeof a === 'string')
          : [];
        const res = await this.runXcrun(['simctl', 'launch', udid, bundleId, ...launchArgs]);
        return {
          content: [{ type: 'text', text: res.stdout.trim() || `Launched ${bundleId} on Simulator ${udid}.` }],
        };
      }

      case 'terminate_app': {
        const udid = await this.resolveTargetUdid(explicitDevice, effectiveHolder);
        const bundleId =
          (typeof args.bundleId === 'string' && args.bundleId.trim()) ||
          this.options.config.ios.bundleId;
        if (!bundleId) {
          throw new Error('terminate_app requires bundleId (or ios.bundleId in .rex-mobile.json).');
        }
        await this.runXcrun(['simctl', 'terminate', udid, bundleId]);
        return { content: [{ type: 'text', text: `Terminated ${bundleId} on Simulator ${udid}.` }] };
      }

      case 'open_url': {
        const udid = await this.resolveTargetUdid(explicitDevice, effectiveHolder);
        const targetUrl = typeof args.url === 'string' ? args.url.trim() : '';
        if (!targetUrl) {
          throw new Error('open_url requires url.');
        }
        await this.runXcrun(['simctl', 'openurl', udid, targetUrl]);
        return { content: [{ type: 'text', text: `Opened ${targetUrl} on Simulator ${udid}.` }] };
      }

      case 'set_ui': {
        const udid = await this.resolveTargetUdid(explicitDevice, effectiveHolder);
        const option = typeof args.option === 'string' ? args.option.trim() : '';
        const value = typeof args.value === 'string' ? args.value.trim() : '';
        if (!option || !value) {
          throw new Error('set_ui requires option and value.');
        }
        const res = await this.runServeSim(['ui', option, value, '-d', udid]);
        return {
          content: [{ type: 'text', text: res.stdout.trim() || `Set ui ${option}=${value} on Simulator ${udid}.` }],
        };
      }

      case 'permissions': {
        const udid = await this.resolveTargetUdid(explicitDevice, effectiveHolder);
        const action = typeof args.action === 'string' ? args.action.trim() : '';
        const permission = typeof args.permission === 'string' ? args.permission.trim() : '';
        const bundleId =
          (typeof args.bundleId === 'string' && args.bundleId.trim()) ||
          this.options.config.ios.bundleId;

        const cmdArgs = ['permissions', action];
        if (action === 'list') {
          if (bundleId) cmdArgs.push(bundleId);
        } else {
          if (!permission || !bundleId) {
            throw new Error(`permissions ${action} requires permission and bundleId.`);
          }
          cmdArgs.push(permission, bundleId);
          if (action === 'grant' && typeof args.value === 'string' && args.value.trim()) {
            cmdArgs.push('--value', args.value.trim());
          }
        }
        cmdArgs.push('-d', udid);
        const res = await this.runServeSim(cmdArgs);
        return {
          content: [{ type: 'text', text: res.stdout.trim() || `permissions ${action} succeeded on ${udid}.` }],
        };
      }

      case 'ca_debug': {
        const udid = await this.resolveTargetUdid(explicitDevice, effectiveHolder);
        const option = typeof args.option === 'string' ? args.option.trim() : '';
        const state = typeof args.state === 'string' ? args.state.trim() : '';
        if (!option || !state) {
          throw new Error('ca_debug requires option and state.');
        }
        const cmdArgs = ['ca-debug', option, state, '-d', udid];
        if (explicitUrl || this.options.previewUrl) {
          cmdArgs.push('--url', explicitUrl ?? this.options.previewUrl!);
        }
        await this.runServeSim(cmdArgs);
        return { content: [{ type: 'text', text: `Set ca-debug ${option} ${state} on Simulator ${udid}.` }] };
      }

      case 'memory_warning': {
        const udid = await this.resolveTargetUdid(explicitDevice, effectiveHolder);
        const cmdArgs = ['memory-warning', '-d', udid];
        if (explicitUrl || this.options.previewUrl) {
          cmdArgs.push('--url', explicitUrl ?? this.options.previewUrl!);
        }
        await this.runServeSim(cmdArgs);
        return { content: [{ type: 'text', text: `Triggered memory warning on Simulator ${udid}.` }] };
      }

      default:
        throw new Error(`Unknown iOS MCP tool "${toolName}".`);
    }
  }

  private async handleSingleMessage(msg: JsonRpcRequest): Promise<void> {
    if (!msg || typeof msg !== 'object') {
      return;
    }

    const id = msg.id;
    const method = msg.method;

    // Notifications (no id) require no response
    if (method === 'notifications/initialized' || (id === undefined && method?.startsWith('notifications/'))) {
      return;
    }

    if (method === 'initialize') {
      const requestedVersion =
        msg.params && typeof msg.params.protocolVersion === 'string'
          ? msg.params.protocolVersion
          : '2024-11-05';
      this.writeOutput({
        jsonrpc: '2.0',
        id: id ?? null,
        result: {
          protocolVersion: requestedVersion,
          capabilities: {
            tools: {},
          },
          serverInfo: {
            name: 'rex-mobile-ios',
            version: '0.3.0',
          },
        },
      });
      return;
    }

    if (method === 'ping') {
      this.writeOutput({ jsonrpc: '2.0', id: id ?? null, result: {} });
      return;
    }

    if (method === 'tools/list') {
      this.writeOutput({
        jsonrpc: '2.0',
        id: id ?? null,
        result: { tools: IOS_MCP_TOOLS },
      });
      return;
    }

    if (method === 'tools/call') {
      const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
      const toolName = typeof params.name === 'string' ? params.name : '';
      const args =
        params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
          ? (params.arguments as Record<string, unknown>)
          : {};

      const decision = await this.evaluateToolCall(toolName, args);
      if (!decision.allowed) {
        if (id !== undefined) {
          this.writeOutput({
            jsonrpc: '2.0',
            id,
            error: {
              code: MCP_GUARD_ERROR_CODE,
              message: decision.reason ?? `iOS MCP tool "${toolName}" blocked by rex-mobile guardrail`,
            },
          });
        }
        return;
      }

      try {
        const result = await this.executeTool(toolName, args);
        if (id !== undefined) {
          this.writeOutput({ jsonrpc: '2.0', id, result });
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (id !== undefined) {
          this.writeOutput({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: message }],
              isError: true,
            },
          });
        }
      }
      return;
    }

    if (id !== undefined) {
      this.writeOutput({
        jsonrpc: '2.0',
        id,
        error: {
          code: -32601,
          message: `Method not found: ${String(method)}`,
        },
      });
    }
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;

    const rl = createInterface({ input: this.input, crlfDelay: Infinity });
    this.rl = rl;
    let chain = Promise.resolve();

    this.donePromise = new Promise<number>((resolve) => {
      rl.on('close', () => {
        void chain.finally(() => resolve(0));
      });
      this.input.once('error', (err) => {
        if (!this.errStream.destroyed && !this.errStream.writableEnded) {
          this.errStream.write(`iOS MCP input error: ${err.message}\n`);
        }
        resolve(1);
      });
    });

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;

      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        this.writeOutput({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        });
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
              this.writeOutput({
                jsonrpc: '2.0',
                id: reqId,
                error: { code: MCP_GUARD_ERROR_CODE, message },
              });
            }
          });
      }
    });
  }

  async waitForExit(): Promise<number> {
    if (!this.donePromise) return 0;
    return this.donePromise;
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.rl?.close();
  }
}
