# Workspace Instructions

- Place all visible automation and real-device test windows on the secondary display by default. Keep the primary display free for the user.
- If no secondary display is available, ask before opening a visible test window.

## Running the Electron test gates in a confined session

This checkout is often driven from a sandboxed automation host. Before concluding
that a gate "cannot run here", rule out the four environment traps below — all
four produce failures that look exactly like real regressions. Each was actually
reproduced on 2026-10-22 while upgrading Electron, and all four turned out to be
host configuration, not product bugs.

1. **`ELECTRON_RUN_AS_NODE=1` in the session environment.** The comment on
   `e2e/electron-app.js` is accurate: this host's Chromium sandbox cannot start.
   But that is *not* why GUI probes were dying. With this variable set,
   `electron.exe` runs as plain Node, so `require('electron').app` is `undefined`
   and every probe fails immediately (`app is undefined`, or exit code `3` /
   `2147483651`). Clear it: `env -u ELECTRON_RUN_AS_NODE`. Passing `--no-sandbox`
   while it is set fails differently and more confusingly:
   `electron.exe: bad option: --no-sandbox`, exit code `9`.

2. **`--no-sandbox` must precede the script path.** `electron.exe --no-sandbox
   scripts/probe-foo.js` works. `electron.exe scripts/probe-foo.js --no-sandbox`
   does not: the flag becomes a script argument, Electron falls back to plain
   Node mode, and the probe dies with `app is undefined`. Chromium's own sandbox
   genuinely cannot start in this host, so GUI work needs the flag — the repo's
   env-gated `HIGHLIGHTER_E2E_NO_SANDBOX=1` covers the Playwright adapter, but
   `test/*-runtime.test.js` spawn each probe directly with a bare
   `spawnSync(electronPath, [scriptPath])`, so the flag has to be injected for
   those (e.g. a temporary `NODE_OPTIONS=--require <hook>` that patches
   `spawnSync`; keep it outside the repo and never commit it).

3. **Spawned Electron children cannot write `%LOCALAPPDATA%\Temp`.** The parent
   Node process can, which makes this easy to misread as a passing test host, but
   the child gets `EPERM: operation not permitted, mkdir 'C:\Users\...\Temp\...'`
   and then hangs until the probe timeout. Point the throwaway roots inside the
   checkout instead — the repo already expects this and ships
   `HIGHLIGHTER_E2E_DATA_ROOT_BASE` for the Playwright path. For the direct
   probes, export `TMP` and `TEMP` to an in-repo scratch dir as well.

4. **`npm audit` against the configured registry silently returns nothing.**
   `.npmrc` sets `registry.npmmirror.com`, whose `/-/npm/v1/security/*` endpoints
   are not implemented (`404 NOT_IMPLEMENTED`). `scripts/audit-dependencies.js`
   then sees an empty vulnerability list and reports *every* allowlist entry as
   stale — which reads like a broken allowlist rather than a broken registry.
   Run it with `npm_config_registry=https://registry.npmjs.org` to reproduce CI.

With all four handled, the full suite runs in this host:

```bash
env -u ELECTRON_RUN_AS_NODE \
  TMP="D:/workspace/Highlighter/.tmp-test" \
  TEMP="D:/workspace/Highlighter/.tmp-test" \
  NODE_OPTIONS="--require <path-to-local-spawn-hook>" \
  HIGHLIGHTER_E2E_DATA_ROOT_BASE="D:/workspace/Highlighter/.tmp-test" \
  npm test          # 1278/1278
```

`test:coverage`, `test:e2e` (real Electron launch), `test:long-capture`, `check`,
`check:version` and `verify:fuses` all pass locally this way. Only
`verify:package` (needs a full electron-builder artifact plus silent install) and
the manual real-device checklist genuinely require a real desktop session — do
not report those as verified from a confined host, and do not report the others
as blocked without trying the above first.

Scratch paths must live under `.tmp*/`, which is already gitignored; remove them
before committing.

## One `npm test` failure is a known flake: the clipboard lease round

`test/clipboard-coordination.test.js` → "native addon authenticates leases,
finishes 100 rounds and rejects bad credentials" drives 100 synchronous lease
round-trips through the native `selection-hook` addon and asserts on every one
(`Lease round ${index}`). On a loaded machine a single round can miss its window
and the assertion fails with `Lease round 98` (the index varies).

Measured 2026-10-24 on this host: the test passes 4/4 alone and 3/4 within a full
`npm test` run, reproducibly, with **no source change** in between. Before
treating it as a regression from a change of yours, re-run it standalone twice:

```bash
npx node --test test/clipboard-coordination.test.js
```

If it passes standalone, it is the flake, not your diff. Do not "fix" it by
loosening the assertion without understanding the timing budget.

## A local pass is not evidence the CI gate will pass

The mirror image of the mistake above, and the one that actually bit: after the
four traps are handled, `npm test` is 1278/1278 **green locally**, and CI still
failed on exactly one test. Do not report "CI is fixed" from a local run alone.

The specific case worth knowing, because it will mislead again:
`test/capture-brush-render.test.js` (§6.3 grid-phase, "overlapping strokes must
share one cell grid") passes here and on 43.2.0, but has **failed in every one of
its six CI runs since it was introduced in `d9ad364`** (2026-10-19) — it has
never once been green on a runner. The probe asserts pixel-exact seam-free
mosaicking, and GitHub's Windows runner has no GPU, so the software rasteriser
produces sub-pixel differences this host's hardware path does not.

So when a gate is red in CI but green locally, establish which it is before
changing anything:

```bash
gh run view <run-id> --log-failed | grep -E "✖|AssertionError"
gh run view <run-id> --log | grep -E "brush plan §6.3"   # ✔ vs ✖ in that run
```

Check whether the failing test has *ever* passed on CI (`git log` the test file
against the run list) — if it never has, the test or the CI environment is the
bug, and it is not a regression from whatever you just changed. Say so plainly
instead of claiming a green pipeline you cannot demonstrate.

## Source-contract assertions read normalised text

`.gitattributes` pins `* text=auto eol=lf`, so every checkout materialises LF and
the hosted Windows runner no longer hands tests CRLF. Two incidents came from the
old asymmetry (the runner's system Git config sets `core.autocrlf=true`, the
repo-local override is `false`, and the tree had no `.gitattributes`):

- `test/record-control-bar.test.js` (fixed 2026-11-06, `a875682`);
- `test/n03-focus-context-contract.test.js` (fixed 2026-12-07, PR #7) — red on
  **every** CI run from 2026-11-28 until it merged, because one assertion matched
  the `KeyboardFocusClass` enum with a literal `\n`.

The per-file fixes were not enough: each new test that reads source and matches
across a newline reintroduced the same failure. So:

- When an assertion pattern spans a line (`\n`, `\s*\n\s*`, `[^\n]`, a multi-line
  template), read the file through `test/helpers/source-read.js`'s `readSource()`,
  never `fs.readFileSync`. Patterns that only match inside one line are unaffected.
- New source-contract tests inherit both the `.gitattributes` rule and the helper;
  do not add a local `replace(/\r\n/g, '\n')` clone in a new file.

To prove a checkout is normalised without pushing: convert one of the files the
test reads to CRLF, run the test file, then `git checkout --` the file. It must
stay green.

## Environment-sensitive assertions are proven on the runner, not here

The machine this checkout runs on is not the machine the gate runs on: it has a
GPU-backed renderer, a different font fallback chain and a different display
scale. Pixel/DPI/font assertions that pass here can be red on every hosted run,
and two of them have been:

- `test/capture-brush-render.test.js` §6.3 (never green in its first six runs);
- `test/u02-pin-renderer-runtime.test.js` "full-stop/comma" ink IoU (2026-11-28
  .. 12-07): the hosted runner reported IoU 0.224 against a 0.6 floor while ink
  bounds and centroid were inside their 2 CSS px tolerances. On this host the same
  code gives 1.0 at the probe's 125% scale and **0.535 at 100%** — the threshold
  was measuring the rasteriser, not the export contract. The floor is gone; the
  centre/extent/sideways checks (which catch the real 13 px orientation defect)
  stayed.

So before merging a test that asserts on rendered pixels, fonts, DPI or display
scale, run it on a branch first (`pull_request` and `workflow_dispatch` both
trigger `windows-ci.yml`) and look at "Check and test". "It passes locally" is not
evidence for those assertions — the whole point of this file's earlier section.

## Performance budgets are enforced by the isolated gate only

`npm test` runs ~300 files in parallel and a 4-core runner oversubscribes the CPU;
the same p95 assertion measures 39-60 ms solo and 165-169 ms under load with no
source change. `test/usage-query.test.js` therefore records its p95 numbers in the
parallel suite (`assertBudget` logs a diagnostic) and **enforces** them only when
`HIGHLIGHTER_PERF_STRICT=1`, which `scripts/run-perf-gate.js` sets. The workflow
runs that gate as its own serial step. Do not re-tighten the in-suite assertions,
and do not disable the gate step to make a red run green.

## Do not merge with "Check and test" red

The required status check is now enforced for admins too (`enforce_admins`) and
master requires a pull request, so a direct `git push` no longer bypasses it. A red
run means one of three things — a real regression, an environment-dependent
assertion (previous sections), or a known flake (clipboard lease round). Decide
which *before* merging; "it was already red" is not one of the three.

The gates after "Run tests" (renderer E2E, coverage, long-capture, dependency
audit) now run even when a test fails, so one red test no longer hides whether the
other gates pass. Read the whole job, not just the first red step.


