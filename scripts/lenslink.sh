#!/usr/bin/env bash
# Build the LensLink web apps when needed, then start the server.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

PORT=""
HTTPS_PORT=""
FORCE_BUILD=0

usage() {
  cat <<'EOF'
Usage: ./scripts/lenslink.sh [--build] [--port PORT] [--https-port PORT]

Builds web/desktop and web/mobile when a dist/ directory is missing, then
starts the LensLink server with bun run start.

Options:
  --build            Rebuild both web apps before starting.
  --port PORT        Set the HTTP port, for example 4748.
  --https-port PORT  Set the HTTPS port, for example 8443.
  -h, --help         Show this help.
EOF
}

parse_port() {
  local flag="$1"
  local value="${2:-}"

  if [[ -z "$value" ]] || [[ ! "$value" =~ ^[0-9]{1,5}$ ]]; then
    echo "$flag needs a port number from 1 to 65535." >&2
    exit 2
  fi

  local number=$((10#$value))
  if (( number < 1 || number > 65535 )); then
    echo "$flag needs a port number from 1 to 65535." >&2
    exit 2
  fi

  printf '%s\n' "$number"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --build)
      FORCE_BUILD=1
      shift
      ;;
    --port)
      if [[ $# -lt 2 ]]; then
        echo "--port needs a port number from 1 to 65535." >&2
        exit 2
      fi
      PORT="$(parse_port "$1" "$2")"
      shift 2
      ;;
    --port=*)
      PORT="$(parse_port "--port" "${1#*=}")"
      shift
      ;;
    --https-port)
      if [[ $# -lt 2 ]]; then
        echo "--https-port needs a port number from 1 to 65535." >&2
        exit 2
      fi
      HTTPS_PORT="$(parse_port "$1" "$2")"
      shift 2
      ;;
    --https-port=*)
      HTTPS_PORT="$(parse_port "--https-port" "${1#*=}")"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if ! command -v bun >/dev/null 2>&1; then
  echo "bun is not installed. Install it from https://bun.sh, then rerun this script." >&2
  exit 1
fi

if [[ ! -d "$ROOT_DIR/node_modules" ]]; then
  echo "Installing workspace dependencies with bun install."
  bun install
fi

NEED_BUILD=$FORCE_BUILD
if [[ ! -d "$ROOT_DIR/web/desktop/dist" || ! -d "$ROOT_DIR/web/mobile/dist" ]]; then
  NEED_BUILD=1
fi

if [[ $NEED_BUILD -eq 1 ]]; then
  echo "Building web/desktop and web/mobile."
  bun run build:web
fi

server_args=()

if [[ -n "$PORT" ]]; then
  export LENSLINK_PORT="$PORT"
  server_args+=(--port "$PORT")
fi

if [[ -n "$HTTPS_PORT" ]]; then
  export LENSLINK_HTTPS_PORT="$HTTPS_PORT"
  server_args+=(--https-port "$HTTPS_PORT")
fi

cmd=(bun run start)
if (( ${#server_args[@]} > 0 )); then
  cmd+=(--)
  cmd+=("${server_args[@]}")
fi

echo "Starting LensLink."
exec "${cmd[@]}"
