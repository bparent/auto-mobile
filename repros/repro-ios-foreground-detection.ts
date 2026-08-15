#!/usr/bin/env bun
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
//
// repro-ios-foreground-detection.ts — NATIVE-USAGE reproduction of upstream
// Issue 2: a third-party app foregrounded any way OTHER than auto-mobile's
// own `launchApp` (here: `xcrun simctl launch`) is invisible to `observe` —
// `activeWindow.appId` reports `com.apple.springboard` even though the app
// is visibly full-screen, until auto-mobile's own `launchApp` is called.
//
// Driven through the MCP CLIENT path (the way their agent consumers and
// desktop app actually talk to the server): scripts/lib/mcp-automobile-
// client.ts spawns `node_modules/@kaeawc/auto-mobile`'s own dist/src/index.js
// as an MCP stdio server via the official `@modelcontextprotocol/sdk`
// (already a transitive dep of auto-mobile, pinned 1.30.0) and calls
// `observe`/`launchApp` over `tools/call`. `xcrun simctl` is used only for
// the bypass-launch and the proof screenshot — nothing outside MCP + simctl.
//
// ALSO tests the counterfactual the 2026-08-15 direction asked for: does an
// agent that ALWAYS opens apps through auto-mobile's own `launchApp` (i.e.
// never simctl/deep-link/attach-to-already-running) ever hit this at all?
// If the counterfactual run comes back clean every time, this is scoped to
// "attaching to an app already running outside auto-mobile's tracking" —
// narrower than a defect that trips up ordinary MCP-agent usage — and the
// verdict below says so plainly (DOCS-GAP framing) rather than overclaiming.
//
// One MCP session (one daemon) is reused for the whole run — cold CtrlProxy
// attach is 10-15s per fresh daemon, and spinning up a fresh one per phase
// made early revisions of this script mistake "still attaching" for a real
// read (activeWindow.appId momentarily undefined). observeReady() below
// polls past that instead.
//
// Usage:
//   bun scripts/repro-ios-foreground-detection.ts <simulator-udid> [runs] [reads-per-run]
//
import { join } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { $ } from "bun";
import { callToolWithRetry, connectAutomobile, get } from "./lib/mcp-automobile-client.ts";
import { sha256File, sleep } from "./lib/repro-helpers.ts";

const [udid, runsArg, readsArg] = process.argv.slice(2);
if (!udid) {
  console.error("usage: repro-ios-foreground-detection.ts <simulator-udid> [runs] [reads-per-run]");
  process.exit(2);
}
const RUNS = Number(runsArg ?? 2);
const READS = Number(readsArg ?? 5);
const APP_ID = "org.wikimedia.wikipedia";
const repoRoot = join(import.meta.dir, "..");

const workdir = await mkdtemp(join(tmpdir(), "am-ios-foreground-mcp-"));
console.log(`workdir: ${workdir}`);
console.log(`device:  ${udid}`);
console.log(`app:     ${APP_ID}`);
console.log(`runs:    ${RUNS} (reads per run: ${READS})  transport: MCP tools/call (native)`);
console.log();

async function screenshot(udidArg: string, out: string) {
  await $`xcrun simctl io ${udidArg} screenshot ${out}`.quiet();
}

async function observeReady(client: Client, deviceId: string, maxTries = 15): Promise<any> {
  let last: unknown;
  for (let i = 0; i < maxTries; i++) {
    const payload = await callToolWithRetry(
      client,
      "observe",
      { platform: "ios", deviceId, project: "full" },
      { timeoutMs: 60_000 },
    );
    last = payload;
    const herr = get(payload, ".viewHierarchy.hierarchy.error");
    const appId = get(payload, ".activeWindow.appId");
    if (!herr && appId !== undefined) return payload;
    await sleep(1500);
  }
  return last;
}

interface RunResult {
  kind: "defect" | "counterfactual";
  hit: boolean;
  detail: string;
}

const results: RunResult[] = [];

const session = await connectAutomobile({
  repoRoot,
  deviceId: udid,
  socketPath: join(workdir, "daemon.sock"),
  pidFilePath: join(workdir, "daemon.pid"),
});

try {
  for (let runNo = 1; runNo <= RUNS; runNo++) {
    const rd = join(workdir, `run${runNo}`);
    await $`mkdir -p ${rd}`.quiet();

    // ---- phase 1: defect demo (bypass launch) ----
    console.log(`=== run ${runNo}: DEFECT DEMO (bypass launch via simctl) ===`);
    console.log("[reset: terminate app]");
    await $`xcrun simctl terminate ${udid} ${APP_ID}`.quiet().nothrow();
    await sleep(1000);

    console.log(`[bypass: xcrun simctl launch ${APP_ID} — NOT through auto-mobile]`);
    await $`xcrun simctl launch ${udid} ${APP_ID}`.quiet();
    await sleep(3000);

    console.log("[screenshot proof: app is visibly foregrounded]");
    const shot = join(rd, "foreground.png");
    await screenshot(udid, shot);
    console.log(`  screenshot sha=${sha256File(shot).slice(0, 12)}`);

    console.log(`[MCP observe x${READS} — expect activeWindow.appId=com.apple.springboard]`);
    let missCount = 0;
    for (let i = 1; i <= READS; i++) {
      const payload = await observeReady(session.client, udid);
      const appId = get(payload, ".activeWindow.appId");
      console.log(`  read ${i}: activeWindow.appId=${appId}`);
      if (appId === "com.apple.springboard") missCount++;
      await sleep(1000);
    }

    console.log(`[repair: auto-mobile's own MCP launchApp --appId ${APP_ID}]`);
    await callToolWithRetry(
      session.client,
      "launchApp",
      { platform: "ios", deviceId: udid, appId: APP_ID },
      { timeoutMs: 60_000 },
    );
    await sleep(3000);

    const postPayload = await observeReady(session.client, udid);
    const postAppId = get(postPayload, ".activeWindow.appId");
    console.log(`  post-launchApp: activeWindow.appId=${postAppId}`);

    const defectHit = missCount === READS && postAppId === APP_ID;
    console.log(
      `  >>> run ${runNo} defect demo: ${defectHit ? "REPRODUCED" : `partial (${missCount}/${READS} misses, post=${postAppId})`}`,
    );
    console.log();
    results.push({
      kind: "defect",
      hit: defectHit,
      detail: `${missCount}/${READS} springboard misses, repaired=${postAppId === APP_ID}`,
    });

    // ---- phase 2: counterfactual (launchApp-first) ----
    console.log(`=== run ${runNo}: COUNTERFACTUAL (launchApp-first, the intended MCP-agent flow) ===`);
    console.log("[reset: terminate app]");
    await $`xcrun simctl terminate ${udid} ${APP_ID}`.quiet().nothrow();
    await sleep(1000);

    console.log(`[intended flow: MCP launchApp --appId ${APP_ID} FIRST]`);
    await callToolWithRetry(
      session.client,
      "launchApp",
      { platform: "ios", deviceId: udid, appId: APP_ID },
      { timeoutMs: 60_000 },
    );
    await sleep(3000);

    console.log(`[MCP observe x${READS} — expect activeWindow.appId=${APP_ID} every time]`);
    let cfMissCount = 0;
    for (let i = 1; i <= READS; i++) {
      const payload = await observeReady(session.client, udid);
      const appId = get(payload, ".activeWindow.appId");
      console.log(`  read ${i}: activeWindow.appId=${appId}`);
      if (appId !== APP_ID) cfMissCount++;
      await sleep(1000);
    }

    const clean = cfMissCount === 0;
    console.log(
      `  >>> run ${runNo} counterfactual: ${clean ? "CLEAN (launchApp-first never mis-reported)" : `${cfMissCount}/${READS} unexpected misses`}`,
    );
    console.log();
    results.push({
      kind: "counterfactual",
      hit: clean,
      detail: `${cfMissCount}/${READS} misses under launchApp-first`,
    });
  }
} finally {
  await session.close();
}

const defectRuns = results.filter((r) => r.kind === "defect");
const counterfactualRuns = results.filter((r) => r.kind === "counterfactual");
const defectHits = defectRuns.filter((r) => r.hit).length;
const counterfactualClean = counterfactualRuns.filter((r) => r.hit).length;

console.log("===================================================================");
console.log(`VERDICT TABLE (${RUNS} run(s), device ${udid}, app ${APP_ID}, transport: MCP tools/call)`);
console.log("===================================================================");
for (const r of results) console.log(`  ${r.kind}: ${r.hit ? "HIT" : "MISS"} — ${r.detail}`);
console.log();
console.log(
  `  defect demo:     ${defectHits}/${defectRuns.length} runs reproduced (bypass-launch + observe reads springboard)`,
);
console.log(
  `  counterfactual:  ${counterfactualClean}/${counterfactualRuns.length} runs stayed clean under launchApp-first`,
);
console.log();
console.log(
  `Native-usage status: ${defectHits > 0 ? "REPRODUCED-NATIVELY" : "WITHHOLD (not reproduced over MCP)"}`,
);
if (defectHits > 0 && counterfactualClean === counterfactualRuns.length) {
  console.log(
    "Filing recommendation: DOCS-GAP, not a hard defect — the intended launchApp-first MCP flow " +
      "never mis-reports. The failure is scoped to attaching to (or a third party foregrounding) an " +
      "app auto-mobile did not itself launch, e.g. resuming a session, a deep link, or a system gesture. " +
      "Real MCP-agent risk still exists there and is worth documenting, but it is not a defect in the " +
      "primary, intended usage pattern.",
  );
} else if (defectHits > 0) {
  console.log(
    "Filing recommendation: defect — reproduced natively AND the counterfactual did not fully clear it.",
  );
} else {
  console.log("Filing recommendation: WITHHOLD — could not reproduce over the native MCP path in this run.");
}

if (defectHits === defectRuns.length && defectRuns.length > 0) {
  console.log("\nREPRODUCED");
  process.exit(0);
} else if (defectHits > 0) {
  console.log(`\nREPRODUCED (flaky: ${defectHits}/${defectRuns.length})`);
  process.exit(0);
} else {
  console.log("\nNOT REPRODUCED");
  process.exit(1);
}
