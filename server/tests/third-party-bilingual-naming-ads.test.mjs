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
  }
});

test("clash GLOBAL group carries F-mark icon", () => {
  const yaml = generateClashSubscription({
    servers: [node("🇯🇵Japan 01", "JP", "jp1.example")],
  });
  assert.match(yaml,
    /icon: https:\/\/flinkvpn\.com\/apple-touch-icon\.png\?v=4/);
});
