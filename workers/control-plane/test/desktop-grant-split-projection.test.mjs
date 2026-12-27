// Split-mode projection regression (lucky true-machine split
// test, 2026-12-25): the backend must project the Grant mode
// into Mihomo rules per desktop docs/SPLIT-ROUTING.md. Before
// this fix every mode got a bare MATCH,FlyLink with no
// dns-hijack, so split semantics never reached the engine.
import assert from "node:assert/strict";
import test from "node:test";
import {
  projectionBytesForServer, splitModeOf, splitRuleLines,
} from "../src/desktop-grant-node-projection.mjs";

const SERVER = {
  name: "node-1", id: "node-1", displayName: "Node 1",
  host: "203.0.113.7", port: 443, protocol: "hysteria2",
  type: "hysteria2", password: "synthetic-node-pass",
  sni: "node-1.example.com", status: "online",
  lifecycle: "active", channelPool: "stable",
};

async function projection(mode) {
  const bytes = await projectionBytesForServer(SERVER, mode);
  return bytes ? JSON.parse(new TextDecoder().decode(bytes)) : null;
}

test("splitModeOf: wire values and legacy aliases, unknown fails closed", () => {
  assert.equal(splitModeOf("global"), "global");
  assert.equal(splitModeOf("rule"), "rule");
  assert.equal(splitModeOf("auto"), "auto");
  assert.equal(splitModeOf("default"), "auto");
  assert.equal(splitModeOf("kill-switch"), "auto");
  assert.equal(splitModeOf("bogus"), null);
  assert.equal(splitModeOf(""), null);
  assert.equal(splitRuleLines("bogus"), null);
});

test("global: single MATCH,FlyLink, no direct rules", async () => {
  const p = await projection("global");
  assert.equal(p.splitMode, "global");
  const rules = p.engineConfig.split("rules:\n")[1].trim().split("\n");
  assert.deepEqual(rules, ["- MATCH,FlyLink"]);
  // No DIRECT routing rule; the only DIRECT tokens left are
  // the proxy-server-nameserver bootstrap pins (#DIRECT),
  // which keep node bootstrap resolution off the tunnel.
  assert.doesNotMatch(rules.join("\n"), /DIRECT/);
  assert.equal(
    (p.engineConfig.match(/#DIRECT/g) || []).length, 2);
});

test("auto: LAN direct first, domestic direct, google/youtube via node", async () => {
  const p = await projection("auto");
  assert.equal(p.splitMode, "auto");
  const cfg = p.engineConfig;
  assert.match(cfg, /IP-CIDR,192\.168\.0\.0\/16,DIRECT,no-resolve/);
  assert.match(cfg, /DOMAIN-SUFFIX,taobao\.com,DIRECT/);
  assert.match(cfg, /DOMAIN-SUFFIX,cn,DIRECT/);
  assert.match(cfg, /DOMAIN-SUFFIX,google\.com,FlyLink/);
  assert.match(cfg, /DOMAIN-SUFFIX,youtube\.com,FlyLink/);
  // LAN safety layer precedes domestic rules; MATCH last.
  assert.ok(cfg.indexOf("192.168.0.0/16") < cfg.indexOf("taobao.com"));
  assert.ok(cfg.trimEnd().endsWith("- MATCH,FlyLink"));
});

test("rule: domestic direct, google/youtube via node, LAN direct", async () => {
  const p = await projection("rule");
  assert.equal(p.splitMode, "rule");
  const cfg = p.engineConfig;
  assert.match(cfg, /DOMAIN-SUFFIX,baidu\.com,DIRECT/);
  assert.match(cfg, /DOMAIN-SUFFIX,google\.com,FlyLink/);
  assert.match(cfg, /DOMAIN-SUFFIX,youtube\.com,FlyLink/);
  assert.match(cfg, /IP-CIDR,10\.0\.0\.0\/8,DIRECT,no-resolve/);
  assert.ok(cfg.trimEnd().endsWith("- MATCH,FlyLink"));
});

test("every mode: mihomo mode rule + dns-hijack + fake-ip DoH", async () => {
  for (const mode of ["global", "rule", "auto", "default"]) {
    const p = await projection(mode);
    assert.match(p.engineConfig, /^mode: rule$/m, mode);
    assert.doesNotMatch(p.engineConfig, /^mode: global$/m, mode);
    assert.match(p.engineConfig,
      /dns-hijack: \['any:53', 'tcp:\/\/any:53'\]/, mode);
    assert.match(p.engineConfig, /enhanced-mode: fake-ip/, mode);
  }
});

test("unknown mode: no projection (fail closed)", async () => {
  assert.equal(await projection("bogus-mode"), null);
});

test("every mode: sniffer recovers domain for cached-IP reconnects", async () => {
  for (const mode of ["global", "rule", "auto"]) {
    const p = await projection(mode);
    assert.match(p.engineConfig, /^sniffer:$/m, mode);
    assert.match(p.engineConfig, /parse-pure-ip: true/, mode);
    assert.match(p.engineConfig, /override-destination: true/, mode);
    assert.match(p.engineConfig, /TLS:\n\s+ports: \[443, 8443\]/, mode);
    assert.match(p.engineConfig,
      /skip-dst-address: \[127\.0\.0\.0\/8, 10\.0\.0\.0\/8, 172\.16\.0\.0\/12, 192\.168\.0\.0\/16/, mode);
  }
});

test("every mode: DIRECT domains resolve via domestic direct-nameserver", async () => {
  for (const mode of ["global", "rule", "auto"]) {
    const p = await projection(mode);
    assert.match(p.engineConfig,
      /direct-nameserver: \[223\.5\.5\.5, 119\.29\.29\.29\]/, mode);
    assert.match(p.engineConfig,
      /direct-nameserver-follow-policy: true/, mode);
  }
});

test("auto/rule: domestic IP-lookup sites direct, foreign lookup stays MATCH", async () => {
  for (const mode of ["auto", "rule"]) {
    const rules = splitRuleLines(mode);
    for (const site of ["ipip.net", "3322.net", "cip.cc", "oray.com"]) {
      assert.ok(rules.includes(`DOMAIN-SUFFIX,${site},DIRECT`),
        `${mode} ${site} must be DIRECT`);
    }
    // Counter-example: foreign IP-lookup sites are how users
    // verify the node egress; they must not gain a DIRECT rule.
    for (const site of ["ipify.org", "ip-api.com"]) {
      assert.ok(!rules.some((r) => r.includes(site)),
        `${mode} ${site} must stay on MATCH`);
    }
    assert.equal(rules[rules.length - 1], "MATCH,FlyLink");
  }
  // Global is untouched: single MATCH, lookup sites via node.
  assert.deepEqual(splitRuleLines("global"), ["MATCH,FlyLink"]);
});

test("every mode: respect-rules routes DoH via node, bootstrap pinned direct", async () => {
  for (const mode of ["global", "rule", "auto"]) {
    const p = await projection(mode);
    // Without respect-rules Mihomo dials the DoH nameservers
    // DIRECT; from CN networks that fails and UDP/QUIC local
    // resolution dies with "can't resolve ip" (lucky isolated
    // v1.19.35 verification, 2026-12-26).
    assert.match(p.engineConfig, /^  respect-rules: true$/m, mode);
    // Mihomo config-test hard-fails respect-rules without
    // proxy-server-nameserver; bootstrap must stay off-tunnel
    // (#DIRECT) and domestic, never via the node it resolves.
    assert.match(p.engineConfig, /proxy-server-nameserver:/, mode);
    assert.ok(p.engineConfig.includes(
      "- 'https://223.5.5.5/dns-query#DIRECT'"), mode);
    assert.ok(p.engineConfig.includes("- '119.29.29.29#DIRECT'"), mode);
    // 119.29.29.29 DoH IP endpoint fails in isolation; the
    // plain-UDP form above is the only 119 bootstrap entry.
    assert.doesNotMatch(p.engineConfig,
      /https:\/\/119\.29\.29\.29\/dns-query/, mode);
    // Main nameservers stay foreign DoH (now reached via the
    // node through MATCH,FlyLink); domestic DIRECT resolution
    // stays on direct-nameserver, which respect-rules does
    // not rule-match.
    assert.ok(p.engineConfig.includes("- https://1.1.1.1/dns-query"), mode);
    assert.ok(p.engineConfig.includes("- https://8.8.8.8/dns-query"), mode);
    assert.match(p.engineConfig,
      /direct-nameserver: \[223\.5\.5\.5, 119\.29\.29\.29\]/, mode);
  }
});

test("every mode: intranet names filtered from fake-ip, empty NOERROR", async () => {
  for (const mode of ["global", "rule", "auto"]) {
    const p = await projection(mode);
    assert.match(p.engineConfig, /fake-ip-filter:/, mode);
    for (const suffix of ["+.lan", "+.local", "+.home.arpa"]) {
      assert.ok(p.engineConfig.includes(`- '${suffix}'`),
        `${mode} filter ${suffix}`);
      assert.ok(p.engineConfig.includes(`'${suffix}':`),
        `${mode} policy ${suffix}`);
    }
    assert.match(p.engineConfig, /nameserver-policy:/, mode);
    // Empty NOERROR, not REFUSED: Mihomo answers both in
    // ~0ms, but Windows retries REFUSED across servers and
    // search suffixes (~12s .lan/.local slow failure).
    assert.equal(
      (p.engineConfig.match(/rcode:\/\/success/g) || []).length, 3, mode);
    assert.doesNotMatch(p.engineConfig, /rcode:\/\/refused/, mode);
    // No unproven filter entries (NTP/STUN/NCSI) sneak in.
    assert.doesNotMatch(p.engineConfig,
      /pool\.ntp\.org|msftconnecttest|msftncsi|stun/, mode);
  }
});
