# Upstream issue repros — evidence pack

Self-contained reproduction scripts for the five issues drafted against this project (see the
issues filed from `github.com/bparent/shakeout`, doc
`docs/feedback/2026-08-15-upstream-automobile-issues.md` in that repo — private, but every
script here needs nothing from it: point each script at a device and it runs).

**Rule every script follows:** upstream-only tooling in the repro path — either the published
`--cli` entrypoint, or the official `@modelcontextprotocol/sdk` driving this package's own
`dist/src/index.js` as an MCP stdio server, exactly the way any real MCP client (Claude
Desktop, Claude Code, a custom agent) talks to it. No consumer-specific navigation code, no
test framework beyond what's already a dependency here. Every script ends in a verdict line —
`REPRODUCED`, `NOT REPRODUCED`, or (where a script-side failure, not an `auto-mobile` failure,
blocked the check) `INCONCLUSIVE` — so it can't pass or fail silently.

**Two transports, both native usage.** `repro-ios-staleness.sh` drives `--cli`, which is a
first-class, published entrypoint of this package (`bin.auto-mobile` in `package.json`) — not
a back door. The other four drive the MCP `tools/call` path directly via the SDK. Where a
defect's underlying code path is shared between the two entrypoints (Issue 1's
`ObserveScreen.execute()`/`computeFreshness`, Issue 3's gesture dispatch), that's noted in each
script's header rather than re-proven twice.

## Setup

```bash
bun install
bun run build   # produces dist/src/index.js
```

Each script resolves its own entrypoint in this order: `$AUTOMOBILE_MCP_ENTRY` (explicit
override) → `<this-repo>/dist/src/index.js` (your own build, the default when running from a
clone of this repo) → `<cwd>/node_modules/@kaeawc/auto-mobile/dist/src/index.js` (npm-consumer
layout, for running these scripts from inside a project that depends on this package instead).

## Which script demonstrates which finding

| Script | Issue | Transport | Native-usage status (last run) |
| --- | --- | --- | --- |
| `repro-ios-staleness.sh` | #1 — `observe` (iOS): `freshness.isFresh` hardcoded `true`; a stale host-cached tree is served across a verified on-screen change | `--cli` (transport-equivalent to MCP — see script header and issue draft) | REPRODUCED, 2/2 |
| `repro-ios-foreground-detection.ts` | #2 — a third-party app foregrounded outside `auto-mobile`'s own `launchApp` reads as `com.apple.springboard` | MCP `tools/call` | REPRODUCED-NATIVELY (1/2 defect demo; 2/2 counterfactual clean under `launchApp`-first — see filing note in the script's own final report, DOCS-GAP not a hard defect) |
| `repro-tapon-false-success.ts` | #3 — `tapOn` reports `success: true` for a tap that changed nothing on screen | MCP `tools/call`, chained (staleness wedge as enabler, then `tapOn`) | equivalent-by-shared-code; original 3x same-session measurement (in the issue draft) remains primary evidence — this chain script is corroboration and honestly reports `INCONCLUSIVE` runs where it couldn't get valid evidence, rather than padding a hit rate |
| `repro-android-output-defaults.ts` | #4 — REFRAMED: (a) `observe`'s published schema still claims `project` defaults to `"full"` while the live default is skeleton-only; (b) `isCompatible` is computed and exposed on `resources/read automobile:devices/booted` but consulted by nothing on the `observe` path | MCP `tools/call` + `resources/read` | REPRODUCED-NATIVELY for (a); NOT reproducible at the tested pinned version for the "elements dropped unless a flag is passed" framing — reported as such rather than asserted |
| `repro-daemon-sibling-kill.ts` | #5 — starting a second MCP server/daemon with a completely different `AUTOMOBILE_DAEMON_SOCKET_PATH`/`PID_FILE_PATH` SIGTERMs the first anyway (process-table scan, not socket-scoped) | MCP `tools/call`, two isolated client sessions | REPRODUCED-NATIVELY, 2/2, plus an independent unscripted native incident (cited in the issue draft) |

## Running

```bash
# Issue 1 — iOS observe staleness (--cli; defaults to iOS Settings, zero installs needed)
./repros/repro-ios-staleness.sh <simulator-udid> 2 settings

# Issue 2 — iOS foreground detection (MCP; needs Wikipedia installed on the sim)
bun repros/repro-ios-foreground-detection.ts <simulator-udid> 2 5

# Issue 3 — tapOn false success, chained (MCP; needs Wikipedia installed on the sim)
bun repros/repro-tapon-false-success.ts <simulator-udid> 6

# Issue 4 — output-defaults schema/discoverability (MCP; any Android device/emulator)
bun repros/repro-android-output-defaults.ts <device-serial>

# Issue 5 — daemon sibling kill (MCP; any Android device/emulator — cleans up after itself,
# leaving exactly one healthy default-path daemon)
bun repros/repro-daemon-sibling-kill.ts <device-serial> 2
```

`repros/lib/mcp-automobile-client.ts` is the shared MCP client wrapper (connect, retry across
the daemon-boot window, normalize a `CallToolResult` — including following the
`{"artifact":{"path":...}}` spill for payloads past roughly a screenful). `repros/lib/repro-helpers.ts`
holds small platform-neutral utilities (screenshot, sha256, pick-a-real-tap-target). Both are
under 200 lines combined and documented inline.

## Honesty notes carried over from the issue drafts

- Every script that depends on Wikipedia's live article content (#2, #3) can hit a sparse page
  (an infobox-only stub, a redirect) with zero clickable elements — that's a script-side dead
  end, not evidence about `auto-mobile`, and is reported as `INCONCLUSIVE`, distinctly from a
  genuine "not reproduced."
- Running any of these next to another `auto-mobile`-driven process on the same host will very
  likely trigger #5 in the background (that's the point of #5) — expect mutual daemon
  interruption on a shared machine, and re-run rather than treat a mid-run daemon death as a
  finding for a DIFFERENT issue's script.
- None of these scripts create, edit, or delete app data. `repro-daemon-sibling-kill.ts` kills
  and restarts local `auto-mobile` daemon PROCESSES on the host running it (not on any device)
  as part of its own setup/cleanup — never a device-side mutation.
