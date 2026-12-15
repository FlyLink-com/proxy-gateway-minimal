import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProxyConfig } from "../services/config.mjs";
import { generateClashSubscription } from "../services/clash-subscription.mjs";

const rootDir = resolve(fileURLToPath(new URL("../../", import.meta.url)));
const protectedProxyConfigPath = resolve(rootDir, "config", "proxy-servers.json");
const protectedProxyConfigSkip = existsSync(protectedProxyConfigPath)
  ? false
  : "protected production proxy config is intentionally omitted from source artifacts";
const retiredPortalDomain = "portal.globalcirclecat.icu";
const retiredCloudDomains = [
  "sub.globalcirclecat.cloud",
  "portal.globalcirclecat.cloud"
];

test("Vultr TUIC template carries client parameters required by the managed listener", () => {
  const proxyConfig = loadProxyConfig({
    configPath: resolve(rootDir, "config", "proxy-servers.vultr-local-tuic.template.json"),
    env: {
      VULTR_TUIC_HOST: "edge.example.test",
      VULTR_TUIC_UUID: "11111111-1111-4111-8111-111111111111",
      VULTR_TUIC_PASSWORD: "synthetic-tuic-password",
      VULTR_TUIC_SNI: "edge.example.test"
    }
  });

  const [server] = proxyConfig.servers;
  assert.equal(server.name, "channel-vultr-a-tuic");
  assert.equal(server.provider, "vultr");
  assert.equal(server.region, "nrt");
  assert.equal(server.protocol, "tuic");
  assert.equal(server.credentialMode, "per-order");
  assert.equal(server.udpRelayMode, "native");
  assert.equal(server.congestionController, "bbr");
  assert.deepEqual(server.alpn, ["h3"]);

  const yaml = generateClashSubscription(proxyConfig);
  assert.match(yaml, /name: "channel-vultr-a-tuic"/);
  assert.match(yaml, /type: tuic/);
  assert.match(yaml, /udp-relay-mode: "native"/);
  assert.match(yaml, /congestion-controller: "bbr"/);
  assert.match(yaml, /sni: "edge\.example\.test"/);
  assert.match(yaml, /alpn:\n      - "h3"/);
  assert.doesNotMatch(yaml, /- DIRECT/);
});

test("Vultr multi-channel template follows VLESS Reality, Hy2, and TUIC channel plan", () => {
  const proxyConfig = loadProxyConfig({
    configPath: resolve(rootDir, "config", "proxy-servers.vultr-multichannel.template.json"),
    env: {
      VULTR_TUIC_HOST: "edge.example.test",
      VULTR_TUIC_UUID: "11111111-1111-4111-8111-111111111111",
      VULTR_TUIC_PASSWORD: "synthetic-tuic-password",
      VULTR_TUIC_SNI: "edge.example.test",
      VULTR_VLESS_REALITY_HOST: "vless.example.test",
      VULTR_VLESS_REALITY_UUID: "22222222-2222-4222-8222-222222222222",
      VULTR_VLESS_REALITY_SNI: "www.example.test",
      VULTR_VLESS_REALITY_PUBLIC_KEY: "synthetic-public-key",
      VULTR_VLESS_REALITY_SHORT_ID: "synthetic-short-id",
      VULTR_HY2_HOST: "edge.example.test",
      VULTR_HY2_PASSWORD: "synthetic-hy2-password",
      VULTR_HY2_SNI: "edge.example.test"
    }
  });

  assert.deepEqual(proxyConfig.servers.map((server) => server.name), [
    "channel-vultr-a-vless-reality-tcp",
    "channel-vultr-a-hy2",
    "channel-vultr-a-tuic",
  ]);
  assert.equal(proxyConfig.servers.some((server) => server.protocol === "ss"), false);

  const [stableCandidate, weakNetwork, canary] = proxyConfig.servers;
  assert.equal(stableCandidate.protocol, "vless");
  assert.equal(stableCandidate.subscriptionBundleRef, "vultr-production-a");
  assert.equal(stableCandidate.channelPool, "stable");
  assert.equal(stableCandidate.channelRole, "stable");
  assert.equal(stableCandidate.network, "tcp");
  assert.equal(stableCandidate.port, 8443);
  assert.equal(stableCandidate.flow, "xtls-rprx-vision");
  assert.equal(stableCandidate.uuid, "22222222-2222-4222-8222-222222222222");
  assert.equal(stableCandidate.serverName, "www.example.test");
  assert.deepEqual(stableCandidate.realityOpts, {
    publicKey: "synthetic-public-key",
    shortId: "synthetic-short-id"
  });
  assert.equal(stableCandidate.subscriptionEligible, true);
  assert.equal(stableCandidate.stableProtocolApproved, true);

  assert.equal(weakNetwork.name, "channel-vultr-a-hy2");
  assert.equal(weakNetwork.protocol, "hysteria2");
  assert.equal(weakNetwork.subscriptionBundleRef, "vultr-production-a");
  assert.equal(weakNetwork.channelPool, "weak-network");
  assert.equal(weakNetwork.channelRole, "weak-network");
  assert.equal(weakNetwork.qualityClass, "weak-network");
  assert.equal(weakNetwork.port, 10443);
  assert.equal(weakNetwork.password, "synthetic-hy2-password");
  assert.equal(weakNetwork.subscriptionEligible, true);
  assert.deepEqual(weakNetwork.runtimePolicy, {
    sniff: {
      enabled: true,
      rewriteDomain: true,
      tcpPorts: "80,443,8000-9000",
      udpPorts: "all"
    },
    outbound: {
      mode: 4
    },
    trafficStats: {
      loopbackOnly: true,
      listenEnv: "EDGE_HYSTERIA2_TRAFFIC_STATS_LISTEN"
    }
  });

  assert.equal(canary.name, "channel-vultr-a-tuic");
  assert.equal(canary.protocol, "tuic");
  assert.equal(canary.subscriptionBundleRef, "vultr-production-a");
  assert.equal(canary.port, 443);
  assert.equal(canary.channelPool, "canary");
  assert.equal(canary.channelRole, "canary");
  assert.equal(canary.stableProtocolApproved, false);
  assert.deepEqual(canary.alpn, ["h3"]);

  const yaml = generateClashSubscription(proxyConfig);
  assert.match(yaml, /name: "channel-vultr-a-vless-reality-tcp"/);
  assert.match(yaml, /type: vless/);
  assert.match(yaml, /reality-opts:\n      public-key: "synthetic-public-key"\n      short-id: "synthetic-short-id"/);
  assert.match(yaml, /name: "channel-vultr-a-hy2"/);
  assert.match(yaml, /type: hysteria2/);
  assert.match(yaml, /name: "channel-vultr-a-tuic"/);
  assert.match(yaml, /type: tuic/);
  assert.match(yaml, /name: AUTO/);
  const autoGroup = yaml.slice(yaml.indexOf("  - name: AUTO\n"), yaml.indexOf("\n  - name: WEAK-NETWORK"));
  assert.doesNotMatch(autoGroup, /channel-sgp/);
  assert.doesNotMatch(yaml, /Shadowsocks|channel-vultr-a-ss-tcp|type: ss/);
});

test("Vultr multi-channel template separates runtime listen tuples from web and UDP canary ports", () => {
  const proxyConfig = loadProxyConfig({
    configPath: resolve(rootDir, "config", "proxy-servers.vultr-multichannel.template.json"),
    env: {
      VULTR_TUIC_HOST: "edge.example.test",
      VULTR_TUIC_UUID: "11111111-1111-4111-8111-111111111111",
      VULTR_TUIC_PASSWORD: "synthetic-tuic-password",
      VULTR_TUIC_SNI: "edge.example.test",
      VULTR_VLESS_REALITY_HOST: "vless.example.test",
      VULTR_VLESS_REALITY_UUID: "22222222-2222-4222-8222-222222222222",
      VULTR_VLESS_REALITY_SNI: "www.example.test",
      VULTR_VLESS_REALITY_PUBLIC_KEY: "synthetic-public-key",
      VULTR_VLESS_REALITY_SHORT_ID: "synthetic-short-id",
      VULTR_HY2_HOST: "edge.example.test",
      VULTR_HY2_PASSWORD: "synthetic-hy2-password",
      VULTR_HY2_SNI: "edge.example.test"
    }
  });

  const runtimeTuples = proxyConfig.servers.map((server) => {
    const transport = server.protocol === "vless" ? "tcp" : "udp";
    return `${server.physicalNodeRef}:${transport}:${server.port}`;
  });

  assert.deepEqual(runtimeTuples, [
    "vultr-nrt-a:tcp:8443",
    "vultr-nrt-a:udp:10443",
    "vultr-nrt-a:udp:443"
  ]);
  assert.equal(new Set(runtimeTuples).size, runtimeTuples.length);
  assert.equal(runtimeTuples.some((tuple) => tuple.endsWith(":tcp:443")), false);
});

test("production proxy config contains no destroyed SGP channels", { skip: protectedProxyConfigSkip }, () => {
  const proxyConfig = loadProxyConfig({
    configPath: protectedProxyConfigPath,
    env: {
      VULTR_TUIC_HOST: "jp.gccwebos.com",
      VULTR_TUIC_UUID: "11111111-1111-4111-8111-111111111111",
      VULTR_TUIC_PASSWORD: "synthetic-tuic-password",
      VULTR_TUIC_SNI: "jp.gccwebos.com",
      VULTR_VLESS_REALITY_HOST: "jp.gccwebos.com",
      VULTR_VLESS_REALITY_UUID: "22222222-2222-4222-8222-222222222222",
      VULTR_VLESS_REALITY_SNI: "www.cloudflare.com",
      VULTR_VLESS_REALITY_PUBLIC_KEY: "synthetic-public-key",
      VULTR_VLESS_REALITY_SHORT_ID: "synthetic-short-id",
      VULTR_HY2_HOST: "jp.gccwebos.com",
      VULTR_HY2_PASSWORD: "synthetic-hy2-password",
      VULTR_HY2_SNI: "jp.gccwebos.com"
    }
  });

  const jpHy2 = proxyConfig.servers.find((server) => server.name === "channel-vultr-a-hy2");
  const jpTuic = proxyConfig.servers.find((server) => server.name === "channel-vultr-a-tuic");
  assert.equal(jpHy2?.host, "jp.gccwebos.com");
  assert.equal(jpHy2?.sni, "jp.gccwebos.com");
  assert.equal(jpTuic?.host, "jp.gccwebos.com");
  assert.equal(jpTuic?.sni, "jp.gccwebos.com");
  assert.equal(proxyConfig.servers.some((server) => server.name.includes("sgp")), false);
});

test("active proxy configs do not reference the retired SGP portal domain", () => {
  for (const fileName of ["proxy-servers.vultr-multichannel.template.json"]) {
    const content = readFileSync(resolve(rootDir, "config", fileName), "utf8");
    assert.doesNotMatch(content, new RegExp(retiredPortalDomain.replaceAll(".", "\\.")), fileName);
  }
});

test("protected proxy config does not reference the retired SGP portal domain", { skip: protectedProxyConfigSkip }, () => {
  const content = readFileSync(protectedProxyConfigPath, "utf8");
  assert.doesNotMatch(content, new RegExp(retiredPortalDomain.replaceAll(".", "\\.")), "proxy-servers.json");
});

test("active proxy configs do not retain retired globalcirclecat.cloud public domains", () => {
  for (const fileName of ["proxy-servers.vultr-multichannel.template.json"]) {
    const content = readFileSync(resolve(rootDir, "config", fileName), "utf8");
    for (const domain of retiredCloudDomains) {
      assert.doesNotMatch(content, new RegExp(domain.replaceAll(".", "\\.")), `${fileName}:${domain}`);
    }
    assert.match(content, /"sub\.gccwebos\.com"/, fileName);
    assert.match(content, /"portal\.gccwebos\.com"/, fileName);
  }
});

test("protected proxy config does not retain retired globalcirclecat.cloud public domains", { skip: protectedProxyConfigSkip }, () => {
  const content = readFileSync(protectedProxyConfigPath, "utf8");
  for (const domain of retiredCloudDomains) {
    assert.doesNotMatch(content, new RegExp(domain.replaceAll(".", "\\.")), `proxy-servers.json:${domain}`);
  }
  assert.match(content, /"sub\.gccwebos\.com"/, "proxy-servers.json");
  assert.match(content, /"portal\.gccwebos\.com"/, "proxy-servers.json");
});
