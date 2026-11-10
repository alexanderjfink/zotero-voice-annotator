#!/bin/bash
# Run the Zotero Voice Annotator test suite.
# Set ZVA_PYTHON to the interpreter that has faster-whisper/pymupdf installed.
set -e
cd "$(dirname "$0")"

PYTHON="${ZVA_PYTHON:-/usr/bin/python3}"
export ZVA_PYTHON="$PYTHON"

echo "== generating fixture PDF (python: $PYTHON) =="
"$PYTHON" make-fixture.py

echo "== matcher tests =="
node match.test.js

echo "== live-logic tests =="
node live-logic.test.js

echo "== all tests passed =="
