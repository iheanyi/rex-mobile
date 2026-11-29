import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { resolveBinary } from '../util/exec.js';

export type McpClientId =
  | 'claude'
  | 'claude-desktop'
  | 'codex'
  | 'cursor'
  | 'gemini'
  | 'project';

export interface McpTargetSpec {
  id: McpClientId;
  label: string;
  format: 'json' | 'toml';
  path: string;
  detectDir: string;
}

export interface McpServerCommandSpec {
  command: string;
  iosArgs: string[];
  androidArgs: string[];
}

export interface McpSetupOptions {
  project?: boolean;
  clients?: McpClientId[];
  command?: string;
  npx?: boolean;
  configPath?: string;
  dryRun?: boolean;
  cwd?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
}

export interface McpStatusOptions {
  project?: boolean;
  clients?: McpClientId[];
  cwd?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
}

export interface McpRemoveOptions {
  project?: boolean;
  clients?: McpClientId[];
  dryRun?: boolean;
  cwd?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
}

export interface McpTargetSetupResult extends McpTargetSpec {
  action: 'installed' | 'updated' | 'unchanged' | 'would-install' | 'would-update';
}

export interface McpSetupResult {
  dryRun: boolean;
  command: McpServerCommandSpec;
  targets: McpTargetSetupResult[];
}

export type McpInstallState = 'installed' | 'partial' | 'missing';

export interface McpTargetStatus extends McpTargetSpec {
  state: McpInstallState;
  hasIos: boolean;
  hasAndroid: boolean;
  detected: boolean;
}

export interface McpStatusReport {
  ok: boolean;
  targets: McpTargetStatus[];
}

export interface McpTargetRemoveResult extends McpTargetSpec {
  action: 'removed' | 'not-installed' | 'would-remove';
}

export interface McpRemoveResult {
  dryRun: boolean;
  targets: McpTargetRemoveResult[];
}

export const MCP_SERVER_IOS = 'rex-mobile-ios';
export const MCP_SERVER_ANDROID = 'rex-mobile-android';

const GLOBAL_CLIENT_IDS: readonly McpClientId[] = [
  'claude',
  'claude-desktop',
  'codex',
  'cursor',
  'gemini',
];

function resolveHomeDir(explicitHome?: string): string {
  if (explicitHome && explicitHome.trim()) {
    return path.resolve(explicitHome);
  }
  const envHome = process.env.HOME?.trim() || process.env.USERPROFILE?.trim();
  if (envHome) {
    return path.resolve(envHome);
  }
  return os.homedir();
}

function claudeDesktopConfigPath(home: string, platform: NodeJS.Platform): string {
  if (platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  }
  if (platform === 'win32') {
    const appData = process.env.APPDATA?.trim() || path.join(home, 'AppData', 'Roaming');
    return path.join(appData, 'Claude', 'claude_desktop_config.json');
  }
  return path.join(home, '.config', 'Claude', 'claude_desktop_config.json');
}

export function getMcpTargets(opts?: {
  project?: boolean;
  clients?: McpClientId[];
  cwd?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
}): McpTargetSpec[] {
  const cwd = path.resolve(opts?.cwd ?? process.cwd());
  if (opts?.project) {
    return [
      {
        id: 'project',
        label: 'Project (.mcp.json)',
        format: 'json',
        path: path.join(cwd, '.mcp.json'),
        detectDir: cwd,
      },
    ];
  }

  const home = resolveHomeDir(opts?.homeDir);
  const platform = opts?.platform ?? process.platform;
  const desktopPath = claudeDesktopConfigPath(home, platform);

  const all: McpTargetSpec[] = [
    {
      id: 'claude',
      label: 'Claude Code',
      format: 'json',
      path: path.join(home, '.claude.json'),
      detectDir: path.join(home, '.claude'),
    },
    {
      id: 'claude-desktop',
      label: 'Claude Desktop',
      format: 'json',
      path: desktopPath,
      detectDir: path.dirname(desktopPath),
    },
    {
      id: 'codex',
      label: 'Codex',
      format: 'toml',
      path: path.join(home, '.codex', 'config.toml'),
      detectDir: path.join(home, '.codex'),
    },
    {
      id: 'cursor',
      label: 'Cursor',
      format: 'json',
      path: path.join(home, '.cursor', 'mcp.json'),
      detectDir: path.join(home, '.cursor'),
    },
    {
      id: 'gemini',
      label: 'Antigravity / Gemini',
      format: 'json',
      path: path.join(home, '.gemini', 'config', 'mcp_config.json'),
      detectDir: path.join(home, '.gemini', 'config'),
    },
  ];

  if (opts?.clients && opts.clients.length > 0) {
    const wanted = new Set(opts.clients);
    const selected: McpTargetSpec[] = all.filter((t) => wanted.has(t.id));
    if (wanted.has('project')) {
      selected.push({
        id: 'project',
        label: 'Project (.mcp.json)',
        format: 'json',
        path: path.join(cwd, '.mcp.json'),
        detectDir: cwd,
      });
    }
    return selected;
  }

  return all;
}

export function parseMcpClientsArg(raw?: string): McpClientId[] | undefined {
  if (!raw || !raw.trim()) return undefined;
  const tokens = raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (tokens.includes('all')) {
    return [...GLOBAL_CLIENT_IDS];
  }
  const valid = new Set<string>([...GLOBAL_CLIENT_IDS, 'project']);
  const out: McpClientId[] = [];
  for (const token of tokens) {
    if (!valid.has(token)) {
      throw new Error(
        `Unknown MCP client "${token}". Expected one of: ${[...GLOBAL_CLIENT_IDS, 'project', 'all'].join(', ')}`,
      );
    }
    out.push(token as McpClientId);
  }
  return out;
}

export async function resolveMcpCommandSpec(opts: {
  project?: boolean;
  command?: string;
  npx?: boolean;
  configPath?: string;
}): Promise<McpServerCommandSpec> {
  const extraConfig = opts.configPath ? ['-c', path.resolve(opts.configPath)] : [];
  if (opts.npx) {
    return {
      command: 'npx',
      iosArgs: ['-y', 'rex-mobile', ...extraConfig, 'mcp', 'ios'],
      androidArgs: ['-y', 'rex-mobile', ...extraConfig, 'mcp', 'android'],
    };
  }
  if (opts.command && opts.command.trim()) {
    return {
      command: opts.command.trim(),
      iosArgs: [...extraConfig, 'mcp', 'ios'],
      androidArgs: [...extraConfig, 'mcp', 'android'],
    };
  }
  if (opts.project) {
    return {
      command: 'rex-mobile',
      iosArgs: [...extraConfig, 'mcp', 'ios'],
      androidArgs: [...extraConfig, 'mcp', 'android'],
    };
  }
  const resolved = await resolveBinary('rex-mobile');
  if (resolved && resolved.source !== 'npx') {
    return {
      command: resolved.path,
      iosArgs: [...extraConfig, 'mcp', 'ios'],
      androidArgs: [...extraConfig, 'mcp', 'android'],
    };
  }
  return {
    command: 'npx',
    iosArgs: ['-y', 'rex-mobile', ...extraConfig, 'mcp', 'ios'],
    androidArgs: ['-y', 'rex-mobile', ...extraConfig, 'mcp', 'android'],
  };
}

function isTargetDetected(spec: McpTargetSpec): boolean {
  return existsSync(spec.path) || existsSync(spec.detectDir);
}

async function atomicWrite(filePath: string, content: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.rex-mobile-${process.pid}.tmp`;
  await writeFile(tmpPath, content, 'utf8');
  await rename(tmpPath, filePath);
}

function escapeTomlString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function formatTomlSection(serverName: string, command: string, args: string[]): string {
  const argsLiteral = args.map((a) => `"${escapeTomlString(a)}"`).join(', ');
  return `[mcp_servers.${serverName}]\ncommand = "${escapeTomlString(command)}"\nargs = [${argsLiteral}]\n`;
}

function hasTomlSection(content: string, serverName: string): boolean {
  const re = new RegExp(`^\\[mcp_servers\\.(?:"${serverName}"|${serverName})\\]\\s*$`, 'm');
  return re.test(content);
}

function replaceOrRemoveTomlSection(
  content: string,
  serverName: string,
  replacement: string | null,
): string {
  const lines = content.split(/\r?\n/);
  const headerRe = new RegExp(`^\\[mcp_servers\\.(?:"${serverName}"|${serverName})\\]\\s*$`);
  const anyTableRe = /^\[.+\]\s*$/;

  const out: string[] = [];
  let i = 0;
  let replaced = false;

  while (i < lines.length) {
    if (headerRe.test(lines[i]!)) {
      i += 1;
      while (i < lines.length && !anyTableRe.test(lines[i]!)) {
        i += 1;
      }
      if (replacement !== null && !replaced) {
        out.push(...replacement.trimEnd().split('\n'), '');
        replaced = true;
      }
      continue;
    }
    out.push(lines[i]!);
    i += 1;
  }

  let result = out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd();
  if (replacement !== null && !replaced) {
    result = result ? `${result}\n\n${replacement.trimEnd()}` : replacement.trimEnd();
  }
  return result ? `${result}\n` : '';
}

function entriesEqual(a: unknown, b: { command: string; args: string[] }): boolean {
  if (!a || typeof a !== 'object' || Array.isArray(a)) return false;
  const obj = a as Record<string, unknown>;
  if (obj.command !== b.command) return false;
  if (!Array.isArray(obj.args) || obj.args.length !== b.args.length) return false;
  return obj.args.every((v, idx) => v === b.args[idx]);
}

export async function setupMcp(opts: McpSetupOptions = {}): Promise<McpSetupResult> {
  const allTargets = getMcpTargets({
    project: opts.project,
    clients: opts.clients,
    cwd: opts.cwd,
    homeDir: opts.homeDir,
    platform: opts.platform,
  });

  const explicitSelection = Boolean(opts.project || (opts.clients && opts.clients.length > 0));
  const selectedTargets = explicitSelection
    ? allTargets
    : allTargets.filter((t) => isTargetDetected(t));

  const spec = await resolveMcpCommandSpec({
    project: opts.project,
    command: opts.command,
    npx: opts.npx,
    configPath: opts.configPath,
  });

  const iosEntry = { command: spec.command, args: spec.iosArgs };
  const androidEntry = { command: spec.command, args: spec.androidArgs };
  const dryRun = Boolean(opts.dryRun);
  const results: McpTargetSetupResult[] = [];

  for (const target of selectedTargets) {
    if (target.format === 'json') {
      let data: Record<string, unknown> = {};
      if (existsSync(target.path)) {
        const raw = await readFile(target.path, 'utf8');
        if (raw.trim()) {
          data = JSON.parse(raw) as Record<string, unknown>;
        }
      }
      const servers =
        data.mcpServers && typeof data.mcpServers === 'object' && !Array.isArray(data.mcpServers)
          ? { ...(data.mcpServers as Record<string, unknown>) }
          : {};
      const hadIos = MCP_SERVER_IOS in servers;
      const hadAndroid = MCP_SERVER_ANDROID in servers;
      const unchanged =
        hadIos &&
        hadAndroid &&
        entriesEqual(servers[MCP_SERVER_IOS], iosEntry) &&
        entriesEqual(servers[MCP_SERVER_ANDROID], androidEntry);

      if (unchanged) {
        results.push({ ...target, action: 'unchanged' });
        continue;
      }

      const wasPresent = hadIos || hadAndroid;
      if (!dryRun) {
        servers[MCP_SERVER_IOS] = iosEntry;
        servers[MCP_SERVER_ANDROID] = androidEntry;
        data.mcpServers = servers;
        await atomicWrite(target.path, `${JSON.stringify(data, null, 2)}\n`);
      }
      results.push({
        ...target,
        action: dryRun
          ? wasPresent
            ? 'would-update'
            : 'would-install'
          : wasPresent
            ? 'updated'
            : 'installed',
      });
      continue;
    }

    // TOML (Codex)
    const raw = existsSync(target.path) ? await readFile(target.path, 'utf8') : '';
    const hadIos = hasTomlSection(raw, MCP_SERVER_IOS);
    const hadAndroid = hasTomlSection(raw, MCP_SERVER_ANDROID);
    const iosBlock = formatTomlSection(MCP_SERVER_IOS, spec.command, spec.iosArgs);
    const androidBlock = formatTomlSection(MCP_SERVER_ANDROID, spec.command, spec.androidArgs);

    let next = replaceOrRemoveTomlSection(raw, MCP_SERVER_IOS, iosBlock);
    next = replaceOrRemoveTomlSection(next, MCP_SERVER_ANDROID, androidBlock);

    if (next === raw) {
      results.push({ ...target, action: 'unchanged' });
      continue;
    }

    const wasPresent = hadIos || hadAndroid;
    if (!dryRun) {
      await atomicWrite(target.path, next);
    }
    results.push({
      ...target,
      action: dryRun
        ? wasPresent
          ? 'would-update'
          : 'would-install'
        : wasPresent
          ? 'updated'
          : 'installed',
    });
  }

  return {
    dryRun,
    command: spec,
    targets: results,
  };
}

export async function getMcpStatus(opts: McpStatusOptions = {}): Promise<McpStatusReport> {
  const targets = getMcpTargets({
    project: opts.project,
    clients: opts.clients,
    cwd: opts.cwd,
    homeDir: opts.homeDir,
    platform: opts.platform,
  });

  const statuses: McpTargetStatus[] = [];
  for (const target of targets) {
    const detected = isTargetDetected(target);
    let hasIos = false;
    let hasAndroid = false;

    if (existsSync(target.path)) {
      try {
        const raw = await readFile(target.path, 'utf8');
        if (target.format === 'json') {
          const parsed = raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {};
          const servers =
            parsed.mcpServers && typeof parsed.mcpServers === 'object'
              ? (parsed.mcpServers as Record<string, unknown>)
              : {};
          hasIos = MCP_SERVER_IOS in servers;
          hasAndroid = MCP_SERVER_ANDROID in servers;
        } else {
          hasIos = hasTomlSection(raw, MCP_SERVER_IOS);
          hasAndroid = hasTomlSection(raw, MCP_SERVER_ANDROID);
        }
      } catch {
        hasIos = false;
        hasAndroid = false;
      }
    }

    const state: McpInstallState =
      hasIos && hasAndroid ? 'installed' : hasIos || hasAndroid ? 'partial' : 'missing';
    statuses.push({ ...target, state, hasIos, hasAndroid, detected });
  }

  const relevant = statuses.filter((s) => opts.project || (opts.clients && opts.clients.length > 0) || s.detected);
  return {
    ok: relevant.length > 0 && relevant.every((s) => s.state === 'installed'),
    targets: statuses,
  };
}

export async function removeMcp(opts: McpRemoveOptions = {}): Promise<McpRemoveResult> {
  const targets = getMcpTargets({
    project: opts.project,
    clients: opts.clients,
    cwd: opts.cwd,
    homeDir: opts.homeDir,
    platform: opts.platform,
  });
  const dryRun = Boolean(opts.dryRun);
  const results: McpTargetRemoveResult[] = [];

  for (const target of targets) {
    if (!existsSync(target.path)) {
      results.push({ ...target, action: 'not-installed' });
      continue;
    }

    if (target.format === 'json') {
      const raw = await readFile(target.path, 'utf8');
      const data = raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const servers =
        data.mcpServers && typeof data.mcpServers === 'object' && !Array.isArray(data.mcpServers)
          ? { ...(data.mcpServers as Record<string, unknown>) }
          : null;
      if (!servers || (!(MCP_SERVER_IOS in servers) && !(MCP_SERVER_ANDROID in servers))) {
        results.push({ ...target, action: 'not-installed' });
        continue;
      }
      if (!dryRun) {
        delete servers[MCP_SERVER_IOS];
        delete servers[MCP_SERVER_ANDROID];
        data.mcpServers = servers;
        await atomicWrite(target.path, `${JSON.stringify(data, null, 2)}\n`);
      }
      results.push({ ...target, action: dryRun ? 'would-remove' : 'removed' });
      continue;
    }

    const raw = await readFile(target.path, 'utf8');
    if (!hasTomlSection(raw, MCP_SERVER_IOS) && !hasTomlSection(raw, MCP_SERVER_ANDROID)) {
      results.push({ ...target, action: 'not-installed' });
      continue;
    }
    if (!dryRun) {
      let next = replaceOrRemoveTomlSection(raw, MCP_SERVER_IOS, null);
      next = replaceOrRemoveTomlSection(next, MCP_SERVER_ANDROID, null);
      await atomicWrite(target.path, next);
    }
    results.push({ ...target, action: dryRun ? 'would-remove' : 'removed' });
  }

  return { dryRun, targets: results };
}

export function formatMcpSnippets(spec: McpServerCommandSpec): { json: string; toml: string } {
  const json = JSON.stringify(
    {
      mcpServers: {
        [MCP_SERVER_IOS]: { command: spec.command, args: spec.iosArgs },
        [MCP_SERVER_ANDROID]: { command: spec.command, args: spec.androidArgs },
      },
    },
    null,
    2,
  );
  const toml = [
    formatTomlSection(MCP_SERVER_IOS, spec.command, spec.iosArgs).trimEnd(),
    '',
    formatTomlSection(MCP_SERVER_ANDROID, spec.command, spec.androidArgs).trimEnd(),
  ].join('\n');
  return { json, toml };
}
