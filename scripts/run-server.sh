#!/usr/bin/env bash
set -euo pipefail

# Generates a self-signed TLS certificate (if missing) and starts the
# solocast server with HTTPS enabled on the status page.

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CERT_DIR="${CERT_DIR:-$ROOT/certs}"
CERT="$CERT_DIR/cert.pem"
KEY="$CERT_DIR/key.pem"

# Runtime is `bun` or `node`, selected like the npm scripts do.
RUNTIME="${RUNTIME:-bun}"
ENTRY="${ENTRY:-src/server/main.ts}"

mkdir -p "$CERT_DIR"

if [[ ! -f "$CERT" || ! -f "$KEY" ]]; then
  echo "generating self-signed TLS certificate in $CERT_DIR" >&2

  # Collect the host's LAN IPv4 addresses for the certificate's SAN entries.
  SAN_ENTRIES=()
  while IFS= read -r ip; do
    [[ -n "$ip" ]] && SAN_ENTRIES+=("IP:$ip")
  done < <(
    hostname -I 2>/dev/null | tr ' ' '\n' | grep -E '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$' || true
  )

  SAN_ENTRIES+=("DNS:localhost" "IP:127.0.0.1")

  # Build the -addext argument list from the entries.
  SUBJECT_ALT_NAME="subjectAltName=$(IFS=,; echo "${SAN_ENTRIES[*]}")"

  openssl req -x509 -newkey rsa:2048 \
    -keyout "$KEY" \
    -out "$CERT" \
    -days 3650 -nodes \
    -subj "/CN=solocast" \
    -addext "$SUBJECT_ALT_NAME" >/dev/null 2>&1

  echo "generated $CERT" >&2
fi

export NS_TLS_CERT="$CERT"
export NS_TLS_KEY="$KEY"

exec "$RUNTIME" "$ENTRY" "$@"