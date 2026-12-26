#!/usr/bin/env bash
# Starts llama-server on Linux or macOS.
# Edit these defaults or override them with environment variables.
set -euo pipefail

LLAMA_DIR="${LLAMA_DIR:-$HOME/LocalAI/llama.cpp}"
MODEL_DIR="${MODEL_DIR:-$HOME/LocalAI/models}"
MODEL="${MODEL:-$MODEL_DIR/gemma-4-26B-A4B-it-uncensored-Q4_K_M.gguf}"
MMPROJ="${MMPROJ:-$MODEL_DIR/mmproj-gemma-4-26B-A4B-it-Q8_0.gguf}"
SLOT_DIR="${SLOT_DIR:-$LLAMA_DIR/slot-cache}"
ALIAS="${ALIAS:-gemma4-26b}"
THREADS="${THREADS:-6}"
PORT="${PORT:-8080}"

if [ -x "$LLAMA_DIR/llama-server" ]; then
  LLAMA_SERVER="$LLAMA_DIR/llama-server"
elif command -v llama-server >/dev/null 2>&1; then
  LLAMA_SERVER="$(command -v llama-server)"
else
  echo "llama-server not found. Put it in $LLAMA_DIR or add it to PATH." >&2
  exit 1
fi

mkdir -p "$SLOT_DIR"
cd "$LLAMA_DIR"
exec "$LLAMA_SERVER" -m "$MODEL" --mmproj "$MMPROJ" --alias "$ALIAS" -t "$THREADS" -c 16384 -b 1024 -ub 512 -np 1 -fa on -ctk q8_0 -ctv q8_0 --jinja --host 127.0.0.1 --port "$PORT" --slot-save-path "$SLOT_DIR"
