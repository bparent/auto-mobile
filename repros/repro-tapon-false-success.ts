#!/usr/bin/env bun
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
//
// repro-tapon-false-success.ts — NATIVE-USAGE, CHAINED reproduction of
// upstream Issue 3: `tapOn` reports `success: true` for a tap that provably
// changed nothing on screen.
//
// Chain, per the 2026-08-15 direction: staleness (Issue 1's wedge) is the
// ENABLER, not the finding — repro-ios-staleness.sh (via --cli, unchanged)
// already proves the wedge exists; this script drives the SAME wedge-
// inducing cycle over MCP `tools/call`, then fires `tapOn` through MCP in
// whatever state that leaves the channel in, and compares the tool's
// reported `success`/`totalMatches` against an independent screenshot
// before/after diff — the only ground truth this repro trusts.
//
// If the chain does not reliably reach a wedged state (staleness is timing-
// dependent), this is reported honestly as a lower hit-rate than the
// original 3x same-session measurement in the upstream-issues draft, which
// remains the PRIMARY evidence for Issue 3 — this script is corroboration,
// not a replacement.
//
// Usage:
//   bun scripts/repro-tapon-false-success.ts <simulator-udid> [cycles]
//
import { join } from "node:path";
import { $ } from "bun";
import { callToolWithRetry, connectAutomobile, get } from "./lib/mcp-automobile-client.ts";
import { pickTapTarget, sha256File, sha256Of, sleep } from "./lib/repro-helpers.ts";

const [udid, cyclesArg] = process.argv.slice(2);
if (!udid) {
  console.error("usage: repro-tapon-false-success.ts <simulator-udid> [cycles]");
  process.exit(2);
}
const CYCLES = Number(cyclesArg ?? 6);
const APP_ID = "org.wikimedia.wikipedia";
const repoRoot = join(import.meta.dir, "..");
const workdir = await mkdtemp(join(tmpdir(), "am-tapon-chain-mcp-"));
console.log(`workdir: ${workdir}`);
console.log(`device:  ${udid}`);
console.log(`app:     ${APP_ID}`);
console.log(`cycles:  ${CYCLES}  transport: MCP tools/call (native, chained wedge -> tapOn)`);
console.log();

async function screenshot(out: string) {
  await $`xcrun simctl io ${udid} screenshot ${out}`.quiet();
}

const session = await connectAutomobile({
  repoRoot,
  deviceId: udid,
  socketPath: join(workdir, "daemon.sock"),
  pidFilePath: join(workdir, "daemon.pid"),
});

interface CycleRow {
  cycle: number;
  shotSha: string;
  treeSha: string;
  isFresh: unknown;
  stale: boolean;
}

interface TapCheck {
  success: unknown;
  totalMatches: unknown;
  screenshotChanged: boolean;
  mismatch: boolean; // reported success but nothing changed
  reversedMismatch: boolean; // reported failure but something DID change
  tapInvoked: boolean;
  errorText?: string;
}

// Poll observe until elements.clickable is non-empty (up to maxTries), so a
// still-loading screen (AGENTS.md gotcha 13) or a still-attaching CtrlProxy
// runner right after launchApp isn't mistaken for "genuinely no targets".
async function observeWithTargets(maxTries = 6): Promise<any> {
  let last: unknown;
  for (let i = 0; i < maxTries; i++) {
    const payload = await callToolWithRetry(
      session.client,
      "observe",
      { platform: "ios", deviceId: udid, project: "full" },
      { timeoutMs: 60_000 },
    );
    last = payload;
    const clickable = get(payload, ".elements.clickable");
    if (Array.isArray(clickable) && clickable.length > 0) return payload;
    await sleep(2000);
  }
  return last;
}

async function runChain(): Promise<{ wedged: boolean; wedgeCycle?: number; tapCheck: TapCheck }> {
  console.log("[reset: homeScreen then launchApp Wikipedia, so we start from a known state]");
  await callToolWithRetry(
    session.client,
    "homeScreen",
    { platform: "ios", deviceId: udid },
    { timeoutMs: 30_000 },
  ).catch(() => {});
  await sleep(1500);
  await callToolWithRetry(
    session.client,
    "launchApp",
    { platform: "ios", deviceId: udid, appId: APP_ID },
    { timeoutMs: 60_000 },
  );
  await sleep(3000);

  console.log("[bootstrap: tap first Explore article]");
  await callToolWithRetry(
    session.client,
    "tapOn",
    { platform: "ios", deviceId: udid, selector: { elementId: "Explore Article Cell" } },
    { timeoutMs: 30_000, maxAttempts: 5 },
  ).catch(() => {});
  await sleep(2000);

  let prevShotSha = "";
  let prevTreeSha = "";
  let prevPayload: unknown;
  // Wikipedia's link graph can walk into a sparse page (an infobox-only stub,
  // a redirect) with zero clickable elements near the top of the viewport —
  // that's a dead end for CONTINUING the chain, but it must not throw away
  // the last screen that DID have real targets, which is what the final
  // tapOn check needs regardless of whether the chain fully wedged.
  let lastGoodPayload: unknown;
  const rows: CycleRow[] = [];
  let wedgeCycle: number | undefined;

  const pre = await observeWithTargets();
  const preShot = join(workdir, "pre.png");
  await screenshot(preShot);
  prevShotSha = sha256File(preShot);
  prevTreeSha = sha256Of(get(pre, ".viewHierarchy.hierarchy"));
  prevPayload = pre;
  lastGoodPayload = pre;

  console.log(
    `\n${"cycle".padEnd(6)}${"shot_sha8".padEnd(11)}${"tree_sha8".padEnd(11)}${"isFresh".padEnd(9)}STALE?`,
  );
  for (let c = 1; c <= CYCLES; c++) {
    let target = pickTapTarget(
      prevPayload as { elements?: { clickable?: { text?: string; "resource-id"?: string }[] } },
    );
    if (!target) {
      // may still be mid-load (a WKWebView article can take a few seconds to
      // materialize into the accessibility tree — AGENTS.md gotcha 13)
      console.log(`  cycle ${c}: no target on first look — re-observing for up to 12s before giving up`);
      const retried = await observeWithTargets(6);
      target = pickTapTarget(
        retried as { elements?: { clickable?: { text?: string; "resource-id"?: string }[] } },
      );
      if (!target) {
        console.log(
          `  cycle ${c}: still no clickable target on this page (dead end in the link graph) — stopping cycles, using the last GOOD screen for the tap check`,
        );
        break;
      }
      prevPayload = retried;
    }
    await callToolWithRetry(
      session.client,
      "tapOn",
      { platform: "ios", deviceId: udid, selector: target },
      { timeoutMs: 30_000, maxAttempts: 5 },
    ).catch(() => {});
    const shot = join(workdir, `cycle${c}.png`);
    await screenshot(shot);
    const shotSha = sha256File(shot);
    const payload = await callToolWithRetry(
      session.client,
      "observe",
      { platform: "ios", deviceId: udid, project: "full" },
      { timeoutMs: 60_000 },
    );
    const treeSha = sha256Of(get(payload, ".viewHierarchy.hierarchy"));
    const isFresh = get(payload, ".freshness.isFresh");

    const stale = Boolean(
      prevShotSha && shotSha !== prevShotSha && treeSha === prevTreeSha && isFresh === true,
    );
    console.log(
      `  ${String(c).padEnd(6)}${shotSha.slice(0, 8).padEnd(11)}${treeSha.slice(0, 8).padEnd(11)}${String(isFresh).padEnd(9)}${stale ? "YES" : "no"}`,
    );
    rows.push({ cycle: c, shotSha, treeSha, isFresh, stale });
    if (stale && wedgeCycle === undefined) wedgeCycle = c;

    prevShotSha = shotSha;
    prevTreeSha = treeSha;
    prevPayload = payload;
    const hasTargets =
      Array.isArray(get(payload, ".elements.clickable")) &&
      (get(payload, ".elements.clickable") as unknown[]).length > 0;
    if (hasTargets) lastGoodPayload = payload;
    if (wedgeCycle !== undefined) break;
    await sleep(1500);
  }
  console.log();

  // ---- the tapOn check itself, in whatever state the chain left us ----
  // Uses the WEDGED screen's own payload when the chain froze (that's the
  // whole point of chaining); otherwise falls back to the last screen that
  // actually had targets, rather than a sparse dead-end the loop bailed out
  // of — a dead end in Wikipedia's link graph is not evidence about tapOn.
  const checkBasePayload = wedgeCycle !== undefined ? prevPayload : lastGoodPayload;
  console.log(
    `[tapOn check: firing at a real visible element, ${wedgeCycle ? `WEDGED state (cycle ${wedgeCycle})` : "non-wedged state (chain never froze; using last screen with real targets)"}]`,
  );
  let target = pickTapTarget(
    checkBasePayload as { elements?: { clickable?: { text?: string; "resource-id"?: string }[] } },
  );
  if (!target) {
    // one re-observe retry — the previous screen may still have been
    // mid-load (AGENTS.md gotcha 13) rather than genuinely empty
    console.log("  no target on first look — re-observing for up to 12s before giving up");
    const retryPayload = await observeWithTargets(6);
    target = pickTapTarget(
      retryPayload as { elements?: { clickable?: { text?: string; "resource-id"?: string }[] } },
    );
  }
  const beforeShot = join(workdir, "check-before.png");
  await screenshot(beforeShot);
  const beforeSha = sha256File(beforeShot);

  let success: unknown;
  let totalMatches: unknown;
  let errorText: string | undefined;
  let tapInvoked = false;
  if (target) {
    tapInvoked = true;
    try {
      const tapResult = await callToolWithRetry(
        session.client,
        "tapOn",
        { platform: "ios", deviceId: udid, selector: target },
        { timeoutMs: 30_000, maxAttempts: 3 },
      );
      success = get(tapResult, ".success");
      totalMatches = get(tapResult, ".totalMatches");
    } catch (err) {
      // A THROWN McpError here IS a genuine auto-mobile-reported failure
      // (e.g. "Tap timed out after 5000ms", exactly Issue 1/3's wedge
      // signature) — distinct from our own script failing to find a target,
      // which is handled in the `else` branch below and must NOT count as
      // evidence of anything auto-mobile did.
      errorText = err instanceof Error ? err.message : String(err);
      success = false;
    }
  } else {
    errorText =
      "SCRIPT COULD NOT FIND A CLICKABLE TARGET — no tapOn was invoked; this is not evidence about auto-mobile";
  }
  await sleep(1500);
  const afterShot = join(workdir, "check-after.png");
  await screenshot(afterShot);
  const afterSha = sha256File(afterShot);
  const screenshotChanged = beforeSha !== afterSha && beforeSha !== "" && afterSha !== "";

  console.log(
    `  reported success=${success} totalMatches=${totalMatches}${errorText ? ` error="${errorText}"` : ""}`,
  );
  console.log(
    `  screenshot before=${beforeSha.slice(0, 12)} after=${afterSha.slice(0, 12)} changed=${screenshotChanged}`,
  );

  // Only a check where auto-mobile's tapOn was ACTUALLY invoked counts as
  // evidence — a target-selection failure in THIS script is not a claim
  // about their tool and must read as inconclusive, not a "reproduced".
  const mismatch = tapInvoked && success === true && !screenshotChanged;
  const reversedMismatch = tapInvoked && success === false && screenshotChanged;
  console.log(`  tap actually invoked: ${tapInvoked}`);
  console.log(`  MISMATCH (reported success, nothing changed): ${mismatch}`);
  console.log(`  REVERSED MISMATCH (reported failure, something changed): ${reversedMismatch}`);

  return {
    wedged: wedgeCycle !== undefined,
    wedgeCycle,
    tapCheck: { success, totalMatches, screenshotChanged, mismatch, reversedMismatch, tapInvoked, errorText },
  };
}

const runResult = await runChain();
await session.close();

console.log("\n===================================================================");
console.log(`VERDICT (device ${udid}, app ${APP_ID}, transport: MCP tools/call, chained)`);
console.log("===================================================================");
console.log(
  `  wedge reached: ${runResult.wedged} ${runResult.wedgeCycle ? `(cycle ${runResult.wedgeCycle})` : ""}`,
);
console.log(`  tap actually invoked (valid evidence): ${runResult.tapCheck.tapInvoked}`);
console.log(
  `  tapOn success/effect mismatch: ${runResult.tapCheck.mismatch || runResult.tapCheck.reversedMismatch}`,
);
console.log();

const inconclusive = !runResult.tapCheck.tapInvoked;
const nativeHit = runResult.tapCheck.mismatch || runResult.tapCheck.reversedMismatch;
console.log(
  `Native-usage status: ${
    inconclusive
      ? "INCONCLUSIVE (script could not find a tap target this run — not evidence either way)"
      : nativeHit
        ? "REPRODUCED-NATIVELY"
        : "not reproduced this run — see PRIMARY evidence note"
  }`,
);
console.log(
  "Primary evidence note: the upstream-issues draft's original 3x-in-one-session measurement (two different " +
    "simulators, both the WDA-contended and clean control) remains the primary evidence for this issue regardless " +
    "of this script's outcome — success/effect decoupling was observed in BOTH directions there (false success AND " +
    "a `swipeOn` false failure). This chained script is a single additional, deliberately-induced native-MCP data " +
    "point, honestly reported as flaky if it is: staleness onset is timing-dependent (AGENTS.md gotcha 13 territory) " +
    "and is not guaranteed to reproduce on every run within a fixed cycle budget.",
);

if (inconclusive) {
  console.log("\nINCONCLUSIVE — see primary evidence note above");
  process.exit(2);
} else if (nativeHit) {
  console.log("\nREPRODUCED");
  process.exit(0);
} else {
  console.log("\nNOT REPRODUCED (this run) — see primary evidence note above");
  process.exit(1);
}
