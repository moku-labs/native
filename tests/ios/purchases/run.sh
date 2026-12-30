#!/bin/sh
# StoreKit tests of the generated PurchasesStore.swift, in the iOS Simulator, by hand (not in CI).
# Usage: run.sh <simulator udid> [test]    e.g. run.sh 3EFB… HostTests/PurchasesStoreTests/testX
# Needs Xcode, xcodegen and a booted Simulator; no Simulator window and no App Store account.
# The first purchase right after the host app is installed on a Simulator can go to Apple's
# sandbox and wait for a sign-in instead of the local test store (seen 2 of 2): run it again.
# Everything it builds goes to .build/ next to this file.
set -eu
cd "$(dirname "$0")"
DEVICE="$1"
ONLY="${2:-HostTests}"
LOG=".build/test.log"

mkdir -p .build/Generated
bun -e 'import { PURCHASES_STORE_SWIFT } from "../../../src/plugins/project/generators/purchases/ios"; await Bun.write(".build/Generated/PurchasesStore.swift", PURCHASES_STORE_SWIFT);'
cp -R Host Tests project.yml .build/
cd .build
xcodegen --quiet
set -- -project PurchasesTests.xcodeproj -scheme Host -destination "platform=iOS Simulator,id=$DEVICE" -derivedDataPath dd
if ! xcodebuild build-for-testing "$@" > build.log 2>&1; then
  grep -E "error:" build.log | sort -u
  exit 1
fi
cd ..

# xcodebuild can stay alive for minutes after the last test, so the verdict is read from its log.
xcodebuild test-without-building -project .build/PurchasesTests.xcodeproj -scheme Host \
  -destination "platform=iOS Simulator,id=$DEVICE" -derivedDataPath .build/dd \
  -parallel-testing-enabled NO "-only-testing:$ONLY" > "$LOG" 2>&1 &
PID=$!
SECONDS_LEFT=180
while kill -0 "$PID" 2>/dev/null && [ "$SECONDS_LEFT" -gt 0 ]; do
  sleep 1
  SECONDS_LEFT=$((SECONDS_LEFT - 1))
  if grep -qE "Test Suite '(Selected|All) tests' (passed|failed)" "$LOG"; then break; fi
done
kill "$PID" 2>/dev/null || true
wait "$PID" 2>/dev/null || true

grep -E "error:|MEASURE|Test Case .*(passed|failed)|Test Suite '(Selected|All) tests' (passed|failed)" "$LOG" || true
grep -qE "Test Suite '(Selected|All) tests' passed" "$LOG"
