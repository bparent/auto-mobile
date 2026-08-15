// repro-helpers.ts — small, generic, platform-neutral helpers shared by the
// upstream-repro scripts. Nothing here is shakeout's device.ts/nav — it's
// screenshot/hash/pick-a-tap-target utility code any repro script would need
// regardless of which library it's driving.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { $ } from "bun";

export async function screenshotIos(udid: string, outPath: string): Promise<void> {
  await $`xcrun simctl io ${udid} screenshot ${outPath}`.quiet();
}

export async function screenshotAndroid(deviceId: string, outPath: string): Promise<void> {
  const remote = "/sdcard/repro-screenshot.png";
  await $`adb -s ${deviceId} shell screencap -p ${remote}`.quiet();
  await $`adb -s ${deviceId} pull ${remote} ${outPath}`.quiet();
  await $`adb -s ${deviceId} shell rm -f ${remote}`.quiet();
}

export function sha256File(path: string): string {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return "";
  }
}

export function sha256Of(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(value ?? null))
    .digest("hex");
}

export function nowMs(): number {
  return Date.now();
}

/** True if a process with this pid is alive (per POSIX kill -0 semantics). */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export interface ClickableElement {
  text?: string;
  "resource-id"?: string;
  [key: string]: unknown;
}

/**
 * Pick a real, non-chrome tap target out of an observe payload's
 * elements.clickable[]. Mirrors scripts/repro-ios-staleness.sh's
 * pick_tap_target so all repro scripts favor in-content links over nav
 * chrome (tapping chrome tends to dead-end the flow one step early).
 */
export function pickTapTarget(payload: {
  elements?: { clickable?: ClickableElement[] };
}): { text: string } | { elementId: string } | undefined {
  const clickable = payload?.elements?.clickable ?? [];
  const chromeIds =
    /^(Tabs Button|profile-button|Root Tab .*|.*Tab Button|tabbar-.*|BackButton|Article Home Button|Article Search Button|magnifyingglass|Search Tab Button)$/;
  const chromeText =
    /^(Tabs|Profile|Search|Explore|Places|Saved|Activity|Edit section|Expand table|overflow)$/i;
  const isContent = (el: ClickableElement) => {
    const id = el["resource-id"] ?? "";
    const text = (el.text ?? "").trim();
    if (chromeIds.test(id)) return false;
    if (text && chromeText.test(text)) return false;
    return true;
  };
  for (const el of clickable) {
    const text = (el.text ?? "").trim();
    if (isContent(el) && text.length > 0 && text.length < 40) return { text };
  }
  for (const el of clickable) {
    if (isContent(el) && el["resource-id"]) return { elementId: el["resource-id"] as string };
  }
  for (const el of clickable) {
    const text = (el.text ?? "").trim();
    if (text.length > 0 && text.length < 40) return { text };
    if (el["resource-id"]) return { elementId: el["resource-id"] as string };
  }
  return undefined;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
