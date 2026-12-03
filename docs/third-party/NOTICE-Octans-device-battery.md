# Octans device-battery notice

Highlighter's device battery sidecar (`native/device-battery`) embeds a copy of the
headless backend of **Octans v1.2.30**, by **s0ng1v**.

- Upstream: <https://github.com/s0ng1v/Octans>
- Local source snapshot used for the migration: `F:\workspace\Octans-main`
  (no `.git` metadata in the snapshot; files are pinned by content)
- Vendored: 2026-12-03
- Licence: the upstream project self-declares **GPL-3.0** in its About dialog
  (`ui/ui_about_dlg.cpp`). The snapshot did not include a LICENSE/COPYING file; the
  standard GPL-3.0 text is provided verbatim as
  [`LICENSE-Octans-GPL-3.0.txt`](LICENSE-Octans-GPL-3.0.txt).

## What was copied

Only the headless backend used by upstream's `octans-cli.exe` build:

- `core/*.c`, `core/*.h` — SetupAPI HID enumeration, HID++/report helpers,
  cfgmgr32 hotplug diff, Windows Bluetooth battery property reader, XInput.
- `engine/*.c`, `engine/*.h` — vendor protocol table (84 named brands plus generic
  families), frame parsers, family request/response builders, user `devices.ini` rules,
  broad scan, merge engine.
- `include/octans_core.h`, `include/octans_ui_api.h`, `include/octans_version.h` —
  public C ABI used by the host.
- `tests/test_engine.c` — upstream pure protocol/merge/rule unit suite (1796
  assertions), compiled and run by `native/device-battery/build.ps1 -Verify`.

Not copied: the Octans tray application, Direct2D UI, CLI front end, installer,
assets and documentation.

## Highlighter modifications

Two source patches (details, exact snippets and re-vendoring steps in
`native/device-battery/vendor/octans/UPSTREAM.md`):

1. `include/octans_core.h`: add `const wchar_t *state_dir` to `octans_config_t`.
2. `engine/engine.c`: remember `state_dir` in the engine instance and route
   `config.ini`/`devices.ini` to it instead of `%APPDATA%\Octans`.

All other vendored bytes are the upstream snapshot. Highlighter's host code
(`native/device-battery/host/`) is original work that adds:

- Highlighter's JSON Lines snapshot schema, refresh receipts and heartbeat,
- SHA-256 hashed row ids so raw device keys never leave the process,
- host battery (`GetSystemPowerStatus`) and the enum/brand mapping,
- `--state-dir` validation, the refresh reply-budget watchdog and the
  synthetic `--smoke`/`--smoke-pipe` gates.

## Earlier implementation

The previous device battery sidecar vendored BrimDeck's Apache-2.0 device suite
(`docs/third-party/NOTICE-BrimDeck-device-battery.txt`,
`docs/third-party/LICENSE-BrimDeck.txt`). That sidecar, its vendored C# sources and its
notices were removed together with this migration on 2026-12-03; the BrimDeck-derived
code is no longer part of Highlighter.
