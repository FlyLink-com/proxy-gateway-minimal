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
    const socket = tls.connect({
      host: domain, port: 443, servername: domain,
      timeout: TIMEOUT_MS,
      // Certificate metadata only: with validation on, Node
      // destroys the socket on authorization error and
      // getPeerCertificate() returns nothing (verified locally
      // against a self-signed endpoint, Node 24), so an expired
      // or misissued certificate -- the exact condition this
      // probe exists to report -- would be unreadable. No
      // credentials or business data are sent on this socket;
      // authorization is still judged manually below via
      // socket.authorized, and write-back uses the separate
      // secret-authenticated HTTPS route.
      // codeql[js/disabling-certificate-validation]
      rejectUnauthorized: false,
    });
    const done = (result) => {
      socket.destroy();
      resolve({ domain, checkedAt, ...result });
    };
    socket.once("secureConnect", () => {
      const cert = socket.getPeerCertificate();
      const notAfter = cert?.valid_to
        ? new Date(cert.valid_to) : null;
      const notAfterIso = notAfter
          && Number.isFinite(notAfter.getTime())
        ? notAfter.toISOString() : null;
      if (!socket.authorized) {
        // Expired/self-signed/misissued: a failure, never a
        // green success -- but carry the observed expiry so
        // the expiry verdict still sees the date.
        done({
          ok: false,
          errorClass: String(
            socket.authorizationError?.code
            ?? (notAfterIso && Date.parse(notAfterIso) < Date.now()
              ? "cert_has_expired" : "cert_unauthorized"))
            .toLowerCase().replace(/[^a-z0-9_:-]/g, "_").slice(0, 64),
          ...(notAfterIso ? { notAfter: notAfterIso } : {}),
        });
        return;
      }
      if (!notAfterIso) {
        done({ ok: false, errorClass: "cert_unreadable" });
        return;
      }
      done({ ok: true, notAfter: notAfterIso });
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
