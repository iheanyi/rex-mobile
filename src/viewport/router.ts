import type { RexMobileConfig, ViewportOpenOptions, ViewportOpenResult } from '../types.js';
import { exec, shellQuote } from '../util/exec.js';
import { listRexSessions, resolveRexBinary } from './rex.js';
import {
  buildTerminalBrowserEnv,
  openTerminalBrowser,
  openTerminalBrowserTab,
  resolveTerminalBrowserBinary,
} from './terminal-browser.js';

const KITTY_TERM_PROGRAMS = new Set(['ghostty', 'wezterm', 'iterm.app', 'kitty', 'rex']);

export function supportsKittyGraphics(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.REX_BLOCK || env.GHOSTTY_RESOURCES_DIR || env.KITTY_WINDOW_ID) {
    return true;
  }
  const termProgram = (env.TERM_PROGRAM ?? '').trim().toLowerCase();
  return KITTY_TERM_PROGRAMS.has(termProgram);
}

export async function openViewport(
  config: RexMobileConfig,
  opts: ViewportOpenOptions,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ViewportOpenResult> {
  const split = opts.split ?? config.viewport.defaultSplit;
  const ratio = Math.round(opts.ratio ?? config.viewport.defaultRatio);
  const label = opts.label ?? 'preview';
  const tb = await resolveTerminalBrowserBinary();
  const tbEnv = buildTerminalBrowserEnv(env);
  const inRex = Boolean(env.REX_BLOCK);
  const hasKitty = supportsKittyGraphics(env);

  // 1. Explicit SSH proxy request
  if (opts.sshHost && tb) {
    await openTerminalBrowser({
      url: opts.url,
      sshHost: opts.sshHost,
      binPath: tb.path,
      env: tbEnv,
    });
    return { method: 'terminal-browser-ssh', url: opts.url };
  }

  // 2. Open in a new tab of an existing terminal-browser pane
  if (opts.newTab && tb && (inRex || hasKitty)) {
    const tabResult = await openTerminalBrowserTab(opts.url, {
      binPath: tb.path,
      env: tbEnv,
    });
    if (!tabResult.fallbackToOpen) {
      return {
        method: 'terminal-browser-tab',
        url: opts.url,
        browserKey: tabResult.browserKey,
      };
    }
    return { method: 'terminal-browser', url: opts.url };
  }

  // 3. Inside Rex with split enabled -> rex split running terminal-browser open
  const rexBlock = env.REX_BLOCK;
  const rex = await resolveRexBinary();
  if (rexBlock && rex && tb && split !== 'none') {
    await exec(
      rex.path,
      [
        'split',
        '-b',
        rexBlock,
        `--split=${split}`,
        '--ratio',
        String(ratio),
        '--label',
        label,
        '--',
        'env',
        'TERMINAL_BROWSER_NO_TELEMETRY=1',
        tb.path,
        'open',
        opts.url,
      ],
      {
        env: tbEnv,
        timeoutMs: 15000,
        reject: true,
      },
    );
    return { method: 'rex-split', url: opts.url };
  }

  // 4. Standalone Kitty-capable terminal with terminal-browser
  if (hasKitty && tb) {
    await openTerminalBrowser({
      url: opts.url,
      binPath: tb.path,
      env: tbEnv,
    });
    return { method: 'terminal-browser', url: opts.url };
  }

  // 5. External agent (e.g. Antigravity, Claude Desktop, Codex) targeting a live Rex session
  const targetSession = opts.session ?? config.viewport.rexSession ?? config.sessionName;
  if (rex && tb && targetSession) {
    const sessions = await listRexSessions(rex.path);
    const matched = sessions.find(
      (s) => s.label === targetSession || s.session_id === targetSession,
    );
    if (matched) {
      const sessionTarget = matched.label ?? targetSession;
      if (opts.newTab) {
        const tabResult = await openTerminalBrowserTab(opts.url, {
          binPath: tb.path,
          env: tbEnv,
          retries: 3,
          pollMs: 150,
        }).catch(() => ({ fallbackToOpen: true, browserKey: undefined }));
        if (!tabResult.fallbackToOpen && tabResult.browserKey) {
          return {
            method: 'terminal-browser-tab',
            url: opts.url,
            browserKey: tabResult.browserKey,
            session: sessionTarget,
          };
        }
      }

      // Prefer launching inside the workspace's pre-allocated `viewport` pane in `code`;
      // fall back to splitting `code` directly if `viewport` was closed or renamed.
      const launchLine = `TERMINAL_BROWSER_NO_TELEMETRY=1 ${shellQuote(tb.path)} open ${shellQuote(opts.url)}\n`;
      const sendRes = await exec(
        rex.path,
        ['send', '-s', sessionTarget, '-w', 'code', '-b', 'viewport', launchLine],
        {
          env: tbEnv,
          timeoutMs: 10000,
          reject: false,
        },
      );
      if (sendRes.exitCode === 0) {
        return { method: 'rex-session', url: opts.url, session: sessionTarget };
      }

      if (split !== 'none') {
        await exec(
          rex.path,
          [
            'split',
            '-s',
            sessionTarget,
            '-w',
            'code',
            `--split=${split}`,
            '--ratio',
            String(ratio),
            '--label',
            label,
            '--',
            'env',
            'TERMINAL_BROWSER_NO_TELEMETRY=1',
            tb.path,
            'open',
            opts.url,
          ],
          {
            env: tbEnv,
            timeoutMs: 15000,
            reject: true,
          },
        );
        return { method: 'rex-session', url: opts.url, session: sessionTarget };
      }
    }
  }

  // 6. Headless / non-Rex / non-Kitty fallback -> clean loopback URL
  console.error(`Viewport fallback (no Rex/Kitty pane detected): open ${opts.url} in any browser.`);
  return { method: 'url', url: opts.url };
}
