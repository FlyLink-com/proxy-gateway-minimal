// Node rate agent step (配速 B 批, 2026-12-30).
//
// Runs inside the skeleton agent's 1-minute cycle: pull desired
// policy (rate.read), hand it to the root helper over stdin,
// receipt the helper's readback (rate.receipt.write). Every
// round receipts every saved row (revision > 0) -- heartbeat
// receipts keep applied rows from ageing into `unknown` after
// 15 minutes (acceptance P2). Locked (watchdog_released) rows
// receipt watchdog_released without re-applying, and so do
// enabled rows the helper held under a local watchdog release.
// Revoked rows apply as all-disabled so tc rules are removed
// and confirmed with readback null. Pull/helper failures
// never clear rules: a helper failure receipts `failed`, a
// pull failure receipts
// nothing and the watchdog is the backstop.

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";

export const DEFAULT_RATE_HELPER = "/usr/local/lib/flylink/rate-apply";
const PROTOCOLS = ["all", "vless", "hysteria2", "tuic"];

// Desired body -> helper stdin policy. Locked rows shape as
// disabled (their stored desired must not re-apply itself).
export function helperPolicyFromDesired(desired) {
  const rows = [];
  for (const protocol of PROTOCOLS) {
    for (const direction of ["in", "out"]) {
      const row = (desired?.rows ?? []).find(
        (r) => r.protocol === protocol && r.direction === direction);
      const enabled = Boolean(row?.enabled) && !row?.locked;
      rows.push({
        protocol, direction, enabled,
        desiredMbps: enabled ? row.desiredMbps : null,
        revision: row?.revision ?? 0,
      });
    }
  }
  return { version: desired?.version ?? 0, rows };
}

// Receipt rows for every saved row. Readback comes from the
// helper result; locked rows report watchdog_released; a helper
// failure reports failed with a stable error code.
export function receiptRowsFromDesired(desired, helperResult) {
  const readback = new Map((helperResult?.readback ?? []).map(
    (r) => [`${r.protocol}:${r.direction}`, r.readbackMbps]));
  const rows = [];
  for (const row of desired?.rows ?? []) {
    if (!(row.revision > 0)) continue;
    if (row.locked) {
      rows.push({
        protocol: row.protocol, direction: row.direction,
        appliedRevision: row.revision, readbackMbps: null,
        result: "watchdog_released",
      });
    } else if (helperResult?.ok && helperResult.watchdogReleased
        && row.enabled) {
      // The helper held a local watchdog release and did not
      // re-apply this enabled row (#1212 review): receipt the
      // release so the backend locks the row until a human
      // re-save. Disabled rows keep their applied/null receipt.
      rows.push({
        protocol: row.protocol, direction: row.direction,
        appliedRevision: row.revision, readbackMbps: null,
        result: "watchdog_released",
      });
    } else if (!helperResult?.ok) {
      rows.push({
        protocol: row.protocol, direction: row.direction,
        appliedRevision: row.revision, readbackMbps: null,
        result: "failed",
        errorCode: helperResult?.errorCode ?? "helper_failed",
      });
    } else {
      rows.push({
        protocol: row.protocol, direction: row.direction,
        appliedRevision: row.revision,
        readbackMbps: readback.get(
          `${row.protocol}:${row.direction}`) ?? null,
        result: "applied",
      });
    }
  }
  return rows;
}

export function runRateHelper(policy, {
  helperPath = DEFAULT_RATE_HELPER, useSudo = true,
  execFn = execFileSync,
} = {}) {
  const argv = useSudo
    ? ["sudo", "-n", helperPath] : [helperPath];
  const stdout = execFn(argv[0], argv.slice(1), {
    encoding: "utf8", input: JSON.stringify(policy), timeout: 30000,
  });
  const parsed = JSON.parse(stdout);
  if (!parsed?.ok) throw new Error("rate helper not ok");
  return parsed;
}

// One rate cycle. `call` is the skeleton agent's authenticated
// relay caller. Returns a summary; never throws for rate-only
// failures (skeleton heartbeat must survive a rate outage),
// except a desired-pull auth failure which the caller logs.
export async function runRateStep(config, call, deps = {}) {
  const helperPath = config.rateHelperPath ?? DEFAULT_RATE_HELPER;
  const helperExists = deps.helperExists
    ?? ((path) => existsSync(path));
  let desired;
  try {
    desired = await call(
      config, "/api/read/v1/internal/node/rate-policy/desired",
      { method: "GET", token: config.apiToken });
  } catch (error) {
    return { ok: false, stage: "desired", error: String(
      error?.message || error).slice(0, 160) };
  }
  const savedRows = (desired?.rows ?? [])
    .filter((row) => row.revision > 0);
  if (savedRows.length === 0) {
    return { ok: true, stage: "idle", version: desired?.version ?? 0 };
  }
  let helperResult;
  if (!helperExists(helperPath)) {
    helperResult = { ok: false, errorCode: "helper_unavailable" };
  } else {
    try {
      const run = deps.runHelper ?? runRateHelper;
      helperResult = run(helperPolicyFromDesired(desired), {
        helperPath,
        useSudo: config.rateUseSudo ?? true,
      });
    } catch (error) {
      const code = /^[a-z0-9_]{1,64}$/.test(error?.code ?? "")
        ? error.code : "helper_failed";
      helperResult = { ok: false, errorCode: code };
    }
  }
  const rows = receiptRowsFromDesired(desired, helperResult);
  try {
    const receipt = await call(
      config, "/api/write/v1/internal/node/rate-policy/receipt",
      { body: { rows }, token: config.apiToken });
    return {
      ok: Boolean(helperResult.ok), stage: "receipt",
      version: desired?.version ?? 0,
      outcomes: receipt?.outcomes ?? [],
    };
  } catch (error) {
    return { ok: false, stage: "receipt", error: String(
      error?.message || error).slice(0, 160) };
  }
}
