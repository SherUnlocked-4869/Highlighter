# Highlighter device battery sidecar

Headless Windows x64 executable that reports the host battery and wireless peripheral
battery levels for the 「工具箱 → 设备电量」 page. It replaces the previous .NET 10/WPF
BrimDeck self-contained helper with a **single native C11 binary (~0.4 MiB)** built from
the vendored [Octans](https://github.com/s0ng1v/Octans) v1.2.30 backend.

## Layout

| Path | Purpose |
|---|---|
| `host/` | Highlighter glue: CLI, JSON Lines wire protocol, stdin command pump, stdout queue, `GetSystemPowerStatus`, refresh watchdog, self tests |
| `vendor/octans/` | Pinned Octans core+engine copy (patched for `--state-dir`; provenance, patches and build notes in [`vendor/octans/UPSTREAM.md`](vendor/octans/UPSTREAM.md)) |
| `build.ps1` | MSVC 2022 build, staging, atomic `bin/` publish and `-Verify` gate |
| `bin/` | Build output (`HighlighterDeviceBattery.exe` only); packaged as a whole directory |

Electron's `main/services/device-battery-service.js` and the renderer page are unchanged:
the executable keeps the same filename, spawn arguments, stdin commands and JSON schema.

## Build and verify

Requirements: Windows 10 2004+ x64 and **Visual Studio 2022 Build Tools with the
"Desktop development with C++" workload** (MSVC v143 + Windows SDK). `vcvars64.bat` is
located through `vswhere`; set `VCVARS64` to a full path to override.

```powershell
# Build only (publishes native/device-battery/bin/HighlighterDeviceBattery.exe)
pwsh -NoProfile -File native/device-battery/build.ps1

# Build + verify: vendored Octans unit suite, --version, --smoke and synthetic pipe modes
pwsh -NoProfile -File native/device-battery/build.ps1 -Verify

# Debugging aid: keep the staging directory and print its path
pwsh -NoProfile -File native/device-battery/build.ps1 -Verify -KeepStaging
```

`-Verify` compiles and runs the upstream `tests/test_engine.c` against the vendored
engine (1796 pure assertions) and exercises the real pthread-free watch plumbing with
synthetic snapshots only — no HID, Bluetooth or controller hardware is touched.

Build output is deterministic enough for packaging but not reproducible bit-for-bit
(MSVC build id). The EXE is a console PE; spawn it with redirected stdio and
`windowsHide: true`. It runs as the current user without elevation.

## Stdio contract

| Invocation | Behavior |
|---|---|
| `--version` | Prints exactly `HighlighterDeviceBattery 1` + newline. No device I/O. |
| `--smoke` | Pure self tests (SHA-256 ids, system power decode, enum/source mapping, refresh parser, JSON encoding/escaping/limits, state-dir validation). Prints `HighlighterDeviceBattery smoke OK (N checks)`; hardware is never opened. |
| `--smoke-pipe` | Exercises the real stdin/stdout threads and shutdown path with synthetic snapshots. Accepts the same commands as watch. |
| `--watch --state-dir <absolute local path>` | Production mode used by Electron. Requires a live stdin pipe and redirected stdout. |

Watch stdout is newline-delimited UTF-8 JSON (no BOM, no logs). Each line is
`schemaVersion: 1`, `status` (`loading` → `ready`/`partial`), `system`
(`state`/`percent`/`acOnline`/`charging`, unknowns `null`), and `devices[]` with
`id` (SHA-256 of the raw Octans merge key, so MAC addresses/serials/paths never leave
the process), `name`, `kind`, `source`, `percent`, `charging`, `estimated`, `stale`,
`parts: []`. A `refresh` receipt is attached only to the reply for `refresh <id>`.

- Status: `loading` until the first poll completes; then `ready`, or `partial` if the
  engine poll failed. There is no `loading` line after the first result.
- Heartbeat: every poll (≥15 s apart) emits a snapshot even when unchanged; Electron's
  watchdog is 45 s. A manual refresh forces an immediate poll.
- Refresh budget: Octans polls are synchronous and cannot be cancelled. The worker
  replies `complete` when the forced poll finishes within the **8 s** budget; otherwise
  a watchdog replies `partial` from the last snapshot and the fresh reading arrives as
  an ordinary update. Electron's own dispatch cooldown and 17 s timeout still apply.
- Stop: `stop\n` or stdin EOF ends the watch. The stdin reader stops before the main
  thread; a poll that is already running is bounded by the parent's 2.8 s kill, and the
  sidecar exits 4 (`drain-timeout`) after its own 2 s drain window instead of leaking a
  half-shut process.
- Exit codes: 0 success, 2 arguments/stdio contract, 3 watch failure, 4 drain timeout.
  Fixed diagnostic codes go to stderr (`invalid-arguments`, `invalid-state-dir`,
  `stdin-pipe-required`, `stdout-pipe-required`, `watch-failed`, `drain-timeout`, …).

## State directory

`--state-dir` must be an absolute path on a fixed local drive (no UNC, device,
`C:relative`, `..`, empty components or components ending in a dot/space) and must not
be the real `%APPDATA%\Octans` directory. The sidecar creates it if needed and keeps
Octans' `config.ini` (pinned-device/aliases) and auto-discovered `devices.ini` rules
there, so a separately installed Octans profile is never read or modified.

## Device mapping and coverage

Octans reports far more 2.4G/Bluetooth/vendor protocols than the previous BrimDeck
helper (84 named brands + generic HID battery / Bluetooth property / XInput fallbacks).
The host translates its enums into Highlighter's wire vocabulary:

| Octans | Highlighter |
|---|---|
| `MOUSE/KEYBOARD/HEADSET/EARBUDS/GAMEPAD/STYLUS/SPEAKER/OTHER` | `mouse/keyboard/headphones/earbuds/controller/pen/speaker/other` |
| brand `Logitech/Razer/SteelSeries/HyperX/Sony`, `Xbox / XInput`, otherwise `conn == bluetooth` | source `logitech/razer/steelseries/hyperx/sony`, `gaming`, `bluetooth`; everything else `hid` |
| `power_state CHARGING` / `DISCHARGING`,`FULL` / `SLEEPING`,`OFFLINE` | `charging` `true` / `false` / `null` + `stale: true` for the last two |
| `is_estimated` | `estimated` |
| `battery_percent -1` or out of range | `percent: null` |

Known coverage trade-offs versus the removed BrimDeck sidecar:

- Bluetooth batteries come from the Windows `DEVPKEY_Bluetooth_Battery` cache; there is
  no BLE GATT read, so earbud/headset **left/right/case parts** are not produced
  (`parts: []` always) and Apple proximity-advert parsing is absent.
- Phone Link cards (`source: phone-link`) are not produced. The renderer keeps the
  corresponding i18n keys; they simply stay unused.
- Identical 2.4G models that share a receiver interface group merge into one card
  because Octans keys the merged identity by `VID:PID` + product name (Logitech HID++
  and Bluetooth devices keep per-unit ids).
- Octans polls are slower and less bounded than BrimDeck's: the first poll routinely
  takes ~10 s with a 2.4G receiver and can exceed 15 s on unresponsive hardware, which
  is why Electron's start timeout is 30 s. The page shows its loading state meanwhile.

Everything else — engine poll cadence, hotplug diff, protocol retry/timeout policy,
merge rules — is upstream Octans behavior.

## Diagnostics

Set `HIGHLIGHTER_DEVICE_BATTERY_DEBUG=1` to get thread/lifecycle traces on stderr
(stderr is otherwise silent in production, matching the previous helper).

## Licence and attribution

Octans declares GPL-3.0 in its About dialog. The exact vendored files, patches and
re-vendoring steps are in [`vendor/octans/UPSTREAM.md`](vendor/octans/UPSTREAM.md);
the attribution notice and the full GPL-3.0 text are in
[`docs/third-party/NOTICE-Octans-device-battery.md`](../../docs/third-party/NOTICE-Octans-device-battery.md)
and [`docs/third-party/LICENSE-Octans-GPL-3.0.txt`](../../docs/third-party/LICENSE-Octans-GPL-3.0.txt).
