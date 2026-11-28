---
name: rex-mobile
description: Multi-agent-safe mobile testing and live preview workflow using rex-mobile guardrails (locks, blockedDevices, allowedAvds, AVCC MP4 recording, pass evidence) with headless serve-sim (iOS) and serve-avd / rex-mobile mcp (Android), plus decoupled viewports across Rex (terminal-browser), Antigravity, Claude Code, Codex, and Cursor.
---

# rex-mobile

Decoupled, multi-agent-safe mobile testing and live preview stack:
- **Headless control plane** (`serve-sim` for iOS, `serve-avd` / `rex-mobile mcp` for Android) drives devices identically in every agent and IDE.
- **`rex-mobile` owns thin guardrails only**: locks/TTLs, device safety (`blockedDevices`, `allowedAvds`), deterministic ports (`:3201`–`:3203` iOS slots, `:3200` ad-hoc, `:3210` Android), zero-collision AVCC recording, Rex 3-window workspaces, and `pass.json` evidence envelopes.

## 1. Lock & Device Guardrails (Always First)

Never bypass locks or touch blocked personal devices:

```bash
# Acquire an iOS Simulator slot (maps slot 1..N -> port 3201..320N) or named/device lock
rex-mobile lock slot take <task>
rex-mobile lock take <device> <task>              # or: rex-mobile lock wait <device> <task>
rex-mobile lock run <device> <task> -- <cmd...>   # wait, run under PID-bound lock, release on exit

# Renew before TTL expires (default 10m, max 30m); release when done
rex-mobile lock renew <target> <task>
rex-mobile lock release <target> <task>
```

- **`blockedDevices`**: rejected unless `--owner-approved` is explicitly passed.
- **`allowedAvds`**: when configured, emulators outside the allowlist are rejected.
- **`rex-mobile mcp ios`** / **`rex-mobile mcp android`**: both include `lock_status`, `lock_acquire`, `lock_renew`, and `lock_release` tools and accept an optional per-call `holder` parameter so multiple agents can share one global MCP config while isolating their locks.
- **`rex-mobile mcp ios`**: native lock-checked stdio MCP server wrapping `serve-sim` + `simctl` (`list_devices`, `screenshot`, `ui_tree` with `@eN` refs, `find`, `foreground`, `event_log`, `get_ui`, `lock_status` are read-only; `tap` by `@eN`/label/`x,y`, `swipe`, `gesture`, `type_text`, `press_button`, `rotate`, `launch_app`, `terminate_app`, `open_url`, `set_ui`, `permissions`, `ca_debug`, `memory_warning` require a Simulator slot lock or return JSON-RPC `-32001`).
- **`rex-mobile mcp android`** (or `rex-mobile mcp`): wraps `serve-avd mcp` over stdio; read-only tools pass without a lock (unless blocked device), while mutating tools are rejected with JSON-RPC `-32001` unless the holder owns the lock.

## 2. Headless Control Plane

### iOS (`serve-sim`)

```bash
rex-mobile start ios --holder <task> --buffer
# Preview + SSE accessibility tree live on http://127.0.0.1:3201 (slot 1)

# Accessibility tree (HTTP SSE endpoint) & direct device control
curl -sN --max-time 2 http://127.0.0.1:3201/ax
serve-sim tap <x> <y> -d <udid>
serve-sim button home -d <udid>
serve-sim type "hello" -d <udid>
serve-sim ca-debug slow-animations on -d <udid>
serve-sim event-log -d <udid>

rex-mobile stop ios --holder <task>
```

### Android (`serve-avd` + `rex-mobile mcp`)

```bash
rex-mobile start android --holder <task>
# Preview + /helper/<serial>/stream.avcc live on http://127.0.0.1:3210

serve-avd ax -d <serial>
serve-avd find "Library" -d <serial>
serve-avd tap --text "Library" -d <serial>
serve-avd wait "Search" -d <serial>
serve-avd debug layout-bounds on -d <serial>
serve-avd event-log --export /tmp/flow.json -d <serial>
serve-avd replay /tmp/flow.json --speed 2 -d <serial>
```

## 3. Zero-Collision AVCC Recording & Evidence Passes

Android permits only one `screenrecord` per device. Start `rex-mobile start android` **before** recording or starting a pass so `serve-avd` fans out `/helper/<serial>/stream.avcc` to both live viewers and `ffmpeg -c:v copy`:

```bash
rex-mobile start android --holder <task>
rex-mobile record android --holder <task> --out /tmp/clip.mp4 --duration 15

# Or capture revision-bound evidence (pass.json, steps.log, screenshots, MP4, display preset restore):
rex-mobile pass start <task> android <serial> --size compact
rex-mobile pass shot <task> home
rex-mobile pass note <task> "Header fits at compact preset. PASS"
rex-mobile pass end <task>
rex-mobile stop android --holder <task>
```

## 4. Decoupled Viewports

Previews serve plain HTTP + WebSocket on `127.0.0.1`:
- **Rex (`terminal-browser`)**:
  ```bash
  rex-mobile workspace                         # idempotent 3-window / 7-block session
  rex-mobile start both --holder <task> --open --tabs
  ```
  Opens iOS and Android as two tabs in one right-hand split (`--ratio 40`, targeting `--browser <key>` deterministically).
- **Remote Mac over SSH**: `rex-mobile open http://127.0.0.1:3201 --ssh <mac-host>` (renders Chromium locally over SSH without streaming Kitty pixel frames).
- **Antigravity / Claude Code / Claude Desktop / Cursor / Codex**: open the printed `http://127.0.0.1:<port>` URLs in any browser or preview pane, or stay completely headless via `serve-sim`, `serve-avd`, and `rex-mobile mcp`.
