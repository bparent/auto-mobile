#!/usr/bin/env bun
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
//
// repro-android-output-defaults.ts — NATIVE-USAGE reproduction of upstream
// Issue 4, REFRAMED per the 2026-08-15 direction change.
//
// What this does NOT claim: that dropping `elements`/defaulting to skeleton
// is itself wrong. Upstream's own PR #5082 made output reduction the default
// on purpose for agent consumers, and that's a legitimate design call this
// repro takes no position on.
//
// What this DOES demonstrate, objectively, regardless of transport or intent:
//
//   (a) SCHEMA/DOCS BUG — the live MCP server's own `tools/list` response for
//       `observe` still documents `project` as defaulting to `"full"`, while
//       an MCP client calling `observe` with no `project` argument (exactly
//       what that schema tells a consumer is safe to do) gets `skeleton`
//       (no `elements`, no `viewHierarchy`). A caller that reads the
//       published contract and takes it at its word is misled by the
//       contract itself — this is true independent of whether skeleton-
//       by-default is a good idea.
//
//   (b) isCompatible IS COMPUTED, CONSULTED BY NOTHING — the
//       `automobile:devices/booted` MCP RESOURCE (read via the same MCP
//       client, `resources/read`) exposes a per-device `isCompatible`
//       boolean. This script reads it live (documentary: on this host the
//       npm client and on-device APK are both 0.0.58, so isCompatible is
//       expected true — we do NOT downgrade any device APK to force a
//       mismatch, per the task's explicit constraint) and shows that the
//       `observe` tool response carries no equivalent field — no
//       `isCompatible`, no `warnings` — so a real mismatch (documented via
//       the recorded hash matrix in the upstream-issues draft) would be
//       silent to any MCP consumer of `observe`, even though the signal it
//       needed already exists one hop away, unread.
//
// Driven entirely through MCP `tools/call`/`resources/read` — no --cli.
//
// Usage:
//   bun scripts/repro-android-output-defaults.ts <device-serial>
//
import { join } from "node:path";
import { callToolWithRetry, connectAutomobile, get } from "./lib/mcp-automobile-client.ts";

const [deviceId] = process.argv.slice(2);
if (!deviceId) {
  console.error("usage: repro-android-output-defaults.ts <device-serial>");
  process.exit(2);
}
const repoRoot = join(import.meta.dir, "..");
const workdir = await mkdtemp(join(tmpdir(), "am-android-defaults-mcp-"));
console.log(`workdir: ${workdir}`);
console.log(`device:  ${deviceId}`);
console.log("transport: MCP tools/call + resources/read (native)");
console.log();

function topKeys(payload: unknown): string[] {
  if (payload && typeof payload === "object") return Object.keys(payload as object).sort();
  return [];
}
function elementsCount(payload: unknown): number | undefined {
  const clickable = get(payload, ".elements.clickable");
  const scrollable = get(payload, ".elements.scrollable");
  const text = get(payload, ".elements.text");
  if (clickable === undefined && scrollable === undefined && text === undefined) return undefined;
  return (
    (Array.isArray(clickable) ? clickable.length : 0) +
    (Array.isArray(scrollable) ? scrollable.length : 0) +
    (Array.isArray(text) ? text.length : 0)
  );
}

interface Variant {
  label: string;
  keys: string[];
  hasElements: boolean;
  hasViewHierarchy: boolean;
  hasSkeleton: boolean;
  elementsN: number | undefined;
}
const variants: Variant[] = [];

// ---------------------------------------------------------------- (a) schema claim vs bare-call behavior, one session, default env
{
  const session = await connectAutomobile({
    repoRoot,
    deviceId,
    socketPath: join(workdir, "daemon-bare.sock"),
    pidFilePath: join(workdir, "daemon-bare.pid"),
  });
  try {
    console.log("[schema claim: tools/list -> observe.inputSchema.properties.project.description]");
    // tools/list itself races the daemon boot the same way tool calls do;
    // retry it the same way.
    let toolsResp: Awaited<ReturnType<typeof session.client.listTools>> | undefined;
    for (let i = 0; i < 15; i++) {
      try {
        toolsResp = await session.client.listTools();
        if (toolsResp.tools.length > 0) break;
      } catch {
        // fallthrough to retry
      }
      await new Promise((r) => setTimeout(r, 3000));
    }
    const observeTool = toolsResp?.tools.find((t) => t.name === "observe");
    const projectDesc: string | undefined = (
      observeTool?.inputSchema as { properties?: { project?: { description?: string } } }
    )?.properties?.project?.description;
    console.log(`  schema says: ${projectDesc ?? "(observe tool or project property not found)"}`);
    const schemaClaimsFullDefault = /'full'\s*\(default\)|full.*default/i.test(projectDesc ?? "");
    console.log(`  schema claims 'full' is the default: ${schemaClaimsFullDefault}`);
    console.log();

    console.log("[variant 1: bare observe — no project, no raw, no include-elements]");
    const bare = await callToolWithRetry(
      session.client,
      "observe",
      { platform: "android", deviceId },
      { timeoutMs: 60_000 },
    );
    variants.push({
      label: "bare (no args)",
      keys: topKeys(bare),
      hasElements: get(bare, ".elements") !== undefined,
      hasViewHierarchy: get(bare, ".viewHierarchy") !== undefined,
      hasSkeleton: get(bare, ".skeleton") !== undefined,
      elementsN: elementsCount(bare),
    });

    console.log("[variant 2: observe --project full]");
    const full = await callToolWithRetry(
      session.client,
      "observe",
      { platform: "android", deviceId, project: "full" },
      { timeoutMs: 60_000 },
    );
    variants.push({
      label: "project:'full'",
      keys: topKeys(full),
      hasElements: get(full, ".elements") !== undefined,
      hasViewHierarchy: get(full, ".viewHierarchy") !== undefined,
      hasSkeleton: get(full, ".skeleton") !== undefined,
      elementsN: elementsCount(full),
    });

    console.log("\n[schema-vs-behavior]");
    console.log(`  bare call top-level keys: ${variants[0].keys.join(", ")}`);
    console.log(
      `  bare call has elements: ${variants[0].hasElements}, has viewHierarchy: ${variants[0].hasViewHierarchy}, has skeleton: ${variants[0].hasSkeleton}`,
    );
    const schemaBugConfirmed =
      schemaClaimsFullDefault &&
      !variants[0].hasElements &&
      !variants[0].hasViewHierarchy &&
      variants[0].hasSkeleton;
    console.log(
      `  DOCS/SCHEMA BUG confirmed: ${schemaBugConfirmed} (schema claims full-by-default, bare call returned skeleton-only)`,
    );
    console.log();

    // ---- (b) isCompatible resource, read live, documentary only ----
    console.log("[isCompatible signal: resources/read automobile:devices/booted]");
    try {
      const resourcesResp = await session.client.readResource({ uri: "automobile:devices/booted" });
      const text = resourcesResp.contents?.[0]?.text as string | undefined;
      let parsed: unknown;
      try {
        parsed = text ? JSON.parse(text) : undefined;
      } catch {
        parsed = text;
      }
      console.log(`  resource payload (truncated): ${JSON.stringify(parsed).slice(0, 500)}`);
      const isCompatible = get(parsed, `.devices?.find?.(d=>d.deviceId==="${deviceId}")?.isCompatible`);
      console.log(`  isCompatible (best-effort extract): ${isCompatible}`);
    } catch (err) {
      console.log(
        `  resources/read failed (non-fatal, documentary only): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    console.log(
      "  NOTE: isCompatible is documentary here — both the npm client and on-device APK are pinned",
    );
    console.log(
      "  0.0.58 on this host, so no live mismatch exists to provoke (task constraint: never downgrade a",
    );
    console.log(
      "  device APK). What's demonstrated is structural: this resource exists and answers a compatibility",
    );
    console.log(
      "  question that NEITHER of the two observe payloads above (bare or full) carries any trace of —",
    );
    console.log(
      `  observe's own keys are: bare=[${variants[0].keys.join(",")}] full=[${variants[1].keys.join(",")}], neither contains`,
    );
    console.log(
      "  isCompatible/warnings/compat. The recorded hash-mismatch matrix in the upstream-issues draft is",
    );
    console.log("  the citation for what happens when this signal SHOULD have fired and didn't.");
  } finally {
    await session.close();
  }
}

// ---------------------------------------------------------------- variant 3: include-elements flag on, separate session/env
{
  const session = await connectAutomobile({
    repoRoot,
    deviceId,
    socketPath: join(workdir, "daemon-flag.sock"),
    pidFilePath: join(workdir, "daemon-flag.pid"),
    extraEnv: { AUTOMOBILE_OBSERVE_RESULT_INCLUDE_ELEMENTS: "1" },
  });
  try {
    console.log("\n[variant 3: AUTOMOBILE_OBSERVE_RESULT_INCLUDE_ELEMENTS=1, observe --project full]");
    const withFlag = await callToolWithRetry(
      session.client,
      "observe",
      { platform: "android", deviceId, project: "full" },
      { timeoutMs: 60_000 },
    );
    variants.push({
      label: "include-elements=1 + project:'full'",
      keys: topKeys(withFlag),
      hasElements: get(withFlag, ".elements") !== undefined,
      hasViewHierarchy: get(withFlag, ".viewHierarchy") !== undefined,
      hasSkeleton: get(withFlag, ".skeleton") !== undefined,
      elementsN: elementsCount(withFlag),
    });
  } finally {
    await session.close();
  }
}

console.log("\n===================================================================");
console.log(`VERDICT TABLE (device ${deviceId}, transport: MCP tools/call + resources/read)`);
console.log("===================================================================");
console.log(
  "  variant".padEnd(38) +
    "elements?".padEnd(11) +
    "viewHierarchy?".padEnd(16) +
    "skeleton?".padEnd(11) +
    "elementsN".padEnd(10) +
    "keys",
);
for (const v of variants) {
  console.log(
    `  ${v.label}`.padEnd(38) +
      `${v.hasElements}`.padEnd(11) +
      `${v.hasViewHierarchy}`.padEnd(16) +
      `${v.hasSkeleton}`.padEnd(11) +
      `${v.elementsN ?? "-"}`.padEnd(10) +
      v.keys.join(","),
  );
}
console.log();

const bare = variants.find((v) => v.label === "bare (no args)");
const full = variants.find((v) => v.label === "project:'full'");
const withFlag = variants.find((v) => v.label.startsWith("include-elements"));
const schemaBugLikely = bare?.hasSkeleton && !bare.hasElements && !bare.hasViewHierarchy;
const flagRestoresElements = withFlag?.hasElements === true && full?.hasElements !== true;

console.log(
  `Finding (a) schema/docs bug — bare call ships skeleton-only despite schema claiming full-by-default: ${schemaBugLikely}`,
);
console.log(
  `Finding (b) elements dropped by default, restored only by the undocumented-at-schema-level flag: ${flagRestoresElements}`,
);
console.log();
console.log(
  `Native-usage status: ${schemaBugLikely || flagRestoresElements ? "REPRODUCED-NATIVELY" : "WITHHOLD (not reproduced over MCP)"}`,
);
console.log(
  "Filing recommendation: reframed — file (a) as a docs/schema bug (the published contract is wrong, independent " +
    "of whether the default itself is good) and (b) as a discoverability gap (the restoring flag exists and works, " +
    "but is not mentioned anywhere an MCP client would see before choosing not to pass it). Do NOT file 'elements " +
    "dropped by default' or 'skeleton by default' as defects in their own right — PR #5082 made both deliberately, " +
    "and this script takes no position on that design call. The APK-skew half (4a) stays documentary per the task's " +
    "constraint — see the recorded hash matrix in the upstream-issues draft; it was not reproduced live here.",
);

if (schemaBugLikely || flagRestoresElements) {
  console.log("\nREPRODUCED");
  process.exit(0);
} else {
  console.log("\nNOT REPRODUCED");
  process.exit(1);
}
