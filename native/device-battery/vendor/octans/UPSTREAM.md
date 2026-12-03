# Vendored Octans backend (device-battery)

This directory is a pinned copy of the headless **Octans** peripheral-battery backend.
The Electron device-battery page no longer uses the .NET/WPF BrimDeck sidecar; the
native sidecar build embeds this C11 engine and adapts it to Highlighter's existing
stdio protocol (see `../../README.md`).

## Source snapshot

- Upstream project: <https://github.com/s0ng1v/Octans> — Octans **v1.2.30**
  (`include/octans_version.h`).
- Local authoritative snapshot used for this migration: `F:\workspace\Octans-main`
  (no `.git` directory, so the vendored files are pinned by content, not by commit).
- Vendored on: 2026-12-03.
- License: Octans declares **GPL-3.0** in its About dialog
  (`ui/ui_about_dlg.cpp`). The local snapshot shipped no LICENSE/COPYING file; the
  standard GPL-3.0 text is included as
  [`docs/third-party/LICENSE-Octans-GPL-3.0.txt`](../../../docs/third-party/LICENSE-Octans-GPL-3.0.txt).

## Vendored files

Taken from the snapshot unchanged except for the two patches listed below:

| Path | Contents |
|---|---|
| `core/` | `hid_enum`, `hid_dev`, `hid_parse`, `hotplug`, `bluetooth`, `xinput` (C11, SetupAPI/HID/cfgmgr32) |
| `engine/` | `frame`, `hidpp`, `family_request`, `user_rules`, `broad_scan`, `merge`, `engine` (vendor protocol table and merge engine) |
| `include/` | Stable C ABI (`octans_core.h`, `octans_ui_api.h`, `octans_version.h`) |
| `tests/test_engine.c` | Upstream 1796-assertion pure parser/merge/rule unit suite; the sidecar build compiles and runs it in `-Verify` |

Not vendored: `ui/` (Win32/Direct2D shell), `app/` (tray app), `cli/`, `installer/`,
`assets/`, `docs/`. The sidecar only needs the headless core+engine static link that
upstream's own `build.ps1` uses for `octans-cli.exe`.

## Highlighter patches (P1/P2)

The engine's public API was extended so the sidecar can sandbox its state inside
Highlighter's data directory instead of the real Octans profile.

**P1 — `include/octans_core.h`**: `octans_config_t` gains

```c
/* Highlighter patch: when set, config.ini and the auto-discovered devices.ini are
 * read/written in this absolute directory instead of %APPDATA%\Octans. */
const wchar_t *state_dir;
```

**P2 — `engine/engine.c`**: the engine copies `state_dir` into its own buffer at
create time and routes `init_ini_path()` through it:

```c
if (eng->has_state_dir) {
    CreateDirectoryW(eng->state_dir, NULL);
    _snwprintf(out_path, MAX_PATH, L"%ls\\config.ini", eng->state_dir);
    _snwprintf(out_devices_path, MAX_PATH, L"%ls\\devices.ini", eng->state_dir);
    ...
}
```

With `state_dir == NULL` the upstream `%APPDATA%\Octans` behavior is unchanged.
Consequences for the sidecar:

- No `%APPDATA%\Octans` directory is created or read.
- Broad-scan auto-discovered rules are written to `<state_dir>\devices.ini`.
- The named mutex `Local\OctansHidPollMutex` is deliberately kept: if the user also
  runs Octans, both processes serialize HID polling and cannot fight over the same
  receiver reports. A poll waits at most 5 s for it.
- `load_user_rules()` still reads the optional `<exe dir>\devices.ini` portable file;
  in the packaged app that directory only contains the sidecar executable.

No other changes: protocol tables, parsers, merge policy, hotplug detection and
retry/timeout constants are byte-identical to the snapshot.

## Toolchain

The upstream project builds with LLVM-MinGW. This copy compiles unmodified with
MSVC 2022 (`/std:c11`); `/utf-8` is mandatory because the protocol tables contain
CJK device names in UTF-8 source files, and `_CRT_SECURE_NO_WARNINGS` silences the
`strncpy`/`wcsncpy`/`_snwprintf` C4996 warnings. Build with
`native/device-battery/build.ps1`; see `../../README.md`.

## Re-vendoring

1. Copy `core/`, `engine/`, `include/`, `tests/test_engine.c` from the new Octans
   snapshot (keep the directory layout; quoted includes are relative).
2. Re-apply P1/P2 above. They are small enough to replay by hand.
3. Update the version/provenance block in this file and in
   `docs/third-party/NOTICE-Octans-device-battery.md`.
4. Run `pwsh -NoProfile -File native/device-battery/build.ps1 -Verify`; the vendored
   `test_engine.c` must still report `1796/1796 assertions passed` (or the new
   upstream count, updated in `build.ps1`).
