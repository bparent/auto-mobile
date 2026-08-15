#!/usr/bin/env bun
import { mkdtemp, readdir, readFile, stat } from "node:fs/promises";
//
// repro-daemon-sibling-kill.ts — NATIVE-USAGE reproduction of upstream
// Issue 5: starting a SECOND auto-mobile MCP server/daemon on the same host,
// with a completely DIFFERENT AUTOMOBILE_DAEMON_SOCKET_PATH and
// AUTOMOBILE_DAEMON_PID_FILE_PATH, SIGTERMs the FIRST daemon anyway — socket
// isolation does not isolate, because the "stop other daemons" scan walks
// the process table by command line, not by socket path.
//
// This was ALSO caught live and unscripted during
// docs/research/2026-08-15-raw-automobile-vs-shakeout.md's head-to-head run
// (wiring-friction note 4: "a concurrent agent on this machine running its
// own (0.0.58) build... the two launchers killed each other in a loop and
// one raw cell hung 30 minutes"). That native incident is PRIMARY evidence;
// this script is a deliberate, minimal, repeatable trigger for the same
// mechanism — two MCP clients (the SDK, the same transport a real agent
// uses), two isolated socket/pid paths, one host.
//
// Driven entirely through MCP tools/call (each session's first `observe`
// forces its own daemon to spawn) — no --cli.
//
// Usage:
//   bun scripts/repro-daemon-sibling-kill.ts <device-serial> [runs]
//
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { callToolWithRetry, connectAutomobile } from "./lib/mcp-automobile-client.ts";
import { pidAlive, sleep } from "./lib/repro-helpers.ts";

const [deviceId, runsArg] = process.argv.slice(2);
if (!deviceId) {
  console.error("usage: repro-daemon-sibling-kill.ts <device-serial> [runs]");
  process.exit(2);
}
const RUNS = Number(runsArg ?? 2);
const repoRoot = join(import.meta.dir, "..");
const workdir = await mkdtemp(join(tmpdir(), "am-daemon-kill-"));
console.log(`workdir: ${workdir}`);
console.log(`device:  ${deviceId}`);
console.log(`runs:    ${RUNS}  transport: MCP tools/call (native, two isolated sessions)`);
console.log();

// The daemon's own pid file is a JSON blob ({"pid":..., "socketPath":...,
// "port":..., "version":..., ...}), not a bare number — confirmed live
// (2026-08-15) after the first version of this script mis-parsed it.
async function readPidFile(path: string): Promise<number | undefined> {
  try {
    const raw = (await readFile(path, "utf8")).trim();
    try {
      const parsed = JSON.parse(raw) as { pid?: number };
      if (typeof parsed.pid === "number" && parsed.pid > 0) return parsed.pid;
    } catch {
      // fall through to bare-number parse for forward/backward compat
    }
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  } catch {
    return undefined;
  }
}

// Most-recently-written daemon-launch log, as a best-effort trace of the
// "Stopping all other daemons..." message (path is printed by the server on
// a startup failure, but succeeds silently on a normal start — so we grep
// the logs directory directly rather than depend on an error message).
async function latestDaemonLogsContaining(needle: string, sinceMs: number): Promise<string[]> {
  const logsDir = join(homedir(), ".auto-mobile", "logs");
  const hits: string[] = [];
  try {
    const files = await readdir(logsDir);
    for (const f of files) {
      if (!f.startsWith("daemon-launch-")) continue;
      const full = join(logsDir, f);
      const st = await stat(full).catch(() => undefined);
      if (!st || st.mtimeMs < sinceMs) continue;
      const content = await readFile(full, "utf8").catch(() => "");
      if (content.includes(needle)) hits.push(full);
    }
  } catch {
    // logs dir may not exist yet on a very first run
  }
  return hits;
}

interface RunResult {
  hit: boolean;
  detail: string;
}
const results: RunResult[] = [];

// A pre-existing default-path daemon from an earlier command on this host
// would let session A silently "connect to what's already there" instead of
// spawning its own isolated-path daemon at all (confirmed live: a leftover
// daemon from an earlier script produced NO a.pid file whatsoever — A never
// took the spawn path). Force a clean slate so each run's session A is
// actually forced to spawn fresh under its own isolated path.
async function killAllRepoDaemons(label: string) {
  const { execSync } = await import("node:child_process");
  let psOut = "";
  try {
    psOut = execSync("ps aux", { encoding: "utf8" });
  } catch {}
  const pids = psOut
    .split("\n")
    .filter((l) => l.includes("auto-mobile") && l.includes("--daemon-mode") && l.includes(repoRoot))
    .map((l) => Number(l.trim().split(/\s+/)[1]))
    .filter((n) => Number.isFinite(n));
  if (pids.length)
    console.log(`[${label}] killing ${pids.length} pre-existing daemon(s): ${pids.join(", ")}`);
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
  }
  if (pids.length) await sleep(1500);
}

for (let runNo = 1; runNo <= RUNS; runNo++) {
  await killAllRepoDaemons(`run ${runNo} pre-flight`);
  console.log(`=== run ${runNo} ===`);
  const rd = join(workdir, `run${runNo}`);
  const startedAt = Date.now();

  const sessionA = await connectAutomobile({
    repoRoot,
    deviceId,
    socketPath: join(rd, "a.sock"),
    pidFilePath: join(rd, "a.pid"),
  });
  console.log("[A] connecting + forcing daemon A to spawn (first observe)");
  await callToolWithRetry(
    sessionA.client,
    "observe",
    { platform: "android", deviceId, project: "skeleton" },
    { timeoutMs: 60_000 },
  );
  await sleep(1500);
  const pidA = await readPidFile(join(rd, "a.pid"));
  console.log(
    `[A] daemon A pid (from pid file): ${pidA ?? "unknown"} alive=${pidA ? pidAlive(pidA) : "n/a"}`,
  );

  const sessionB = await connectAutomobile({
    repoRoot,
    deviceId,
    socketPath: join(rd, "b.sock"),
    pidFilePath: join(rd, "b.pid"),
  });
  console.log("[B] connecting + forcing daemon B to spawn (DIFFERENT socket/pid path)");
  let bStartError: string | undefined;
  try {
    await callToolWithRetry(
      sessionB.client,
      "observe",
      { platform: "android", deviceId, project: "skeleton" },
      { timeoutMs: 60_000 },
    );
  } catch (err) {
    bStartError = err instanceof Error ? err.message : String(err);
    console.log(`[B] start raised: ${bStartError}`);
  }
  await sleep(1500);
  const pidB = await readPidFile(join(rd, "b.pid"));
  console.log(
    `[B] daemon B pid (from pid file): ${pidB ?? "unknown"} alive=${pidB ? pidAlive(pidB) : "n/a"}`,
  );

  const aStillAlive = pidA ? pidAlive(pidA) : undefined;
  console.log(`[check] daemon A (${pidA}) still alive after B started: ${aStillAlive}`);

  console.log("[check] can session A still make a tool call?");
  let aCallOk = true;
  let aCallError = "";
  try {
    await callToolWithRetry(
      sessionA.client,
      "observe",
      { platform: "android", deviceId, project: "skeleton" },
      { timeoutMs: 15_000, maxAttempts: 3, retryDelayMs: 1000 },
    );
  } catch (err) {
    aCallOk = false;
    aCallError = err instanceof Error ? err.message : String(err);
  }
  console.log(`  session A tool call after B started: ${aCallOk ? "still works" : `FAILED — ${aCallError}`}`);

  const logHits = await latestDaemonLogsContaining("Stopping all other daemons", startedAt - 5000);
  console.log(
    `[evidence] daemon-launch logs mentioning "Stopping all other daemons" since this run started: ${logHits.length}`,
  );
  for (const h of logHits.slice(-2)) console.log(`  ${h}`);

  const killedByIsolatedSibling = aStillAlive === false || !aCallOk;
  console.log(
    `  >>> run ${runNo}: ${killedByIsolatedSibling ? "REPRODUCED (socket/pid isolation did NOT prevent the kill)" : "not reproduced (A survived B's start)"}`,
  );
  console.log();
  results.push({
    hit: killedByIsolatedSibling,
    detail: `pidA=${pidA} aliveAfterB=${aStillAlive} aCallOk=${aCallOk} logHits=${logHits.length}`,
  });

  await sessionA.close().catch(() => {});
  await sessionB.close().catch(() => {});
  // best-effort: make sure nothing from this run lingers before the next one
  if (pidA && pidAlive(pidA)) {
    try {
      process.kill(pidA, "SIGTERM");
    } catch {}
  }
  if (pidB && pidAlive(pidB)) {
    try {
      process.kill(pidB, "SIGTERM");
    } catch {}
  }
  await sleep(1000);
}

console.log("===================================================================");
console.log(
  `VERDICT TABLE (${RUNS} run(s), device ${deviceId}, transport: MCP tools/call, two isolated sessions)`,
);
console.log("===================================================================");
let hits = 0;
results.forEach((r, i) => {
  console.log(`  run ${i + 1}: ${r.hit ? "HIT" : "MISS"} — ${r.detail}`);
  if (r.hit) hits++;
});
console.log();
console.log(`  reliability: ${hits}/${RUNS} runs reproduced the defect`);
console.log();
console.log(
  "Native-usage status: " +
    (hits > 0 ? "REPRODUCED-NATIVELY" : "equivalent-by-shared-code (see primary native evidence below)"),
);
console.log(
  "Primary native evidence (independent of this script): docs/research/2026-08-15-raw-automobile-vs-shakeout.md, " +
    "wiring-friction note 4 — a concurrent agent's own 0.0.58 build fought this repo's daemon in a live head-to-head " +
    "run, killing each other in a loop and hanging one MCP handshake for 30 minutes. This script is CLI/MCP-level " +
    "corroboration of the same process-table-scan mechanism, deliberately triggered and minimized.",
);
console.log();

// -------------------------------------------------------------- cleanup
console.log("[cleanup] leaving exactly one healthy daemon at the pinned version...");
const { execSync } = await import("node:child_process");
let psOut = "";
try {
  psOut = execSync("ps aux", { encoding: "utf8" });
} catch {}
const daemonLines = psOut
  .split("\n")
  .filter((l) => l.includes("auto-mobile") && l.includes("--daemon-mode") && l.includes(repoRoot));
const pids = daemonLines
  .map((l) => l.trim().split(/\s+/)[1])
  .filter(Boolean)
  .map(Number)
  .filter((n) => Number.isFinite(n));
console.log(
  `  found ${pids.length} live daemon(s) from THIS repo's node_modules: ${pids.join(", ") || "(none)"}`,
);
for (const pid of pids) {
  try {
    process.kill(pid, "SIGTERM");
    console.log(`  SIGTERM'd stray daemon pid ${pid}`);
  } catch {}
}
await sleep(1500);

// Spin up exactly one clean, default-path daemon and prove it's healthy.
const cleanupSession = await connectAutomobile({ repoRoot, deviceId });
try {
  const payload = await callToolWithRetry(
    cleanupSession.client,
    "observe",
    { platform: "android", deviceId, project: "skeleton" },
    { timeoutMs: 60_000 },
  );
  const ok = payload !== undefined;
  console.log(`  final default-path daemon observe: ${ok ? "OK" : "FAILED"}`);
} finally {
  // leave this one running — it's the canonical single daemon this host should have
}

if (hits === RUNS && RUNS > 0) {
  console.log("\nREPRODUCED");
  process.exit(0);
} else if (hits > 0) {
  console.log(`\nREPRODUCED (flaky: ${hits}/${RUNS})`);
  process.exit(0);
} else {
  console.log("\nNOT REPRODUCED (see primary native evidence cited above)");
  process.exit(1);
}
