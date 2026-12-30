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
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyRatePolicy, inspectCurrent, parseTcClassCeils, planApply,
  planNftRuleset, resolveRatePaths, runWatchdog,
  validateRateConfig, validateRatePolicy,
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
  // A foreign tool's ffff: ingress qdisc (#1214 review):
  // "other-device" | "no-filter" | "unreadable".
  foreignFfff = null,
} = {}) {
  const state = {
    root: { eth0: foreignRoot ? "cake" : "fq_codel", ifb0: null },
    ingress: false,
    // Redirect filter under the ingress qdisc, tracked
    // separately so an empty qdisc (filter install failed,
    // #1215 review) is distinguishable from our tree.
    ingressFilter: false,
    foreignIngress,
    foreignFfff,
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
      if (dev === "eth0" && state.foreignFfff) {
        out += "qdisc ingress ffff: parent ffff:fff1\n";
      }
      return out;
    }
    if (cmd === "tc" && args[0] === "filter" && args[1] === "show") {
      if (state.ingress && state.ingressFilter) {
        return "filter parent ffff: protocol all pref 1 u32"
          + " chain 0\n"
          + "        action order 1: mirred (Egress Redirect"
          + " to device ifb0) stolen\n";
      }
      if (state.foreignFfff === "other-device") {
        return "filter parent ffff: protocol all pref 1 u32"
          + " chain 0\n"
          + "        action order 1: mirred (Egress Redirect"
          + " to device ifb9) stolen\n";
      }
      if (state.foreignFfff === "unreadable") {
        throw new Error("simulated filter show failure");
      }
      return "";
    }
    if (cmd === "tc" && args[0] === "qdisc" && args[1] === "replace") {
      const dev = args[args.indexOf("dev") + 1];
      if (args.includes("ingress")) {
        // Replacing ingress stomps any foreign ffff: qdisc
        // and starts empty until the redirect filter lands.
        state.ingress = true;
        state.ingressFilter = false;
        state.foreignFfff = null;
        return "";
      }
      if (args.includes("root")) state.root[dev] = "htb";
      return "";
    }
    if (cmd === "tc" && args[0] === "qdisc" && args[1] === "del") {
      const dev = args[args.indexOf("dev") + 1];
      if (args.includes("ingress")) {
        // Deleting ingress removes whoever's qdisc it is.
        state.ingress = false;
        state.ingressFilter = false;
        state.foreignFfff = null;
      } else {
        state.root[dev] = "fq_codel"; state.classes[dev].clear();
      }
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
    if (cmd === "tc" && args[0] === "filter") {
      if (args.includes("ffff:") && args.includes("mirred")) {
        state.ingressFilter = true;
      }
      return "";
    }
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

function customPolicy(enabled, version = 7) {
  return validateRatePolicy({
    version,
    rows: ["all", "vless", "hysteria2", "tuic"].flatMap((protocol) =>
      ["in", "out"].map((direction) => {
        const mbps = enabled[`${protocol}:${direction}`] ?? null;
        return {
          protocol, direction, enabled: mbps !== null,
          desiredMbps: mbps, revision: 3,
        };
      })),
  });
}

test("sweep P1 (#1212): local watchdog release is not re-applied",
  () => {
    const { state, runner } = fakeKernel();
    const path = statePath();
    applyRatePolicy({
      config: CONFIG, policy: policy(), runner, statePath: path,
      nowMs: 1_000_000,
    });
    const released = runWatchdog({
      config: CONFIG, runner, statePath: path,
      nowMs: 1_000_000 + 25 * 3600_000,
    });
    assert.equal(released.released, true);
    assert.equal(state.root.eth0, "fq_codel");

    // Agent recovers and pulls the same enabled version (7):
    // helper holds the release, shapes nothing, marker stays.
    state.log.length = 0;
    const held = applyRatePolicy({
      config: CONFIG, policy: policy(), runner, statePath: path,
      nowMs: 2_000_000,
    });
    assert.equal(held.ok, true);
    assert.equal(held.watchdogReleased, true);
    assert.ok(held.readback.every((r) => r.readbackMbps === null));
    assert.equal(state.root.eth0, "fq_codel");
    assert.ok(!state.log.some((l) => l.includes("class replace")));
    assert.equal(
      JSON.parse(readFileSync(path, "utf8")).watchdogReleased, true);

    // All-disabled at the same version runs the removal plan
    // but still keeps the marker.
    const offHeld = applyRatePolicy({
      config: CONFIG, policy: customPolicy({}, 7), runner,
      statePath: path, nowMs: 3_000_000,
    });
    assert.equal(offHeld.watchdogReleased, true);
    assert.equal(
      JSON.parse(readFileSync(path, "utf8")).watchdogReleased, true);
    assert.equal(JSON.parse(readFileSync(path, "utf8")).version, 7);

    // A human re-save (newer version) applies and clears it.
    const reapplied = applyRatePolicy({
      config: CONFIG, policy: customPolicy({ "all:out": 100 }, 8),
      runner, statePath: path, nowMs: 4_000_000,
    });
    assert.equal(reapplied.watchdogReleased, false);
    assert.equal(state.root.eth0, "htb");
    assert.equal(new Map(reapplied.readback.map(
      (r) => [`${r.protocol}:${r.direction}`, r.readbackMbps]))
      .get("all:out"), 100);
    assert.equal(
      JSON.parse(readFileSync(path, "utf8")).watchdogReleased, false);
  });

test("sweep P1 (#1212): watchdog hold fails closed, removal runs",
  () => {
    // Missing/zero state version cannot prove a human re-save.
    for (const version of [undefined, 0]) {
      const { state, runner } = fakeKernel();
      const path = statePath();
      writeFileSync(path, JSON.stringify({
        ...(version === undefined ? {} : { version }),
        watchdogReleased: true,
      }));
      const held = applyRatePolicy({
        config: CONFIG, policy: policy(), runner, statePath: path,
      });
      assert.equal(held.watchdogReleased, true, String(version));
      assert.equal(state.root.eth0, "fq_codel", String(version));
    }
    // All-disabled removal actually strips shaping while the
    // marker (and released version) is retained.
    const { state, runner } = fakeKernel();
    const path = statePath();
    applyRatePolicy({
      config: CONFIG, policy: policy(), runner, statePath: path,
      nowMs: 1_000_000,
    });
    const seeded = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify(
      { ...seeded, watchdogReleased: true }));
    const removed = applyRatePolicy({
      config: CONFIG, policy: customPolicy({}, 7), runner,
      statePath: path, nowMs: 2_000_000,
    });
    assert.equal(removed.watchdogReleased, true);
    assert.equal(state.root.eth0, "fq_codel");
    assert.equal(state.nftTable, false);
    const after = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(after.watchdogReleased, true);
    assert.equal(after.version, 7);
  });

test("sweep P1 (#1212): agent receipts held rows as released", () => {
  const desired = {
    version: 7,
    rows: [
      { protocol: "all", direction: "out", enabled: true,
        desiredMbps: 100, revision: 3, locked: false },
      { protocol: "hysteria2", direction: "out", enabled: true,
        desiredMbps: 50, revision: 3, locked: true },
      { protocol: "vless", direction: "out", enabled: false,
        desiredMbps: null, revision: 3, locked: false },
    ],
  };
  const held = receiptRowsFromDesired(desired, {
    ok: true, watchdogReleased: true,
    readback: desired.rows.map((r) => ({
      protocol: r.protocol, direction: r.direction,
      readbackMbps: null,
    })),
  });
  const byKey = new Map(held.map(
    (r) => [`${r.protocol}:${r.direction}`, r]));
  // Enabled + unlocked held row receipts the release; the
  // locked row is unchanged; the disabled row stays applied.
  assert.equal(byKey.get("all:out").result, "watchdog_released");
  assert.equal(byKey.get("all:out").readbackMbps, null);
  assert.equal(byKey.get("hysteria2:out").result,
    "watchdog_released");
  assert.equal(byKey.get("vless:out").result, "applied");
  assert.equal(byKey.get("vless:out").readbackMbps, null);
  // No hold: enabled row receipts applied with its readback.
  const normal = receiptRowsFromDesired(desired, {
    ok: true, watchdogReleased: false,
    readback: [{ protocol: "all", direction: "out",
      readbackMbps: 100 }],
  });
  assert.equal(normal.find((r) => r.protocol === "all").result,
    "applied");
  assert.equal(normal.find((r) => r.protocol === "all").readbackMbps,
    100);
});

test("sweep P1 (#1212): nft flush only when table exists", () => {
  for (const nftTable of [false, true]) {
    const steps = planApply({
      config: CONFIG, policy: policy(),
      current: {
        outTree: false, inTree: false, foreignRootOut: false,
        foreignRootIn: false, foreignIngress: false, nftTable,
      },
    });
    const nft = steps.find((s) => s.argv[0] === "nft");
    assert.ok(nft, String(nftTable));
    assert.match(nft.stdin, /table inet flylink_rate \{/);
    assert.equal(
      nft.stdin.includes("flush table inet flylink_rate"),
      nftTable, String(nftTable));
  }
});

test("sweep P1 (#1212): inbound protocol caps fail closed", () => {
  for (const protocol of ["vless", "hysteria2", "tuic"]) {
    const { state, runner } = fakeKernel();
    assert.throws(() => applyRatePolicy({
      config: CONFIG,
      policy: customPolicy({ [`${protocol}:in`]: 50 }),
      runner, statePath: statePath(),
    }), /inbound_protocol_classification_unsupported/, protocol);
    // Nothing was shaped: no tree, no classes.
    assert.equal(state.root.eth0, "fq_codel", protocol);
    assert.equal(state.classes.eth0.size, 0, protocol);
    assert.ok(!state.log.some((l) => l.includes("class replace")),
      protocol);
  }
  // Whole-machine inbound alone still applies.
  const machine = fakeKernel();
  const appliedIn = applyRatePolicy({
    config: CONFIG, policy: policy({ machineIn: 80 }),
    runner: machine.runner, statePath: statePath(),
  });
  assert.equal(appliedIn.ok, true);
  assert.equal(new Map(appliedIn.readback.map(
    (r) => [`${r.protocol}:${r.direction}`, r.readbackMbps]))
    .get("all:in"), 80);
  // Outbound protocol caps still apply.
  const outbound = fakeKernel();
  const appliedOut = applyRatePolicy({
    config: CONFIG, policy: policy(), runner: outbound.runner,
    statePath: statePath(),
  });
  assert.equal(appliedOut.ok, true);
  assert.equal(new Map(appliedOut.readback.map(
    (r) => [`${r.protocol}:${r.direction}`, r.readbackMbps]))
    .get("hysteria2:out"), 50);
});

test("sweep P2 (#1213): watchdog hold removes and verifies"
  + " residual shaping before receipting released", () => {
  // Seed: shaping applied at version 7, then the watchdog
  // marker recorded while its qdisc delete transiently failed
  // -- marker set, our tree still in the kernel. The agent
  // recovering with the same enabled version must not receipt
  // watchdog_released until the residual is actually gone.
  const seedReleasedWithResidual = (kernel, appliedPolicy) => {
    const path = statePath();
    applyRatePolicy({
      config: CONFIG, policy: appliedPolicy, runner: kernel.runner,
      statePath: path, nowMs: 1_000_000,
    });
    const seeded = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify(
      { ...seeded, watchdogReleased: true }));
    kernel.state.log.length = 0;
    return path;
  };
  const assertHeldState = (path) => {
    const after = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(after.watchdogReleased, true);
    assert.equal(after.version, 7);
  };

  // Residual outbound + inbound trees and nft table are
  // removed by the hold; readback is all null, marker and
  // released version retained, incoming policy never shaped.
  for (const [name, applied, incoming, mutate] of [
    ["outbound residual", policy(), policy(), () => {}],
    ["inbound residual", policy({ machineIn: 80 }),
      policy({ machineIn: 80 }), () => {}],
    // Half-removed inbound: IFB root already gone, only the
    // ingress redirect qdisc remains.
    ["ingress-only residual", policy({ machineIn: 80 }),
      policy({ machineIn: 80 }),
      (state) => { state.root.ifb0 = null; }],
  ]) {
    const kernel = fakeKernel();
    const path = seedReleasedWithResidual(kernel, applied);
    mutate(kernel.state);
    const held = applyRatePolicy({
      config: CONFIG, policy: incoming, runner: kernel.runner,
      statePath: path, nowMs: 2_000_000,
    });
    assert.equal(held.ok, true, name);
    assert.equal(held.watchdogReleased, true, name);
    assert.ok(held.readback.every((r) => r.readbackMbps === null),
      name);
    assert.equal(kernel.state.root.eth0, "fq_codel", name);
    assert.equal(kernel.state.ingress, false, name);
    assert.equal(kernel.state.nftTable, false, name);
    assert.ok(!kernel.state.log.some(
      (l) => l.includes("class replace")
        || l.includes("qdisc replace")), name);
    assertHeldState(path);
  }

  // Removal failure throws a stable code instead of returning
  // ok: a hard delete failure, and an ignoreError delete that
  // silently leaves the nft table (caught by verification).
  for (const [name, failMatch, code] of [
    ["root delete fails", "qdisc del dev eth0 root",
      /apply_failed/],
    ["nft delete silently fails", "nft delete table",
      /watchdog_release_incomplete/],
    ["ingress delete silently fails", "qdisc del dev eth0 ingress",
      /watchdog_release_incomplete/],
  ]) {
    const kernel = fakeKernel();
    const path = seedReleasedWithResidual(
      kernel, policy({ machineIn: 80 }));
    const failingRunner = (argv, opts) => {
      if (argv.join(" ").includes(failMatch)) {
        throw new Error("simulated transient failure");
      }
      return kernel.runner(argv, opts);
    };
    assert.throws(() => applyRatePolicy({
      config: CONFIG, policy: policy({ machineIn: 80 }),
      runner: failingRunner, statePath: path, nowMs: 2_000_000,
    }), code, name);
    // No rollback to the released policy, marker/version kept.
    assert.ok(!kernel.state.log.some(
      (l) => l.includes("class replace")), name);
    assertHeldState(path);
  }

  // No residual (watchdog delete really landed): hold is ok.
  const clean = fakeKernel();
  const cleanPath = statePath();
  applyRatePolicy({
    config: CONFIG, policy: policy(), runner: clean.runner,
    statePath: cleanPath, nowMs: 1_000_000,
  });
  runWatchdog({
    config: CONFIG, runner: clean.runner, statePath: cleanPath,
    nowMs: 1_000_000 + 25 * 3600_000,
  });
  const heldClean = applyRatePolicy({
    config: CONFIG, policy: policy(), runner: clean.runner,
    statePath: cleanPath, nowMs: 2_000_000,
  });
  assert.equal(heldClean.ok, true);
  assert.equal(heldClean.watchdogReleased, true);
  assert.ok(heldClean.readback.every(
    (r) => r.readbackMbps === null));
  assertHeldState(cleanPath);
});

test("sweep P2 (#1214): ffff: ownership needs redirect to IFB",
  () => {
    // inspectCurrent classification over filter-show output
    // shapes: only a mirred redirect to the configured IFB on
    // the same action line proves ownership.
    const stub = (filterText) => (argv) => {
      const joined = argv.join(" ");
      if (joined === "tc qdisc show dev eth0") {
        return "qdisc fq_codel 8001: root refcnt 2\n"
          + "qdisc ingress ffff: parent ffff:fff1\n";
      }
      if (joined === "tc qdisc show dev ifb0") return "";
      if (joined === "tc filter show dev eth0 parent ffff:") {
        if (filterText === null) throw new Error("unreadable");
        return filterText;
      }
      throw new Error(`unexpected argv ${joined}`);
    };
    for (const [name, filterText, ours] of [
      ["tc action format",
        "action order 1: mirred (Egress Redirect to device"
        + " ifb0) stolen", true],
      ["dev format",
        "action mirred egress redirect dev ifb0", true],
      ["other device",
        "action order 1: mirred (Egress Redirect to device"
        + " ifb9) stolen", false],
      ["similar device name",
        "action mirred egress redirect dev ifb01", false],
      ["IFB mentioned, no redirect",
        "filter parent ffff: protocol all pref 1 u32 dev ifb0",
        false],
      ["redirect on another line than the IFB mention",
        "action mirred egress redirect dev ifb9\n"
        + "filter parent ffff: dev ifb0", false],
      ["no filter", "", false],
      ["unreadable filter", null, false],
    ]) {
      const current = inspectCurrent(CONFIG, stub(filterText));
      assert.equal(current.ingressTree, ours, name);
      assert.equal(current.foreignIngress, !ours, name);
    }
    // No ingress line: both false, filter never consulted.
    const noIngress = inspectCurrent(CONFIG, (argv) => {
      if (argv[1] === "filter") throw new Error("must not read");
      if (argv.join(" ") === "tc qdisc show dev eth0") {
        return "qdisc fq_codel 8001: root refcnt 2\n";
      }
      return "";
    });
    assert.equal(noIngress.ingressTree, false);
    assert.equal(noIngress.foreignIngress, false);
  });

test("sweep P2 (#1214): foreign ffff: never deleted or replaced",
  () => {
    for (const mode of ["other-device", "no-filter",
      "unreadable"]) {
      // Outbound-only plan applies and generates no ingress /
      // IFB delete steps; the foreign qdisc survives.
      const outbound = fakeKernel({ foreignFfff: mode });
      const classified = inspectCurrent(CONFIG, outbound.runner);
      assert.equal(classified.ingressTree, false, mode);
      assert.equal(classified.foreignIngress, true, mode);
      outbound.state.log.length = 0;
      const applied = applyRatePolicy({
        config: CONFIG, policy: policy(),
        runner: outbound.runner, statePath: statePath(),
      });
      assert.equal(applied.ok, true, mode);
      assert.equal(outbound.state.root.eth0, "htb", mode);
      assert.equal(outbound.state.foreignFfff, mode, mode);
      assert.ok(!outbound.state.log.some(
        (l) => l.includes("qdisc del dev eth0 ingress")
          || l.includes("qdisc del dev ifb0 root")
          || l.includes("qdisc replace dev eth0 handle ffff:")),
        mode);
      // All-off likewise leaves it alone.
      const off = fakeKernel({ foreignFfff: mode });
      applyRatePolicy({
        config: CONFIG, policy: OFF(), runner: off.runner,
        statePath: statePath(),
      });
      assert.equal(off.state.foreignFfff, mode, mode);
      assert.ok(!off.state.log.some(
        (l) => l.includes("qdisc del")), mode);
      // Inbound plan refuses instead of replacing it.
      const inbound = fakeKernel({ foreignFfff: mode });
      assert.throws(() => applyRatePolicy({
        config: CONFIG, policy: policy({ machineIn: 80 }),
        runner: inbound.runner, statePath: statePath(),
      }), /foreign_ingress_qdisc/, mode);
      assert.equal(inbound.state.foreignFfff, mode, mode);
      assert.equal(inbound.state.ingress, false, mode);
      assert.ok(!inbound.state.log.some(
        (l) => l.includes("qdisc replace dev eth0 handle ffff:")
          || l.includes("qdisc del")), mode);
    }
  });

test("sweep P2 (#1214): own ingress-only residual removable",
  () => {
    const kernel = fakeKernel();
    const path = statePath();
    applyRatePolicy({
      config: CONFIG, policy: policy({ machineIn: 80 }),
      runner: kernel.runner, statePath: path, nowMs: 1_000_000,
    });
    // Half-removed: IFB root gone, verified redirect remains.
    kernel.state.root.ifb0 = null;
    const classified = inspectCurrent(CONFIG, kernel.runner);
    assert.equal(classified.ingressTree, true);
    assert.equal(classified.foreignIngress, false);
    assert.equal(classified.inTree, false);
    kernel.state.log.length = 0;
    applyRatePolicy({
      config: CONFIG, policy: OFF(), runner: kernel.runner,
      statePath: path, nowMs: 2_000_000,
    });
    assert.equal(kernel.state.ingress, false);
    assert.ok(kernel.state.log.some(
      (l) => l === "tc qdisc del dev eth0 ingress"));
  });

test("sweep P2 (#1214): hold not stuck on foreign ingress",
  () => {
    const seedHeld = (kernel, appliedPolicy) => {
      const path = statePath();
      applyRatePolicy({
        config: CONFIG, policy: appliedPolicy,
        runner: kernel.runner, statePath: path,
        nowMs: 1_000_000,
      });
      const seeded = JSON.parse(readFileSync(path, "utf8"));
      writeFileSync(path, JSON.stringify(
        { ...seeded, watchdogReleased: true }));
      kernel.state.log.length = 0;
      return path;
    };
    // Foreign ffff: beside our outbound tree: the hold strips
    // our tree/table, leaves the foreign qdisc, and verifies
    // released instead of failing forever on it.
    const outbound = fakeKernel();
    const outboundPath = seedHeld(outbound, policy());
    outbound.state.foreignFfff = "other-device";
    const heldOut = applyRatePolicy({
      config: CONFIG, policy: policy(), runner: outbound.runner,
      statePath: outboundPath, nowMs: 2_000_000,
    });
    assert.equal(heldOut.ok, true);
    assert.equal(heldOut.watchdogReleased, true);
    assert.equal(outbound.state.root.eth0, "fq_codel");
    assert.equal(outbound.state.nftTable, false);
    assert.equal(outbound.state.foreignFfff, "other-device");
    assert.ok(!outbound.state.log.some(
      (l) => l.includes("qdisc del dev eth0 ingress")));

    // Our IFB tree beside a foreign ingress: the removal plan
    // still strips the IFB tree (no ingress delete), so the
    // hold verifies instead of being gated by the foreign
    // qdisc.
    const inbound = fakeKernel();
    const inboundPath = seedHeld(
      inbound, policy({ machineIn: 80 }));
    inbound.state.ingress = false;
    inbound.state.foreignFfff = "other-device";
    const heldIn = applyRatePolicy({
      config: CONFIG, policy: policy({ machineIn: 80 }),
      runner: inbound.runner, statePath: inboundPath,
      nowMs: 2_000_000,
    });
    assert.equal(heldIn.ok, true);
    assert.equal(heldIn.watchdogReleased, true);
    assert.ok(heldIn.readback.every(
      (r) => r.readbackMbps === null));
    assert.equal(inbound.state.root.ifb0, "fq_codel");
    assert.equal(inbound.state.nftTable, false);
    assert.equal(inbound.state.foreignFfff, "other-device");
    assert.ok(inbound.state.log.some(
      (l) => l === "tc qdisc del dev ifb0 root"));
    assert.ok(!inbound.state.log.some(
      (l) => l.includes("qdisc del dev eth0 ingress")));
  });

test("sweep P2 (#1214): plan gate for foreign + own IFB tree",
  () => {
    const current = {
      outTree: false, inTree: true, ingressTree: false,
      foreignRootOut: false, foreignRootIn: false,
      foreignIngress: true, nftTable: true,
    };
    // Removal: IFB delete only, no ingress delete.
    const removal = planApply(
      { config: CONFIG, policy: OFF(), current });
    assert.ok(removal.some((s) => s.argv.join(" ")
      === "tc qdisc del dev ifb0 root"));
    assert.ok(!removal.some((s) => s.argv.join(" ")
      .includes("qdisc del dev eth0 ingress")));
    // Inbound on: refuses to replace the foreign qdisc.
    assert.throws(() => planApply({
      config: CONFIG, policy: policy({ machineIn: 80 }), current,
    }), /foreign_ingress_qdisc/);
    // Contradictory current (verified own + foreign) fails
    // closed rather than deleting a possibly-foreign qdisc.
    assert.throws(() => planApply({
      config: CONFIG, policy: OFF(),
      current: { ...current, ingressTree: true },
    }), /foreign_ingress_qdisc/);
  });

test("sweep P2 (#1215): empty ingress created this run rolls back",
  () => {
    // Filter-install failure injection: the ingress qdisc
    // replace lands, the mirred redirect filter replace
    // throws. inspectCurrent alone then sees a foreign
    // empty qdisc; rollback must still delete exactly the
    // qdisc this run created so inbound can be re-planned.
    const flakyFilter = (kernel) => {
      const control = { fail: true };
      const runner = (argv, opts) => {
        if (control.fail && argv.join(" ").includes("action mirred")) {
          kernel.state.log.push(argv.join(" "));
          throw new Error("simulated filter install failure");
        }
        return kernel.runner(argv, opts);
      };
      return { control, runner };
    };
    const ingressDeletes = (kernel) => kernel.state.log.filter(
      (l) => l === "tc qdisc del dev eth0 ingress").length;

    for (const [name, seed] of [
      // First inbound enable, no previous policy.
      ["no previous policy", () => statePath()],
      // Previous outbound-only policy is restored.
      ["previous outbound", (kernel, runner) => {
        const path = statePath();
        applyRatePolicy({
          config: CONFIG, policy: policy(), runner,
          statePath: path, nowMs: 1_000_000,
        });
        return path;
      }],
      // Previous inbound policy but its ingress qdisc is
      // gone before this run (half-removed): rollback
      // restore re-creates the qdisc, its filter fails
      // again, and that second empty qdisc is removed too.
      ["previous inbound, ingress missing", (kernel, runner) => {
        const path = statePath();
        applyRatePolicy({
          config: CONFIG, policy: policy({ machineIn: 80 }),
          runner, statePath: path, nowMs: 1_000_000,
        });
        kernel.state.ingress = false;
        return path;
      }],
    ]) {
      const kernel = fakeKernel();
      const { control, runner } = flakyFilter(kernel);
      control.fail = false;
      const path = seed(kernel, runner);
      kernel.state.log.length = 0;
      control.fail = true;
      assert.throws(() => applyRatePolicy({
        config: CONFIG, policy: policy({ machineIn: 80 }),
        runner, statePath: path, nowMs: 2_000_000,
      }), /apply_failed/, name);
      // No residual empty ingress, nothing classified
      // foreign, and the delete targeted only the ingress.
      assert.equal(kernel.state.ingress, false, name);
      const after = inspectCurrent(CONFIG, kernel.runner);
      assert.equal(after.ingressPresent, false, name);
      assert.equal(after.foreignIngress, false, name);
      assert.equal(after.ingressTree, false, name);
      assert.ok(ingressDeletes(kernel) >= 1, name);
      if (name === "previous outbound") {
        assert.equal(kernel.state.classes.eth0.get("1:1"),
          "100mbit", name);
      }
      // Transient failure over: inbound re-plans and applies.
      control.fail = false;
      const applied = applyRatePolicy({
        config: CONFIG, policy: policy({ machineIn: 80 }),
        runner, statePath: path, nowMs: 3_000_000,
      });
      assert.equal(applied.ok, true, name);
      assert.equal(kernel.state.ingress, true, name);
      assert.equal(new Map(applied.readback.map(
        (r) => [`${r.protocol}:${r.direction}`,
          r.readbackMbps])).get("all:in"), 80, name);
    }

    // Pre-existing foreign ingress survives a failure
    // rollback: outbound apply fails mid-tree, rollback
    // strips only our objects, no ingress delete is issued.
    for (const mode of ["other-device", "no-filter",
      "unreadable"]) {
      const kernel = fakeKernel({
        foreignFfff: mode, failOn: "classid 1:30",
      });
      assert.throws(() => applyRatePolicy({
        config: CONFIG, policy: policy(),
        runner: kernel.runner, statePath: statePath(),
      }), /apply_failed/, mode);
      assert.equal(kernel.state.foreignFfff, mode, mode);
      assert.equal(ingressDeletes(kernel), 0, mode);
      assert.equal(kernel.state.root.eth0, "fq_codel", mode);
    }
    // Pre-existing non-ffff: foreign ingress likewise.
    const foreign = fakeKernel({
      foreignIngress: true, failOn: "classid 1:30",
    });
    assert.throws(() => applyRatePolicy({
      config: CONFIG, policy: policy(),
      runner: foreign.runner, statePath: statePath(),
    }), /apply_failed/);
    assert.equal(foreign.state.foreignIngress, true);
    assert.equal(ingressDeletes(foreign), 0);

    // Normal inbound apply does not regress, and
    // inspectCurrent exposes ingress presence additively.
    const normal = fakeKernel();
    const before = inspectCurrent(CONFIG, normal.runner);
    assert.equal(before.ingressPresent, false);
    const appliedIn = applyRatePolicy({
      config: CONFIG, policy: policy({ machineIn: 80 }),
      runner: normal.runner, statePath: statePath(),
    });
    assert.equal(appliedIn.ok, true);
    const during = inspectCurrent(CONFIG, normal.runner);
    assert.equal(during.ingressPresent, true);
    assert.equal(during.ingressTree, true);
    assert.equal(during.foreignIngress, false);

    // Watchdog hold never deletes a foreign ingress: it
    // strips our outbound tree beside it and verifies.
    const heldKernel = fakeKernel();
    const heldPath = statePath();
    applyRatePolicy({
      config: CONFIG, policy: policy(),
      runner: heldKernel.runner, statePath: heldPath,
      nowMs: 1_000_000,
    });
    const seeded = JSON.parse(readFileSync(heldPath, "utf8"));
    writeFileSync(heldPath, JSON.stringify(
      { ...seeded, watchdogReleased: true }));
    heldKernel.state.foreignFfff = "no-filter";
    heldKernel.state.log.length = 0;
    const held = applyRatePolicy({
      config: CONFIG, policy: policy(),
      runner: heldKernel.runner, statePath: heldPath,
      nowMs: 2_000_000,
    });
    assert.equal(held.watchdogReleased, true);
    assert.equal(heldKernel.state.foreignFfff, "no-filter");
    assert.equal(ingressDeletes(heldKernel), 0);
    assert.equal(heldKernel.state.root.eth0, "fq_codel");
  });
