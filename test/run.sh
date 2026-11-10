#!/bin/bash
# Run the Marginal Voice test suite.
set -e
cd "$(dirname "$0")"

echo "== generating fixture PDF =="
/usr/bin/python3 make-fixture.py

echo "== matcher tests =="
node match.test.js

echo "== live-logic tests =="
node live-logic.test.js

echo "== all tests passed =="
