#!/usr/bin/env node
// FlyLink node rate helper (配速 B 批, 2026-12-30).
//
// Installed on an owned node as /usr/local/lib/flylink/rate-apply
// (root-owned, 0755). The skeleton agent (non-root in the target
// layout) may run exactly this one command via sudoers, no argv
// (trailing "" pins zero arguments, so --watchdog/--status stay
// root-only):
//   agent ALL=(root) NOPASSWD: /usr/local/lib/flylink/rate-apply ""
// Policy arrives as structured JSON on stdin. The helper:
//   - validates every field itself (enums + integer Mbps ranges,
//     same limits as the backend) -- third validation layer;
//   - reads iface / IFB / service cgroup paths from a root-owned
//     config file (/etc/flylink-rate/config.json), never from
//     stdin, so a compromised agent cannot redirect shaping;
//   - only creates/deletes objects in its own namespace
//     (tc handle 1: tree on the configured iface + IFB device,
//     nft table inet flylink_rate); it never flushes foreign
//     rules and refuses to replace a foreign root qdisc;
//   - shapes with HTB + fq_codel, classifies the three protocol
//     services by cgroup fwmark, management traffic falls into a
//     50 Mbps guaranteed class (exempt from protocol caps);
//   - reads back `tc -s class show` and reports actual ceil
//     values; exit code 0 alone never counts as applied;
//   - on any failure restores the previous known-good policy
//     (or removes its own rules when there was none).
// Root-only argv modes (systemd watchdog timer, not in sudoers):
//   rate-apply --watchdog   release shaping if unconfirmed >24h
//   rate-apply --status     print readback JSON
// No network, no token access, no shell: tc/nft/ip are fixed
// argv arrays via execFileSync.

import { execFileSync } from "node:child_process";
import {
  existsSync, mkdirSync, readFileSync, renameSync, writeFileSync,
} from "node:fs";
import { pathToFileURL } from "node:url";

export const RATE_HELPER_VERSION = "flylink-rate-apply/1";
export const DEFAULT_RATE_CONFIG = "/etc/flylink-rate/config.json";
export const DEFAULT_RATE_STATE = "/var/lib/flylink-rate/state.json";
export const WATCHDOG_MS = 24 * 3600_000;
export const MANAGEMENT_MBPS = 50;

export const PROTOCOLS = Object.freeze(["vless", "hysteria2", "tuic"]);
const CLASS_IDS = Object.freeze({
  management: "1:10", vless: "1:20", hysteria2: "1:30", tuic: "1:40",
});
const LEAF_HANDLES = Object.freeze({
  management: "10:", vless: "20:", hysteria2: "30:", tuic: "40:",
});
const MARKS = Object.freeze({
  vless: "0x465201", hysteria2: "0x465202", tuic: "0x465203",
});
const IFACE_RE = /^[A-Za-z0-9_.-]{1,15}$/;
const CGROUP_RE = /^[A-Za-z0-9_@.\/-]{1,200}$/;

export class RateHelperError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}
function fail(code) {
  throw new RateHelperError(code);
}

// ---- validation (layer 3; backend and frontend validate too) --

export function validateRateConfig(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    fail("invalid_config");
  }
  const allowed = new Set(["iface", "ifb", "lineRateMbps", "services"]);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) fail("invalid_config");
  }
  if (!IFACE_RE.test(raw.iface ?? "")) fail("invalid_config");
  const ifb = raw.ifb ?? "ifb0";
  if (!IFACE_RE.test(ifb) || ifb === raw.iface) fail("invalid_config");
  const lineRateMbps = raw.lineRateMbps ?? 10000;
  if (!Number.isInteger(lineRateMbps)
      || lineRateMbps < 100 || lineRateMbps > 100000) {
    fail("invalid_config");
  }
  const services = raw.services ?? {};
  if (typeof services !== "object" || Array.isArray(services)) {
    fail("invalid_config");
  }
  for (const [protocol, cgroup] of Object.entries(services)) {
    if (!PROTOCOLS.includes(protocol)
        || typeof cgroup !== "string" || !CGROUP_RE.test(cgroup)
        || cgroup.startsWith("/") || cgroup.includes("..")) {
      fail("invalid_config");
    }
  }
  return { iface: raw.iface, ifb, lineRateMbps, services };
}

// Input rows: exactly the 8 backend rows (all/vless/hysteria2/
// tuic x in/out). Returns a normalized map keyed protocol:dir.
export function validateRatePolicy(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    fail("invalid_policy");
  }
  const allowed = new Set(["version", "rows"]);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) fail("invalid_policy");
  }
  if (!Number.isInteger(raw.version) || raw.version < 0) {
    fail("invalid_policy");
  }
  if (!Array.isArray(raw.rows) || raw.rows.length !== 8) {
    fail("invalid_policy");
  }
  const rows = new Map();
  for (const row of raw.rows) {
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      fail("invalid_policy");
    }
    for (const key of Object.keys(row)) {
      if (!["protocol", "direction", "enabled", "desiredMbps",
        "revision"].includes(key)) fail("invalid_policy");
    }
    const { protocol, direction, enabled, desiredMbps, revision } = row;
    if (!["all", ...PROTOCOLS].includes(protocol)
        || !["in", "out"].includes(direction)
        || typeof enabled !== "boolean"
        || !Number.isInteger(revision) || revision < 0) {
      fail("invalid_policy");
    }
    const key = `${protocol}:${direction}`;
    if (rows.has(key)) fail("invalid_policy");
    if (enabled) {
      const floor = protocol === "all" ? 5 : 1;
      if (!Number.isInteger(desiredMbps)
          || desiredMbps < floor || desiredMbps > 10000) {
        fail("invalid_policy");
      }
    } else if (desiredMbps !== null && desiredMbps !== undefined) {
      fail("invalid_policy");
    }
    rows.set(key, {
      protocol, direction, enabled,
      desiredMbps: enabled ? desiredMbps : null, revision,
    });
  }
  for (const protocol of ["all", ...PROTOCOLS]) {
    for (const direction of ["in", "out"]) {
      if (!rows.has(`${protocol}:${direction}`)) fail("invalid_policy");
    }
  }
  // Protocol cap must not exceed the whole-machine cap (same
  // direction) when both are enabled -- backend enforces this
  // too; re-checking here keeps a bad desired from shaping.
  for (const direction of ["in", "out"]) {
    const all = rows.get(`all:${direction}`);
    if (!all.enabled) continue;
    for (const protocol of PROTOCOLS) {
      const row = rows.get(`${protocol}:${direction}`);
      if (row.enabled && row.desiredMbps > all.desiredMbps) {
        fail("invalid_policy");
      }
    }
  }
  return { version: raw.version, rows };
}

function directionActive(rows, direction) {
  return ["all", ...PROTOCOLS]
    .some((p) => rows.get(`${p}:${direction}`).enabled);
}
export function policyActive(policy) {
  return directionActive(policy.rows, "in")
    || directionActive(policy.rows, "out");
}

// ---- tc / nft command plan (pure; argv arrays, no shell) ------

function guarantee(ceilMbps) {
  return Math.max(1, Math.floor(ceilMbps * 0.2));
}

// Commands to (re)build one direction tree on `dev`. Idempotent:
// qdisc/class/filter use `replace` where tc supports it so a
// rate change is a hot update with no disconnect.
export function planDirectionTree({ dev, direction, rows, lineRateMbps }) {
  const all = rows.get(`all:${direction}`);
  const totalCeil = all.enabled ? all.desiredMbps : lineRateMbps;
  const cmds = [
    ["tc", "qdisc", "replace", "dev", dev, "root", "handle", "1:",
      "htb", "default", "10"],
    ["tc", "class", "replace", "dev", dev, "parent", "1:",
      "classid", "1:1", "htb",
      "rate", `${totalCeil}mbit`, "ceil", `${totalCeil}mbit`],
    ["tc", "class", "replace", "dev", dev, "parent", "1:1",
      "classid", CLASS_IDS.management, "htb",
      "rate", `${Math.min(MANAGEMENT_MBPS, totalCeil)}mbit`,
      "ceil", `${Math.min(MANAGEMENT_MBPS, totalCeil)}mbit`,
      "prio", "0"],
  ];
  for (const protocol of PROTOCOLS) {
    const row = rows.get(`${protocol}:${direction}`);
    const ceil = row.enabled ? row.desiredMbps : totalCeil;
    cmds.push(
      ["tc", "class", "replace", "dev", dev, "parent", "1:1",
        "classid", CLASS_IDS[protocol], "htb",
        "rate", `${Math.min(guarantee(ceil), totalCeil)}mbit`,
        "ceil", `${ceil}mbit`, "prio", "1"],
      ["tc", "filter", "replace", "dev", dev, "parent", "1:",
        "protocol", "all", "prio", "1", "handle", MARKS[protocol],
        "fw", "flowid", CLASS_IDS[protocol]],
    );
  }
  for (const name of ["management", ...PROTOCOLS]) {
    cmds.push(
      ["tc", "qdisc", "replace", "dev", dev,
        "parent", CLASS_IDS[name], "handle", LEAF_HANDLES[name],
        "fq_codel"],
    );
  }
  return cmds;
}

// nft ruleset marking the three service cgroups. Only our table;
// `nft -f -` with a fixed template built from validated config.
export function planNftRuleset(config) {
  const lines = [
    "table inet flylink_rate {",
    "  chain mark_out {",
    "    type filter hook output priority mangle; policy accept;",
  ];
  for (const protocol of PROTOCOLS) {
    const cgroup = config.services[protocol];
    if (!cgroup) continue;
    const level = cgroup.split("/").length;
    lines.push(
      `    socket cgroupv2 level ${level} "${cgroup}"`
      + ` meta mark set ${MARKS[protocol]}`,
    );
  }
  lines.push(
    "  }",
    "  chain mark_in {",
    `    type filter hook ingress device ${config.iface}`
    + " priority mangle; policy accept;",
  );
  for (const protocol of PROTOCOLS) {
    const cgroup = config.services[protocol];
    if (!cgroup) continue;
    const level = cgroup.split("/").length;
    lines.push(
      `    socket cgroupv2 level ${level} "${cgroup}"`
      + ` meta mark set ${MARKS[protocol]}`,
    );
  }
  lines.push("  }", "}", "");
  return lines.join("\n");
}

// Full apply plan. `current` describes what is on the box now
// ({ outTree, inTree, foreignRootOut, foreignRootIn }) so the
// plan can refuse to stomp a foreign root qdisc and can remove
// only our own trees when a direction turns off.
export function planApply({ config, policy, current }) {
  if (current.foreignRootOut || current.foreignRootIn) {
    fail("foreign_root_qdisc");
  }
  const steps = [];
  const outActive = directionActive(policy.rows, "out");
  const inActive = directionActive(policy.rows, "in");
  // A foreign ingress qdisc on the iface blocks only plans
  // that would replace it (inbound shaping on). Removal plans
  // may still strip our own IFB tree beside it (below) without
  // touching the foreign qdisc, and outbound-only plans leave
  // it alone. ingressTree + foreignIngress together is a
  // contradictory current (inspectCurrent never produces it:
  // a verified own redirect is not foreign), so it fails
  // closed rather than deleting a possibly-foreign qdisc.
  if (current.foreignIngress
      && (inActive || current.ingressTree)) {
    fail("foreign_ingress_qdisc");
  }
  if (outActive || inActive) {
    // Cold start: `flush table` on a table that does not exist
    // yet fails the whole batch (#1212 review). Only flush
    // when the table is present; the ruleset's own table
    // definition creates it otherwise.
    steps.push({ argv: ["nft", "-f", "-"],
      stdin: (current.nftTable
        ? "flush table inet flylink_rate\n" : "")
        + planNftRuleset(config) });
  }
  if (outActive) {
    for (const argv of planDirectionTree({
      dev: config.iface, direction: "out",
      rows: policy.rows, lineRateMbps: config.lineRateMbps,
    })) steps.push({ argv });
  } else if (current.outTree) {
    steps.push({ argv: ["tc", "qdisc", "del", "dev", config.iface,
      "root"] });
  }
  if (inActive) {
    steps.push(
      { argv: ["ip", "link", "add", config.ifb, "type", "ifb"],
        ignoreError: true },
      { argv: ["ip", "link", "set", config.ifb, "up"] },
      { argv: ["tc", "qdisc", "replace", "dev", config.iface,
        "handle", "ffff:", "ingress"] },
      { argv: ["tc", "filter", "replace", "dev", config.iface,
        "parent", "ffff:", "protocol", "all", "prio", "1",
        "u32", "match", "u32", "0", "0",
        "action", "mirred", "egress", "redirect", "dev", config.ifb] },
    );
    for (const argv of planDirectionTree({
      dev: config.ifb, direction: "in",
      rows: policy.rows, lineRateMbps: config.lineRateMbps,
    })) steps.push({ argv });
  } else if (current.inTree || current.ingressTree) {
    // ingressTree without inTree is a half-removed inbound
    // setup (IFB root gone, verified redirect qdisc left):
    // still ours to remove (#1213 review). inTree without
    // ingressTree means the ingress qdisc is absent or
    // foreign: remove only our IFB tree, never generate an
    // ingress delete that could stomp a foreign qdisc.
    if (current.ingressTree) {
      steps.push({ argv: ["tc", "qdisc", "del", "dev", config.iface,
        "ingress"], ignoreError: true });
    }
    steps.push({ argv: ["tc", "qdisc", "del", "dev", config.ifb,
      "root"], ignoreError: true });
  }
  if (!outActive && !inActive && current.nftTable) {
    steps.push({ argv: ["nft", "delete", "table", "inet",
      "flylink_rate"], ignoreError: true });
  }
  return steps;
}

// ---- readback parsing ------------------------------------------

// Parse `tc -s class show dev X` into classid -> ceil Mbps.
export function parseTcClassCeils(text) {
  const ceils = new Map();
  for (const line of String(text ?? "").split("\n")) {
    const match = /^class htb (1:\d+) .* ceil (\d+(?:\.\d+)?)([KMG]?)bit/i
      .exec(line.trim());
    if (!match) continue;
    const scale = { "": 1e-6, K: 1e-3, M: 1, G: 1000 }[match[3].toUpperCase()];
    ceils.set(match[1], Math.round(Number(match[2]) * scale));
  }
  return ceils;
}

// Readback per policy row from the two direction trees.
// Disabled rows read back null (rule absent / uncapped);
// enabled rows read their class ceil (all -> root class 1:1).
export function readbackRows({ policy, outCeils, inCeils }) {
  const out = [];
  for (const row of policy.rows.values()) {
    const ceils = row.direction === "out" ? outCeils : inCeils;
    let readbackMbps = null;
    if (row.enabled) {
      const classId = row.protocol === "all"
        ? "1:1" : CLASS_IDS[row.protocol];
      readbackMbps = ceils.get(classId) ?? null;
    }
    out.push({
      protocol: row.protocol, direction: row.direction,
      revision: row.revision, enabled: row.enabled,
      readbackMbps,
    });
  }
  return out;
}

// ---- execution (injectable runner for isolation drills) -------

function defaultRunner(argv, { stdin } = {}) {
  return execFileSync(argv[0], argv.slice(1), {
    encoding: "utf8", input: stdin, timeout: 15000,
  });
}

export function inspectCurrent(config, runner = defaultRunner) {
  const qdisc = (dev) => {
    try {
      return runner(["tc", "qdisc", "show", "dev", dev]);
    } catch {
      return "";
    }
  };
  const rootLine = (text) => text.split("\n")
    .find((line) => line.includes("root")) ?? "";
  const ifaceQdisc = qdisc(config.iface);
  const outRoot = rootLine(ifaceQdisc);
  const inRoot = rootLine(qdisc(config.ifb));
  const ours = (line) => line.includes("htb") && line.includes("1:");
  // Handle ffff: alone does not prove the ingress qdisc is
  // ours: any tool's ingress qdisc carries it (#1214 review).
  // Ownership is verified by the redirect itself -- a filter
  // under parent ffff: whose mirred action redirects to the
  // configured IFB. A ffff: qdisc whose filter redirects
  // elsewhere, is absent, or cannot be read is foreign: it
  // must not be replaced or deleted, and removal/hold plans
  // must not treat it as our residual. The device token is
  // matched exactly (word-boundaried, case-sensitive) on the
  // same action line as mirred+redirect, so a filter merely
  // mentioning the IFB, or redirecting to a similarly-named
  // device, does not count.
  const ingressLine = ifaceQdisc.split("\n")
    .find((line) => line.includes("ingress")) ?? "";
  let ingressTree = false;
  if (/\bingress\s+ffff:/.test(ingressLine)) {
    try {
      const ifbPattern = new RegExp(
        `\\b(?:dev|device)\\s+`
        + config.ifb.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
        + `(?![A-Za-z0-9_.-])`);
      ingressTree = String(runner(
        ["tc", "filter", "show", "dev", config.iface,
          "parent", "ffff:"]) ?? "")
        .split("\n")
        .some((line) => /mirred/i.test(line)
          && /redirect/i.test(line) && ifbPattern.test(line));
    } catch { /* unreadable filter: not provably ours */ }
  }
  let nftTable = false;
  try {
    runner(["nft", "list", "table", "inet", "flylink_rate"]);
    nftTable = true;
  } catch { /* absent */ }
  return {
    outTree: ours(outRoot),
    inTree: ours(inRoot),
    // A root qdisc that is not ours and not the kernel default
    // (fq_codel/noqueue/pfifo_fast without our handle) blocks us.
    foreignRootOut: Boolean(outRoot) && !ours(outRoot)
      && !/fq_codel|noqueue|pfifo_fast/.test(outRoot),
    foreignRootIn: Boolean(inRoot) && !ours(inRoot)
      && !/fq_codel|noqueue|pfifo_fast/.test(inRoot),
    // Any ingress qdisc that is not a verified own redirect
    // (non-ffff: handle, or ffff: without a redirect to the
    // configured IFB) is foreign.
    foreignIngress: Boolean(ingressLine) && !ingressTree,
    // Our own verified ingress redirect still present,
    // tracked separately so a half-removed inbound setup is
    // visible to removal plans and release verification.
    ingressTree,
    // Any ingress qdisc present at all (own or foreign).
    // Additive field: applyRatePolicy records it before
    // executing so rollback can tell an ingress qdisc this
    // run created (absent before, present after) from one
    // that pre-existed and must never be deleted (#1215
    // review).
    ingressPresent: Boolean(ingressLine),
    nftTable,
  };
}

function readState(statePath) {
  try {
    return JSON.parse(readFileSync(statePath, "utf8"));
  } catch {
    return null;
  }
}
function writeState(statePath, state) {
  mkdirSync(statePath.replace(/\/[^/]+$/, ""), { recursive: true });
  const tmp = `${statePath}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  renameSync(tmp, statePath);
}

function collectReadback(config, policy, runner) {
  const ceils = (dev) => {
    try {
      return parseTcClassCeils(
        runner(["tc", "-s", "class", "show", "dev", dev]));
    } catch {
      return new Map();
    }
  };
  return readbackRows({
    policy, outCeils: ceils(config.iface), inCeils: ceils(config.ifb),
  });
}

// The all-disabled policy: removal-only plans (watchdog
// release, watchdog-hold retry, rollback with no previous
// policy) all shape nothing and only strip our own objects.
function disabledPolicy(version) {
  return validateRatePolicy({
    version,
    rows: ["all", ...PROTOCOLS].flatMap((protocol) =>
      ["in", "out"].map((direction) => ({
        protocol, direction, enabled: false,
        desiredMbps: null, revision: 0,
      }))),
  });
}

function nullReadback(policy) {
  return [...policy.rows.values()].map((row) => ({
    protocol: row.protocol, direction: row.direction,
    revision: row.revision, enabled: row.enabled,
    readbackMbps: null,
  }));
}

// Apply one policy. On failure, restore the previous known-good
// policy from state (or remove our rules) and rethrow with a
// stable error code -- never leave a half-applied tree.
export function applyRatePolicy({
  config, policy, runner = defaultRunner,
  statePath = DEFAULT_RATE_STATE, nowMs = Date.now(),
}) {
  const previous = readState(statePath);
  // Local watchdog release must propagate (#1212 review): if
  // the watchdog stripped shaping, an agent that recovers and
  // pulls the old enabled revision must not silently re-apply
  // it and clear the marker. Only a human re-save -- a policy
  // version newer than the released state's version -- clears
  // the release. A missing/zero state version cannot prove a
  // re-save, so it fails closed and holds the release.
  const stateVersion = Number.isInteger(previous?.version)
    ? previous.version : 0;
  const watchdogHold = Boolean(previous?.watchdogReleased)
    && !(stateVersion > 0 && policy.version > stateVersion);
  if (watchdogHold) {
    // The watchdog release is best-effort: it records the
    // marker even if a qdisc delete transiently failed, so
    // the marker alone never proves the kernel is clear
    // (#1213 review). Whatever rows the agent pulled back
    // (enabled same-version included), the hold therefore
    // runs the removal-only all-disabled plan and verifies
    // our trees/table are actually gone before receipting
    // watchdog_released with an all-null readback. It never
    // applies the incoming policy, never rolls back to the
    // released policy (that would undo the release), and
    // never clears the marker or the released state version;
    // only a human re-save (newer version, above) does. A
    // removal failure or a residual own tree/table throws a
    // stable code so the receipt is failed, not released.
    try {
      for (const step of planApply({
        config, policy: disabledPolicy(stateVersion),
        current: inspectCurrent(config, runner),
      })) {
        try {
          runner(step.argv, { stdin: step.stdin });
        } catch (error) {
          if (!step.ignoreError) throw error;
        }
      }
      const after = inspectCurrent(config, runner);
      if (after.outTree || after.inTree || after.ingressTree
          || after.nftTable) {
        fail("watchdog_release_incomplete");
      }
    } catch (error) {
      fail(error instanceof RateHelperError
        ? error.code : "apply_failed");
    }
    writeState(statePath, {
      ...previous, watchdogReleased: true,
      helper: RATE_HELPER_VERSION,
    });
    return {
      ok: true, helper: RATE_HELPER_VERSION,
      watchdogReleased: true, readback: nullReadback(policy),
    };
  }
  // Interim fail-closed (#1212 review): per-protocol INBOUND
  // classification does not work yet -- the nft ingress chain
  // sets the mark, but tc ingress has already redirected the
  // packet to the IFB, so an enabled protocol inbound row
  // would shape nothing while receipting applied. Proper
  // classification (e.g. tc flower port classes) needs a
  // config/node design decision in the D batch; until then
  // reject the whole apply with a stable code so the receipt
  // is failed, never applied. Whole-machine all:in and
  // outbound protocol rows are unaffected.
  for (const protocol of PROTOCOLS) {
    if (policy.rows.get(`${protocol}:in`)?.enabled) {
      fail("inbound_protocol_classification_unsupported");
    }
  }
  // Record the pre-execution state (#1215 review): if no
  // ingress qdisc existed before this run and this run's
  // ingress-replace step succeeds, the qdisc is provably
  // ours even before its redirect filter lands -- the
  // window where inspectCurrent alone would call the empty
  // qdisc foreign and rollback would strand it, blocking
  // every later inbound plan. A pre-existing ingress (own
  // tree or foreign) never sets the mark, so rollback
  // semantics for those are unchanged, and hold/watchdog
  // removal (which never creates) cannot delete a foreign
  // qdisc through this path.
  const preCurrent = inspectCurrent(config, runner);
  const steps = planApply({ config, policy, current: preCurrent });
  let createdIngress = false;
  const runStep = (step) => {
    runner(step.argv, { stdin: step.stdin });
    if (!preCurrent.ingressPresent
        && step.argv.join(" ") === "tc qdisc replace dev "
          + `${config.iface} handle ffff: ingress`) {
      createdIngress = true;
    }
  };
  // Delete only this run's still-unverified (empty) ingress
  // qdisc. Once the redirect filter is in, ingressTree is
  // true and the ordinary removal/restore plans own it.
  const deleteCreatedEmptyIngress = () => {
    if (!createdIngress || preCurrent.ingressPresent) return;
    try {
      const now = inspectCurrent(config, runner);
      if (now.foreignIngress && !now.ingressTree) {
        runner(["tc", "qdisc", "del", "dev", config.iface,
          "ingress"]);
      }
    } catch { /* best effort; retried after restore below */ }
  };
  // Roll back to the last confirmed policy, else strip ours.
  const rollback = () => {
    try {
      // Clear the empty qdisc first so a restore plan that
      // re-enables inbound is not refused as foreign, then
      // again after the restore attempt: if restoring
      // inbound re-created the qdisc but its filter failed
      // again, the residual is still this run's to remove.
      deleteCreatedEmptyIngress();
      const restore = previous?.policy
        ? validateRatePolicy(previous.policy)
        : disabledPolicy(0);
      for (const step of planApply({
        config, policy: restore,
        current: inspectCurrent(config, runner),
      })) {
        try {
          runStep(step);
        } catch { /* best effort rollback */ }
      }
    } catch { /* rollback failure surfaces via failed receipt */ }
    deleteCreatedEmptyIngress();
  };
  let readback;
  try {
    for (const step of steps) {
      try {
        runStep(step);
      } catch (error) {
        if (!step.ignoreError) throw error;
      }
    }
    readback = collectReadback(config, policy, runner);
    // Enabled rows must read back a real ceil; a missing class
    // is a failed apply even though every command exited 0, and
    // rolls back like any other failure -- never leave the new
    // (unconfirmed) tree in place.
    for (const row of readback) {
      if (row.enabled && !(row.readbackMbps >= 1)) {
        fail("readback_missing");
      }
    }
  } catch (error) {
    rollback();
    fail(error instanceof RateHelperError
      ? error.code : "apply_failed");
  }
  writeState(statePath, {
    version: policy.version,
    policy: {
      version: policy.version,
      rows: [...policy.rows.values()],
    },
    confirmedAt: new Date(nowMs).toISOString(),
    watchdogReleased: false,
    helper: RATE_HELPER_VERSION,
  });
  return {
    ok: true, helper: RATE_HELPER_VERSION,
    watchdogReleased: false, readback,
  };
}

// Watchdog (root timer, every 10 min): if shaping is on but the
// agent has not confirmed for >24h, remove only our rules and
// remember the release so the agent can receipt it. Release
// only, never tighten.
export function runWatchdog({
  config, runner = defaultRunner,
  statePath = DEFAULT_RATE_STATE, nowMs = Date.now(),
}) {
  const state = readState(statePath);
  if (!state?.policy || state.watchdogReleased) {
    return { released: false, reason: "no_active_policy" };
  }
  const confirmedMs = Date.parse(state.confirmedAt ?? "");
  if (Number.isFinite(confirmedMs)
      && nowMs - confirmedMs <= WATCHDOG_MS) {
    return { released: false, reason: "confirmed_fresh" };
  }
  const off = disabledPolicy(state.version ?? 0);
  for (const step of planApply({
    config, policy: off, current: inspectCurrent(config, runner),
  })) {
    try {
      runner(step.argv, { stdin: step.stdin });
    } catch { /* best effort release */ }
  }
  writeState(statePath, {
    ...state, watchdogReleased: true,
    releasedAt: new Date(nowMs).toISOString(),
  });
  return { released: true };
}

export function rateStatus({
  config, runner = defaultRunner, statePath = DEFAULT_RATE_STATE,
}) {
  const state = readState(statePath);
  const current = inspectCurrent(config, runner);
  let readback = [];
  if (state?.policy) {
    readback = collectReadback(
      config, validateRatePolicy(state.policy), runner);
  }
  return {
    helper: RATE_HELPER_VERSION,
    watchdogReleased: Boolean(state?.watchdogReleased),
    confirmedAt: state?.confirmedAt ?? null,
    version: state?.version ?? null,
    current, readback,
  };
}

// ---- CLI --------------------------------------------------------

function loadConfig(path = DEFAULT_RATE_CONFIG) {
  if (!existsSync(path)) fail("config_missing");
  return validateRateConfig(JSON.parse(readFileSync(path, "utf8")));
}

// Env path overrides are a root-operator convenience only: honor
// them solely for a direct root invocation (watchdog timer,
// manual drill). Under sudo (SUDO_USER set) the agent must not be
// able to redirect config/state paths, so defaults always win.
export function resolveRatePaths(
  env = process.env,
  uid = typeof process.getuid === "function"
    ? process.getuid() : null,
) {
  const honorEnv = uid === 0 && !env.SUDO_USER;
  return {
    configPath: honorEnv && env.FLYLINK_RATE_CONFIG
      ? env.FLYLINK_RATE_CONFIG : DEFAULT_RATE_CONFIG,
    statePath: honorEnv && env.FLYLINK_RATE_STATE
      ? env.FLYLINK_RATE_STATE : DEFAULT_RATE_STATE,
  };
}

async function main() {
  const arg = process.argv[2];
  const { configPath, statePath } = resolveRatePaths();
  const config = loadConfig(configPath);
  if (arg === "--watchdog") {
    console.log(JSON.stringify(runWatchdog({ config, statePath })));
    return;
  }
  if (arg === "--status") {
    console.log(JSON.stringify(rateStatus({ config, statePath })));
    return;
  }
  if (arg !== undefined) fail("invalid_argv");
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  const policy = validateRatePolicy(JSON.parse(input));
  console.log(JSON.stringify(
    applyRatePolicy({ config, policy, statePath })));
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  main().catch((error) => {
    console.error(JSON.stringify({
      ok: false,
      error: error instanceof RateHelperError
        ? error.code : "helper_failed",
    }));
    process.exitCode = 1;
  });
}
