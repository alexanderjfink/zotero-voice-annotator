#!/bin/bash
set -e

cd "$(dirname "$0")"

VERSION=$(grep '"version"' manifest.json | head -1 | sed 's/.*"version": "\([^"]*\)".*/\1/')
OUTPUT="$PWD/zotero-voice-annotator-${VERSION}.xpi"

echo "Building Zotero Voice Annotator ${VERSION}..."

rm -f "${OUTPUT}"

# Stage the package. The main module gets a versioned filename because Gecko's
# startup cache keys compiled scripts by URL: keeping the same path made Zotero
# execute a stale compiled module after the XPI changed. bootstrap.js loads
# modules/zotero-voice-annotator-<version>.js for exactly this reason.
STAGE=$(mktemp -d)
trap 'rm -rf "$STAGE"' EXIT

cp manifest.json chrome.manifest updates.json bootstrap.js prefs.js README.md "$STAGE"/
cp -R chrome scripts locale skin helper "$STAGE"/
mkdir -p "$STAGE/modules"
cp modules/zotero-voice-annotator.js "$STAGE/modules/zotero-voice-annotator-${VERSION}.js"

(
  cd "$STAGE"
  zip -r -q "${OUTPUT}" . \
    -x "*/__pycache__/*" "*/.DS_Store" "*.DS_Store"
)

echo "Built: ${OUTPUT}"
