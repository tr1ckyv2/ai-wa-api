#!/usr/bin/env bash
# Starts the bot on Linux or macOS.
set -euo pipefail
cd "$(dirname "$0")"
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js 20 or newer is required. Install Node.js first." >&2
  exit 1
fi
exec node index.js "$@"
