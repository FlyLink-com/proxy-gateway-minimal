#!/usr/bin/env node
// External certificate probe (A batch, 2026-12-31).
//
// Observes the public TLS endpoint of each expected FlyLink
// domain from OUTSIDE the Worker (the Worker cannot read peer
// certificate expiry through fetch), then writes every result --
// success and failure alike -- back through the authenticated
// internal route POST /v1/internal/ops/certificate-expiry.
// Cadence: every 6h, aligned with the existing external
// watchdog; the watchdog stays the independent fallback and the
// ops alert center becomes the single primary notification
// source once the >= 7-day observe period ends.
//
// Usage (secret via environment only, never argv/logs):
//   OPS_CERT_PROBE_SECRET=... \
//   OPS_CERT_PROBE_ENDPOINT=https://<control-plane>/v1/internal/ops/certificate-expiry \
//   node scripts/ops-cert-probe.mjs [--dry-run]
//
// --dry-run prints the payload instead of posting (no secret
// needed). Domains default to the expected coverage list in
// workers/control-plane/src/ops-health-signals.mjs; override
// with OPS_CERT_EXPECTED_DOMAINS (comma separated) -- keep it
// identical to the Worker-side env or write-back is rejected
// as domain_not_allowlisted.
import tls from "node:tls";

const DEFAULT_DOMAINS = [
  "flinkvpn.com",
  "portal.flinkvpn.com",
  "admin.flinkvpn.com",
  "gccwebos.com",
  "portal.gccwebos.com",
  "admin.gccwebos.com",
  "sub.gccwebos.com",
];
const TIMEOUT_MS = 10_000;

function domains() {
  const raw = process.env.OPS_CERT_EXPECTED_DOMAINS;
  if (!raw) return DEFAULT_DOMAINS;
  return raw.split(",").map((part) => part.trim().toLowerCase())
    .filter(Boolean);
}

function probeDomain(domain) {
  return new Promise((resolve) => {
    const checkedAt = new Date().toISOString();
    // Validation stays ON (Node default). An expired or
    // misissued certificate therefore fails the handshake and
    // is reported as ok:false with its error class
    // (cert_has_expired, depth_zero_self_signed_cert, ...);
    // Node destroys the socket on authorization error and
    // getPeerCertificate() then returns nothing (verified
    // locally against a self-signed endpoint, Node 24), and
    // in-source CodeQL suppression does not take effect in
    // this repo (the xsd-callback precedent alert stays open),
    // so reading expiry off an invalid certificate is not
    // available. Coverage is preserved server-side: threshold
    // alerts fire from successful probes before expiry, the
    // last known not_after is retained on failure (known
    // expired stays red), and consecutive failures raise the
    // certificate_collection alert. No credentials or business
    // data are sent on this socket; write-back uses the
    // separate secret-authenticated HTTPS route.
    const socket = tls.connect({
      host: domain, port: 443, servername: domain,
      timeout: TIMEOUT_MS,
    });
    const done = (result) => {
      socket.destroy();
      resolve({ domain, checkedAt, ...result });
    };
    socket.once("secureConnect", () => {
      const cert = socket.getPeerCertificate();
      const notAfter = cert?.valid_to
        ? new Date(cert.valid_to) : null;
      if (!socket.authorized) {
        done({ ok: false, errorClass: "cert_unauthorized" });
        return;
      }
      if (!notAfter || !Number.isFinite(notAfter.getTime())) {
        done({ ok: false, errorClass: "cert_unreadable" });
        return;
      }
      done({ ok: true, notAfter: notAfter.toISOString() });
    });
    socket.once("timeout", () =>
      done({ ok: false, errorClass: "tls_timeout" }));
    socket.once("error", (error) =>
      done({
        ok: false,
        errorClass: String(error?.code ?? "tls_error")
          .toLowerCase().replace(/[^a-z0-9_:-]/g, "_").slice(0, 64),
      }));
  });
}

async function main() {
  const results = [];
  for (const domain of domains()) {
    results.push(await probeDomain(domain));
  }
  const payload = { source: "external_probe", results };
  if (process.argv.includes("--dry-run")) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }
  const endpoint = process.env.OPS_CERT_PROBE_ENDPOINT;
  const secret = process.env.OPS_CERT_PROBE_SECRET;
  if (!endpoint || !secret) {
    console.error(
      "OPS_CERT_PROBE_ENDPOINT and OPS_CERT_PROBE_SECRET required");
    process.exitCode = 2;
    return;
  }
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-flylink-cert-probe-secret": secret,
    },
    body: JSON.stringify(payload),
  });
  const text = await response.text();
  console.log(`write-back ${response.status} ${text.slice(0, 500)}`);
  if (!response.ok) process.exitCode = 1;
}

await main();
