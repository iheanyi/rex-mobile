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

# Install/verify the agent skill for Claude Code, Codex, and Antigravity
rex-mobile skill setup
rex-mobile skill status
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
| `rex-mobile lock take\|wait\|release\|renew\|check\|status` | Acquire, queue, renew, or inspect device & Simulator slot locks |
| `rex-mobile start ios\|android\|both [options]` | Start lock-checked `serve-sim` / `serve-avd` live previews on deterministic ports |
| `rex-mobile stop [ios\|android] [--holder <h>] [--all]` | Stop running preview processes and clean up state files |
| `rex-mobile status [--holder <h>] [--json]` | Show active previews, locks, and Simulator slot status |
| `rex-mobile open <url> [--split right\|below\|none] [--ratio 40] [--new-tab] [--session <name>] [--ssh <host>]` | Open a preview URL in `terminal-browser` (inside Rex/Kitty, or into an existing Rex workspace via `--session`) or print fallback URL |
| `rex-mobile record android --out <file.mp4> [--duration <sec>]` | Record zero-collision MP4 from live `serve-avd` `/helper/<serial>/stream.avcc` via `ffmpeg -c:v copy` |
| `rex-mobile pass start\|shot\|note\|end` | Capture revision-bound evidence (`pass.json`, `steps.log`, screenshots, MP4, display preset restore) |
| `rex-mobile mcp [android\|ios] [--holder <h>] [--device <d>] [--udid <u>] [--owner-approved] [--allow-unlocked]` | Run lock-checked stdio MCP server (`android` wraps `serve-avd mcp`; `ios` wraps `serve-sim` + `simctl` with `@eN` AX refs) |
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
rex-mobile lock take mac-devices --holder task-123
rex-mobile lock take husky --holder task-123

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

Configure your MCP client (Claude Desktop, Cursor, Codex, Antigravity) with both lock-checked servers:

```json
{
  "mcpServers": {
    "rex-mobile-ios": {
      "command": "npx",
      "args": ["rex-mobile", "mcp", "ios", "--holder", "claude-desktop"]
    },
    "rex-mobile-android": {
      "command": "npx",
      "args": ["rex-mobile", "mcp", "android", "--holder", "claude-desktop"]
    }
  }
}
```

- **iOS (`rex-mobile mcp ios`)**: Native stdio MCP server wrapping `serve-sim` + `xcrun simctl`. Read-only tools (`list_devices`, `screenshot`, `ui_tree`, `find`, `foreground`, `event_log`, `get_ui`, `permissions` list) run without a lock; mutating tools (`tap` by `@eN` ref, label, or normalized `x,y`, `swipe`, `gesture`, `type_text`, `press_button`, `rotate`, `launch_app`, `terminate_app`, `open_url`, `set_ui`, `permissions`, `ca_debug`, `memory_warning`) require an active Simulator slot lock or return JSON-RPC `-32001`.
- **Android (`rex-mobile mcp android` / `rex-mobile mcp`)**: Lock-checked stdio proxy wrapping `serve-avd mcp`. Read-only tools (`screenshot`, `ui_tree`, `find`, `wait_for`, `foreground`, `event_log`, `list_apps`, `list_devices`, and `snapshot` with `op: "list"`) pass through without holding a lock (unless the target is in `android.blockedDevices`); mutating tools verify `blockedDevices`, `allowedAvds`, and the active lock before forwarding, returning JSON-RPC `-32001` when unlocked.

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

### Full Camper `.rex-mobile.json` External-Hooks Example

Repos with existing lock scripts (`scripts/device-lock.sh`, `scripts/sim-slot.sh`) can plug them in via `locks.provider: "external"`:

```json
{
  "$schema": "https://unpkg.com/rex-mobile/schema.json",
  "projectType": "kmp",
  "sessionName": "camper-mobile",
  "ios": {
    "bundleId": "com.usecamper.app",
    "testBundleId": "com.usecamper.app.tests",
    "basePort": 3200,
    "slots": 3,
    "slotSimulators": [
      "Camper Test iPhone",
      "Camper Second iPhone",
      "Camper Third iPhone"
    ],
    "spinCheck": {
      "subsystem": "com.camper.app",
      "category": "Performance",
      "message": "Main thread spinning"
    }
  },
  "android": {
    "packageId": "com.camper.app.dev",
    "mainActivity": "com.camper.app.MainActivity",
    "port": 3210,
    "defaultDevice": "husky",
    "blockedDevices": ["grizzly"],
    "allowedAvds": ["claude-pixel"],
    "codec": "auto"
  },
  "locks": {
    "provider": "external",
    "dir": "/tmp",
    "namedLocks": ["husky", "build-android", "build-ios"],
    "external": {
      "check": "scripts/device-lock.sh check {device} {holder}",
      "acquire": "scripts/device-lock.sh wait {device} {holder} {waitMinutes} --ttl {ttl}",
      "take": "scripts/device-lock.sh take {device} {holder} --ttl {ttl}",
      "release": "scripts/device-lock.sh release {device} {holder}",
      "renew": "scripts/device-lock.sh renew {device} {holder} {minutes}",
      "status": "scripts/device-lock.sh status {device}",
      "slot": "scripts/sim-slot.sh slot {holder}",
      "slotCheck": "scripts/sim-slot.sh check {holder}",
      "slotAcquire": "scripts/sim-slot.sh take {holder} {exclusiveFlag} --ttl {ttl} {waitMinutes}",
      "slotRelease": "scripts/sim-slot.sh release {holder}",
      "slotRenew": "scripts/sim-slot.sh renew {holder} {minutes}",
      "slotStatus": "scripts/sim-slot.sh status"
    }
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
