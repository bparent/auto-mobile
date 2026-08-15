#!/usr/bin/env bash
#
# repro-ios-staleness.sh — minimal, upstream-only reproduction of the AutoMobile
# iOS `observe` staleness defect (freshness.isFresh hardcoded true; a stale
# host-side-cached tree is served across a verified on-screen change).
#
# Uses ONLY: the local `node_modules/@kaeawc/auto-mobile` npm package's own
# `--cli` entrypoint (no MCP client, no third-party test framework) plus
# `xcrun simctl` for screenshots and `shasum` for hashing. No app install is
# required by default — it drives iOS Settings (com.apple.Preferences), which
# is on AutoMobile's own hardcoded foreground-detection allowlist
# (ElementLocator.swift's `commonSystemApps`), so this reproduces on a bare
# simulator with zero app installs.
#
# Verified against @kaeawc/auto-mobile 0.0.50 (this repo's pin,
# dist/src/index.js sha256 identical to the 0.0.55 build measured in
# docs/research/2026-08-14-automobile-ios-spike.md — that spike found the
# 0.0.50 and 0.0.55 bundles differ only by a spliced-in perf-snapshot call and
# share byte-identical `isFresh` logic and `observe` schema, so this
# reproduces identically on 0.0.55).
#
# Usage:
#   scripts/repro-ios-staleness.sh <simulator-udid> [runs] [app: settings|wikipedia]
#
# Example:
#   scripts/repro-ios-staleness.sh E4D8D508-4429-4B14-90A7-314C8A65623B 2 settings
#
# Requires: a BOOTED iOS simulator (any recent Xcode/iOS), `bun`, and this
# package's node_modules already installed (`bun install` in the package root).
# Nothing else — no WDA, no third-party app (for the `settings` mode).
#
# IMPORTANT — daemon note (see auto-mobile GitHub issue "the CLI's stop-other-
# daemons behavior kills unrelated concurrent runs"): this script's first
# daemon-requiring call may print "Stopping all other daemons..." and SIGTERM
# any other auto-mobile daemon process on the host, even ones on a different
# socket path (the kill is a process-table scan, not scoped to the daemon's
# own socket/pid file — confirmed the hard way: setting
# AUTOMOBILE_DAEMON_SOCKET_PATH/AUTOMOBILE_DAEMON_PID_FILE_PATH to an isolated
# path did NOT stop this script's daemon start from killing a sibling
# process's daemon, or vice versa). If you are running this next to another
# auto-mobile-driven process on the same machine, expect mutual interruption.
# This script sets an isolated socket/pid path anyway (below) so that, once
# ITS daemon wins a start, its own later calls in the same run reconnect to
# the SAME daemon instead of re-triggering a fresh "found other daemon" purge
# every single call.
#
set -uo pipefail

# Some shells/CI harnesses force-colorize output (FORCE_COLOR), which bun
# then applies to console.log even when stdout is captured by a script.
# Neutralise both knobs so JSON/number extraction below never has to deal
# with embedded ANSI escapes.
unset FORCE_COLOR
export NO_COLOR=1

UDID="${1:?usage: repro-ios-staleness.sh <simulator-udid> [runs] [app: settings|wikipedia]}"
RUNS="${2:-2}"
APP_MODE="${3:-settings}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PKG_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
# AUTOMOBILE_MCP_ENTRY overrides entirely (running from the auto-mobile
# source repo itself, after `bun install && bun run build`, point this at
# <repo>/dist/src/index.js). Otherwise try the source repo's own build
# output first, then fall back to the npm-consumer layout (this script's
# original authoring context, where @kaeawc/auto-mobile is an installed
# dependency of a CONSUMER repo).
if [ -n "${AUTOMOBILE_MCP_ENTRY:-}" ]; then
  AM_ENTRY="$AUTOMOBILE_MCP_ENTRY"
elif [ -f "$PKG_ROOT/dist/src/index.js" ]; then
  AM_ENTRY="$PKG_ROOT/dist/src/index.js"
else
  AM_ENTRY="$PKG_ROOT/node_modules/@kaeawc/auto-mobile/dist/src/index.js"
fi

if [ ! -f "$AM_ENTRY" ]; then
  echo "FATAL: $AM_ENTRY not found — run 'bun install' in $PKG_ROOT first." >&2
  exit 2
fi

WORKDIR="$(mktemp -d "${TMPDIR:-/tmp}/am-ios-staleness.XXXXXX")"
export AUTOMOBILE_DAEMON_SOCKET_PATH="$WORKDIR/daemon.sock"
export AUTOMOBILE_DAEMON_PID_FILE_PATH="$WORKDIR/daemon.pid"

if [ "$APP_MODE" = "wikipedia" ]; then
  APP_ID="org.wikimedia.wikipedia"
else
  APP_ID="com.apple.Preferences"
fi

echo "workdir: $WORKDIR"
echo "device:  $UDID"
echo "app:     $APP_ID ($APP_MODE mode)"
echo "runs:    $RUNS"
echo

# --- am_cli: run one --cli tool call, retrying on the transient errors caused
# by daemon-start races (own or a neighbor's) rather than genuine tool failure.
am_cli() {
  local out="$1"; shift
  local n=0 max=12
  while true; do
    n=$((n + 1))
    if bun "$AM_ENTRY" --cli "$@" >"$out" 2>"$WORKDIR/last.err"; then
      return 0
    fi
    if [ "$n" -ge "$max" ]; then
      echo "  am_cli FAILED after $max attempts: $*" >&2
      sed 's/^/    /' "$WORKDIR/last.err" >&2
      return 1
    fi
    sleep 3
  done
}

# strip ANSI escape sequences, belt-and-braces on top of NO_COLOR above
strip_ansi() { sed -E 's/\x1b\[[0-9;]*[a-zA-Z]//g'; }

# --- extract a field / compute a hash from an auto-mobile CLI JSON response.
# Responses come back as either {"structuredContent": {...}} or
# {"content":[{"type":"text","text":"<json string>"}]} — normalise to one
# object. CRITICAL (AGENTS.md gotcha 1, confirmed live during this repro on a
# dense article screen): past roughly a screenful the payload spills to
# {"artifact":{"path":...}} instead of inlining — follow the pointer, or you
# silently get an empty/wrong read on exactly the screens dense enough to
# matter, which reads as "not reproduced" for the wrong reason.
bun_extract() {
  local file="$1" expr="$2"
  bun -e '
    const fs = require("fs");
    const raw = fs.readFileSync(process.argv[1], "utf8");
    let doc;
    try { doc = JSON.parse(raw); } catch { console.log(""); process.exit(0); }
    let payload = doc.structuredContent;
    if (payload === undefined && doc.content?.[0]?.text) {
      try { payload = JSON.parse(doc.content[0].text); } catch { payload = undefined; }
    }
    if (payload === undefined) payload = doc;
    if (payload?.artifact?.path) {
      try { payload = JSON.parse(fs.readFileSync(payload.artifact.path, "utf8")); } catch {}
    }
    const get = (p) => {
      try { return eval("payload" + p); } catch { return undefined; }
    };
    const v = get(process.argv[2]);
    console.log(v === undefined ? "" : (typeof v === "object" ? JSON.stringify(v) : String(v)));
  ' "$file" "$expr" | strip_ansi
}

tree_sha() {
  local file="$1"
  bun_extract "$file" ".viewHierarchy.hierarchy" | shasum -a 256 | cut -d' ' -f1
}

now_ms() { bun -e 'console.log(Date.now())' | strip_ansi; }

# --- pick a safe, real tap target out of a prior observe's elements.clickable[]
# tapOn's --selector is a union object: {"text": "..."} or {"elementId": "..."}
# (elementId == the iOS/Android resource-id field), never bare --text/--id flags.
pick_tap_target() {
  local file="$1"
  bun -e '
    const fs = require("fs");
    const raw = fs.readFileSync(process.argv[1], "utf8");
    let doc; try { doc = JSON.parse(raw); } catch { process.exit(0); }
    let payload = doc.structuredContent;
    if (payload === undefined && doc.content?.[0]?.text) {
      try { payload = JSON.parse(doc.content[0].text); } catch {}
    }
    if (payload?.artifact?.path) {
      try { payload = JSON.parse(fs.readFileSync(payload.artifact.path, "utf8")); } catch {}
    }
    const clickable = payload?.elements?.clickable ?? [];
    // Skip known chrome (tab bar, nav buttons, search entry points) — tapping
    // these dead-ends into a screen with no further useful targets (observed
    // live: tapping the tab bar "Search" button lands on a search field with
    // nothing else clickable, stopping the cycle loop early). Prefer real
    // in-content links so cycles keep drilling into the article.
    const chromeIds = /^(Tabs Button|profile-button|Root Tab .*|.*Tab Button|tabbar-.*|BackButton|Article Home Button|Article Search Button|magnifyingglass|Search Tab Button)$/;
    const chromeText = /^(Tabs|Profile|Search|Explore|Places|Saved|Activity|Edit section|Expand table|overflow)$/i;
    const isContent = (el) => {
      const id = el["resource-id"] || "";
      const text = (el.text || "").trim();
      if (chromeIds.test(id)) return false;
      if (text && chromeText.test(text)) return false;
      return true;
    };
    for (const el of clickable) {
      const text = (el.text || "").trim();
      if (isContent(el) && text.length > 0 && text.length < 40) {
        console.log(JSON.stringify({ text }));
        process.exit(0);
      }
    }
    for (const el of clickable) {
      if (isContent(el) && el["resource-id"]) {
        console.log(JSON.stringify({ elementId: el["resource-id"] }));
        process.exit(0);
      }
    }
    // last resort: anything at all, even chrome, rather than stalling
    for (const el of clickable) {
      const text = (el.text || "").trim();
      if (text.length > 0 && text.length < 40) {
        console.log(JSON.stringify({ text }));
        process.exit(0);
      }
      if (el["resource-id"]) {
        console.log(JSON.stringify({ elementId: el["resource-id"] }));
        process.exit(0);
      }
    }
  ' "$file" | strip_ansi
}

screenshot() {
  local out="$1"
  xcrun simctl io "$UDID" screenshot "$out" >/dev/null 2>&1
}

# --- observe, but tolerate CtrlProxy's transient "Failed to retrieve iOS view
# hierarchy from CtrlProxy iOS" (seen right after launchApp, and again after
# any daemon restart on this host — see the daemon-note in the file header).
# That's an exit-0 CLI call carrying an in-payload error, so am_cli's retry
# (which only fires on nonzero exit) does not cover it; this does.
observe_ready() {
  local out="$1"
  local n=0 max=30 herr=""
  while [ "$n" -lt "$max" ]; do
    n=$((n + 1))
    am_cli "$out" observe --platform ios --deviceId "$UDID" --project full || return 1
    herr="$(bun_extract "$out" ".viewHierarchy.hierarchy.error")"
    [ -z "$herr" ] && return 0
    sleep 2
  done
  echo "  observe never returned a real hierarchy after $max tries: $herr" >&2
  return 1
}

sha_file() { shasum -a 256 "$1" 2>/dev/null | cut -d' ' -f1; }

# ---------------------------------------------------------------------------
run_once() {
  local run_no="$1"
  local rd="$WORKDIR/run$run_no"
  mkdir -p "$rd"
  echo "=== run $run_no ==="

  echo "[launchApp]"
  am_cli "$rd/launch.json" launchApp --platform ios --deviceId "$UDID" --appId "$APP_ID" || return 1

  if [ "$APP_MODE" = "wikipedia" ]; then
    # Wikipedia's Explore/home tab exposes the first feed card as a real
    # clickable element (resource-id "Explore Article Cell") — tap it
    # directly to land on an article page, which is where in-body links live
    # and where staleness was originally observed. (An earlier version of
    # this script drove Explore's Search icon + inputText + result-tap; on a
    # contended host that path proved fragile — one observed failure landed
    # on iOS Spotlight/springboard instead of in-app search, because a
    # daemon restart raced the gesture. Tapping the article cell directly is
    # one fewer step and was reliable across every attempt in this session.)
    echo "[wikipedia bootstrap: tap first Explore article]"
    observe_ready "$rd/bootstrap0.json" || return 1
    am_cli "$rd/bootstrap1.json" tapOn --platform ios --deviceId "$UDID" --selector '{"elementId":"Explore Article Cell"}' || true
    sleep 2
  fi

  # CtrlProxy's XCTest runner can still be provisioning/attaching right after
  # launchApp; until it is, observe returns viewHierarchy.hierarchy.error
  # ("Failed to retrieve iOS view hierarchy from CtrlProxy iOS") with empty
  # elements. Wait for a REAL capture before treating anything as "pre".
  echo "[wait for CtrlProxy ready]"
  observe_ready "$rd/pre.json" || return 1

  local pre_sha pre_updated pre_fresh
  pre_sha="$(tree_sha "$rd/pre.json")"
  pre_updated="$(bun_extract "$rd/pre.json" ".updatedAt")"
  pre_fresh="$(bun_extract "$rd/pre.json" ".freshness.isFresh")"
  echo "  sha=$pre_sha updatedAt=$pre_updated isFresh=$pre_fresh"

  echo "[screenshot pre]"
  screenshot "$rd/pre.png"
  local pre_shot_sha; pre_shot_sha="$(sha_file "$rd/pre.png")"
  echo "  sha=$pre_shot_sha"

  # Iterate a few interaction+observe cycles with short waits — the spike
  # found staleness onset correlates with accumulated taps/time, not
  # necessarily the very first tap after launch. Each cycle taps the next
  # available control (drilling deeper screen to screen where possible),
  # screenshots, observes, and checks the staleness signature: screenshot sha
  # changed from the PREVIOUS cycle's screenshot, but tree sha did NOT change
  # from the previous cycle's tree, under isFresh:true.
  local prev_shot_sha="$pre_shot_sha" prev_tree_sha="$pre_sha" prev_json="$rd/pre.json"
  local cycles=6 c hit_cycle=""
  echo
  printf "%-6s %-10s %-10s %-8s %-14s %-8s\n" "cycle" "shot_sha8" "tree_sha8" "isFresh" "updatedAt_lag" "STALE?"
  for c in $(seq 1 "$cycles"); do
    local cd="$rd/cycle$c"
    mkdir -p "$cd"
    local selector; selector="$(pick_tap_target "$prev_json")"
    if [ -z "$selector" ]; then
      echo "  cycle $c: no clickable target on this screen — stopping cycles early" >&2
      break
    fi
    am_cli "$cd/tap.json" tapOn --platform ios --deviceId "$UDID" --selector "$selector" >/dev/null || true
    screenshot "$cd/shot.png"
    local shot_sha; shot_sha="$(sha_file "$cd/shot.png")"
    observe_ready "$cd/observe.json" || break
    local tsha updated fresh now lag
    tsha="$(tree_sha "$cd/observe.json")"
    updated="$(bun_extract "$cd/observe.json" ".updatedAt")"
    fresh="$(bun_extract "$cd/observe.json" ".freshness.isFresh")"
    now="$(now_ms)"
    if [ -n "$updated" ]; then lag=$(( (now - updated) / 1000 )); else lag="?"; fi

    local stale="no"
    if [ -n "$prev_shot_sha" ] && [ "$shot_sha" != "$prev_shot_sha" ] && [ "$tsha" = "$prev_tree_sha" ] && [ "$fresh" = "true" ]; then
      stale="YES"
      hit_cycle="$c"
    fi
    printf "%-6s %-10s %-10s %-8s %-14s %-8s\n" "$c" "${shot_sha:0:8}" "${tsha:0:8}" "$fresh" "${lag}s" "$stale"

    prev_shot_sha="$shot_sha"; prev_tree_sha="$tsha"; prev_json="$cd/observe.json"
    [ -n "$hit_cycle" ] && break
    sleep 2
  done
  echo

  if [ -n "$hit_cycle" ]; then
    # Confirm the freeze persists across one more read (the spike's evidence
    # bar: not just one coincidental unchanged read, but the tree staying
    # frozen while wall-clock lag keeps growing).
    echo "[confirm: one more observe after a 6s wait]"
    sleep 6
    observe_ready "$rd/confirm.json" || true
    local confirm_sha confirm_updated confirm_fresh confirm_now confirm_lag
    confirm_sha="$(tree_sha "$rd/confirm.json")"
    confirm_updated="$(bun_extract "$rd/confirm.json" ".updatedAt")"
    confirm_fresh="$(bun_extract "$rd/confirm.json" ".freshness.isFresh")"
    confirm_now="$(now_ms)"
    if [ -n "$confirm_updated" ]; then confirm_lag=$(( (confirm_now - confirm_updated) / 1000 )); else confirm_lag="?"; fi
    echo "  confirm: sha8=${confirm_sha:0:8} (cycle $hit_cycle tree was ${prev_tree_sha:0:8}) isFresh=$confirm_fresh lag=${confirm_lag}s"
    if [ "$confirm_sha" = "$prev_tree_sha" ] && [ "$confirm_fresh" = "true" ]; then
      echo "  >>> run $run_no: REPRODUCED (staleness confirmed on cycle $hit_cycle, still frozen after +6s)"
      RESULTS+=("HIT")
    else
      echo "  >>> run $run_no: cycle $hit_cycle looked stale but self-healed on the confirm read — treating as a miss"
      RESULTS+=("MISS")
    fi
  else
    echo "  >>> run $run_no: not reproduced across $cycles cycles"
    RESULTS+=("MISS")
  fi
  echo
}

RESULTS=()
for i in $(seq 1 "$RUNS"); do
  run_once "$i" || RESULTS+=("ERROR")
done

echo "==================================================================="
echo "VERDICT TABLE ($RUNS run(s), device $UDID, app $APP_ID)"
echo "==================================================================="
hits=0
for i in "${!RESULTS[@]}"; do
  echo "  run $((i + 1)): ${RESULTS[$i]}"
  [ "${RESULTS[$i]}" = "HIT" ] && hits=$((hits + 1))
done
echo
echo "  reliability: $hits/$RUNS runs reproduced the defect"
echo

if [ "$hits" -eq "$RUNS" ] && [ "$RUNS" -gt 0 ]; then
  echo "REPRODUCED"
  exit 0
elif [ "$hits" -gt 0 ]; then
  echo "REPRODUCED (flaky: $hits/$RUNS)"
  exit 0
else
  echo "NOT REPRODUCED"
  exit 1
fi
