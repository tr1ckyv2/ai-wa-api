#!/usr/bin/env bash
# Downloads a GGUF model in parallel parts and joins them.
# Usage: bash download-model.sh <gguf-url> <output-file> [parts]
# Example: bash download-model.sh "https://huggingface.co/.../model.gguf" "/c/LocalAI/models/model.gguf" 8
set -u
U="${1:?gguf url is required}"
OUT="${2:?output file is required}"
N="${3:-8}"
DIR="$(mktemp -d)"

SIZE=$(curl -sIL --ssl-no-revoke "$U" | tr -d '\r' | grep -i '^content-length:' | tail -1 | awk '{print $2}')
if [ -z "${SIZE:-}" ]; then echo "Could not read Content-Length"; rm -rf "$DIR"; exit 1; fi
echo "Total size: $SIZE bytes"
CH=$(( (SIZE + N - 1) / N ))

for i in $(seq 0 $((N - 1))); do
  s=$((i * CH))
  e=$((s + CH - 1))
  if [ "$e" -ge "$SIZE" ]; then e=$((SIZE - 1)); fi
  curl -sL --ssl-no-revoke --retry 8 --retry-all-errors -r "$s-$e" -o "$DIR/part.$i" "$U" > "$DIR/log.$i" 2>&1 &
done
wait

got=0
for i in $(seq 0 $((N - 1))); do got=$((got + $(stat -c %s "$DIR/part.$i" 2>/dev/null || echo 0))); done
echo "Downloaded: $got / $SIZE"
if [ "$got" != "$SIZE" ]; then echo "Incomplete download - try again"; rm -rf "$DIR"; exit 1; fi

mkdir -p "$(dirname "$OUT")"
: > "$OUT"
for i in $(seq 0 $((N - 1))); do cat "$DIR/part.$i" >> "$OUT"; done
echo "Joined: $(stat -c %s "$OUT") bytes -> $OUT"
rm -rf "$DIR"
echo "MODEL_READY"
