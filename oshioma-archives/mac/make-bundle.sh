#!/bin/bash
# Builds "Oshioma Archives.zip": prebuilt app + production dependencies (pure JavaScript) + start script.
# Usage: bash mac/make-bundle.sh <output-dir>
set -euo pipefail
SRC="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${1:?output dir}"
STAGE="$OUT/Oshioma Archives App"
rm -rf "$STAGE" && mkdir -p "$STAGE/app"
(cd "$SRC" && npm run build --silent)
cp -R "$SRC/dist" "$STAGE/app/dist"
node -e 'const p=require(process.argv[1]);delete p.devDependencies;p.scripts={};require("fs").writeFileSync(process.argv[2],JSON.stringify(p,null,2))' "$SRC/package.json" "$STAGE/app/package.json"
(cd "$STAGE/app" && PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install --omit=dev --no-audit --no-fund --ignore-scripts --silent)
cp "$SRC/mac/Start Oshioma Archives.command" "$STAGE/"
cp "$SRC/mac/READ ME FIRST.txt" "$STAGE/"
(cd "$OUT" && rm -f "Oshioma Archives.zip" && zip -qry "Oshioma Archives.zip" "Oshioma Archives App")
echo "$OUT/Oshioma Archives.zip"
