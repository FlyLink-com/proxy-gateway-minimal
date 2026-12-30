// Node rate B-batch isolation drill (2026-12-30).
//
// No production, no Japan node. This VM kernel has no htb/ifb
// qdisc modules, so the drill drives the helper against a fake
// tc/nft/ip state machine that records every argv and answers
// qdisc/class show from its state -- plan shape, namespace
// discipline, readback, rollback, watchdog and foreign-rule
// preservation are exercised end to end. Real-kernel tc
// behaviour is D-batch grayscale evidence, not claimed here.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyRatePolicy, parseTcClassCeils, planNftRuleset,
  resolveRatePaths, runWatchdog, validateRateConfig,
  validateRatePolicy,
} from "../../../agent/node-rate-helper.mjs";
import {
  helperPolicyFromDesired, receiptRowsFromDesired, runRateStep,
} from "../../../agent/node-rate-agent.mjs";

const CONFIG = validateRateConfig({
  iface: "eth0", ifb: "ifb0", lineRateMbps: 10000,
  services: {
    vless: "system.slice/flylink-xray.service",
    hysteria2: "system.slice/flylink-hysteria2.service",
    tuic: "system.slice/flylink-mihomo.service",
  },
});

function policy({ machineOut = 100, hy2Out = 50, machineIn = null } = {}) {
  const rows = [];
  for (const protocol of ["all", "vless", "hysteria2", "tuic"]) {
    for (const direction of ["in", "out"]) {
      let mbps = null;
      if (protocol === "all" && direction === "out") mbps = machineOut;
      if (protocol === "all" && direction === "in") mbps = machineIn;
      if (protocol === "hysteria2" && direction === "out") mbps = hy2Out;
      rows.push({
        protocol, direction, enabled: mbps !== null,
        desiredMbps: mbps, revision: 3,
      });
    }
  }
  return validateRatePolicy({ version: 7, rows });
}
const OFF = () => validateRatePolicy({
  version: 8,
  rows: ["all", "vless", "hysteria2", "tuic"].flatMap((protocol) =>
    ["in", "out"].map((direction) => ({
      protocol, direction, enabled: false,
      desiredMbps: null, revision: 4,
    }))),
});

// Fake kernel: per-dev root qdisc + class ceils, nft table flag,
// one pre-existing foreign rule that must survive untouched.
function fakeKernel({
  foreignRoot = false, foreignIngress = false, failOn = null,
} = {}) {
  const state = {
    root: { eth0: foreignRoot ? "cake" : "fq_codel", ifb0: null },
    ingress: false,
    foreignIngress,
    classes: { eth0: new Map(), ifb0: new Map() },
    nftTable: false,
    foreignFilter: "filter parent 1: protocol ip pref 99 u32",
    log: [],
  };
  const runner = (argv, { stdin } = {}) => {
    state.log.push(argv.join(" "));
    if (failOn && argv.join(" ").includes(failOn)) {
      throw new Error("simulated tc failure");
    }
    const [cmd, ...args] = argv;
    if (cmd === "nft") {
      if (args[0] === "list") {
        if (!state.nftTable) throw new Error("no table");
        return "table inet flylink_rate { }";
      }
      if (args[0] === "-f") {
        assert.match(stdin, /flylink_rate/);
        state.nftTable = true;
        return "";
      }
      if (args[0] === "delete") { state.nftTable = false; return ""; }
    }
    if (cmd === "ip") return "";
    if (cmd === "tc" && args[0] === "qdisc" && args[1] === "show") {
      const dev = args[args.indexOf("dev") + 1];
      const root = state.root[dev];
      let out = root
        ? `qdisc ${root} ${root === "htb" ? "1:" : "8001:"} root`
          + " refcnt 2\n"
        : "";
      if (dev === "eth0" && state.ingress) {
        out += "qdisc ingress ffff: parent ffff:fff1\n";
      }
      if (dev === "eth0" && state.foreignIngress) {
        out += "qdisc ingress 1234: parent 1234:fff1\n";
      }
      return out;
    }
    if (cmd === "tc" && args[0] === "qdisc" && args[1] === "replace") {
      const dev = args[args.indexOf("dev") + 1];
      if (args.includes("ingress")) { state.ingress = true; return ""; }
      if (args.includes("root")) state.root[dev] = "htb";
      return "";
    }
    if (cmd === "tc" && args[0] === "qdisc" && args[1] === "del") {
      const dev = args[args.indexOf("dev") + 1];
      if (args.includes("ingress")) state.ingress = false;
      else { state.root[dev] = "fq_codel"; state.classes[dev].clear(); }
      return "";
    }
    if (cmd === "tc" && args[0] === "class" && args[1] === "replace") {
      const dev = args[args.indexOf("dev") + 1];
      const classid = args[args.indexOf("classid") + 1];
      const ceil = args[args.indexOf("ceil") + 1];
      state.classes[dev].set(classid, ceil);
      return "";
    }
    if (cmd === "tc" && args[0] === "-s") {
      const dev = args[args.indexOf("dev") + 1];
      return [...state.classes[dev].entries()]
        .map(([id, ceil]) => `class htb ${id} root rate ${ceil} ceil ${ceil}`)
        .join("\n");
    }
    if (cmd === "tc" && args[0] === "filter") return "";
    throw new Error(`unexpected argv ${argv.join(" ")}`);
  };
  return { state, runner };
}
const statePath = () => join(
  mkdtempSync(join(tmpdir(), "flylink-rate-")), "state.json");

test("helper validation rejects bad policy and config", () => {
  assert.throws(() => validateRatePolicy({ version: 1, rows: [] }),
    /invalid_policy/);
  const bad = policy();
  const rows = [...bad.rows.values()];
  rows[0] = { ...rows[0], desiredMbps: 0 };
  assert.throws(
    () => validateRatePolicy({ version: 1, rows }), /invalid_policy/);
  assert.throws(() => validateRateConfig({ iface: "eth0;rm" }),
    /invalid_config/);
  assert.throws(() => validateRateConfig({
    iface: "eth0", services: { vless: "../escape.service" },
  }), /invalid_config/);
  assert.match(planNftRuleset(CONFIG), /socket cgroupv2 level 2/);
});

test("drill: apply dual-direction, readback, hot change, off", () => {
  const { state, runner } = fakeKernel();
  const path = statePath();
  const applied = applyRatePolicy({
    config: CONFIG, policy: policy({ machineIn: 80 }),
    runner, statePath: path, nowMs: 1_000_000,
  });
  assert.equal(applied.ok, true);
  const byKey = new Map(applied.readback.map(
    (r) => [`${r.protocol}:${r.direction}`, r.readbackMbps]));
  assert.equal(byKey.get("all:out"), 100);
  assert.equal(byKey.get("hysteria2:out"), 50);
  assert.equal(byKey.get("all:in"), 80);
  assert.equal(byKey.get("vless:out"), null);
  assert.equal(state.root.eth0, "htb");
  assert.equal(state.root.ifb0, "htb");
  assert.equal(state.ingress, true);
  assert.equal(state.nftTable, true);
  // Management class guaranteed 50, fq_codel leaves planned.
  assert.equal(state.classes.eth0.get("1:10"), "50mbit");
  assert.ok(state.log.some((l) => l.includes("fq_codel")));
  // Foreign rule untouched: no flush/delete outside our names.
  assert.ok(!state.log.some((l) => /flush ruleset|qdisc del dev eth0 root(?!$)/.test(l) && l.includes("cake")));
  assert.equal(state.foreignFilter,
    "filter parent 1: protocol ip pref 99 u32");

  // Hot change: replace-only, no qdisc del, new ceil read back.
  state.log.length = 0;
  const changed = applyRatePolicy({
    config: CONFIG, policy: policy({ machineOut: 200, hy2Out: 20 }),
    runner, statePath: path, nowMs: 2_000_000,
  });
  assert.equal(new Map(changed.readback.map(
    (r) => [`${r.protocol}:${r.direction}`, r.readbackMbps]))
    .get("all:out"), 200);
  assert.ok(!state.log.some((l) => l.includes("qdisc del dev eth0 root")));

  // All off: own trees + nft table removed, back to default.
  applyRatePolicy({
    config: CONFIG, policy: OFF(), runner, statePath: path,
    nowMs: 3_000_000,
  });
  assert.equal(state.root.eth0, "fq_codel");
  assert.equal(state.nftTable, false);
  assert.equal(state.classes.eth0.size, 0);
});

test("drill: foreign root qdisc refused, failure rolls back", () => {
  const foreign = fakeKernel({ foreignRoot: true });
  assert.throws(() => applyRatePolicy({
    config: CONFIG, policy: policy(), runner: foreign.runner,
    statePath: statePath(),
  }), /foreign_root_qdisc/);
  assert.equal(foreign.state.root.eth0, "cake");

  const { state, runner } = fakeKernel();
  const path = statePath();
  applyRatePolicy({
    config: CONFIG, policy: policy(), runner, statePath: path,
    nowMs: 1_000_000,
  });
  const failing = fakeKernel({ failOn: "classid 1:30" });
  failing.state.root = state.root;
  failing.state.classes = state.classes;
  failing.state.nftTable = true;
  assert.throws(() => applyRatePolicy({
    config: CONFIG, policy: policy({ machineOut: 300 }),
    runner: failing.runner, statePath: path, nowMs: 2_000_000,
  }), /apply_failed/);
  // Rolled back to the previous confirmed 100 Mbps ceiling.
  assert.equal(state.classes.eth0.get("1:1"), "100mbit");
});

test("drill: readback missing rolls back to previous policy", () => {
  const { state, runner } = fakeKernel();
  const path = statePath();
  applyRatePolicy({
    config: CONFIG, policy: policy(), runner, statePath: path,
    nowMs: 1_000_000,
  });
  // Commands exit 0 but the class readback comes back empty once:
  // the new tree must not stay, previous 100 Mbps is restored.
  let blind = true;
  const blindRunner = (argv, opts) => {
    if (blind && argv[0] === "tc" && argv[1] === "-s") {
      blind = false;
      return "";
    }
    return runner(argv, opts);
  };
  assert.throws(() => applyRatePolicy({
    config: CONFIG, policy: policy({ machineOut: 300 }),
    runner: blindRunner, statePath: path, nowMs: 2_000_000,
  }), /readback_missing/);
  assert.equal(state.classes.eth0.get("1:1"), "100mbit");
  const saved = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(saved.version, 7);
});

test("drill: foreign ingress blocks inbound only", () => {
  const inbound = fakeKernel({ foreignIngress: true });
  assert.throws(() => applyRatePolicy({
    config: CONFIG, policy: policy({ machineIn: 80 }),
    runner: inbound.runner, statePath: statePath(),
  }), /foreign_ingress_qdisc/);
  assert.equal(inbound.state.ingress, false);
  // Outbound-only shaping leaves the foreign ingress untouched.
  const outbound = fakeKernel({ foreignIngress: true });
  const applied = applyRatePolicy({
    config: CONFIG, policy: policy(), runner: outbound.runner,
    statePath: statePath(),
  });
  assert.equal(applied.ok, true);
  assert.equal(outbound.state.foreignIngress, true);
});

test("sudoers template pins zero argv; env paths root-only", () => {
  const sudoers = readFileSync(new URL(
    "../../../ops/node-rate/sudoers.flylink-rate",
    import.meta.url), "utf8");
  assert.match(sudoers,
    /NOPASSWD: \/usr\/local\/lib\/flylink\/rate-apply ""\s*$/m);
  const env = {
    FLYLINK_RATE_CONFIG: "/tmp/evil.json",
    FLYLINK_RATE_STATE: "/tmp/evil-state.json",
  };
  // Under sudo the agent cannot redirect config/state paths.
  assert.deepEqual(
    resolveRatePaths({ ...env, SUDO_USER: "flylink-agent" }, 0),
    {
      configPath: "/etc/flylink-rate/config.json",
      statePath: "/var/lib/flylink-rate/state.json",
    });
  assert.equal(resolveRatePaths(env, 1000).configPath,
    "/etc/flylink-rate/config.json");
  // Direct root (watchdog timer / manual drill) may override.
  assert.equal(resolveRatePaths(env, 0).configPath, "/tmp/evil.json");
});

test("drill: watchdog releases after 24h unconfirmed only", () => {
  const { state, runner } = fakeKernel();
  const path = statePath();
  applyRatePolicy({
    config: CONFIG, policy: policy(), runner, statePath: path,
    nowMs: 1_000_000,
  });
  const fresh = runWatchdog({
    config: CONFIG, runner, statePath: path,
    nowMs: 1_000_000 + 3600_000,
  });
  assert.equal(fresh.released, false);
  assert.equal(state.root.eth0, "htb");
  const stale = runWatchdog({
    config: CONFIG, runner, statePath: path,
    nowMs: 1_000_000 + 25 * 3600_000,
  });
  assert.equal(stale.released, true);
  assert.equal(state.root.eth0, "fq_codel");
  assert.equal(state.nftTable, false);
});

test("parseTcClassCeils handles units", () => {
  const ceils = parseTcClassCeils([
    "class htb 1:1 root rate 100Mbit ceil 100Mbit burst 1k",
    "class htb 1:20 parent 1:1 rate 1Mbit ceil 1500Kbit",
  ].join("\n"));
  assert.equal(ceils.get("1:1"), 100);
  assert.equal(ceils.get("1:20"), 2);
});

test("agent step: heartbeat receipts every round, locked rows", async () => {
  const desired = {
    version: 7, revoked: false,
    rows: ["all", "vless", "hysteria2", "tuic"].flatMap((protocol) =>
      ["in", "out"].map((direction) => ({
        protocol, direction,
        enabled: protocol === "all" && direction === "out",
        desiredMbps: protocol === "all" && direction === "out"
          ? 100 : null,
        revision: 3,
        locked: protocol === "hysteria2" && direction === "out",
      }))),
  };
  const calls = [];
  const call = async (config, path, opts) => {
    calls.push({ path, opts });
    if (path.endsWith("/desired")) return desired;
    return { outcomes: opts.body.rows.map((r) => ({
      protocol: r.protocol, direction: r.direction,
      outcome: r.result,
    })) };
  };
  const result = await runRateStep(
    { apiToken: "t", rateHelperPath: "/x/rate-apply" }, call, {
      helperExists: () => true,
      runHelper: (policyInput) => {
        // Locked hy2 row shapes as disabled.
        assert.equal(policyInput.rows.find(
          (r) => r.protocol === "hysteria2"
            && r.direction === "out").enabled, false);
        return {
          ok: true,
          readback: policyInput.rows.map((r) => ({
            protocol: r.protocol, direction: r.direction,
            readbackMbps: r.enabled ? r.desiredMbps : null,
          })),
        };
      },
    });
  assert.equal(result.ok, true);
  const receipt = calls.find((c) => c.path.endsWith("/receipt"));
  assert.equal(receipt.opts.body.rows.length, 8);
  assert.equal(receipt.opts.body.rows.find(
    (r) => r.protocol === "hysteria2" && r.direction === "out")
    .result, "watchdog_released");
  assert.equal(receipt.opts.body.rows.find(
    (r) => r.protocol === "all" && r.direction === "out")
    .readbackMbps, 100);

  // Helper missing: failed receipts, rules untouched.
  const rows = receiptRowsFromDesired(desired,
    { ok: false, errorCode: "helper_unavailable" });
  assert.ok(rows.filter((r) => r.result !== "watchdog_released")
    .every((r) => r.result === "failed"));
  assert.equal(helperPolicyFromDesired(desired).rows.length, 8);
});
