import assert from "node:assert/strict";
import test from "node:test";
import {
  decorateThirdPartyServers, FLINK_AD_SERVERS,
} from "../services/platform/third-party-subscription-render.mjs";
import { generateClashSubscription } from "../services/clash-subscription.mjs";

const node = (name, countryCode, host) => ({
  name, displayName: name, countryCode, region: countryCode,
  protocol: "vless", host, port: 443,
  uuid: "00000000-0000-4000-8000-000000000001", network: "tcp", tls: true,
});

test("bilingual flag naming renumbers continuously per region", () => {
  const decorated = decorateThirdPartyServers([
    node("🇭🇰Hong Kong 05", "HK", "hk5.example"),
    node("🇭🇰Hong Kong 03", "HK", "hk3.example"),
    node("🇯🇵Japan 01", "JP", "jp1.example"),
    node("🇺🇸United States 01", "US", "us1.example"),
  ]);
  assert.deepEqual(decorated.map((n) => n.subscriptionDisplayName), [
    "🇭🇰 香港 Hong Kong 03",
    "🇭🇰 香港 Hong Kong 01",
    "🇯🇵 日本 Japan 01",
    "🇺🇸 美国 United States 01",
  ]);
});

test("ad slots are short, flag-free, safe placeholder", () => {
  assert.deepEqual(FLINK_AD_SERVERS.map((n) => n.subscriptionDisplayName), [
    "flinkvpn.com 新用户送10 Coins",
    "安卓/Win/Mac 客户端 flinkvpn.com",
    "售后支持：官网登录问AI",
  ]);
  for (const ad of FLINK_AD_SERVERS) {
    assert.equal(ad.host, "127.0.0.1");
    assert.equal(ad.thirdParty, true);
    // Android SafeProxyConfig rejects the whole subscription when any
    // supported vless node has tls != true (2026-12-28 OPPO outage).
    assert.equal(ad.tls, true);
    assert.equal(ad.serverName, "flinkvpn.com");
  }
});

test("rendered ad nodes satisfy the Android vless validation contract", () => {
  const yaml = generateClashSubscription({ servers: [...FLINK_AD_SERVERS] });
  const blocks = yaml.split("\nproxy-groups:")[0]
    .split("\n  - name: ").slice(1);
  assert.equal(blocks.length, 3);
  // Keys Android SafeProxyConfig admits for vless (base + vless-specific).
  const allowed = new Set(["name", "type", "server", "port", "uuid", "udp",
    "tls", "network", "servername", "client-fingerprint", "flow",
    "packet-encoding", "reality-opts", "encryption", "skip-cert-verify"]);
  for (const block of blocks) {
    const fields = {};
    for (const line of block.split("\n")) {
      const match = line.match(/^(?:    )?([a-z-]+): (.+)$/);
      if (match) fields[match[1]] = match[2].replace(/^"|"$/g, "");
    }
    fields.name = block.split("\n")[0].replace(/^"|"$/g, "");
    for (const key of Object.keys(fields)) {
      assert.ok(allowed.has(key), `unexpected key ${key} breaks Android parsing`);
    }
    assert.equal(fields.type, "vless");
    assert.equal(fields.server, "127.0.0.1");
    assert.equal(fields.tls, "true");
    assert.equal(fields.network, "tcp");
    assert.equal(fields.servername, "flinkvpn.com");
    assert.match(fields.uuid,
      /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/);
    assert.ok([...fields.uuid.replaceAll("-", "")].some((c) => c !== "0"));
  }
});

test("clash GLOBAL group carries F-mark icon", () => {
  const yaml = generateClashSubscription({
    servers: [node("🇯🇵Japan 01", "JP", "jp1.example")],
  });
  assert.match(yaml,
    /icon: https:\/\/flinkvpn\.com\/apple-touch-icon\.png\?v=4/);
});

import { nameOwnServers } from "../services/platform/third-party-subscription-render.mjs";
import { filterServersBySupply } from "../../workers/control-plane/src/subscription-supply.mjs";

test("mixed own+third-party Japan numbering continues without collision", () => {
  const own = nameOwnServers([1, 2, 3].map((i) => ({
    name: `channel-jp-${i}`, countryCode: "JP", protocol: "vless",
    host: "jp.example", port: 443,
  })));
  const tp = decorateThirdPartyServers([
    node("🇯🇵Japan 01", "JP", "jp1.example"),
    node("🇯🇵Japan 02", "JP", "jp2.example"),
  ], own);
  assert.deepEqual(
    [...own, ...tp].map((n) => n.subscriptionDisplayName),
    ["🇯🇵 日本 Japan 01", "🇯🇵 日本 Japan 02", "🇯🇵 日本 Japan 03",
     "🇯🇵 日本 Japan 04", "🇯🇵 日本 Japan 05"]);
});

test("ads follow third-party presence, not list membership", () => {
  const servers = [...FLINK_AD_SERVERS,
    { id: "tp1", thirdParty: true, name: "x" },
    { id: "own1", name: "own1" }];
  const list = filterServersBySupply(servers, {
    own: { mode: "none", ids: [] },
    thirdParty: { mode: "list", ids: ["tp1"] },
  });
  assert.equal(list.filter((s) => s.infoSlot).length, 3);
  const ownOnly = filterServersBySupply(servers, {
    own: { mode: "all", ids: [] },
    thirdParty: { mode: "none", ids: [] },
  });
  assert.equal(ownOnly.filter((s) => s.infoSlot).length, 0);
});

test("third-party list fully invalid drops ads too (403, no activation)", () => {
  // Every selected node disabled/removed: only ads would remain.
  // Filter must return empty so render fails node-unavailable
  // before first-pull activation is consumed.
  const servers = [...FLINK_AD_SERVERS,
    { id: "other", thirdParty: true, name: "x" }];
  assert.deepEqual(filterServersBySupply(servers, {
    own: { mode: "none", ids: [] },
    thirdParty: { mode: "list", ids: ["gone1", "gone2"] },
  }), []);
  assert.deepEqual(filterServersBySupply([...FLINK_AD_SERVERS], null), []);
});

import { DISTRIBUTION_CLIENT_ROUTING } from
  "../../shared/domain/subscription/subscription-distribution-routing.mjs";

test("3P-AUTO/3P-FALLBACK exclude infoSlot ads", () => {
  const real = { ...node("🇯🇵Japan 01", "JP", "jp1.example"),
    id: "tp1", thirdParty: true, subscriptionDisplayName: "🇯🇵 日本 Japan 01" };
  const yaml = generateClashSubscription({
    servers: [...FLINK_AD_SERVERS, real],
    [DISTRIBUTION_CLIENT_ROUTING]: true,
  });
  for (const group of ["3P-AUTO", "3P-FALLBACK"]) {
    const block = yaml.split(`name: ${group}`)[1].split("name:")[0];
    assert.match(block, /日本 Japan 01/);
    assert.doesNotMatch(block, /flinkvpn\.com|售后支持/);
  }
});

test("own preset labels gain country flag, groups reference flagged names", () => {
  const own = nameOwnServers([
    { name: "channel-vultr-jp-01-vless-reality-tcp", id: "channel_vultr_jp_01_vless_reality_tcp",
      countryCode: "JP", region: "nrt", protocol: "vless", host: "jp.example", port: 8443,
      uuid: "00000000-0000-4000-8000-000000000001", network: "tcp", tls: true,
      subscriptionDisplayName: "日本东京 · VLESS Reality", autoEligible: true },
    { name: "channel-vultr-jp-01-hy2", countryCode: "JP", region: "nrt",
      protocol: "hysteria2", host: "jp.example", port: 10443, password: "x",
      subscriptionDisplayName: "🇯🇵 日本东京 · Hysteria2", autoEligible: true, qualityClass: "weak-network" },
    { name: "channel-hk-01", countryCode: "HK", protocol: "vless",
      host: "hk.example", port: 443,
      uuid: "00000000-0000-4000-8000-000000000002", network: "tcp", tls: true,
      subscriptionDisplayName: "香港 · VLESS" },
  ]);
  assert.deepEqual(own.map((n) => n.subscriptionDisplayName), [
    "🇯🇵 日本东京 · VLESS Reality",
    "🇯🇵 日本东京 · Hysteria2",
    "🇭🇰 香港 · VLESS",
  ]);
  // Metering/credential keys untouched.
  assert.equal(own[0].name, "channel-vultr-jp-01-vless-reality-tcp");
  assert.equal(own[0].id, "channel_vultr_jp_01_vless_reality_tcp");
  // Idempotent on re-render.
  assert.deepEqual(nameOwnServers(own).map((n) => n.subscriptionDisplayName),
    own.map((n) => n.subscriptionDisplayName));
  const yaml = generateClashSubscription({ servers: own });
  for (const group of ["AUTO", "WEAK-NETWORK", "FALLBACK"]) {
    assert.match(yaml, new RegExp(`name: ${group}`));
  }
  // Proxy entries and group references carry the same flagged label.
  assert.ok((yaml.match(/🇯🇵 日本东京 · VLESS Reality/g) || []).length >= 2);
  assert.ok(!yaml.includes('"日本东京 · VLESS Reality"'));
});

test("flagging near-limit and colliding presets never breaks rendering", () => {
  const long = "日".repeat(126);
  const own = nameOwnServers([
    { name: "a", countryCode: "JP", subscriptionDisplayName: long },
    { name: "b", countryCode: "JP", subscriptionDisplayName: "日本东京 · VLESS" },
    { name: "c", countryCode: "JP", subscriptionDisplayName: "🇯🇵 日本东京 · VLESS" },
  ]);
  assert.equal(own[0].subscriptionDisplayName, long);
  assert.notEqual(own[1].subscriptionDisplayName, own[2].subscriptionDisplayName);
  assert.ok(own.every((n) => n.subscriptionDisplayName.length <= 128));
});
