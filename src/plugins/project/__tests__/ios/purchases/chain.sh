#!/bin/sh
# The chain test, by hand (not in CI): a generated app in the iOS Simulator, whose page buys
# through Rust and the Swift plugin from the local StoreKit test store.
# Usage: chain.sh <simulator udid> [reuse]    reuse = keep the app of the last run, new tests only
# Needs what run.sh needs, plus Rust with aarch64-apple-ios-sim. The build takes about 3 GB in
# .build/. The first purchase after an install can go to Apple's sandbox (see run.sh): run again.
set -eu
cd "$(dirname "$0")"
HERE="$PWD"
DEVICE="$1"
APP=".build/chain/out/ios/Purchases.app"
LOG=".build/chain-test.log"

mkdir -p .build/Generated
if [ "${2:-}" != "reuse" ]; then
  CARGO_TARGET_DIR="$HERE/.build/chain/target" bun Chain/build.ts > .build/chain.log 2>&1 ||
    { tail -40 .build/chain.log; exit 1; }
fi

# The test bundle, built beside the small host app of run.sh.
bun -e 'import { PURCHASES_STORE_SWIFT } from "../../../generators/purchases/ios"; await Bun.write(".build/Generated/PurchasesStore.swift", PURCHASES_STORE_SWIFT);'
cp -R Host Tests Chain project.yml .build/
(cd .build && xcodegen --quiet)
rm -f .build/dd/Build/Products/*.xctestrun
xcodebuild build-for-testing -project .build/PurchasesTests.xcodeproj -scheme Chain \
  -destination "platform=iOS Simulator,id=$DEVICE" -derivedDataPath .build/dd > .build/build.log 2>&1 ||
  { grep -E "error:" .build/build.log | sort -u; exit 1; }

# The same bundle, moved into the generated app, which becomes the host of the test.
PRODUCTS="$HERE/.build/dd/Build/Products"
BUILT="$PRODUCTS/Debug-iphonesimulator"
rm -rf "$BUILT/Purchases.app"
cp -R "$APP" "$BUILT/Purchases.app"
mkdir -p "$BUILT/Purchases.app/PlugIns"
cp -R "$BUILT/Host.app/PlugIns/ChainTests.xctest" "$BUILT/Purchases.app/PlugIns/"
codesign --force --sign - "$BUILT/Purchases.app"
RUN="$(ls "$PRODUCTS"/*.xctestrun)"
sed -i '' -e 's/Host\.app/Purchases.app/g' -e 's/app\.moku\.purchases\.host/app.moku.purchases.chain/g' "$RUN"

RESULT=".build/chain.xcresult"
rm -rf "$RESULT"
xcodebuild test-without-building -xctestrun "$RUN" -resultBundlePath "$RESULT" \
  -derivedDataPath .build/dd -destination "platform=iOS Simulator,id=$DEVICE" \
  -parallel-testing-enabled NO > "$LOG" 2>&1 &
PID=$!
# xcodebuild can stay alive long after the last test: 30 seconds to write its result, then stop.
SECONDS_LEFT=400
while kill -0 "$PID" 2>/dev/null && [ "$SECONDS_LEFT" -gt 0 ]; do
  sleep 1
  SECONDS_LEFT=$((SECONDS_LEFT - 1))
  if [ "$SECONDS_LEFT" -gt 30 ] && grep -q "TEST EXECUTE" "$LOG"; then SECONDS_LEFT=30; fi
done
kill "$PID" 2>/dev/null || true
wait "$PID" 2>/dev/null || true

xcrun xcresulttool get test-results tests --path "$RESULT" |
  grep -E '"(name|result)" : ".*(test[A-Z]|failed|Passed|Failed|Skipped)' || tail -20 "$LOG"
grep -q "TEST EXECUTE SUCCEEDED" "$LOG"
