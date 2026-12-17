#!/bin/bash
# Double-click (or run) to start Oshioma Archives. Needs nothing pre-installed:
# on first run it downloads Node.js into this folder (no admin password, nothing system-wide).
set -euo pipefail
cd "$(dirname "$0")"
HERE="$(pwd)"
NODE="$HERE/runtime/node/bin/node"

case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) PLATFORM=darwin-arm64 ;;
  Darwin-*)     PLATFORM=darwin-x64 ;;
  Linux-x86_64) PLATFORM=linux-x64 ;;
  *) echo "Unsupported computer: $(uname -s) $(uname -m)"; exit 1 ;;
esac

if [ ! -x "$NODE" ]; then
  echo "First start: downloading Node.js for $PLATFORM (about 50 MB, one time only)…"
  BASE="https://nodejs.org/dist/latest-v22.x"
  SUMS="$(curl -fsSL "$BASE/SHASUMS256.txt")"
  FILE="$(echo "$SUMS" | awk '{print $2}' | grep -- "-$PLATFORM.tar.gz$" | head -1)"
  WANT="$(echo "$SUMS" | grep -- " $FILE$" | awk '{print $1}')"
  rm -rf runtime && mkdir -p runtime
  curl -fL --progress-bar -o runtime/node.tar.gz "$BASE/$FILE"
  GOT="$(shasum -a 256 runtime/node.tar.gz | awk '{print $1}')"
  if [ "$GOT" != "$WANT" ]; then echo "Download check failed (checksum mismatch). Please try again."; rm -rf runtime; exit 1; fi
  tar -xzf runtime/node.tar.gz -C runtime
  rm runtime/node.tar.gz
  mv runtime/node-v* runtime/node
  echo "Node.js ready."
fi

# Your archive lives next to this file, in "Oshioma Archives".
export OA_ROOT="${OA_ROOT:-$HERE/Oshioma Archives}"
echo "Starting Oshioma Archives… it will open in Safari. Leave this window open while you work."
exec "$NODE" --disable-warning=ExperimentalWarning "$HERE/app/dist/server/index.js" --open
