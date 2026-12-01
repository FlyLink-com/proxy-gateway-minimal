#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
dir=$(mktemp -d)
trap 'rm -rf -- "$dir"' EXIT
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=127.0.0.1' \
  -addext 'subjectAltName=IP:127.0.0.1' -addext 'extendedKeyUsage=serverAuth' \
  -keyout "$dir/server.key" -out "$dir/server.crt" 2>"$dir/openssl.log" || { cat "$dir/openssl.log" >&2; exit 1; }
export NODE_EXTRA_CA_CERTS="$dir/server.crt" PLAN50_TEST_TLS_KEY="$dir/server.key" PLAN50_TEST_TLS_CERT="$dir/server.crt"
unset NODE_TLS_REJECT_UNAUTHORIZED
if [[ "${1:-}" == "--worker" ]]; then
  npm --prefix workers/control-plane test
elif [[ "${1:-}" == "--full" ]]; then
  node --test --test-concurrency=1 workers/control-plane/test/checkout-{portal-isolated,confirm-isolated,parity}.test.mjs
else
  node --test --test-name-pattern='50 GB HTTPS|50 GB standalone service' workers/control-plane/test/checkout-portal-isolated.test.mjs
fi
