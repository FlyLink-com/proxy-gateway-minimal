// Zero-dependency Xray HandlerService gRPC client (h2c, loopback only).
//
// Why hand-rolled: the node agent ships without npm dependencies, and
// `xray api` has no add/remove-user subcommand. The wire format is small
// and stable: AlterInboundRequest{tag=1, operation=2 TypedMessage},
// TypedMessage{type=1, value=2}, AddUserOperation{user=1},
// RemoveUserOperation{email=1}, protocol.User{level=1, email=2,
// account=3 TypedMessage}, vless.Account{id=1, flow=2}.
//
// Secrets (client UUIDs) travel over stdin when this file runs as a CLI,
// never argv, and are never echoed in output.

import http2 from "node:http2";
import { pathToFileURL } from "node:url";

function varint(value) {
  let remaining = BigInt(value);
  const bytes = [];
  do {
    let byte = Number(remaining & 0x7fn);
    remaining >>= 7n;
    if (remaining > 0n) byte |= 0x80;
    bytes.push(byte);
  } while (remaining > 0n);
  return Buffer.from(bytes);
}

function lengthDelimited(field, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
  return Buffer.concat([varint((field << 3) | 2), varint(body.length), body]);
}

function typedMessage(type, value) {
  return Buffer.concat([lengthDelimited(1, type), lengthDelimited(2, value)]);
}

export function encodeAddUserOperation({ email, uuid, flow = "" }) {
  const account = Buffer.concat([
    lengthDelimited(1, uuid),
    ...(flow ? [lengthDelimited(2, flow)] : [])
  ]);
  const user = Buffer.concat([
    lengthDelimited(2, email),
    lengthDelimited(3, typedMessage("xray.proxy.vless.Account", account))
  ]);
  return typedMessage(
    "xray.app.proxyman.command.AddUserOperation",
    lengthDelimited(1, user)
  );
}

export function encodeRemoveUserOperation({ email }) {
  return typedMessage(
    "xray.app.proxyman.command.RemoveUserOperation",
    lengthDelimited(1, email)
  );
}

export function encodeAlterInboundRequest({ tag, operation }) {
  const typed = operation.kind === "remove"
    ? encodeRemoveUserOperation(operation)
    : encodeAddUserOperation(operation);
  return Buffer.concat([lengthDelimited(1, tag), lengthDelimited(2, typed)]);
}

function grpcFrame(message) {
  const frame = Buffer.alloc(5 + message.length);
  frame.writeUInt32BE(message.length, 1);
  message.copy(frame, 5);
  return frame;
}

function parseLoopbackServer(server) {
  const raw = String(server || "").trim();
  const separator = raw.lastIndexOf(":");
  const host = raw.slice(0, separator).replace(/^\[/, "").replace(/\]$/, "").toLowerCase();
  const port = Number.parseInt(raw.slice(separator + 1), 10);
  if (!["127.0.0.1", "localhost", "::1"].includes(host)
    || !Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error("xray api server must be loopback host:port");
  }
  return { host, port };
}

function alterInbound(session, authority, tag, operation, timeoutMs) {
  return new Promise((resolve, reject) => {
    const request = session.request({
      ":method": "POST",
      ":path": "/xray.app.proxyman.command.HandlerService/AlterInbound",
      ":authority": authority,
      "content-type": "application/grpc",
      te: "trailers"
    });
    let status = null;
    let grpcStatus = null;
    let grpcMessage = "";
    const timer = setTimeout(() => {
      request.close(http2.constants.NGHTTP2_CANCEL);
      reject(new Error("xray handler rpc timeout"));
    }, timeoutMs);
    const done = (fn, value) => { clearTimeout(timer); fn(value); };
    request.on("response", (headers) => {
      status = headers[":status"];
      if (headers["grpc-status"] !== undefined) grpcStatus = headers["grpc-status"];
      if (headers["grpc-message"]) grpcMessage = headers["grpc-message"];
    });
    request.on("trailers", (headers) => {
      grpcStatus = headers["grpc-status"];
      grpcMessage = headers["grpc-message"] || "";
    });
    request.on("data", () => {});
    request.on("error", (error) => done(reject, error));
    request.on("end", () => {
      // Trailers-only responses carry grpc-status in initial headers on
      // some servers; Node surfaces them via 'trailers' or response.
      // Success requires an explicit grpc-status 0. A bare HTTP 200
      // (wrong service behind the port) must never prove hotload.
      if (String(grpcStatus) === "0" && status === 200) {
        done(resolve, { ok: true });
      } else {
        let detail = "";
        try { detail = decodeURIComponent(grpcMessage || ""); } catch { detail = ""; }
        done(reject, new Error(
          `xray handler rpc failed status=${status} grpc=${grpcStatus} ${detail}`.trim()
        ));
      }
    });
    request.end(grpcFrame(encodeAlterInboundRequest({ tag, operation })));
  });
}

export async function applyXrayHotloadOperations({ server, tag, operations = [], timeoutMs = 5000 } = {}) {
  const { host, port } = parseLoopbackServer(server);
  if (!String(tag || "").trim()) throw new Error("inbound tag is required");
  const authority = host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;
  const session = http2.connect(`http://${authority}`);
  session.on("error", () => {});
  let applied = 0;
  try {
    for (const operation of operations) {
      await alterInbound(session, authority, tag, operation, timeoutMs);
      applied += 1;
    }
    return { ok: true, applied };
  } catch (error) {
    error.applied = applied;
    throw error;
  } finally {
    session.close();
  }
}

async function main() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  let input;
  try {
    input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    process.stdout.write(`${JSON.stringify({ ok: false, applied: 0, error: "invalid_input" })}\n`);
    process.exitCode = 1;
    return;
  }
  try {
    const result = await applyXrayHotloadOperations(input);
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({
      ok: false,
      applied: Number.isInteger(error.applied) ? error.applied : 0,
      error: String(error.message || "hotload_failed").slice(0, 300)
    })}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
