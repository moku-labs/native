# project

> Complex plugin — capability registry + `.moku/tauri` generators (the shell, purchases and vendored notification plugin crates among them) + write-if-changed writer + mobile init-once-then-patch with build profiles + clean.

Owns everything about the generated Tauri project as *files*: the capability registry
(name → packaging metadata), all generators for `.moku/tauri/`, the write-if-changed
content-hash writer, the mobile completeness gate, the mobile patch pass, the placeholder
icon, and `clean`. It never spawns subprocesses — running `tauri` verbs is the `tauri`
plugin's job; `build` orchestrates the two.

Mobile permission codegen is conf-only (D-012): store, notification, clipboard-manager,
deep-link (custom-scheme-only, D-011), back, haptics and opener need no XML patch (the haptics
plugin merges `VIBRATE` itself), and tray is desktop-only (filtered from every mobile
target-set). The XML this plugin does write is presentation: the orientation lock, as
`Info.ios.plist` keys and an `android:screenOrientation` attribute on the main activity.
The one Kotlin source it styles is presentation too: the Android status bar icons follow
`app.backgroundColor` through the generated `MainActivity.kt`, and the same colour paints
the Android window and icon splash through the generated app theme. With `app.launch` the
Android shell also holds the game's still picture from its first frame until the page's
first frame, through a generated `MokuLaunch.kt` and two hooks in `MainActivity.kt`; see
[The Android launch still](#the-android-launch-still). An iOS app's own
`Info.plist` keys and privacy manifest come from the `ios` config block, and the mobile patch
pass keeps a kept iOS tree on them. With `app.localizations` both mobile trees also declare
the app's languages; see [The app's languages](#the-apps-languages).

Two additions reach past packaging. The `shell` capability generates a small Tauri plugin
crate, `tauri-plugin-moku-shell`, that installs the page contract
[`globalThis.__MOKU_NATIVE__` v1](#page-contract-v1) (Android: display rate, thermal state,
safe-area insets, device; iOS: the device alone, read in Rust); the `purchases` capability adds a second crate,
`tauri-plugin-moku-purchases` (Play Billing 8 on Android, StoreKit 2 on iOS), behind its `purchases` member. And the [build profiles](#build-profiles) shape the test builds: `debug`
patches the Android tree for an on-device build that installs next to the store app, and opens
an iOS build to the editor and Safari Web Inspector; `dev` is the store build a tester installs.

The `notification` capability is not a crates.io dependency: it copies a vendored, patched
`tauri-plugin-notification` into `plugins/notification/` and links it by path, so a
notification tap survives a cold start; see [The notification crate](#the-notification-crate).

## Tier

The plugin is about 8,700 lines of source in 40 files, with `mobile/` and `generators/` as
coordinating sub-domains. It stays **Complex**, not Very Complex, by decision:

- **The API is flat.** One `Api` type in `types.ts`, one `createProjectApi` factory; the
  sub-domains are reached through it, never through namespaced `api.mobile.*` /
  `api.generators.*` slices.
- **The sub-domains are stateless.** `mobile/` and `generators/` are plain functions over
  files and the frozen global config. Neither owns state, config or events, so neither needs
  the `types.ts` / `state.ts` / `api.ts` module directory of the Very Complex tier.
- **That is the Complex shape in spec/15 §2.4-2.5**: Standard files plus subdirectories for
  sub-domains. Very Complex is for coordinating modules that each own state and an API.

The size alone does not re-open the decision; a sub-domain that gains its own state or a
namespaced API slice does.

## Files

| File | Owns |
|---|---|
| `index.ts` | wiring only — the `api` factory plus the `onInit` config validation |
| `types.ts` | shared types and the public `Api` surface |
| `api.ts` | API factory: capability resolution + the generate/patch/clean/icon delegations |
| `validate.ts` | composition-time global-config validation, called from `onInit` |
| `layout.ts` | **the one owner of the output layout** — the desktop bundle-FORMAT table, the mobile `gen/<platform>` name, `genDirectoryPath(projectDir, target)` and `stagedWebPath(projectDir, target)`, exposed as `getBundleLayout({ target })` |
| `registry.ts` | the capability registry rows, the name guard, and `resolve()` |
| `orientation.ts` | the build-time orientation lock: its `Info.ios.plist` entries and its Android main-activity attribute |
| `xml.ts` | XML text escaping, shared by the plist sidecar and the manifest patch |
| `writer.ts` | write-if-changed (content hash) + the write-path guard |
| `icon.ts` | the embedded 1024x1024 placeholder PNG |
| `clean.ts` | target-scoped destructive cleanup behind the clean guards |
| `page-agent.ts` | the editor-agent scan of the built page (`detectPageAgent`) |
| `local-crates.ts` | the local Cargo packages of the generated `Cargo.toml` — the app package and every path crate (`getLocalCrates`) |
| `paths.ts` | **the one owner of path normalization/containment** — realpath resolution, case rules, the project-anchor walk, and the "is this derived state?" / "may we deliver here?" predicates shared by `clean.ts`, `validate.ts` and (via the API) `build`'s collect guard |
| `generators/*.ts` | one generated artifact each (see the table below) |
| `generators/shell/*.ts` | the shell plugin crate: `rust.ts` (Cargo.toml, build.rs, lib.rs, permissions), `page-script.ts` (the page contract), `android.ts` (the Kotlin library module), `index.ts` (orchestration) |
| `mobile/completeness.ts` | the `gen/<platform>` required-file set and the completeness gate |
| `mobile/identity.ts` | the app id a `gen/android` or `gen/apple` tree was initialised for, and setting a tree made for another id aside |
| `mobile/files.ts` | **the one owner of which generated files a patch may touch** — never anything under `gen/*/build` |
| `mobile/profile.ts` | the build-profile patches: the Gradle profile block, the debug app name in `strings.xml`, the debug network security config |
| `mobile/signing.ts` | the Android release-signing block in `app/build.gradle.kts` (the debug keystore in the debug profile) |
| `mobile/symbols.ts` | the Android native debug symbols block in `app/build.gradle.kts`, in every profile |
| `mobile/web-pack.ts` | the Android asset pack of the web build: its Gradle module, its entry in `settings.gradle`, the block in `app/build.gradle.kts`, and Gradle's memory limit |
| `mobile/marked-block.ts` | one marker-delimited block in a Gradle file: written once, then replaced in place |
| `mobile/manifest.ts` | the main `<activity>` and the `<application>` attributes in `app/src/main/AndroidManifest.xml` |
| `mobile/icon.ts` | the adaptive icon inset in `res/mipmap-anydpi-v26/ic_launcher*.xml` |
| `generators/purchases/*.ts` | the purchases plugin crate (Play Billing 8, StoreKit 2): `rust.ts` (Cargo.toml, build.rs, lib.rs, permissions), `android.ts` (the Kotlin library module with the billing pin), `ios.ts` (the Swift package: the StoreKit logic and the plugin class), `index.ts` (orchestration) |
| `generators/notification/*.ts` | the vendored notification plugin crate: `index.ts` (orchestration), `embed.ts` (`embedVendor`, reads `vendor/tauri-plugin-notification` into text), `vendored.ts` (**generated**, the crate as `VENDORED_FILES`; never edit it, run `bun run vendor:notification`) |
| `notification-icon.ts` | the Android small notification icon: the read of its source with the PNG check (the drawable name `moku_notification_icon` / `NOTIFICATION_ICON_NAME` and the file location `NOTIFICATION_ICON_FILE` live in `layout.ts`) |
| `mobile/shell-link.ts` | the check that every generated plugin crate (shell, purchases, notification) is linked into `gen/android`, by the crate's directory path |
| `mobile/system-bars.ts` | the Android status bar icon style in `app/src/main/java/**/MainActivity.kt`, from `app.backgroundColor` |
| `mobile/window-background.ts` | the Android window and icon-splash background in `res/values*/themes.xml` and `res/values/moku_window_background.xml`, from `app.backgroundColor` |
| `mobile/launch-still.ts` | the Android launch still from `app.launch`: the drawable, the translucent-start bools and theme item, the `MainActivity.kt` hooks, the placement maths and the image check |
| `mobile/launch-kotlin.ts` | the generated `MokuLaunch.kt` the launch still patch writes |
| `mobile/runner.ts` | the Xcode / Android-Studio runner-command rewrite |
| `mobile/xcode-settings.ts` | the iOS entitlements-modification setting (`project.pbxproj` + `project.yml`) |
| `mobile/ios-project.ts` | the iOS deployment target and privacy manifest (`project.pbxproj` + `project.yml`) |
| `mobile/localizations.ts` | what `app.localizations` declares in a kept tree: the iOS `Localizations/<tag>.lproj` folders (`project.pbxproj` + `project.yml`, the `Info.plist` restore) and the Android `res/xml/locales_config.xml` with `android:localeConfig` |
| `mobile/ios-plist.ts` | takes the debug keys out of `<slug>_iOS/Info.plist` outside the debug profile |
| `mobile/patch.ts` | orchestration only — which patches a platform needs, and in which order |

## Generated artifacts

| Path (under `projectDir`) | Generator | What it carries |
|---|---|---|
| `src-tauri/tauri.conf.json` | `generators/tauri-conf.ts` | identity, web build/dev wiring (with `build.removeUnusedCommands` in the store profile), the main window (title, `app.backgroundColor`, `devtools` in an iOS debug build), bundle metadata, Apple signing, the Android `versionCode`, a `plugins.<name>` block per **configured** capability |
| `src-tauri/Cargo.toml` | `generators/cargo.ts` | package manifest, `tauri` (`~2.12`, the 2.12.x line of `@tauri-apps/api`) with its cargo features (`devtools` in an iOS debug build), one pinned crate per plugin-backed capability, the `[profile.release]` size table, and the iOS-only `objc2` table |
| `src-tauri/build.rs` | `generators/build-script.ts` | `tauri_build::build()` — without it capabilities are never compiled in and `tauri build` fails |
| `src-tauri/src/lib.rs`, `src/main.rs` | `generators/rust.ts` | mobile entry point + one `.plugin(...)` line per capability + the iOS `.setup` hook: the safe area, and the idle timer with `app.keepScreenOn` + the iOS reader of the web build (see [The web build on iOS](#the-web-build-on-ios)) |
| `src-tauri/capabilities/default.json` | `generators/capabilities.ts` | `core:default` + every capability permission, scoped to Tauri's platform id (`macOS`, `iOS`, `windows`, `linux`, `android`) |
| `src-tauri/Entitlements.plist` | `generators/entitlements.ts` | App Store sandbox, only for `signing.apple.appStore` macOS builds with no consumer plist |
| `src-tauri/Info.ios.plist` | `generators/sidecar.ts` | iOS only, always written: any capability `sidecarPlist`, then `CFBundleDevelopmentRegion` (the first tag) and `CFBundleLocalizations` from `app.localizations`, then `ios.infoPlist`, then the debug profile's two keys, then the orientation lock, a later entry winning a shared key; an empty `<dict>` when nothing contributes |
| `placeholder-icon.png` | `icon.ts` | embedded 1024x1024 PNG, written only when `app.icon` is unset |
| `plugins/moku-shell/**` | `generators/shell/*.ts` | only when `shell` is composed for the target: the `tauri-plugin-moku-shell` crate (`Cargo.toml` with `links`, `build.rs`, `src/lib.rs`, `src/page.js`, `permissions/default.toml`) and its Android module (`android/build.gradle.kts`, manifest, R8 rules, `MokuShellPlugin.kt`, the per-profile `MokuShellProfile.kt`). The tree is the same for iOS (`android/**` is written there too and ignored off Android; `Cargo.toml` carries `libc` for the device read, `src/lib.rs` has `#[cfg(test)]` tests of its pure helpers that `cargo test` runs on the host) |
| `plugins/moku-purchases/**` | `generators/purchases/*.ts` | only when `purchases` is composed: the `tauri-plugin-moku-purchases` crate (`Cargo.toml` with `links`, `build.rs`, `src/lib.rs`, `permissions/default.toml`; no page script) and the native side of the target alone: on iOS the Swift package (`ios/Package.swift`, `ios/Sources/PurchasesStore.swift`, `ios/Sources/MokuPurchasesPlugin.swift`), on android the Android module (`android/build.gradle.kts` with `com.android.billingclient:billing-ktx:8.0.0`, an empty manifest, R8 rules, `MokuPurchasesPlugin.kt`) |
| `plugins/notification/**` | `generators/notification/*.ts` | only when `notification` is composed, on every target: the vendored `tauri-plugin-notification` crate (Rust, Kotlin, Swift, `build.rs`, the permission files, both licences), embedded from `vendor/` |
| `plugins/notification/android/src/main/res/drawable-nodpi/moku_notification_icon.png` | `api.ts` with `notification-icon.ts` | android only, with `notification` composed: the Android small icon, written as bytes (the generators are string-only), from `capabilities.notification.icon` or the app icon source |

Without the shell, nothing is written under `plugins/`, and the profiles differ by one key:
the store profile sets `build.removeUnusedCommands: true` in `tauri.conf.json`, so Tauri strips
the commands no capability grants, and the debug and dev profiles leave it out. An iOS debug
build adds what [Build profiles](#build-profiles) lists. With the shell, `Cargo.toml` gains
`tauri-plugin-moku-shell = { path = "../plugins/moku-shell" }`, `lib.rs` gains
`.plugin(tauri_plugin_moku_shell::init())`, and the capability file gains `moku-shell:default`.
`build.rs` and `default.toml` are generated from one list of six commands (`set_frame_rate`,
`thermal`, `insets`, `log`, `share`, `info`), so a granted command always exists.

With `purchases`, `Cargo.toml` gains `tauri-plugin-moku-purchases = { path = "../plugins/moku-purchases" }`,
`lib.rs` gains `.plugin(tauri_plugin_moku_purchases::init())`, the capability file gains
`moku-purchases:default`, and the shell crate comes too (see the registry below). Its
`build.rs`, `default.toml` and handler come from one list of four commands (`products`, `buy`,
`records`, `finish`); `lib.rs` forwards the page's `transactionId` to Kotlin or Swift under that same key.

Every generated `Cargo.toml`, on every target and in every profile, carries a release profile
that trades compile time for a smaller library. Its last line is `strip = true` on every target
but Android, which gets `strip = "debuginfo"`: Gradle copies the symbol table into the `.aab`
and strips the `.so` it packs (see [Native debug symbols](#native-debug-symbols)).

```toml
[profile.release]
codegen-units = 1
lto = true
opt-level = "s"
panic = "abort"
strip = true
```

Path fields (`build.frontendDist`, `bundle.macOS.entitlements`) are rebased onto
`src-tauri` in POSIX form, because that is where Tauri resolves them from.
`beforeDevCommand`/`beforeBuildCommand` use the object form with an explicit `cwd`, so a
monorepo consumer's web build runs in its own package.

### The web build on a phone

Tauri embeds the web build in the native library. Apple refuses an executable whose `__TEXT` is over
500 MB (error 90122), Google Play a base module over 500 MB, and an `.aab` holds one library per ABI,
so the art twice. So on a phone the web build ships as plain files:

| | Where the files are staged | Where they ship | How `lib.rs` reads them |
|---|---|---|---|
| iOS | `gen/apple/assets/web` | `<App>.app/assets/web` | files beside the executable |
| Android `.aab` | `gen/android/webassets/src/main/assets/web` | the install-time asset pack `webassets` | the app's assets, `web/…` |
| Android `.apk` | the same folder | the app's own assets | the same |

- `beforeBuildCommand` is `(<web.build>) && …` (the bracket closes on its own line): after a successful
  web build it replaces the staged folder with `<web.dist>`. On macOS the copy is an APFS clone and
  takes no extra disk. A Windows host gets a `cmd` line with relative paths instead of the `sh` one.
- `lib.rs` calls `generate_context!(assets = WebFiles::open())`, which embeds nothing, and `WebFiles`
  reads each file when the page asks for it. Page URLs do not change, and a missing file goes through
  Tauri's own fallbacks to `index.html`.
- Play installs an install-time pack together with the app, and Android merges it into the app's
  assets. So there is nothing to download later, and one reader serves the `.aab` and the `.apk`.
  The Gradle side is [the web pack](#the-android-web-pack).

`tauri ios dev` and `tauri android dev` still load the page from `web.devUrl`. A desktop target embeds
the web build.

## API

```ts
app.project.generate({ target: "macos" }); // profile defaults to "store"
app.project.generate({ target: "android", profile: "debug" });
// => { written: string[], unchanged: string[], skipped: string[] }

app.project.getCompleteness({ target: "android" });
// => { status: "not-applicable" | "not-initialized" | "incomplete" | "complete", missing?: string[] }

app.project.getBundleLayout({ target: "macos" });
// => { root: "src-tauri/target/release", formats: [{ directory, pattern }], genDirectory?: string }

await app.project.patchMobile({ target: "ios", runner: app.tauri.getRunner() });
await app.project.patchMobile({ target: "android", runner: app.tauri.getRunner(), profile: "debug" });
// => { patched: string[], unchanged: string[] }

await app.project.patchMobileIcons({ target: "android" }); // after `tauri icon`
// => { patched: string[], unchanged: string[] }

await app.project.detectPageAgent();
// => { agent: true, file: "page/main-4f2a.js" } | { agent: false }

await app.project.checkShellLinked({ target: "android", profile: "debug" }); // after the compile

await app.project.ensureIconSource();
// => absolute path to the 1024x1024 source PNG for `tauri icon`

await app.project.clean({ target: "android" }); // omit target to clean the whole projectDir
// => { removed: string[] }

app.project.resolve("deep-link", { mode: "scheme", scheme: "myapp" });
// => ResolvedCapability (registry row + conf/sidecarPlist/manifest)

app.project.isKnownCapability("store"); // => true
app.project.getRegistryRows(); // => copies of the 10 registry rows (consumed by doctor)
app.project.getRequiredFiles({ target: "android" }); // => required gen/android file set (consumed by doctor)
app.project.getDebugKeystore();
// => { path: "/home/me/.android/debug.keystore" | undefined, createCommand: 'mkdir -p "…" && keytool …' } (consumed by doctor)
await app.project.getLocalCrates();
// => { manifestPath: "<projectDir>/src-tauri/Cargo.toml",
//      packages: ["my-app", "tauri-plugin-moku-purchases", "tauri-plugin-moku-shell", "tauri-plugin-notification"] } (consumed by build)
```

- `generate({ target, profile? })` — writes/refreshes every pure artifact for a target into
  `projectDir` via write-if-changed. Desktop targets get the whole tree; mobile targets
  get the shared tree + conf (the `gen/` tree itself is created by `tauri android/ios
  init`, never by this plugin). When `shell` is composed, the shell crate too, with the
  profile baked into its page script; when `purchases` is composed, the purchases crate after
  it; when `notification` is composed, the vendored notification crate, and on android its
  small icon (read first, so a bad icon fails the pass before anything is written). `profile`
  defaults to `"store"`.
- `getCompleteness({ target })` — mobile `gen/<platform>` required-file-set gate. Desktop
  targets are `"not-applicable"`.
- `setAsideStaleTree({ target })` — when `gen/android` was initialised for another
  `applicationId`, or `gen/apple` for another `PRODUCT_BUNDLE_IDENTIFIER` (in `project.yml`),
  than `app.identifier` (the app id changed), renames it to `gen/<platform>.old-<old id>`
  (`-2`, `-3`, … when taken; never deleted, it may hold a keystore or hand edits) and logs one
  warn line, so the next `tauri android|ios init` writes a fresh tree. `build` calls it before
  the completeness read. A missing tree and a tree with no readable id get `undefined`.
- `getBundleLayout({ target })` — where that target's build output lands: the output root,
  the desktop bundle-format directories with their artifact globs, and the mobile
  `gen/<platform>` directory. `build`'s collect phase globs against this instead of keeping
  its own copy of the table, so the layout has exactly one owner (`layout.ts`).
- `patchMobile({ target, runner?, profile? })` — idempotent post-init patch pass, see below.
- `patchMobileIcons({ target })` — the [adaptive icon inset](#adaptive-icon-inset); iOS gets an
  empty result.
- `detectPageAgent()` — scans the built page for the editor agent, see
  [The page agent](#the-page-agent).
- `checkShellLinked({ target, profile? })` — fails when a composed generated crate (the shell,
  purchases, notification) is not linked into `gen/android`, see [Build profiles](#build-profiles).
- `ensureIconSource()` — returns `path.resolve(app.icon)` when configured, throwing a
  `[native]` error when that file is missing. When unset it writes the embedded
  placeholder PNG to `<projectDir>/placeholder-icon.png` and returns that path, so a
  brand-new app packages without drawing an icon first.
- `clean({ target? })` — deletes derived state. Mobile `target` → `gen/<platform>` only;
  desktop `target` → that target's bundle output; omitted → the whole `projectDir`.
- `clearMobileBuildOutput({ target })` — removes the PREVIOUS build output of a mobile
  target so the next compile writes into an empty tree: `gen/apple/build` for iOS, nothing
  for Android (Gradle manages its own `build` tree and reuses it correctly). Missing
  directory → `{ removed: [] }`. `build` calls it at the start of the compile phase; see
  [iOS rebuilds](#ios-rebuilds).
- `resolveDerivedPath(path)` — the one comparable form every containment guard in this
  framework compares in: real path (symlinks followed), NFC, case-folded where the
  filesystem is. `build`'s collect guard borrows it rather than keeping a second, lexical
  copy — a lexical guard is walked around by a single symlink. For comparison only, never
  for display or a filesystem call.
- `resolve(name, config?)` — typed registry lookup; throws when `name` isn't in the
  registry, or when resolving `"deep-link"` without a non-empty `scheme`.
- `isKnownCapability(name)` — runtime narrowing guard for capability names arriving
  from `config.system` as plain strings.
- `getDebugKeystore()` — the Android SDK debug keystore the debug profile signs with
  (`<home>/.android/debug.keystore`, home from `HOME`, else `USERPROFILE`) and the
  `mkdir -p … && keytool …` command that creates it. Never throws and never touches the
  filesystem; doctor's debug-keystore check reads it instead of keeping its own copy of the rule.
- `getLocalCrates()` — the local Cargo packages of the generated `src-tauri/Cargo.toml` (read
  from disk, so call it after `generate`): the `[package]` name first, then the key of every
  `[dependencies]` line written as `<name> = { path = "…" }` (the shell, purchases and notification crates),
  sorted by name, plus the manifest's absolute path. A crates.io crate, a `[build-dependencies]`
  entry and a target table are never listed. `build` hands the list to `cargo clean -p` when the
  shared Rust cache holds another copy's output of these crates. A missing manifest throws
  `[native] No generated Cargo.toml at "<path>".` with the way out (run the build again; codegen
  writes it). `clean` does not touch the shared cache: delete `<cacheDir>` by hand to reset it.

## Mobile presentation

Four config fields shape how the app sits on a phone screen. All four are build time
only.

**Orientation.** `app.orientation` locks the screen. Nothing locks it at runtime.

| `app.orientation` | `Info.ios.plist` | Android main activity |
|---|---|---|
| `"portrait"` | `UISupportedInterfaceOrientations` = Portrait; `~ipad` = Portrait, PortraitUpsideDown; `UIRequiresFullScreen` = true | `android:screenOrientation="portrait"` |
| `"landscape"` | both keys = LandscapeLeft, LandscapeRight; `UIRequiresFullScreen` = true | `android:screenOrientation="sensorLandscape"` |
| `"any"` / unset | no keys: the template's list (every orientation) stays | the attribute is removed |

`UIRequiresFullScreen` is there because App Store review refuses an iPad app that
restricts its orientations without it. Tauri merges `src-tauri/Info.ios.plist` into the
app's Info.plist on every iOS build. The writer never deletes a file, so the sidecar is
ALWAYS written on iOS, as an empty `<dict>` when nothing is locked: a stale portrait lock
cannot outlive a switch back to `any`. On Android, `any` likewise removes an attribute a
previous build wrote.

**Safe area (iOS).** wry leaves the WKWebView scroll view on `.automatic`, so UIKit shrinks
the page by the safe area (tauri-apps/tauri#8166). The generated `lib.rs` always carries a
`.setup` hook that sets `contentInsetAdjustmentBehavior` to `.never` on the `main` window,
through `objc2`, so the page gets the whole screen and CSS `env(safe-area-inset-*)` still
reports the notch. The hook and the `use tauri::Manager` it needs are `#[cfg(target_os =
"ios")]`, and `objc2 = "0.6"` sits in a `[target.'cfg(target_os = "ios")'.dependencies]`
table: neither adds a per-target difference to `lib.rs` or `Cargo.toml`, and no other
target compiles `objc2`. The window keeps tauri's default `main` label; the generator never sets one.

**Idle timer (iOS).** iOS refuses `navigator.wakeLock` until the first tap, so a page cannot
keep the screen on by itself. With `app.keepScreenOn`, the same `with_webview` closure, which
runs on the main thread, also calls `UIApplication.sharedApplication.setIdleTimerDisabled(true)`.
Unset, `lib.rs` is byte for byte what it was. Android keeps the screen on from the page.

**Window colour.** `app.backgroundColor` (`#rrggbb` or `#rrggbbaa`) becomes
`app.windows[0].backgroundColor`. It shows during launch and behind any gap the page does
not cover; unset, the platform default stays (white in light mode). On Android it also
picks the status bar icon colour, see [The Android status bar](#the-android-status-bar), and
paints the window and the icon splash, see [The Android window background](#the-android-window-background).

## The mobile patch pass

`patchMobile` runs these patches, in this order, and merges their results into one report
(a file two patches touched is listed once, as patched):

| Platform | Patches |
|---|---|
| android | build profile → release signing → native debug symbols → web pack → main-activity manifest attributes → status bar style → window background → launch still → locale config → runner command |
| ios | Xcode entitlements-modification setting → deployment target → privacy manifest → language folders → debug keys out of `Info.plist` (outside the debug profile) → runner command |

The profile patches run first, so the store profile cuts its Gradle block out byte for byte
wherever the signing block sits; see [Build profiles](#build-profiles).

The runner rewrite runs only when `runner` is passed. The api wrapper hands the Android
pass its manifest entries: every capability's `activity-attribute` entries, then the
orientation lock (last, so it wins a clash). It also hands it `app.backgroundColor`, for
the status bar style, the window background and the still's background, and the resolved
`app.launch`. The iOS pass gets `ios.privacyManifest`, reads
the minimum from `signing` and its profile from the `profile` option. Both passes get
`app.localizations`. A `gen/apple` tree that was never initialised reports nothing.

### The iOS project files

`tauri ios build` never runs xcodegen on a kept tree, and init runs before this pass, so a
change to `project.yml` alone reaches no build. A real build measured it: after a change to
`iosMinimumSystemVersion`, `MinimumOSVersion` kept the value of the first `tauri ios init`.
Every change here lands in `project.yml`, so a later xcodegen keeps it, and in each
`project.pbxproj`, the file Xcode reads today. All files are transformed before the first
write, so a refusal leaves the tree as it was.

**The deployment target.** `deploymentTarget.iOS` in `project.yml` and every
`IPHONEOS_DEPLOYMENT_TARGET` in `project.pbxproj` become `signing.apple.iosMinimumSystemVersion`,
or its default. Line endings (CRLF included) and every other byte survive, and a second pass
reports both files unchanged. A file without such a line is an error, because a silent no-op
is the bug this patch fixes:

```
[native] Could not find deploymentTarget.iOS in project.yml.
  Run clean for ios and build again, or report the project.yml Tauri generated.
```

**The privacy manifest.** With `ios.privacyManifest`, the file's bytes are copied to
`gen/apple/PrivacyInfo.xcprivacy` (a binary plist is legal) and the project names it:

| File | Where | What |
|---|---|---|
| `project.yml` | the first `sources:` after the top-level `targets:` (a `targetTemplates` block has its own above it) | `- path: PrivacyInfo.xcprivacy` + `buildPhase: resources` |
| `project.pbxproj` | `PBXBuildFile` section | the build file |
| `project.pbxproj` | `PBXFileReference` section | the file reference, `lastKnownFileType = text.xml`, `sourceTree = "<group>"` |
| `project.pbxproj` | `children` of the group the `PBXProject`'s `mainGroup` names | the reference |
| `project.pbxproj` | `files` of the `PBXResourcesBuildPhase` | the build file |

The four pbxproj lines carry two fixed ids. Each pass first drops every line with those ids
and the two yml lines, then inserts them, so a second pass is a no-op. The same code removes
them when the option is unset, and `PrivacyInfo.xcprivacy` goes with them: both files come
back to their exact bytes. A store pass therefore cleans a manifest an earlier build left.

A source that is not there is refused first, before any patch of the pass writes:

```
[native] ios.privacyManifest "<path>" was not found.
  Point config.ios.privacyManifest at the manifest file, or unset it.
```

A file that lacks an anchor is a `[native] Could not find <anchor> in <file>.` error, and no
manifest is written. With the option unset no anchor is needed, so an app that never set it
cannot start failing on a file it never touches.

### The iOS Info.plist

`tauri ios build` merges `Info.ios.plist` INTO `gen/apple/<slug>_iOS/Info.plist` for good
(measured with tauri-cli 2.11.4), so a key dropped from the sidecar stays in that file. A store
build of a tree that once built in debug would ship the debug build's App Transport Security.

Outside the debug profile, in the store and dev profiles, the pass therefore removes
`NSLocalNetworkUsageDescription` and `NSAppTransportSecurity` from that file, each with its
whole value, however deep it nests. The sidecar merge after it restores whatever the game
itself set in `ios.infoPlist`. The debug profile leaves the file alone.

The file is the `Info.plist` in the `gen/apple` directory that ends in `_iOS`; a tree where
tauri has not written it yet reports nothing. Line endings and every other byte survive, and a
file without the keys is reported unchanged. A key with no value after it is a broken file, and
an error instead of a store build that may still carry the key:

```
[native] Could not find the value of NSAppTransportSecurity in Info.plist.
  Run clean for ios and build again, or report the Info.plist Tauri generated.
```

### The app's languages

`app.localizations` is a list of BCP 47 tags, the development (fallback) language first. It is
what puts the app under the phone's per-app language setting. Not proved on a device yet: that
Xcode copies the `.lproj` folder references into the bundle, that aapt accepts the XML in the
generated tree, and that either OS shows the Language row.

**iOS.** The sidecar carries `CFBundleDevelopmentRegion` (the first tag) and
`CFBundleLocalizations` (the list); the app's own `ios.infoPlist` keys win. The patch pass
keeps one folder per tag, `gen/apple/Localizations/<tag>.lproj/InfoPlist.strings` (a comment
only), and names each folder as a resource of the app target:

| File | Where | What |
|---|---|---|
| `project.yml` | after the last entry of the app target's `sources:` | `- path: Localizations/<tag>.lproj` + `type: folder` + `buildPhase: resources` |
| `project.pbxproj` | right after `/* Begin PBXBuildFile section */` | the build file |
| `project.pbxproj` | right after `/* Begin PBXFileReference section */` | the folder reference, `lastKnownFileType = folder`, a quoted `path` |
| `project.pbxproj` | the end of the root group's `children` | the reference |
| `project.pbxproj` | the end of the Resources phase's `files` | the build file |

Each line sits at the other end of its list from the privacy manifest's, so the two patches
never swap places. The ids are `4D4F4B554C4F43000000`, then `B` (build file) or `F` (file
reference), then the tag's index as three hex digits; a pass drops the pbxproj lines with that
prefix, and the `- path: Localizations/*.lproj` entries of `project.yml`, before it writes.
All project files are transformed before the first write, so a missing anchor writes nothing.
A tag that left the list loses its `InfoPlist.strings` and the folders that leaves empty; a
file with other content is left alone, and nothing is removed recursively.

Unset, a tree an earlier build declared languages in is restored: first `Info.plist`
(`CFBundleLocalizations` removed, `CFBundleDevelopmentRegion` back to
`$(DEVELOPMENT_LANGUAGE)`; the sidecar merge writes back what `ios.infoPlist` asks for), then
the project files, down to their original bytes, and the folders. A tree that never had them
is not touched and needs no anchor.

**Android.** The pass writes `app/src/main/res/xml/locales_config.xml`, a marker comment and
one `<locale android:name="<tag>" />` per tag in list order, and sets
`android:localeConfig="@xml/locales_config"` on `<application>`. Unset, both go, only when the
file carries the marker; a hand-made file and its attribute stay. With a list, these are
`[native]` errors, raised before the Android pass writes anything:

- `locales_config.xml` without the marker;
- an `android:localeConfig` with another value;
- no `AndroidManifest.xml`, or no `<application>` in it.

### The Android status bar

`tauri android init` (cli 2.12) writes a `MainActivity.kt` that calls `enableEdgeToEdge()`.
Its default `SystemBarStyle.auto` picks the icon colour from the phone's night mode, not
from the app: a dark app on a light-mode phone gets dark icons on a dark page. When
`app.backgroundColor` is set, the patch rewrites that one call by the colour's relative
luminance (alpha ignored; below 0.179 is dark, where white and black icons contrast equally):

| `app.backgroundColor` | Call written | Icons |
|---|---|---|
| dark (`"#10161d"`) | `enableEdgeToEdge(statusBarStyle = SystemBarStyle.dark(Color.TRANSPARENT), navigationBarStyle = SystemBarStyle.dark(Color.TRANSPARENT))` | light |
| light (`"#ffffff"`) | the same with `SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT)` | dark |
| unset | the bare `enableEdgeToEdge()` again | the system's choice |

The styled call adds `import androidx.activity.SystemBarStyle` and
`import android.graphics.Color` after the last import. Going back to unset removes them
again when nothing else in the file uses them, so the generated bytes come back exactly.
Every other byte is kept, CRLF included, and a second pass reports the file unchanged.

The target is the one `MainActivity.kt` below `gen/android/app/src/main/java` that calls
`enableEdgeToEdge(` (build output is never searched). With a colour set, no such file, two
of them, or a call this patch did not write, is a `[native]` error with a fix-it. Without
a colour the patch only restores, and never fails. iOS needs no patch: its status bar
adapts to the page content on its own.

### The Android window background

The generated app theme (`Theme.Material3.DayNight.NoActionBar`) sets no window
background. Between the system's icon splash and the WebView's first paint the activity
window shows the theme default, dark in night mode: a dark flash of a few hundred
milliseconds at every launch. When `app.backgroundColor` is set, the patch writes:

| File | What |
|---|---|
| `res/values/moku_window_background.xml` | `<color name="moku_window_background">`, the colour in Android notation (`#rrggbbaa` becomes `#aarrggbb`) |
| `res/values*/themes.xml` | two items as the first lines of the app theme: `android:windowBackground` and `android:windowSplashScreenBackground` (`tools:targetApi="31"`, the Android 12+ icon splash), both `@color/moku_window_background` |

The app theme is the style `<application android:theme>` names in the manifest. Every
`themes.xml` that holds it gets the items (`values` and `values-night` in the generated
tree). Every written line and the colour file carry `<!-- moku:native window background -->`:
each pass removes its own lines and writes them again, so a second pass reports every file
unchanged, other bytes are kept (CRLF included), and going back to unset removes the lines
and the colour file and gives back the generated bytes. A colour file without the marker
is never touched. With a colour set, a manifest that names no `@style/` theme, a missing
`res/values/themes.xml`, or one without the app theme is a `[native]` error with a fix-it.
Without a colour the patch only restores, and never fails. The patch runs in every
`patchMobile` pass, so it comes back after `tauri android init` rewrites the theme.

### The Android launch still

From Android 12 the system draws its own splash (the launcher icon on the theme colour)
until the app's first frame, and the WebView's first frame comes later still. With
`app.launch` set, the app shows the game's still picture instead, at the place the game
draws it, from the shell's first frame until the page says its own first frame is on screen:

```ts
createApp({ config: { app: {
  name: "A Memory Missing",
  identifier: "studio.kitto.memorymissing",
  backgroundColor: "#F4E6CA",
  launch: {
    still: { image: "assets/splash/studio.webp", frame: { width: 1024, height: 1536 }, rect: { x: 215, y: 402, width: 600, height: 640 } },
    aspect: { min: 4 / 3, max: 21 / 9 }
  }
} } });
// Page side, once the first frame is on screen: window.__mokuLaunch?.ready();
```

| Field | Default | What |
|---|---|---|
| `still.image` | required | a `.png` or `.webp` file, resolved against the cwd as `app.icon` is; transparent outside the art |
| `still.frame` | required | the canvas the place is given in; it covers the game frame, centred (CSS `cover`) |
| `still.rect` | required | where the picture lies on that canvas |
| `aspect` | `{ min: 4 / 3, max: 21 / 9 }`, the engine's default | `{ min, max }` of the game frame's long side / short side; the frame is the largest centred rectangle inside it (the engine's `fitFrame`). The engine always fits its frame into a range, so a game that changes its renderer's range repeats it here |
| `orientation` | `app.orientation` when it is `"portrait"` or `"landscape"`, else `"portrait"` | the orientation the range is read in |
| `holdMaxMs` | `8000` | the still goes by itself when no `ready()` came |

The Android pass writes, after the window background:

| File | What |
|---|---|
| `res/drawable-nodpi/moku_launch_still.png` or `.webp` | the image's bytes; the extension follows its first bytes, and the file of the other extension is removed |
| `res/values/moku_launch.xml` | `<bool name="moku_launch_translucent">false</bool>` |
| `res/values-v30/moku_launch.xml` | the same bool, `true`: the window starts translucent on Android 11+, so the system shows no splash |
| `res/raw/moku_launch_keep.xml` | `<resources tools:keep="@drawable/moku_launch_still" />`: `MokuLaunch.kt` looks the still up by name at run time, so a release build's resource shrinker, which removes resources no code refers to statically, would strip it and the shell would draw the plain background |
| `res/values*/themes.xml` | one item of the app theme, after the start tag and after the window background lines: `android:windowIsTranslucent` = `@bool/moku_launch_translucent` |
| `MokuLaunch.kt` beside `MainActivity.kt`, same package | the generated object: it adds a view to the decor view that draws `app.backgroundColor` (alpha forced opaque, white unset) and the still at its place; after the first frame (API 30+, 700 ms later) the window turns opaque (a still that cannot be decoded logs `launch: the still picture could not be decoded` and the window still turns opaque); with no `ready()` the still goes after `holdMaxMs`, with `launch: no ready() in <n> ms, the still is removed` in logcat |
| `MainActivity.kt` | `MokuLaunch.attach(this)` after `super.onCreate(savedInstanceState)`, and an `onWebViewCreate` member that calls `MokuLaunch.bind(this, webView)` |

**The page contract.** `bind` adds `window.__mokuLaunch` to the page with one method,
`ready()`. The page calls `window.__mokuLaunch?.ready()` once its first frame is on screen
(the `?.` keeps a browser and an app without the still working). The first call waits for
the WebView to have that frame on screen (`postVisualStateCallback`) and then removes the
still; later calls do nothing.

The placement is `stillPlacement(window, launch)` in `launch-still.ts`, the tested twin of
the Kotlin maths: on the A26 (a 384 × 832 window) the A Memory Missing still lies at
`{ x: 31.125, y: 217.75, width: 325, height: 346.667 }`.

Every written line, the two bool files and the keep file carry the marker `moku:native launch still`
(`<!-- … -->` in XML, `// …` in Kotlin); the drawable is owned by its name. Each pass strips
its own lines first and writes them again, so a second pass reports every file unchanged,
other bytes are kept (CRLF included), and unsetting `app.launch` removes the owned files and
gives back `MainActivity.kt` and `themes.xml` byte for byte. A file without the marker is
never removed on unset, and a `MokuLaunch.kt` without it is never overwritten; a set pass
takes over a `moku_launch.xml` or `moku_launch_keep.xml` of that name, as the bool files are. The system bar patch
touches other lines of `MainActivity.kt`, so either order gives the same file.

With `app.launch` set, these are `[native]` errors, raised before the patch writes anything:
not exactly one `MainActivity.kt` that calls `super.onCreate(savedInstanceState)` (a second
one without that line is left alone), one without a `package` line, one that already overrides
`onWebViewCreate`, a `MokuLaunch.kt` native did not write, a manifest that names no app theme
or a `res/values/themes.xml` without it. The image is read in the first step of the Android
pass, next to the debug keystore check, so a missing file, or one that is not a PNG or WebP by
its first bytes, stops the pass before `build.gradle.kts` or the manifest is touched. Unset
never fails, and a tree it never touched reports nothing.

Not covered: Android 7 to 10 has no translucent start (no `Activity.setTranslucent` there),
so it shows the system preview window in `app.backgroundColor` until the still's first frame.
iOS has no launch still yet.

### The runner command

`tauri ios init` / `tauri android init` write a build phase that shells out to whichever
runner Tauri **detected from the environment** — `node tauri` from a plain shell,
`bun tauri` under `bun run` (`npm_execpath` is set), and also `npm run tauri --`,
`yarn tauri`, `pnpm tauri`, `cargo tauri`. None of those resolve inside Xcode or Android
Studio, so a build of a freshly-initialised tree fails on its first build phase. Passing
`runner` (from the `tauri` plugin's `runner()`) rewrites it to an absolute
`<node> <tauri.js> <verb>` invocation, with each path quoted so paths containing spaces
survive:

| Platform | Files rewritten | Everything else on the line | Quote form |
|---|---|---|---|
| ios | `gen/apple/project.yml` | `script: ` (with any indent / `- `) | `"…"` (YAML scalar) |
| ios | `gen/apple/*.xcodeproj/project.pbxproj` | `shellScript = "` | `\"…\"` (inside a pbxproj string) |
| android | `gen/android/buildSrc/**/*.{kt,kts,gradle}`, the two top-level `build.gradle.kts` | the string literal's opening `"` | `\"…\"` (inside a source string) |
| android | `gen/android/buildSrc/**/BuildTask.kt` (Kotlin shape, see below) | the rest of the file | Kotlin literals |

The match is **runner-agnostic but narrow**: on every line carrying ` ios xcode-script` /
` android android-studio-script`, only the runner-shaped token run directly before the verb is
replaced — `<binary> tauri` (optionally path-qualified), `npm run tauri --`, a bare `tauri`, or
an already-absolute quoted pair. A path qualifier never contains a quote or a backslash, so a
path-qualified runner (`/opt/homebrew/bin/node tauri`, written when an absolute node drives
`tauri ios init`) is matched from its first `/`, and the `"` that opens `shellScript = "…"` or
a Kotlin string stays put. Everything else survives byte for byte, including a shell
preamble such as `set -e` / `cd "$SRCROOT" &&` and the verb's own arguments. Each path is
escaped for the double-quoted shell word it lands in (`\`, `"`, `$`, backtick), and a path
containing a line break is refused with a `[native]` error. Omit `runner` and the rewrite is
skipped. The pass is idempotent: a second run rewrites the absolute pair onto itself and reports
every file unchanged — but an absolute pair whose Node path CHANGED (an fnm/nvm switch) is
re-patched, not left stale.

**The Android `BuildTask.kt` shape.** `tauri android init` (cli 2.12) does not write one
command string there. It writes the runner as Kotlin code, which Gradle runs with no shell:

```kotlin
val executable = """/opt/homebrew/bin/node""";
val args = listOf("tauri", "android", "android-studio-script");
```

The rewrite sets the raw-string `executable` to the absolute Node path, and every `listOf`
argument before `"android", "android-studio-script"` (`"tauri"`, npm's `"run", "--", "tauri"`)
to the one absolute `tauri.js` path. The executable is rewritten only in a file that also
has that `listOf`. Each path is escaped for its own Kotlin literal: in the `listOf` string,
`\`, `"` and `$` get a backslash; in the raw `"""…"""` string, which has no backslash
escapes, `$` and `"` become `${'$'}` / `${'"'}` templates and `\` stays as it is.
Everything else in the file is kept byte for byte, and a second pass reports it unchanged.

A file that invokes the verb behind a runner shape the match does **not** recognize is an
error, never an "unchanged" file — reporting success there ships a tree that fails on its
first Xcode/Android-Studio build phase, with nothing in the log pointing back here:

```
[native] Could not find a Tauri runner command before "ios xcode-script" in <file>.
  Set pluginConfigs.tauri.nodePath, or report the runner line Tauri generated.
```

A file whose `listOf` passes `"android", "android-studio-script"` but has no raw-string
`val executable = """…"""` beside it, or passes them outside a `listOf`, gets the same error.
A file that never mentions the verb is simply unchanged.

### The Android manifest

The manifest patch applies `activity-attribute` entries to the main `<activity>` of
`gen/android/app/src/main/AndroidManifest.xml`, and `application-attribute` entries to its
`<application>` start tag (the debug profile's `android:networkSecurityConfig`). Tauri has no
config key for what those elements carry, `android:screenOrientation` included. Both kinds
follow the same set / replace / remove rules below.

- **The main activity** is the one whose body declares `android.intent.action.MAIN`. A
  manifest with a single activity and no MAIN still has an obvious one. Comments and
  `<activity-alias>` never count, and a `>` inside a quoted value never ends a start tag.
- **Set** replaces the attribute's value in place, or inserts it as the first attribute,
  with the whitespace that already follows `<activity`: on the template's
  one-attribute-per-line layout that is a new line at the next attribute's indentation.
- **Remove** (`value: undefined`) drops the attribute with the whitespace before it — its
  whole line on that layout.
- Line endings (CRLF included) and every other byte survive; a second pass reports the
  manifest unchanged. Values are XML-escaped.
- `child` entries are not applied: no registry row carries one, and the official plugins
  merge their own manifest needs through build.rs.

With no attribute entry the manifest is not even read. A missing manifest, or an attribute
to SET with zero or several MAIN activities, fails:

```
[native] Could not find the main <activity> in <manifest>.
  Re-run the mobile init pass (tauri android init) or report the manifest Tauri generated.
```

A pass that only REMOVES leaves such a manifest as it is: there is nothing to remove, and
an app that never set an orientation must not start failing on a manifest it never touches.

## Build profiles

`generate`, `patchMobile` and `checkShellLinked` take a `profile`:

| Profile | What it is |
|---|---|
| `"store"` | the default, the shippable build |
| `"debug"` | an on-device test build, on Android and iOS; `build` refuses debug for other targets |
| `"dev"` | the store build a tester installs: same signing and bundle as store, and its page may carry the editor agent. The app config names the separate app (id, name, icon, `projectDir`, `outDir`); this plugin renames nothing |

The debug build stays a **release** build type, Rust and Gradle optimized, so measurements on
the phone match the store app (Decision D1). Every patch is idempotent, and the store and dev
profiles restore the bytes the tree had before the debug profile touched it.

**The dev profile** takes the store column of the table below on every line: the game's signing
key, no `.debug` suffix, no `(debug)` label, cleartext closed, no implied shell, and a page that
reads `build.profile === "release"` with no `-debug` in its id, no `share` and an untouched
console. It differs from store in one key: `build.removeUnusedCommands` is absent, so a dev
page keeps the commands the agent calls.

**Android.**

| What | Debug profile | Store profile |
|---|---|---|
| `app/build.gradle.kts` | `// MOKU-PROFILE-START … // MOKU-PROFILE-END` block: `applicationIdSuffix = ".debug"` on the release build type, so the debug app installs beside the store app | the block cut out, bytes restored exactly |
| signing | the SDK debug keystore, see [Signing](#signing) | the configured store keystore, as before |
| `res/values/strings.xml` | `app_name` and `main_activity_title` become `"<app.name> (debug)"`, escaped for aapt2 (`\'`, `\"`, `\\`, a leading `\@`/`\?`, `&amp;`, `&lt;`), after a `<!-- moku:native debug name <n> … -->` comment that keeps the original lines and the count `n` of renamed lines after it (a multi-line element is renamed onto one line) | touched only when that comment is there: the original lines come back. A tree never built in debug is not even written |
| `res/xml/network_security_config.xml` | written, first line `<!-- moku:native debug profile -->`, `<base-config cleartextTrafficPermitted="true" />`: cleartext to every host, so `ws://` reaches the editor over `adb reverse` and on the LAN (Decision D4b). A hand-made config it replaces is kept inside it (base64, `<!-- moku:native kept file … -->`), with a `ctx.log.warn` | a moku config is undone: the hand-made file it replaced is written back byte for byte, or the file is deleted when there was none. A config this plugin did not write is left alone, with a `ctx.log.warn` (Decision D4) |
| `<application android:networkSecurityConfig>` | `"@xml/network_security_config"`; a previous value is kept in the moku config (`<!-- moku:native kept attribute … -->`) | restored to that previous value, or removed when there was none. Next to a config this plugin did not write, left alone |
| the shell | composed even when `system` does not name it | only when `system` names it or `purchases` |
| the page | `build.profile === "debug"`, console forwarded to logcat, WebView debugging on, `share` present | `build.profile === "release"`, console untouched, no `share` |

Line endings follow the patched file (CRLF included). The debug label and the restore both
work on whole lines, so a name with `'`, `&` or `--` round-trips.

**iOS.** A debug build reaches the editor on the local network and takes Safari Web Inspector.
All three lines apply to `ios` in the `debug` profile only; the Android output does not change,
and the shell is not implied on iOS (Decision D3: console forwarding is Android). Naming it in
`system` still gives iOS the device read. As on Android, this plugin renames nothing.

| What | Debug profile |
|---|---|
| `tauri.conf.json` | `devtools: true` on the main window |
| `Cargo.toml` | `devtools` in the `tauri` features: a release build compiles the inspector only with it, so the window flag alone does nothing |
| `Info.ios.plist` | `NSLocalNetworkUsageDescription` (the sentence iOS shows when it asks) and `NSAppTransportSecurity` = `{ NSAllowsLocalNetworking: true }`, after `ios.infoPlist`, so they replace a game's own values in this profile only |

Back in store or dev, the sidecar has neither key, but `tauri ios build` has merged them into
the kept tree, so the patch pass takes them out: see [The iOS Info.plist](#the-ios-infoplist).

**The link check.** The Tauri CLI writes `gen/android/tauri.settings.gradle` from every
plugin's Android library. A tree initialised before a generated crate was added may not name
it, and then every call into it fails at runtime with no build error. `checkShellLinked`
therefore runs after the compile and checks that the settings file names the directory of
every composed row with a local crate (`plugins/moku-shell`, `plugins/moku-purchases`,
`plugins/notification`). It matches the directory path, not the crate's name: the notification
crate has the name of the crates.io plugin, so a tree made before this crate existed, which
linked the published plugin, would pass a name match and run unpatched Kotlin. The settings
text is read with backslashes turned into `/`, because a Windows host writes `\` paths:

```
[native] the shell plugin is not linked into gen/android (tree initialised before the shell was added).
  Run clean for android and build again.
```

For another crate it is the same sentence under the crate's directory name
(`the moku-purchases plugin is not linked …`, `the notification plugin is not linked …`).

Whether `tauri android build` regenerates that file, or only `tauri android init` does, is
still unverified (research Q1); the first real build of an existing tree answers it.

## Page contract v1

The shell's init script runs before page scripts, in the main frame (Tauri 2.12 injects
plugin init scripts there only; an iframe may lack `__TAURI_INTERNALS__` anyway), and installs
a frozen `globalThis.__MOKU_NATIVE__`. A browser or an app without the shell has none, and an
engine that finds none keeps its old behaviour. A second run in the same frame is a no-op.
Android IPC goes through `window.__TAURI_INTERNALS__.invoke`, present in every Tauri page; on
iOS only the `purchases` member makes an IPC call.

**The device.** `device` is a frozen `{ model, manufacturer, sdk, ramGb }` from the first page
script on, never `null`; a field is `null` when it could not be read. The crate's Rust reads it
once at `init()`, before the webview exists, and bakes it into the script (the placeholder
`/*@moku-device@*/null` in `page.js` is replaced by the device JSON; unreplaced it stays `null`
and the page shows the all-null device). Every field is normalized on the page: `model` and
`manufacturer` are a non-empty trimmed string or `null`, `sdk` and `ramGb` a positive integer or
`null`.

| Field | Android | iOS |
|---|---|---|
| `model` | system property `ro.product.model` (= `Build.MODEL`) | `uname().machine`, e.g. `"iPhone15,2"`; a Simulator reports its Mac's, `"arm64"` |
| `manufacturer` | `ro.product.manufacturer` | `"Apple"` |
| `sdk` | `ro.build.version.sdk` | `null` |
| `ramGb` | physical pages × page size | `sysctl hw.memsize` |

`ramGb` is the **installed** size, rounded **up** (`ceil(bytes / 2^30)`): the A26 reads
5.3 GiB of MemTotal and is a 6 GB phone, so `6`. On Android the `info` answer fills a field the
Rust read left `null` (never overwriting one, never `ramGb`), so `device` can change once, and
only then, after `ready`. A page detects the synchronous device with
`device !== null && "ramGb" in device`: an older shell has `device === null` until `ready` and no
`ramGb`, and the bare `in` would throw on it. This is the one part of the contract that is not
additive under `version: 1`: `device` is never `null` on a new shell.

**iOS.** The contract is minimal: a frozen `{ version: 1, platform: "ios", build, device, ready }`
and nothing else. `ready` is already resolved. There is no `display`, `thermal`, `insets` or
`share`, no console forwarding and no IPC (the shell crate has no native side on iOS), so the
engine does not take iOS for a full shell. With `purchases` composed the page also gets the
`purchases` member below and `__MOKU_NATIVE_PUSH__`, which handles the `purchase` push alone.

The rest of this section is the Android contract; `purchases` is the same on both.

```ts
type MokuNative = {
  version: 1;
  platform: "android";
  build: { profile: "debug" | "release"; id: string }; // id "<app.version>+<app.buildNumber ?? 0>", "-debug" in debug
  readonly device: { model: string | null; manufacturer: string | null; sdk: number | null; ramGb: number | null }; // frozen, from the first script; never null
  ready: Promise<void>; // resolves when the one `info` call answered, or failed — never rejects
  display: {
    maxHz: number | null; // the panel's top rate at the current resolution, null until `ready`
    setFrameRate(fps: number | null): Promise<{ panelHz: number | null; maxHz: number | null }>;
  };
  thermal: {
    read(): Promise<{
      status: "none" | "light" | "moderate" | "severe" | "critical" | "emergency" | "shutdown";
      headroom: number | null; // ADPF, 10 s forecast, cached for 1 s, NaN → null
      at: number;
      android?: { status: number; headroom: number | null; forecastSeconds: 10 };
    }>;
  };
  insets: { readonly current: { top: number; right: number; bottom: number; left: number } }; // CSS px
  share?(file: { name: string; mime: string; bytes: Uint8Array }): Promise<{ shared: boolean }>; // debug only
  purchases?: {
    // only when `purchases` is composed; frozen
    products(ids: string[]): Promise<{ id: string; displayPrice: string | null }[]>;
    buy(store: string, kind: "consumable" | "once"): Promise<"purchased" | "pending" | "cancelled" | "failed">;
    records(): Promise<{
      store: string;
      state: "purchased" | "pending";
      transactionId: string | null; // the Play purchase token, the App Store transaction id; null in the journal
      since: number; // when it was bought or asked for, ms since epoch
      source: "store" | "journal"; // "journal": iOS, a purchase that waits for a parent
    }[]>;
    finish(transactionId: string, kind: "consumable" | "once"): Promise<void>;
  };
};
```

- `setFrameRate(fps)` picks the display mode at the current resolution with the slowest rate
  at or above `fps` (none: the fastest), through the window's preferred display mode; `null`
  restores the system default. A non-positive or non-finite `fps` rejects with a `TypeError`
  before the shell is called. The same preference again changes nothing.
- `share` exists only in the debug profile (feature-detect with `"share" in shell`). It
  rejects with a `TypeError`, before calling the shell, a name that is empty, contains `/` or
  `\`, or is dot-only, and more than 32 MiB of bytes. The bytes travel base64-encoded; the
  shell writes them to `cacheDir/moku-share/<name>` and opens the share sheet.
- In the debug profile, `console.log|info|warn|error|debug` still run and also reach logcat
  under the tag `moku-page` (arguments stringified, objects as JSON, at most 4000 characters).
- `purchases` exists only when the `purchases` capability is composed (on Android the generator bakes
  `PURCHASES = true` into the page script, on iOS it adds the member itself); without it there is no member and
  `@moku-labs/game` answers `null`. Each call goes to `plugin:moku-purchases|<command>` and
  unwraps the crate's answer (`.items`, `.answer`, `.records`; `finish` resolves `undefined`).
  On Play Billing 8: `buy` answers from the purchases listener (`PURCHASED` → `purchased`,
  `PENDING` → `pending`, `USER_CANCELED` → `cancelled`, `ITEM_ALREADY_OWNED` → the owned
  purchase's state, anything else → `failed`); only one buy is open at a time, a second one
  answers `failed`. `records` lists the owned `PURCHASED` and `PENDING` purchases (a consumed
  one is not listed by Play). `finish` consumes a `consumable` and acknowledges a `once`
  product; `ITEM_NOT_OWNED` counts as finished. Pending purchases are accepted
  (`enableOneTimeProducts`). No receipt verification.
  On StoreKit 2 (iOS 15 and later): `buy` answers from Apple's sheet, or `failed` after 120
  seconds without an answer; a purchase paid later still arrives as a push. Buying a
  product again that is paid but not finished answers `purchased` with no second sheet, and with
  no second push when the page already took the first one: read it from `records`. After a
  relaunch every unfinished purchase is pushed again. `records` lists the verified
  transactions nobody finished, and the purchases that wait for a parent (Ask to Buy), which the
  app keeps in `Application Support/moku-purchases/waiting.json` because StoreKit does not list
  them. A refusal is never told to the app. A refunded purchase leaves `records`. `finish` ends a
  `consumable` and a `once` product the same way. Unverified transactions are refused.
- **The iOS side is proven only in Apple's local test store**, on the iOS 27.0 Simulator
  (`__tests__/ios/purchases/run.sh` and `chain.sh`, by hand), not in the sandbox and not on a real
  iPhone. That store hands over a declined Ask to Buy and an interrupted purchase as paid,
  against Apple's documentation. Both must pass a sandbox check before any sale.
- **An empty `products` answer is not "nothing is sold here".** Right after an install on iOS the
  store can answer with no products, and the next request finds them (seen in the Simulator). A
  page asks again, and shows that it is loading rather than an empty shop.
- **Do not turn on multi-quantity in Play Console.** The shell does not read `quantity`: one
  purchase is one unit, so a player who buys three gets one.
- **Kind `once` is not ready yet.** Play keeps listing an acknowledged purchase, and `records`
  does not say "acknowledged", so after a relaunch it comes back and stays in the engine's
  `pending()` for good. This is fixed before the first `once` product ships; until then every
  product is `consumable` (`@moku-labs/game`'s `storePurchases` warns on a `once` row).

**Events and CSS.** The shell pushes through `globalThis.__MOKU_NATIVE_PUSH__`:

| Push | On the page |
|---|---|
| `insets` (status bars and cutout for top/left/right, navigation bars and cutout for bottom, in dp) | `--moku-device-safe-top`, `--moku-device-safe-right`, `--moku-device-safe-bottom`, `--moku-device-safe-left` (`<n>px`) on `document.documentElement.style`, `insets.current` updated, then `moku-native:insets` dispatched on `window` with the insets as `detail` |
| `thermal` (every thermal status change, API 29+) | `moku-native:thermal` dispatched on `window`, `detail` = the full thermal reading |
| `purchase` (a purchase seen as paid: by the listener, an already-owned buy, or the query on return to the foreground; once per token per process, on iOS again after a push no page took) | `moku-native:purchase` dispatched on `window`, `detail` = `{ store, transactionId }` |

The script also asks for the last insets once at start, so a push that came before it is not
lost. Pages read them as
`var(--moku-safe-top, var(--moku-device-safe-top, env(safe-area-inset-top)))`, the chain of
`@moku-labs/game`. The shell writes `--moku-device-safe-*` and not `--moku-safe-*`: a property
in the root's `style` attribute beats every stylesheet rule, so a page that sets `--moku-safe-*`
itself from the insets (the insets plus a gap of its own) keeps its rule. The editor writes the
same four properties for a device preset in its iframe.

**iOS.** Only the Rust part exists (E24: the device and the minimal contract above); the Swift
side is still deferred (Decision D6). WKWebView caps `requestAnimationFrame` at 60 Hz on
ProMotion with no public API, so a future full iOS shell will answer `setFrameRate` with
`{ panelHz: 60, maxHz: 60 }`.

### WebView origin per platform

| Platform | `location.origin` of the packaged page |
|---|---|
| Android | `http://tauri.localhost` (Tauri 2 default, `useHttpsScheme` false) — the e2e station confirms it on the A26 |
| Windows | `http://tauri.localhost` |
| iOS, macOS, Linux | `tauri://localhost` |

The `http://<scheme>.localhost` form exists only on Windows and Android, where the WebView
cannot register a custom scheme; everywhere else the page is served from `tauri://localhost`.

## Adaptive icon inset

`app.adaptiveIconInset` (percent per side of the 108 dp canvas, `0 < n ≤ 30`) keeps
full-bleed launcher art inside the mask: `19.44` keeps it in the 66 dp safe zone.
`patchMobileIcons` rewrites the foreground of `res/mipmap-anydpi-v26/ic_launcher.xml` and
`ic_launcher_round.xml`:

```xml
<foreground android:drawable="@mipmap/ic_launcher_foreground"/>
<!-- becomes -->
<foreground><inset android:drawable="@mipmap/ic_launcher_foreground" android:inset="19.44%"/></foreground>
```

`tauri icon` rewrites these files, so `build` calls it after its icons phase on every build.
A second pass is a no-op (never a nested `<inset>`), a new value replaces the old one, and an
unset inset restores the plain foreground. No directory yet: nothing to do.

## The page agent

`detectPageAgent()` scans every `.js` file under `<web.cwd ?? .>/<web.dist>` — UTF-8, one at a
time, in name order — for `"/__editor/hello"` or `"[moku-editor]"`, the two strings the
engine's own release refusal uses (engine spec 10 §R). The first hit is
`{ agent: true, file: <path relative to the dist> }`; a clean or missing dist is
`{ agent: false }`. Source maps and HTML are never read, and a symlink is followed only when
its target is inside the dist. `build` refuses a store build whose page carries the agent.

## iOS rebuilds

A first iOS build of a clean tree passes; the SECOND build of the same tree used to fail
twice over. Both failures are the generated project's, not the app's, so both are patched
here.

**Xcode: the entitlements file.** A capability plugin's build script rewrites
`<app>_iOS.entitlements` while Xcode is compiling, and Xcode refuses:

```
error: Entitlements file "<app>_iOS.entitlements" was modified during the build,
which is not supported
```

`patchMobile({ target: "ios" })` therefore adds the setting Xcode itself names, whether or
not a `runner` is passed:

| File | Where | Written as |
|---|---|---|
| `gen/apple/*.xcodeproj/project.pbxproj` | every `buildSettings = { … }` block, once, at its siblings' indentation | `CODE_SIGN_ALLOW_ENTITLEMENTS_MODIFICATION = YES;` |
| `gen/apple/project.yml` | each target's `settings.base` (never a `settingGroups` block) | `CODE_SIGN_ALLOW_ENTITLEMENTS_MODIFICATION: true` |

`project.yml` carries it so a later xcodegen regeneration writes it back into the pbxproj.
The `base:` mapping is found by walking the `settings:` block, so it is picked up wherever
it sits among its siblings (`groups: [app]` above it included), and a `settings:` block
without one is left alone. Both transforms are pure text: line endings (CRLF included),
indentation and every neighbouring line survive byte for byte, a block that already carries
the setting is left alone — a blank line does not end a YAML mapping, so an entry below one
still counts — and a block that turned it OFF is rewritten to `YES`. A second pass reports
every file unchanged.

**Tauri: the previous build output.** `tauri ios build` renames its fresh `.app` into the
archive the previous build left behind:

```
failed to rename app …/gen/apple/build/<app>_iOS.xcarchive/Products/Applications/<Name>.app:
Directory not empty (os error 66)
```

`clearMobileBuildOutput({ target: "ios" })` removes `gen/apple/build` before the compiler
starts. It is a recursive delete, so it passes the same derived-path gate as `clean()` AND
a containment check: `gen/apple/build` must be a real directory whose REAL path (symlinks
resolved) sits strictly inside the real `projectDir`. The entry is read with `lstat`, so a
DANGLING `build` link reaches the gate instead of passing for a missing directory. A `build`
symlink is refused, never followed:

```
[native] Refusing to remove build output outside projectDir: <real path>.
  Remove that link by hand — "<path>" must be a real directory inside <projectDir>.
```

## Native debug symbols

`patchMobile({ target: "android" })` maintains a `// MOKU-SYMBOLS-START … // MOKU-SYMBOLS-END`
block in `gen/android/app/build.gradle.kts`, in every profile (abridged: `mobile/symbols.ts` has the
exact text):

```kotlin
android {
  val mokuNdk = (System.getenv("NDK_HOME") ?: System.getenv("ANDROID_NDK_HOME"))?.takeIf { it.isNotBlank() }
  if (mokuNdk != null) {
    ndkPath = mokuNdk
    // ndkVersion = Pkg.Revision from "$mokuNdk/source.properties"
  }
  buildTypes { getByName("release") { ndk { debugSymbolLevel = "FULL" } } }
}
androidComponents {
  onVariants(selector().withBuildType("release")) { variant ->
    variant.packaging.jniLibs.keepDebugSymbols.set(emptySet<String>())
  }
}
```

With the Rust library's symbol table kept by Cargo (`strip = "debuginfo"`), Gradle writes it
into the `.aab` under `BUNDLE-METADATA/com.android.tools.build.debugsymbols/`, and Play shows
function names in the crash and ANR stacks of Android vitals. Gradle strips the packed `.so`
with `llvm-strip`, so the APKs Play serves are no bigger. The three settings only work
together:

- **The NDK.** Both steps run the NDK's tools. `ndkPath` names the one `tauri android build`
  compiled the Rust with, and `ndkVersion` is read from its `source.properties`: Gradle refuses
  a path whose version differs from its own default (`CXX1100`), and without a usable NDK it
  packs the `.so` unstripped, with only a warning. A `local.properties` with `ndk.dir` beside
  `ndkPath` also makes Gradle refuse the build; Tauri writes no such file.
- **`keepDebugSymbols`.** Tauri's template adds every ABI to it inside its debug build type, but
  the set is global, so Gradle stripped no `.so` in any build type: the release APKs stayed
  small only because Cargo stripped everything. The block empties it for the release variants;
  Tauri's debug build type keeps its symbols.
- **`FULL`, not `SYMBOL_TABLE`.** `SYMBOL_TABLE` runs `llvm-objcopy --strip-debug`, which keeps
  `.rodata`: a symbol file as big as the library, per ABI. `FULL` runs `--only-keep-debug`, which keeps `.symtab` and empties the loaded sections.
  The release library has no DWARF, so `FULL` carries the symbol table only.

Measured on «A Memory Missing» (2026-12-12, arm64 + armv7, 400 MB library each): the `.aab`
went from 814.00 MB to 814.65 MB (two `.so.dbg` of 3.0 MB and 2.5 MB), and the packed `.so`
kept its size (arm64 408,236,432 → 408,232,072 bytes).

## The Android web pack

`patchMobile({ target: "android" })` writes the Gradle module `gen/android/webassets`, a marked
`include ':webassets'` in `settings.gradle`, and a `// MOKU-WEB-PACK-START … // MOKU-WEB-PACK-END`
block in `gen/android/app/build.gradle.kts`:

```kotlin
val mokuBundle = gradle.startParameter.taskNames.any {
  it.substringAfterLast(":").startsWith("bundle")
}
android {
  androidResources { ignoreAssetsPattern = "!.DS_Store" }
  if (mokuBundle) {
    assetPacks += listOf(":webassets")
  } else {
    sourceSets.getByName("release").assets.srcDir("../webassets/src/main/assets")
    androidResources { noCompress += "" }
  }
}
```

- **Pack or folder.** Only an `.aab` can hold an asset pack, so the Gradle task name decides. One
  staged folder serves both, and nothing is cleaned between an `.apk` and an `.aab`.
- **The release build type.** Every build of this package is one, the debug profile too.
  `tauri android dev` builds the debug type and packs no web files. A hand-run
  `tauri android build --debug` has no page.
- **Uncompressed.** A pack is stored raw by default, and `noCompress` does the same for an `.apk`.
  Measured on a Redmi A5 with «A Memory Missing» (2026-12-29, 10 cold launches each): 22 art bundles
  loaded in 1.79 s, 1.95 s from a compressed pack, 2.16 s embedded. The price is room on the phone:
  905 MB of installed files, 685 MB compressed, 600 MB embedded.
- **Gradle's memory.** Signing an `.aab` keeps the packed bytes of every file in memory. With 680 MB of
  web files Tauri's limit of 2 GB ran out in two builds of four, so the pass raises `-Xmx` in
  `gradle.properties` to 4 GB. A higher limit stays.
- **File names.** Android's packer drops `_folder` and `.file` by default, and the pattern keeps them.
  On the way into an `.apk` Gradle also unpacks `.gz` files and drops `name~` and `CVS/`, whatever the
  settings say; an `.aab` keeps all of these. The build plugin compares the finished file with the
  staged folder by name, so a build that lost a file is refused, not shipped.

## Signing

Config holds identifiers and env-var *names* only. Secrets stay in the environment, where
Tauri and Gradle read them directly.

**Android.** `patchMobile({ target: "android" })` maintains a sentinel-delimited
`// MOKU-SIGNING-START … // MOKU-SIGNING-END` block in `gen/android/app/build.gradle.kts`:

```kotlin
signingConfigs { maybeCreate("release").apply { storeFile = file(…); keyAlias = …
  storePassword = System.getenv("<keystorePasswordEnv>")
  keyPassword = System.getenv("<keyPasswordEnv ?? keystorePasswordEnv>") } }
buildTypes { getByName("release") { signingConfig = signingConfigs.getByName("release") } }
```

Every interpolated value (keystore path, key alias, env-var names) is escaped for a
double-quoted Kotlin literal first — `\`, `"`, `$` and newlines — so a path with a quote
in it cannot close the literal, and a `$` cannot interpolate a Gradle expression.

In the debug profile the release build is signed with the SDK debug key instead:
`<home>/.android/debug.keystore` (`home` is `HOME`, or `USERPROFILE` when `HOME` is unset or
empty, read through `ctx.env`), alias `androiddebugkey`, password `android` (the SDK's public defaults).
The store keystore is never named in a debug build, and the next store pass writes the store
block back in place. A missing debug keystore fails before anything is written:

```
[native] debug keystore not found at <path>.
  Create it with: mkdir -p "<home>/.android" && keytool -genkeypair -v -keystore "<path>" -storepass android -alias androiddebugkey -keypass android -keyalg RSA -keysize 2048 -validity 10000 -dname "CN=Android Debug,O=Android,C=US".
```

The path and that command come from one rule, `getDebugKeystore()`: doctor's debug-keystore
check reads the same `{ path, createCommand }`, so the check and the build never disagree on
which keystore signs a debug build. Without a home directory `path` is undefined and the
command names an unquoted `~/.android`.

No `keystore.properties` is written any more. Dropping `signing.android.keystorePath`
removes the block *and* a legacy `keystore.properties` left by an older build (a single
named file inside `gen/android`, never a recursive remove).

**Apple.** `signing.apple` maps into `tauri.conf.json`:

| Config | tauri.conf.json |
|---|---|
| `teamId` | `bundle.iOS.developmentTeam` |
| `signingIdentity` | `bundle.macOS.signingIdentity` (`"-"` = ad-hoc) |
| `providerShortName` | `bundle.macOS.providerShortName` |
| `entitlements` | `bundle.macOS.entitlements`, rebased onto `src-tauri` |
| `appStore: true` | generates `src-tauri/Entitlements.plist` (sandbox + network client) for macOS when `entitlements` is unset |
| `macosMinimumSystemVersion` / `iosMinimumSystemVersion` | `bundle.{macOS,iOS}.minimumSystemVersion`; iOS defaults to `"15.0"` when unset, because Tauri's 14.0 default is below Xcode 27's floor and fails every iOS build. A kept iOS tree follows it through [the patch pass](#the-ios-project-files) |
| `exportMethod` | read by the `tauri` plugin, not by this one |

`app.category` and `app.buildNumber` map to `bundle.category` and
`bundle.{iOS,macOS}.bundleVersion`. Every one of these keys is ABSENT from the JSON when
unset — `bundle.iOS` and `bundle.android` stay as empty objects, `bundle.macOS` is omitted
entirely.

On an android build `app.buildNumber` is also `bundle.android.versionCode`, a JSON number,
because Tauri refuses a string there. It must be a whole number from 1 to 2100000000 with no
leading zero:

```
[native] app.buildNumber "1.0.3" is not a valid Android versionCode.
  Use a whole number from 1 to 2100000000, such as "42".
```

It is checked at `generate` and on android only: `"1.0.3"` stays a legal macOS and iOS bundle
version, and `build.run({ targets })` may name a target outside `config.targets`, so
composition time cannot decide. No other target gets a `versionCode`.

## Safety: the path rules

`projectDir` is gitignored build output, so `clean()` is destructive by design. One helper
(`paths.ts`) decides what counts as derived state, and the destructive guard, the
composition-time config check and build's collect guard (through
`project.resolveDerivedPath`) all ask it — so what `createApp` accepts, what `clean()` is
willing to delete and what `collect` is willing to overwrite can never drift apart.

**The rule is positive containment, not a blacklist.** A directory is derived state only if
it resolves strictly INSIDE the project anchor (or inside a usable OS temp root, where test
and smoke workspaces are `mkdtemp`'d), and is not — and does not contain — the anchor, the
cwd or the home directory. `~/Documents` is refused for the same reason `/` is: it was
never derived state, it just is not on a list of famous paths.

The **anchor** is the nearest ancestor of the cwd (the cwd itself included) carrying a
`.git` entry or a `package.json` with a `workspaces` field, stopping before `$HOME` and
before a filesystem root; with no marker anywhere the cwd stands. The cwd alone is the wrong
boundary: a monorepo script runs from `packages/app` while its absolute `projectDir` lives
at the repository root, and measuring against the cwd rejects a perfectly ordinary layout.
The walk is a pure function over an injectable filesystem probe.

| Rule | Why |
|---|---|
| resolved with `realpath` when the path exists | a symlink pointing out of the project is judged where it lands, not where it reads |
| compared NFC-normalized, case-insensitively on darwin/win32 | `/Repo/App` and `/repo/app` are the same directory there |
| must be strictly inside the anchor or the temp root | an absolute path elsewhere on the disk is never this app's build output |
| must not be, or contain, the anchor, cwd or home | a `projectDir` that swallows the checkout deletes the checkout |
| must not be a filesystem root | — |
| a temp root that is a filesystem root, or that is/contains `$HOME`, grants nothing | `os.tmpdir()` follows `TMPDIR`, so the second allowed root is consumer-controlled; `TMPDIR=/` would otherwise bless the whole disk |

`outDir` gets a **looser** rule (`isDeliveryPath`): it is written into and replaced file by
file, never recursively cleaned, so a CI cache mount or a shared artifacts volume outside
the checkout is legitimate. Only a filesystem root, the home directory itself, and any
ancestor of the cwd or of `$HOME` are refused.

Before any path is computed, `assertCleanableRoot(root, cwd, home, platform)` applies the
`projectDir` rule:

```
[native] Refusing to clean projectDir "<root>".
  Set config.projectDir to a dedicated subdirectory such as ".moku/tauri".
```

It is a pure predicate and it is tested as one — an unsafe path is never handed to
`clean()`. Every surviving candidate path is then validated against `projectDir` by
`assertWithinRoot` before deletion.

The writer has the mirror-image guard. `assertWritablePath` refuses:

- any path **outside `projectDir`** — an empty, `..`-leading or absolute relative form:
  `[native] Refusing to write outside projectDir: <path>.`
- any path through `target/`, `.gradle/`, `DerivedData` or `Pods`, scanning **only the path
  below `projectDir`** — a repository checked out under a directory called `target` is a
  normal checkout, not a violation.

## Configuration

This plugin has no per-plugin config — it reads global config only (`ctx.global`):
`app`, `web`, `system`, `capabilities`, `targets`, `projectDir`, `outDir`, `signing`, `ios`
(all declared in the framework's `src/config.ts`).

`onInit` runs `validate.ts` over the global config at composition time and throws
`[native]`-prefixed errors for:

| Config | Rejected when |
|---|---|
| `app.name` | missing or empty |
| `app.identifier` | not reverse-DNS |
| `app.version` | not `MAJOR.MINOR.PATCH[-+suffix]` — it lands raw in a Cargo TOML string |
| `app.buildNumber` | anything but word characters and dots — it lands raw in plist/JSON |
| `app.backgroundColor` | not `#rrggbb` or `#rrggbbaa` |
| `app.orientation` | not `"portrait"`, `"landscape"` or `"any"` — config arrives as plain JS too |
| `app.adaptiveIconInset` | not a finite number with `0 < n ≤ 30` |
| `app.launch` | not an object, or `still`, `still.frame`, `still.rect` or `aspect` not an object; `still.image` not a string, or not a `.png`/`.webp` name (any case); a frame or rect size not finite and `> 0`; `rect.x`/`rect.y` not finite and `>= 0`; the rect reaching past the frame; `aspect` without finite `min >= 0.000001` (a smaller bound prints as `0.000000f`) and `max >= min`; `orientation` not a string, or not `"portrait"`/`"landscape"`; `holdMaxMs` not a whole number in `1…60000`. The image file itself is checked by the patch pass |
| `app.localizations` | not a non-empty array; an item that is not a string matching `^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$` — it becomes a folder name and XML text; a tag listed twice, case ignored |
| `web.build` / `web.devCommand` / `web.devUrl` / `web.dist` | missing |
| `signing.android.keystorePasswordEnv` / `keyPasswordEnv` | not a POSIX env-var NAME — it lands raw inside a Kotlin `System.getenv("…")` |
| `signing.apple.iosMinimumSystemVersion` | not `MAJOR.MINOR[.PATCH]` — it lands raw in `project.yml` and `project.pbxproj`; or below 15.0 while `purchases` is in `config.system`, whatever the targets |
| `ios.privacyManifest` | not an absolute path |
| `ios.infoPlist` | any value, nested too, that is not a string, boolean, array or plain object — it would render as an empty `<dict>`; the error names the dotted key |
| `projectDir` | resolving outside the project (the same rule as the clean guard) |
| `outDir` | a filesystem root, `$HOME`, or an ancestor of the cwd or `$HOME` |
| `config.system` entries | not in the capability registry |
| `capabilities["deep-link"].scheme` | missing, or not a valid URL scheme, while `deep-link` is composed |

The value rules exist because each of those strings is interpolated **verbatim** into a
generated file: a quote in the wrong place rewrites the file around it. Failing at
`createApp` is also what makes the `projectDir` rule useful — the misconfiguration is
reported before anything is generated, not at clean time.

`capabilities.notification.icon` is the one capability parameter that is not checked at
`createApp`: it names a file, so it is read, and rejected when missing or not a PNG, when
`generate` runs for android (see [The notification crate](#the-notification-crate)).

### Capability registry (10 rows)

| Capability | Platforms | Backed by | Permissions | Confidence |
|---|---|---|---|---|
| `store` | all 5 | crate + npm package + Rust init | `store:default` | high |
| `notification` | all 5 | **vendored local crate** `tauri-plugin-notification` (`localCrate`, upstream 2.8.1 + patches, linked by path) + the unchanged npm package + Rust init | `notification:default`, `notification:allow-take-tap` | medium |
| `clipboard-manager` | all 5 | crate + npm package + Rust init | `clipboard-manager:allow-read-text`, `clipboard-manager:allow-write-text` | high |
| `tray` | desktop only (macos/windows/linux) | **cargo feature `tray-icon`** — no crate, no npm package, no Rust init | `core:tray:default`, `core:menu:default`, `core:image:default`, `core:resources:default`, `core:app:allow-default-window-icon` | low |
| `deep-link` | all 5 (custom-scheme-only, D-011) | crate + npm package + Rust init | `deep-link:default` | high |
| `back` | android only | **core permissions only** — no crate, no npm package, no Rust init | `core:app:allow-exit` | high |
| `haptics` | mobile only (ios/android) | crate + npm package + Rust init | `haptics:allow-impact-feedback`, `haptics:allow-notification-feedback`, `haptics:allow-selection-feedback`, `haptics:allow-vibrate` | high |
| `opener` | all 5 | crate + npm package + Rust init | `opener:allow-open-url`, `opener:allow-default-urls` | high |
| `shell` | android (full) and ios (device read and minimal contract only, E24) | **generated local crate** `tauri-plugin-moku-shell` (`localCrate`, linked by path) + Rust init, no npm package | `moku-shell:default` | medium |
| `purchases` | ios/android | **generated local crate** `tauri-plugin-moku-purchases` (`localCrate`, Play Billing 8, StoreKit 2) + Rust init, no npm package | `moku-purchases:default` | medium |

`tray` names five permissions because a tray is not just the tray: the icon goes through
`Image`, the menu through `Menu`, and `@moku-labs/system` defaults the icon to
`defaultWindowIcon()`. That last call is the one `core:default` does **not** cover — without
`core:app:allow-default-window-icon` a real macOS shell fails at startup with
`Command plugin:app|default_window_icon not allowed by ACL`. The menu, image and resources
ids are already inside `core:default`; the row lists them anyway so it documents the whole
surface tray touches instead of relying on the baseline set.

`back` grants `exit()` alone. `onBackButtonPress` and `exit` ship in `@tauri-apps/api/app`
itself, the press listener's permissions are already inside `core:default`, and
`core:app:allow-exit` is not even in `core:app:default`. It is Android-only, like `tray` is
desktop-only: the hardware back button exists only there, so every other target-set drops
the row. `exit` and `core:app:allow-exit` exist since tauri 2.12.0, which is why the
generated `Cargo.toml` pins `tauri = { version = "~2.12" }`.

**Why a tilde.** A bare `"2.12"` is a caret in Cargo (`>=2.12, <3`), so a build with no
`Cargo.lock` takes the newest 2.x — tauri 2.13 — while the app pins `@tauri-apps/api` 2.12,
and the tauri CLI refuses a crate and npm package on different major.minor lines. `~2.12`
stays on 2.12.x, in the app crate and in the generated shell crate alike
(`TAURI_VERSION_REQ` in `generators/cargo.ts`), and `@tauri-apps/cli` is pinned `~2.12` in
this package to match. Moving to tauri 2.13 is one change: the constant, the CLI pin, and
the game's `@tauri-apps/api`.

`haptics` names its four commands because the plugin ships no default permission set. It
needs no manifest entry: the plugin merges `android.permission.VIBRATE` itself.

`opener` grants `open_url` plus the plugin's default url scope (`mailto:`, `tel:`,
`http(s)://`) and not `reveal-item-in-dir`. It needs no manifest or Info.plist entry: Android
`startActivity(ACTION_VIEW)` needs no `<queries>`, and iOS `UIApplication.open` needs no
`LSApplicationQueriesSchemes` (no `canOpenURL`).

`shell` is composed like every capability, by naming it in `config.system`
(`system: [{ name: "shell" }]`); `capabilities.shell` is its empty parameter object and
composes nothing on its own. Two things compose the shell even unnamed: the debug profile on
android (console forwarding and WebView debugging live there), and `purchases` on both phones.
A row carries
`crate` + `crateRange` or `localCrate`, never both; local crate rows are not all without an
npm package: `notification` has one (`@tauri-apps/plugin-notification`, `^2`), and doctor's
npm-vs-crate skew check skips every row without a `crate`. The row composes on android and
ios, and is filtered out on desktop like any platform-limited row (no `__MOKU_NATIVE__`
there). On iOS the page gets the minimal contract; see [Page contract v1](#page-contract-v1).

`purchases` adds in-app purchases. On iOS: a Swift package over StoreKit 2, with no entitlement,
`Info.plist` key or privacy manifest entry of its own; a minimum iOS below 15.0 is refused at
`createApp`. On Android: the dependency
`com.android.billingclient:billing-ktx:8.0.0` (pinned exactly; Play accepts Billing 8 for
updates until 2027-08-31), and the `com.android.vending.BILLING` permission, which the billing
AAR merges into the manifest by itself. Its page side is `__MOKU_NATIVE__.purchases` in the
shell's page script, so composing `purchases` composes the shell too, in every
profile, and a config that names both gets one shell. On desktop both rows are filtered out.

`tray` and `back` are the reason every plugin-shaped field on `RegistryRow` is optional while
`cargoFeatures` is required: one is a core Tauri feature flag, the other core permissions
alone, neither a plugin. Consumers of
`getRegistryRows()` (doctor) null-check `npmPackage`/`crate` before use. `getRegistryRows()`
returns fresh copies, so a caller can never mutate the registry.

`deep-link` resolves to the plugin's real two-sided conf shape:

```json
{ "desktop": { "schemes": ["myapp"] },
  "mobile": [{ "scheme": ["myapp"], "appLink": false }] }
```

With `notification` it is one of two rows that get a `plugins.<name>` key at all. `store`
and `clipboard-manager` take **no** config: their Tauri plugin deserializes the config
slot as `unit`, so an empty `{}` map under their key aborts the app on the first frame
with `PluginInitialization("clipboard-manager", "… invalid type: map, expected unit")`.
A capability whose resolved conf has zero keys therefore contributes no key — only the
empty `"plugins": {}` object survives, which Tauri accepts. `notification` is the other
row: its vendored crate takes an optional map (patch P4 below), and the packager always
writes `{ "icon": "moku_notification_icon" }` under `plugins.notification`, on all five
targets; desktop and iOS ignore the icon.

## The notification crate

`notification` is the official `tauri-plugin-notification`, vendored and patched, instead of
the crates.io dependency. The npm package `@tauri-apps/plugin-notification` and
`@moku-labs/system/notify` are unchanged: the crate keeps its package name, plugin name,
`rustInit` (`tauri_plugin_notification::init()`) and permission ids. The row carries a
`localCrate` and no `crate`, and `Cargo.toml` gets
`tauri-plugin-notification = { path = "../plugins/notification" }`.

**What is vendored.** Upstream `notification-v2.8.1` of tauri-apps/plugins-workspace
(Apache-2.0 OR MIT), commit `8c588be430d803019702f401e80b7cd5f1949aea`, in
`vendor/tauri-plugin-notification/`, with the licence files and SPDX headers kept. The
README, changelog, banner, `guest-js/`, tests and rollup/tsconfig are not copied (the JS
comes from the npm package). `vendor/tauri-plugin-notification/UPSTREAM.md` records the
facts the patches rest on and every resolved `Cargo.toml` key. The crate needs rustc
**1.90 or newer** (edition 2024); doctor does not check it.

**The patches**, each one commit on top of the unmodified copy:

| Patch | What it changes | The bug it removes |
|---|---|---|
| P1 | `toActiveNotification` (iOS) builds the answer from the `UNNotificationRequest` instead of force-unwrapping `notificationsMap[…]` | iOS crash [#3533](https://github.com/tauri-apps/plugins-workspace/issues/3533): a reminder scheduled by an earlier launch arrives or is tapped, and the map has no entry |
| P2 | iOS `actionPerformed`, `received` and the held tap carry `extra`, read from `userInfo["__EXTRA__"]` | iOS taps arriving without `extra` |
| P3 | the last tap is held in native memory from the moment it arrives (Android: `load()` and `onNewIntent`; iOS: `didReceive`), and the new command `take_tap` returns it once and clears it | a tap that starts the app is gone before the page can listen |
| P4 | the Rust side takes `plugins.notification` as an optional map (`icon`, `iconColor`, `sound`, unknown keys ignored) instead of `unit` | the Android `PluginConfig` could not be set, and a map under a `unit` plugin aborts the app at startup on every target |

**`take_tap`.** The consumer calls it once on start, and again after every `actionPerformed`
event: it answers `{ actionId, inputValue?, notification: { id, title?, body?, extra? } }`,
or `null`. It is take-once: a page reload does not replay a tap that was taken. The grant
`notification:allow-take-tap` comes from the registry row, not from the crate's
`permissions/default.toml`, which stays as upstream: one place.

**The Android small icon.** The status bar draws a small icon as an alpha mask, so a
full-colour icon shows as a single-colour shape; a white-on-transparent PNG is the right
input. `capabilities.notification.icon` is a PNG path relative to the cwd, and when it is
unset the app icon source (`app.icon`, else the generated placeholder) is used. On an
**android** build only, `generate` reads the file, checks the PNG signature and writes it to
`plugins/notification/android/src/main/res/drawable-nodpi/moku_notification_icon.png`; a
missing file or a file that is not a PNG fails with a `[native]` error naming the setting.
Other targets never read it and never fail on it. `iconColor` and `sound` are not exposed.

**Updating the vendored crate.** Change the files under `vendor/tauri-plugin-notification/`,
then run `bun run vendor:notification`: `scripts/vendor-notification.ts` re-embeds the tree into
`generators/notification/vendored.ts` (committed, and bundled into `dist` like any other
source, which is how the crate reaches a consumer: the package's `files` list carries only
`dist`). `embedVendor` skips `target/`,
`Cargo.lock`, `UPSTREAM.md` and dotfiles, and a unit test fails when `vendored.ts` is out of
step with `vendor/`. The generated `permissions/autogenerated/**` and `permissions/schemas/**`
are embedded as a real `cargo build` of the crate writes them, so the crate's `build.rs`
regenerates identical bytes and the write-if-changed writer does not churn. When `tauri`
moves off `~2.12`, the vendored `Cargo.toml` requirement must follow `TAURI_VERSION_REQ`:
a test compares the two.

**Doctor.** Doctor's npm-vs-crate skew check skips rows without a `crate`, so `notification`
drops out of it. The vendored version is pinned by this package and `UPSTREAM.md`.

**iOS.** This is the first local crate with Swift: `build.rs` keeps upstream's
`.ios_path("ios")`, and `ios/Package.swift` with `ios/Sources/*.swift` ship as files of the
crate. That is the mechanism Tauri uses for a crates.io plugin, but it has not been verified
on the iOS simulator yet, and there is no iOS link check.
