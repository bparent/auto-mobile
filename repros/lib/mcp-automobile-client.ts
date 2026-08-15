// mcp-automobile-client.ts — a thin, generic MCP stdio client wrapper for the
// upstream-repro scripts. This is NOT shakeout code in the sense AGENTS.md
// warns about (no device.ts, no nav, no corpus) — it is the official
// `@modelcontextprotocol/sdk` (already a transitive dependency of
// `@kaeawc/auto-mobile` itself, pinned 1.30.0) driving their server exactly
// the way any MCP client — Claude Desktop, Claude Code, a custom agent — must:
// spawn the server over stdio, `initialize`, then `tools/call`. Nothing here
// talks to `adb`/`simctl` directly except where a script needs ground truth
// (a screenshot, a process kill) outside what MCP exposes.
//
// Per the 2026-08-15 direction change: upstream repros must demonstrate each
// bug through this path, not through `--cli`, because `--cli` is a second,
// separate entrypoint auto-mobile ships and a defect only reachable there
// would not be a defect an MCP-driven agent (their actual target consumer)
// ever hits.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

export interface AutomobileMcpSession {
  client: Client;
  transport: StdioClientTransport;
  close(): Promise<void>;
}

export interface ConnectOptions {
  repoRoot: string;
  deviceId?: string;
  socketPath?: string;
  pidFilePath?: string;
  lockFilePath?: string;
  extraEnv?: Record<string, string>;
  /** ms to wait for the initialize handshake (daemon startup can take 15-50s). */
  handshakeTimeoutMs?: number;
}

/**
 * Connects to the local @kaeawc/auto-mobile MCP server over stdio, exactly as
 * scripts/headtohead.ts's arm-A wiring does for a `claude -p` MCP client:
 * device pinned via AUTOMOBILE_DEVICE_ID env (the `device` tool PARAMETER is a
 * daemon-session label and errors without an active session), and a generous
 * handshake timeout because server startup restarts the backend daemon.
 */
export async function connectAutomobile(opts: ConnectOptions): Promise<AutomobileMcpSession> {
  // AUTOMOBILE_MCP_ENTRY overrides entirely (e.g. when running these scripts
  // FROM the auto-mobile source repo itself, after `bun install && bun run
  // build`, set it to `<repo>/dist/src/index.js`). Absent that, default to
  // the npm-consumer layout (as in the repo these scripts were authored
  // against, where @kaeawc/auto-mobile is an installed dependency).
  const entry =
    process.env.AUTOMOBILE_MCP_ENTRY ??
    join(opts.repoRoot, "node_modules/@kaeawc/auto-mobile/dist/src/index.js");
  const env: Record<string, string> = {
    HOME: process.env.HOME ?? "",
    PATH: process.env.PATH ?? "",
    ANDROID_HOME: process.env.ANDROID_HOME ?? "",
    NO_COLOR: "1",
    ...(opts.deviceId ? { AUTOMOBILE_DEVICE_ID: opts.deviceId } : {}),
    ...(opts.socketPath ? { AUTOMOBILE_DAEMON_SOCKET_PATH: opts.socketPath } : {}),
    ...(opts.pidFilePath ? { AUTOMOBILE_DAEMON_PID_FILE_PATH: opts.pidFilePath } : {}),
    ...(opts.lockFilePath ? { AUTOMOBILE_DAEMON_LOCK_FILE_PATH: opts.lockFilePath } : {}),
    ...opts.extraEnv,
  };

  const transport = new StdioClientTransport({
    command: "bun",
    args: [entry],
    env,
    stderr: "pipe",
  });
  const client = new Client({ name: "upstream-repro-mcp-client", version: "1.0.0" });
  await client.connect(transport, { timeout: opts.handshakeTimeoutMs ?? 180_000 });

  return {
    client,
    transport,
    async close() {
      try {
        await client.close();
      } catch {
        // best-effort; the subprocess may already be gone (e.g. SIGTERM'd by
        // a sibling daemon-kill, which is exactly what repro-daemon-sibling-
        // kill.sh is checking for)
      }
    },
  };
}

/**
 * Normalizes a CallToolResult into a plain JS object the way any MCP client
 * consuming this server must: text content is JSON-encoded, and a payload
 * past roughly a screenful spills to {"artifact":{"path":...}} instead of
 * inlining (AGENTS.md gotcha 1, confirmed present on this exact MCP path in
 * docs/research/2026-08-15-raw-automobile-vs-shakeout.md's wiring-friction
 * note 5) — follow the pointer or silently read nothing back.
 */
export function extractPayload(result: any): any {
  let payload = result?.structuredContent;
  if (payload === undefined && result?.content?.[0]?.text) {
    try {
      payload = JSON.parse(result.content[0].text);
    } catch {
      payload = result.content[0].text;
    }
  }
  if (payload === undefined) payload = result;
  // Some responses (seen live, transiently, on a still-warming daemon) come
  // back double-JSON-encoded — a string that itself parses to a string.
  // Unwrap until it stops being a JSON-encoded string or fails to parse.
  for (let i = 0; i < 3 && typeof payload === "string"; i++) {
    try {
      const next = JSON.parse(payload);
      if (next === payload) break;
      payload = next;
    } catch {
      break;
    }
  }
  if (payload?.artifact?.path) {
    try {
      payload = JSON.parse(readFileSync(payload.artifact.path, "utf8"));
    } catch {
      // leave the pointer in place; caller will see artifact.path and can report it
    }
  }
  return payload;
}

export async function callTool(
  client: Client,
  name: string,
  args: Record<string, unknown>,
  timeoutMs = 180_000,
): Promise<any> {
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout: timeoutMs });
  return extractPayload(result);
}

/**
 * `callTool` retried across the daemon-not-ready window. Confirmed live
 * (2026-08-15, this repo): a fresh MCP server process answers even
 * `tools/list` with `MCP error -32603: Failed to start within 10000ms` for
 * the first tens of seconds while it spawns/attaches the backend daemon —
 * the server enforces that 10s daemon-boot timeout on EVERY call, not just
 * once at connect time, so a single client-level handshake timeout does not
 * cover it. Same shape as scripts/repro-ios-staleness.sh's `am_cli` retry
 * loop, ported to the MCP transport.
 */
export async function callToolWithRetry(
  client: Client,
  name: string,
  args: Record<string, unknown>,
  opts: { timeoutMs?: number; maxAttempts?: number; retryDelayMs?: number } = {},
): Promise<any> {
  const { timeoutMs = 180_000, maxAttempts = 20, retryDelayMs = 3000 } = opts;
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await callTool(client, name, args, timeoutMs);
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      const isStartupRace =
        /Daemon failed to start|daemon.*not ready|Failed to list tools from daemon|Daemon socket not found|Daemon became unavailable|Connection closed/i.test(
          msg,
        );
      if (!isStartupRace || attempt === maxAttempts) throw err;
      await new Promise((r) => setTimeout(r, retryDelayMs));
    }
  }
  throw lastErr;
}

export function get(payload: unknown, path: string): unknown {
  try {
    // Explicit-parameter Function constructor rather than bare `eval` — the
    // path expression (e.g. ".activeWindow.appId") is evaluated against the
    // ARGUMENT, not a closure-captured name, so it can't silently break if
    // this function is ever renamed/refactored (a bare `eval("payload"+p)`
    // referencing an outer-scope identifier by name did exactly that once
    // during authoring, when an auto-formatter's unused-parameter fix
    // renamed the parameter and the eval kept referring to the old name).
    return new Function("payload", `return (payload)${path}`)(payload) as any;
  } catch {
    return undefined;
  }
}
