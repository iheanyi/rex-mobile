# rex-mobile

Multi-agent-safe, terminal-native mobile testing and live preview stack for **iOS** (`serve-sim`) and **Android** (`serve-avd`), designed for **Rex**, **Antigravity**, **Claude Code (CLI & Desktop)**, **Codex**, and **Cursor**.

## Core Principles

1. **Decouple the control plane from the viewport:** Every coding agent drives devices over headless **`serve-sim`** (iOS) and **`serve-avd`** / lock-checked **`rex-mobile mcp`** (Android). **`terminal-browser`** renders live previews inside Rex/Ghostty and falls back cleanly to plain `http://127.0.0.1:<port>` URLs anywhere else.
2. **Thin guardrails, not a UI-driving DSL:** `rex-mobile` owns locks/TTLs, device safety (`blockedDevices`, `allowedAvds`), deterministic ports (`:3201`–`:3203` iOS slots, `:3200` ad-hoc, `:3210` Android), preview lifecycles, zero-collision Android AVCC MP4 recording, Rex 3-window workspaces, and thin revision-bound `pass.json` evidence envelopes.
3. **One-command installability:** `serve-avd` installs as a direct dependency everywhere; `serve-sim` installs automatically as an `optionalDependency` on macOS and skips cleanly on Linux CI.

## Quickstart

```bash
# Run directly with npx or install globally
npx rex-mobile doctor
npm install -g rex-mobile

# Auto-detect project (Expo, React Native, Flutter, KMP, native iOS/Android),
# write .rex-mobile.json, and link the portable agent skill
rex-mobile init

# Install/verify the agent skill and MCP servers for Claude Code, Codex, Cursor, and Antigravity
rex-mobile skill setup
rex-mobile mcp setup
rex-mobile mcp status
```

Prerequisites on macOS/Linux:
- Node.js `>=20`
- `ffmpeg` (`brew install ffmpeg` on macOS, `sudo apt-get install ffmpeg` on Ubuntu) for `stream.avcc` → MP4 muxing
- Xcode (`xcrun simctl`) for iOS Simulators (macOS) and Android SDK `adb` for Android devices/emulators
- Optional: [Rex](https://rex.sh) + `terminal-browser` for in-terminal split viewports

## CLI Reference

| Command | Purpose |
| --- | --- |
| `rex-mobile init` | Detect project type (`expo`, `react-native`, `flutter`, `kmp`, `native-ios`, `native-android`) and write `.rex-mobile.json` |
| `rex-mobile doctor [--fix] [--json]` | Check control plane (`serve-sim`, `serve-avd`, `ffmpeg`), platform SDKs (`adb`, `xcrun`), and optional viewports (`rex`, `terminal-browser`) |
| `rex-mobile workspace [session] [--dry-run]` | Create an idempotent 3-window / 7-block Rex session (`code`, `devices`, `monitor`) |
| `rex-mobile lock take\|wait\|run\|release\|renew\|check\|next\|status` | Acquire, FIFO-queue, run a command under a lock (`--pid`/`--hold-seconds`), inspect queues, or manage Simulator slots |
| `rex-mobile start ios\|android\|both [options]` | Start lock-checked `serve-sim` / `serve-avd` live previews on deterministic ports |
| `rex-mobile stop [ios\|android] [--holder <h>] [--all]` | Stop running preview processes and clean up state files |
| `rex-mobile status [--holder <h>] [--json]` | Show active previews, locks, and Simulator slot status |
| `rex-mobile open <url> [--split right\|below\|none] [--ratio 40] [--new-tab] [--session <name>] [--ssh <host>]` | Open a preview URL in `terminal-browser` (inside Rex/Kitty, or into an existing Rex workspace via `--session`) or print fallback URL |
| `rex-mobile record android --out <file.mp4> [--duration <sec>]` | Record zero-collision MP4 from live `serve-avd` `/helper/<serial>/stream.avcc` via `ffmpeg -c:v copy` |
| `rex-mobile pass start\|shot\|note\|end` | Capture revision-bound evidence (`pass.json`, `steps.log`, screenshots, MP4, display preset restore) |
| `rex-mobile mcp [android\|ios] [--holder <h>] [--device <d>] [--udid <u>] [--owner-approved] [--allow-unlocked]` | Run lock-checked stdio MCP server (`android` wraps `serve-avd mcp`; `ios` wraps `serve-sim` + `simctl` with `@eN` AX refs) |
| `rex-mobile mcp setup\|status\|remove [--project] [--clients <list>] [--npx] [--print] [--dry-run]` | Register, inspect, or remove `rex-mobile-ios` and `rex-mobile-android` MCP servers across Claude Code, Claude Desktop, Codex, Cursor, Antigravity, or project `.mcp.json` |
| `rex-mobile skill setup\|status\|remove [--project] [--copy] [--json]` | Install, inspect, or remove `skills/rex-mobile/SKILL.md` for Claude Code, Codex/OpenCode/Pi, and Antigravity/Gemini |

## Programmatic SDK Example

```ts
import {
  AndroidMcpProxy,
  createLockProvider,
  loadConfig,
  recordAvccStream,
  startIosPreview,
} from 'rex-mobile';

const { config } = await loadConfig(process.cwd());
const locks = createLockProvider(config);

await locks.acquireSlot({ holder: 'ci-task', ttlMinutes: 10 });
const preview = await startIosPreview(config, locks, { holder: 'ci-task', buffer: true });
console.log(`iOS preview live at ${preview.url}`);

// Or tap a live serve-avd AVCC stream into MP4
await recordAvccStream({
  avccUrl: 'http://127.0.0.1:3210/helper/emulator-5554/stream.avcc',
  outPath: '/tmp/clip.mp4',
  durationSeconds: 10,
});

// Or embed the lock-checked MCP proxy
const proxy = new AndroidMcpProxy({ config, locks, holder: 'ci-task' });
await proxy.start();
```

## Two-Tab Rex Workflow (iOS + Android Together)

In Rex, create the 3-window layout (`code` 60/40 split, `devices` 3-stack, `monitor` 50/50 split) and launch both platforms in parallel into two `terminal-browser` tabs in the same viewport pane:

```bash
rex-mobile workspace
rex-mobile lock slot take task-123
rex-mobile lock take pixel-9 task-123

# Starts iOS (:3201) + Android (:3210) in parallel and opens both as tabs
# in the right-hand terminal-browser pane (targeting --browser <key> so no second split spawns)
rex-mobile start both --holder task-123 --open --tabs
```

Outside Rex/Kitty (Antigravity, Claude Desktop, Cursor, Codex), `--open` prints `http://127.0.0.1:3201` and `http://127.0.0.1:3210` cleanly so you can open them in any browser or IDE preview tab.

## Remote Mac SSH Workflow

When running Rex on a remote Mac Studio and viewing from a laptop, render `terminal-browser` locally over SSH instead of streaming Kitty pixel frames over the network:

```bash
rex-mobile open http://127.0.0.1:3201 --ssh mac-studio
```

## MCP Servers (`rex-mobile mcp android` & `rex-mobile mcp ios`)

Install both lock-checked servers in one command (auto-detects Claude Code, Claude Desktop, Codex, Cursor, and Antigravity/Gemini; pass `--project` for a repo-level `.mcp.json` or `--print` for copy-paste snippets):

```bash
rex-mobile mcp setup            # register in all detected local AI clients
rex-mobile mcp setup --project  # or write portable .mcp.json in this repo
rex-mobile mcp status           # verify registration
```

Or configure manually:

```json
{
  "mcpServers": {
    "rex-mobile-ios": {
      "command": "npx",
      "args": ["rex-mobile", "mcp", "ios"]
    },
    "rex-mobile-android": {
      "command": "npx",
      "args": ["rex-mobile", "mcp", "android"]
    }
  }
}
```

- **Multi-agent & single-agent friendly**: Both servers expose built-in lock tools (`lock_status`, `lock_acquire`, `lock_renew`, `lock_release`) and accept an optional per-call `holder` parameter on every tool (defaulting to `--holder`, `$REX_MOBILE_HOLDER`, `$USER`, or `agent`). That lets a single global MCP setup work both for solo sessions (including Claude Desktop with no terminal) and for parallel agents/worktrees passing distinct task holders.
- **iOS (`rex-mobile mcp ios`, serverInfo `rex-mobile-ios`)**: Native stdio MCP server wrapping `serve-sim` + `xcrun simctl`. Read-only tools (`list_devices`, `screenshot`, `ui_tree`, `find`, `foreground`, `event_log`, `get_ui`, `permissions` list, `lock_status`) run without a lock; mutating tools (`tap` by `@eN` ref, label, or normalized `x,y`, `swipe`, `gesture`, `type_text`, `press_button`, `rotate`, `launch_app`, `terminate_app`, `open_url`, `set_ui`, `permissions`, `ca_debug`, `memory_warning`) require an active Simulator slot lock or return JSON-RPC `-32001`.
- **Android (`rex-mobile mcp android` / `rex-mobile mcp`, serverInfo `rex-mobile-android`)**: Lock-checked stdio proxy wrapping `serve-avd mcp`. Read-only tools (`screenshot`, `ui_tree`, `find`, `wait_for`, `foreground`, `event_log`, `list_apps`, `list_devices`, `lock_status`, and `snapshot` with `op: "list"`) pass through without holding a lock (unless the target is in `android.blockedDevices`); mutating tools verify `blockedDevices`, `allowedAvds`, and the active lock before forwarding, returning JSON-RPC `-32001` when unlocked.

## Configuration Reference

`loadConfig()` searches upward from `cwd` (stopping at `.git` root) for `.rex-mobile.json`, then `package.json#rexMobile`, and otherwise uses zero-config defaults from `detectProject()`.

Environment overrides (`REX_MOBILE_*`):
- `REX_MOBILE_IOS_BASE_PORT` (default `3200`)
- `REX_MOBILE_ANDROID_PORT` (default `3210`)
- `REX_MOBILE_LOCK_DIR` (default `/tmp/rex-mobile-locks`)
- `REX_MOBILE_STATE_DIR` (defaults to lock dir)
- `REX_MOBILE_SIM_SLOTS` (default `3`)
- `REX_MOBILE_LOCK_POLL_MS` (default `5000`)
- `REX_MOBILE_AVCC_URL` (override `stream.avcc` URL in `pass`)
- `REX_MOBILE_REX_BIN` (override `rex` binary path)

### Example `.rex-mobile.json`

`rex-mobile` enforces its built-in atomic lock provider (`provider: "builtin"`) with deterministic Simulator slots, TTLs, and FIFO wait queues—no custom shell lock scripts required:

```json
{
  "$schema": "https://unpkg.com/rex-mobile/schema.json",
  "projectType": "kmp",
  "sessionName": "my-app-mobile",
  "ios": {
    "bundleId": "com.example.app",
    "testBundleId": "com.example.app.tests",
    "basePort": 3200,
    "slots": 3,
    "slotSimulators": [
      "iPhone 16 Pro",
      "iPhone 16",
      "iPhone 16 Plus"
    ],
    "spinCheck": {
      "subsystem": "com.example.app",
      "category": "Performance",
      "message": "Main thread spinning"
    }
  },
  "android": {
    "packageId": "com.example.app.dev",
    "mainActivity": "com.example.app.MainActivity",
    "port": 3210,
    "defaultDevice": "pixel-9",
    "blockedDevices": ["personal-phone"],
    "allowedAvds": ["ci-pixel"],
    "codec": "auto"
  },
  "locks": {
    "provider": "builtin",
    "dir": "/tmp/rex-mobile-locks",
    "defaultTtlMinutes": 10,
    "maxTtlMinutes": 30,
    "simSlots": 3,
    "namedLocks": ["pixel-9", "build-android", "build-ios"]
  },
  "viewport": {
    "defaultSplit": "right",
    "defaultRatio": 40,
    "rexSession": "my-app-mobile"
  },
  "pass": {
    "outDir": ".claude/evidence",
    "displayPresets": {
      "compact": {
        "width": 1080,
        "height": 2408,
        "density": 445
      }
    }
  },
  "mcp": {
    "requireLock": true
  }
}
```

## Agent Skill Setup

Install the portable `skills/rex-mobile/SKILL.md` for Claude Code (`~/.claude/skills/rex-mobile`), Codex/OpenCode/Pi (`~/.agents/skills/rex-mobile`), and Antigravity/Gemini (`~/.gemini/skills/rex-mobile`):

```bash
# Built-in CLI installer (global symlinks, or --project for .agents/skills/rex-mobile)
rex-mobile skill setup
rex-mobile skill setup --project
rex-mobile skill status --json
rex-mobile skill remove

# Or via the universal skills CLI
npx skills add iheanyi/rex-mobile
```

## License

MIT
