# build

> Standard plugin — sequential per-target pipeline emitting global `native:phase`/`native:complete`; owns the collect phase (`project.getBundleLayout` → globs → `dist-native/<target>/`, or `dist-native/<target>-debug/` for a debug build).

The per-target packaging orchestrator. Runs `scaffold → codegen → icons → compile → bundle →
collect` for one target, delegating `scaffold`/`codegen` to `project` and `icons`/`compile`/
`bundle` to `tauri` (`ctx.require`, D-007) — `build` never spawns a process itself (D-013). It
owns exactly one phase directly: `collect`, which turns the layout it gets from
`project.getBundleLayout({ target })` into globs, locates the finished installer(s) in Tauri's
internal output layout, and copies them to a stable `dist-native/<target>/` delivery location.

## API

```ts
app.build.prepare({ target, debug? }): Promise<void>
app.build.run({ target, simulator?, aab?, debug?, dev? }): Promise<BuildResult>
app.build.runAll({ targets?, simulator?, aab?, debug?, dev? }): Promise<readonly BuildResult[]>
```

```ts
type BuildResult = {
  target: Target;
  outPath: string;                    // dist-native/<target>/ — dist-native/<target>-debug/ in debug
  artifacts: readonly string[];       // copied installer paths
  durationMs: number;
  phases: readonly PhaseTiming[];     // always all six phases, in order
  profile: BuildProfile;              // "store" | "debug" | "dev" — the same value native:complete carries
};
```

- **`prepare`** — runs `scaffold → codegen → icons` and stops: everything that makes the
  generated project buildable, without invoking the build verb. `cli.dev` calls it first, so
  a dev session never compiles a stale or half-generated tree.
- **`run`** — runs the full pipeline for ONE target. Emits `native:phase` (start/progress/done/
  error) per phase and `native:complete` on success. Rejects with whatever the first failing
  phase throws — the phase after a failing one never starts. `simulator` (iOS) and `aab`
  (Android) are forwarded to `tauri.build()`; `--export-method` comes from
  `config.signing.apple.exportMethod`.
- **`debug`** — builds the debug profile instead of the store one: a release build with debug
  marks (Decision D1) that installs beside the store app. **Android and iOS only for now**
  (Decision D2, widened to iOS by F133): `debug` on any other target throws
  `[native] --debug builds Android and iOS only for now (asked for <target>).` before scaffold,
  so no phase event is emitted. `runAll` with `debug` checks every target up front and refuses
  the whole run if one is neither — nothing is half-built. `prepare` takes `debug` too (store
  when omitted) and applies the same guard.
- **`dev`** — builds the dev profile: the store build a tester installs, on any target. `run`
  and `runAll` take it, `prepare` does not. It differs from store in three things: a page with
  the editor agent is not refused, `MOKU_NATIVE_PROFILE` reads `dev`, and `project` leaves
  `removeUnusedCommands` out. Signing, `.aab`, `exportMethod` and the delivery to
  `<outDir>/<target>` are the store build's; the app config names the test app.
- **`profileOf`** — the one place a flavour becomes a profile: `debug` → `"debug"`, `dev` →
  `"dev"`, otherwise `"store"`. `debug` and `dev` together throw
  `[native] debug and dev cannot be combined.` before scaffold, and `runAll` checks it before
  the first target and before the target guard, so the error names the real problem.
- **`runAll`** — runs `run` sequentially for every target in `opts.targets` (default:
  `ctx.global.targets`). Always sequential — **never** `Promise.all` — because all five targets
  share one Cargo `target/` lock; parallelism would only contend, not speed anything up. Stops at
  the first failing target (no partial-continue in v1).

### Phase semantics

| Phase | Delegate | Behavior |
|---|---|---|
| `scaffold` | own | Ensures `projectDir` exists. Nothing else: the mobile `gen/` tree is initialized in `codegen`, because `tauri ios\|android init --ci` refuses to run before `tauri.conf.json` exists. |
| `codegen` | `project` + `tauri` | `project.generate({ target, profile })` first (the debug profile generates the shell crate on android). Mobile then: `project.setAsideStaleTree({ target })` (a `gen/android` or `gen/apple` made for another app id is renamed aside, so it is initialised again), `tauri.mobileInit()` when `project.getCompleteness()` is `"not-initialized"`, the completeness gate (an `"incomplete"` tree **fails fast** with a `[native]` fix-it pointing at `native doctor` / `native clean --target <t>` — a partial tree is never silently re-initialized), then the idempotent `project.patchMobile({ target, runner: tauri.getRunner(), profile })` pass (debug on android: `.debug` id suffix, `(debug)` name, debug keystore, cleartext; store and dev: all reverted) — Tauri's generated build phase calls a bare `node tauri` command that does not exist. |
| `icons` | `project` + `tauri` | Source from `project.ensureIconSource()` (`config.app.icon`, or a generated 1024×1024 placeholder), then `tauri.icon({ source })`. Regeneration is skipped **only** when `src-tauri/icons/icon.png` exists, the stamp beside it (`src-tauri/icons/.source` — absolute source path, size, mtime) still describes the current source, AND this pass did not run `mobileInit` (a fresh `gen/` tree ships Tauri's default icons). The stamp is what makes pointing `app.icon` at an OLDER file regenerate, which an mtime comparison alone misses. Then, on android, `project.patchMobileIcons({ target })` re-applies the adaptive icon inset — on EVERY build, also when the set was up to date, because `tauri icon` rewrites the launcher files the inset lives in. Detail: `"up to date"`, `"generated"` or `"placeholder"`. |
| `compile` | `project` + `tauri.build()` | iOS and Android builds run inside the [shared Rust cache](#shared-rust-cache) (lock, stamp, owner clean), with `CARGO_TARGET_DIR` in the subprocess env. iOS first calls `project.clearMobileBuildOutput({ target })` — `tauri ios build` renames its fresh `.app` into the archive the previous build left in `gen/apple/build` and fails the SECOND build of a tree with `Directory not empty`. It runs inside the compile phase, so a refusal from that guarded remove is reported as a compile error, and `tauri.build` never starts. Something removed → one `status: "progress"` event with detail `"cleared previous build output"`; nothing removed → silence. Desktop and Android skip it entirely. Then one subprocess covers compile+bundle (D-013), spawned with `env: { MOKU_NATIVE_PROFILE: profile }` so the engine's web build — which tauri runs inside `tauri build` — can tell the profiles apart; `compile` carries the live `onTick` progress stream (`status: "progress"`, real crate counts, never a fake percentage). |
| `bundle` | (same subprocess) | The transition is **live**: the first output line matching the bundling pattern closes `compile` and opens `bundle` while the subprocess is still running. No transition line: `compile` closes at exit and `bundle` is reported with a zero duration. A failure is attributed to whichever phase is open, so a bundling/signing error reads as `bundle`, not `compile`. **End of compile/bundle, before collect** (still inside the open phase): on android `project.checkShellLinked({ target, profile })` (the project plugin decides whether the profile composes the shell; a tree initialised before the shell existed fails here), on ios and android the web files check (`web-files.ts`: the built `.app`, `.aab` or `.apk` must carry exactly the files staged in `gen/<platform>`, by name, `index.html` among them; a lost file, a file of an earlier build or no app at all is a `[native]` error), then the page check `project.detectPageAgent()` — a **store** build whose page carries the editor agent fails with `[native] store build refused: the page carries the editor agent (<dist>/<file>).` / `Build with debug: true.` and nothing is collected, so no store artifact with the agent reaches `outDir`. A debug or dev build with the agent and any clean page pass. The refusal comes **after the full compile**, not before it: tauri runs the web build inside `tauri build`, so the page that will ship only exists once the subprocess has finished. |
| `collect` | own (`collect.ts`) | Locates artifacts via the layout from `project.getBundleLayout({ target })`, copies them to `outDir/<target>/` — `outDir/<target>-debug/` for a debug build, so the debug installer never overwrites the store one (same release patterns: the debug profile is a release build type). The artifact flavour picks ONE pattern set, never two: iOS collects the `*-sim/*.app` plus `x86_64/*.app` with `simulator` (both directory names a simulator slice can land under) and the `.ipa` otherwise; Android collects `bundle/**/*elease*/*.aab` with `aab` and `apk/**/*elease*/*.apk` otherwise (the release flavour is pinned in the glob: Gradle writes every build type side by side, so an unpinned `outputs/**` pattern ships a debug installer) — a stale artifact from the other flavour can never ship. Each destination is REMOVED before the copy (`fs.cp` merges into an existing `.app`, leaving stale files inside the bundle), after asserting — on REAL paths, via `project.resolveDerivedPath` — that it is strictly inside `<outDir>/<target>` and that directory strictly inside `outDir`; a lexical comparison reads `<outDir>/<target>` as contained even when it is a symlink into an unrelated tree, and the next statement deletes that tree. Matches are deduplicated by destination name, keeping the NEWEST by mtime: a mobile build leaves one directory per arch and never prunes the ones it did not rebuild, so "whichever the glob yielded last" could ship yesterday's binary. **Zero matches is an error** — never a silent empty success. |

## Shared Rust cache

An iOS or Android build compiles its Rust into **one Cargo target directory per game**, shared by
every git worktree of the same repository, instead of `<projectDir>/src-tauri/target`. A second copy of
the game then reuses the compiled registry crates and `tauri` itself, and only its own crates compile.
The directory reaches cargo as `CARGO_TARGET_DIR` in the env of the one `tauri build` subprocess
(next to `MOKU_NATIVE_PROFILE`). Desktop targets, `prepare`, `dev`, `gen/`, collect, `project.clean`
and every config field stay as they were; there is no flag and no event.

- **Where.** `<cacheRoot>/<slug>-<hash>/toolchains/<rustc key>/target`. The cache root is
  `~/Library/Caches/moku-native` on macOS and `$XDG_CACHE_HOME/moku-native` (when set and absolute) or
  `~/.cache/moku-native` on Linux; other platforms have none. The game key is the git **common
  directory** of the repository above `projectDir`: `slug` is its folder's name (`memory_missing` →
  `memory-missing`), `hash` the first 12 hex of the SHA-256 of its real path. Two worktrees of one
  repository (a `.git` file with `gitdir:` and a relative or absolute `commondir`) get the same key; two
  repositories never do. The walk goes up from `projectDir` and stops before `$HOME`. No `.git` → no
  shared cache. The `rustc key` is the first 12 hex of the SHA-256 of the `rustc -V` line (`unknown`
  when `rustc` cannot be probed): copies with different `rust-toolchain.toml` files build side by side
  and never wipe each other. The lock and the shared `Cargo.lock` stay one per game, in `<cacheDir>`.
- **When — and the three opt-outs.** Only `ios`/`android`, only where a cache root exists, only with a
  key, and only when the person chose no target directory of their own. Any one of these opts out, and
  the copy builds into its own `src-tauri/target` as before:
  1. `CARGO_TARGET_DIR` set and non-empty in the environment;
  2. `CARGO_BUILD_TARGET_DIR` set and non-empty;
  3. `[build] target-dir` (or the dotted `build.target-dir`) in a cargo config file: `.cargo/config.toml`
     or `.cargo/config` in `<projectDir>/src-tauri` or any directory above it, or `config.toml` /
     `config` in `$CARGO_HOME` (`~/.cargo` when unset). A small line scan, not a TOML parser;
     unreadable files are skipped.

  Otherwise the build is exactly as before: env holds only `MOKU_NATIVE_PROFILE`, no lock, no stamp, no
  extra spawn. The decision is logged once: `build:shared-target` at info with `{ cacheDir }` when used,
  or with `{ fallback }` naming the opt-out (`CARGO_TARGET_DIR`, `CARGO_BUILD_TARGET_DIR`,
  `target-dir in <file>`); `:off` with a reason at debug for desktop, platform and no git.
- **Lock.** `<cacheDir>/build.lock` is made by an atomic `mkdir`; its `owner.json` (pid, host, project,
  acquire time, the holder's process start time and a random `nonce` per acquire) is written
  exclusively (`wx`) and re-read: a write that finds an `owner.json` already there or the directory
  gone, or a re-read that is not our nonce, is contention and goes back to the loop, never an error and
  never an overwrite. A loop turn that finds our own nonce in `owner.json` holds the lock (a build never
  waits on itself). The lock is held around the toolchain stamp, the pruning, the `Cargo.lock` seed,
  the owner clean, the build and the built-tree checks, and released in `finally` only while
  `owner.json` still carries our nonce; a release that throws is a warn and never replaces the build's
  own error. A lock is stale when its pid is dead (the host name is not compared: the cache is always
  local, and macOS renames the host with the network); when its pid is alive but runs another process
  — `ps -o lstart=` says it started more than 5 seconds off the start recorded in `owner.json` (a start
  that cannot be read, or an older `owner.json` without one, counts as the same process); when it is
  older than 12 hours; or when it never got an owner and is older than 60 seconds. A stale lock is taken
  under a second lock, `build.lock.takeover` (atomic `mkdir`; busy → wait one poll; one older than 60
  seconds is a dead taker's and is removed first): holding it, the taker re-reads `owner.json` and
  removes `build.lock` only if it is still exactly the owner judged stale — and, for a lock judged
  without an owner, only if the lock directory is still older than 60 seconds (a fresh one belongs to a
  new acquirer between its `mkdir` and its `owner.json`) — then frees the takeover lock and retries.
  `build.lock` is never renamed, and no live lock is moved or removed by anyone but its owner. A build
  that waits says `waiting for the build in <dir> (pid N)` (or `waiting for another build (lock
  <path>)`) once per distinct holder, as compile `progress` and at info; the wait counts in the compile
  duration. After 60 minutes of waiting the build fails with `[native] Waited 60 min for the shared Rust
  cache, held by copy "<dir>" (pid N).` and names the lock directory to delete if no build is running.
  Ctrl-C leaves the lock; the next build finds the dead pid and takes it. Before the lock, the real path
  of `<cacheDir>` must be strictly inside the cache root, so a `<key>` symlinked elsewhere gets nothing
  written into it.
- **Owner rule.** Cargo names a path package by its path relative to the workspace root, which is the
  same in every copy, so the copies share one slot for their own crates (the app, with the page embedded
  by `generate_context!` on a desktop target, and `tauri-plugin-moku-shell`, with its `include_str!` script) and file times
  could pass one copy's output off as fresh for another. `owners.json` in the toolchain directory
  records which copy built each local package last (`project.getLocalCrates()` names them). Before a
  build, the packages whose owner is another copy are `cargo clean -p`-ed through `tauri.cargoClean`,
  for the host and for every triple directory in the target; then this copy becomes their owner,
  written before `tauri build` so a failed build still makes the next copy clean. Packages this build
  does not have keep their owner. A repeat build in the same copy cleans nothing; the first build into
  an empty cache cleans nothing. Before the first `cargo clean`, `<target>/CACHEDIR.TAG` is written when
  missing (cargo refuses to clean a directory without it); an existing tag is never overwritten.
- **TauriActivity.kt and proguard-tauri.pro (android).** tauri's `build.rs` writes
  `mobile/android-codegen/*.kt` into the app package's `generated/` directory and
  `mobile/proguard-tauri.pro` into `gen/android/app/proguard-tauri.pro` (the R8 rule that keeps
  `TauriActivity.getPluginManager` for its JNI lookup; `tauri android init` does not create it), but it
  declares no `rerun-if-env-changed`: cargo reruns it only when the template or the `TauriActivity.kt`
  it wrote last changes. In the shared cache that file is another copy's, so a copy with a new
  `app.identifier` or a new worktree path got neither file: the Kotlin compile failed with
  `Unresolved reference 'TauriActivity'`, and without the keep rule R8 may strip the method the
  runtime looks up (wry declares its env vars and reruns, so its files were there). Under the lock,
  after the owner clean, an android build writes both itself (`tauri-activity.ts`): the templates of
  the tauri version in `Cargo.lock`, from `$CARGO_HOME/registry/src/*/tauri-<version>`, filled with
  the package line of this identifier's `MainActivity.kt` (`{{package}}` in the Kotlin files, `$PACKAGE`
  without Kotlin's keyword backticks in the keep rule) — byte for byte what tauri writes — and only
  when the content differs. No Rust recompiles. A tree without that `MainActivity.kt` or a project without `Cargo.lock`
  is skipped (debug); a tauri version missing from the registry is a warn
  (`build:tauri-activity:no-template`) and the build goes on as before.
- **Stamp, pruning and reset.** `cache.json` in the toolchain directory holds
  `{ format, rustc, lastUsed }`; every build refreshes `lastUsed`. Under the lock, sibling toolchain
  directories whose `lastUsed` is more than 14 days old are removed — only entries that really sit
  inside `<cacheDir>/toolchains` (a symlink to elsewhere is left alone) and that carry a stamp. A stamp
  of another `rustc` or format inside one toolchain directory (a safety net: the key already names the
  toolchain) removes its `target/` and `owners.json` and reports `shared Rust cache reset (toolchain
  changed)`. A `rustc` that cannot be probed checks nothing and builds under `toolchains/unknown`.
  Every removal is guarded: the directory must really sit inside the cache root
  (`project.resolveDerivedPath`), else `[native] Refusing to reset the shared Rust cache at "<path>".`
- **Older caches.** A `<cacheDir>/target` from before the toolchain key is migrated once: stamped with
  the current `rustc`, it is moved with its `owners.json` and `cache.json` into
  `toolchains/<rustc key>/`; stamped with another `rustc`, it is removed (with the reset message). With
  a `rustc` that cannot be probed it is left alone.
- **Cargo.lock.** A copy with no `src-tauri/Cargo.lock` starts from `<cacheDir>/Cargo.lock` — seeded
  before the owner clean, since `cargo clean -p` would write a freshly resolved lock first; after a
  successful build the copy's lock is saved there. A copy that has its own keeps it. Both are plain
  copies and only warn when they fail — it is an optimisation.
- **Delete it by hand.** `rm -rf ~/Library/Caches/moku-native/<key>` (or the whole root); the next build
  starts cold. `project.clean` does not touch it. A leftover `<projectDir>/src-tauri/target` from older
  builds is no longer used for phone builds and is not removed.
- **Seams.** `createBuildApi(ctx, deps, seams = realBuildSeams(ctx))` — the cache root (read from
  `ctx.env` and `os.homedir()` on use), the git probe, process liveness, the process start time
  (`/bin/ps -o lstart=` under `TZ=UTC`, `LC_ALL=C`), clock and sleep. The plugin wiring passes none;
  tests pass fakes, and the test files that build without passing seams mock `realBuildSeams` with
  fakes over a temp cache root, so no test reaches the real cache.

## Events

Emits the framework's **global** events (declared in `src/config.ts`) — no per-plugin events:

```ts
"native:phase": { target: Target; phase: NativePhase; status: "start" | "progress" | "done" | "error"; durationMs?: number; detail?: string };
"native:complete": { target: Target; outPath: string; artifacts: readonly string[]; durationMs: number; profile: BuildProfile };
```

## Configuration

No per-plugin config. Global fields consumed: `targets` (`runAll` default), `outDir` (collect
destination), `projectDir` (collect source root), `app.icon` (icons-phase detail),
`signing.apple.exportMethod` (iOS device archives), `app.name`/`app.version` (informational
artifact context).

## Design notes

- **No path rule of its own either.** The collect guard removes a destination before copying
  onto it, so it must answer exactly what the clean guard answers. The comparison form comes
  from the same owner, through deps — `project.resolveDerivedPath` — never from a second,
  lexical copy in this plugin.
- **No bundle table of its own.** Where a target's output lands is the `project` plugin's
  knowledge (`project/layout.ts`), and it arrives here through deps as a `BundleLayout`:
  `bundleRoot(projectDir, layout)` resolves the root — desktop under `src-tauri/target/release/`
  (Cargo's release output), mobile under `src-tauri/` (the `gen/<platform>/` tree) — and
  `bundlePatterns(layout, target, opts)` turns the layout's format directories into globs.
  Copies use `fs.cp(..., { recursive: true })` so a macOS `.app` bundle (a directory) and
  single-file installers copy through the same call, over a destination removed first and
  proven to sit inside the delivery directory (`artifactDestination()`).
- **Simulator vs device** — `collectArtifacts(..., { simulator: true })` matches
  `gen/apple/build/*-sim/*.app` **and** `gen/apple/build/x86_64/*.app` — Tauri names the Intel
  simulator slice `x86_64`, with no `-sim` suffix, so the suffixed glob alone finds nothing on an
  x64 host — and **never** a device `.ipa`; a plain iOS pass matches
  `gen/apple/build/**/*.ipa` and never the simulator bundle — one `.ipa` name per delivery,
  however many stale arch directories still hold a copy. A simulator build is unsigned and
  produces a `.app` DIRECTORY whose name carries the product's display name, spaces included —
  hence the recursive copy.
- **The shared cache is build's, not tauri's or project's.** Where it lives, the lock and the owner
  rule are build policy; `tauri` only runs `cargo clean`/`rustc -V` (the one subprocess seam) and
  `project` only names the local crates.
- **Dependencies resolved once** — `createBuildApi` resolves `project` and `tauri` at
  composition time and threads them through every phase as `deps`; the pipeline never calls
  `ctx.require` per phase.
- **Profile threading** — the profile is derived once per run (`profileOf`) and handed to every
  delegate that needs it: `generate`, `patchMobile`, `checkShellLinked`, the tauri CLI's
  environment, collect (delivery directory) and `native:complete` (so the CLI marks a debug
  delivery). `BuildDeps.project` also picks `patchMobileIcons`, `detectPageAgent` and
  `checkShellLinked`.
- **State: none.** Each `run()` is a self-contained pass — results are returned, not stored.
- **No `onInit`** — config validation is owned by `project.onInit` (single owner); pipeline
  inputs are validated per-run instead.
- **Domain files**: `pipeline.ts` (phase sequencing, timing, `native:phase` emission, the mobile
  init/completeness gate, the icons freshness rule, the live compile→bundle split), `collect.ts`
  (`bundleRoot()` + `bundlePatterns()` + `collectArtifacts()` — pure locate/copy over a
  `BundleLayout` it is handed), `web-files.ts` (the web files check of a phone build; it imports the web
  folders' paths from `project/layout.ts` directly), `zip-names.ts` (the file names inside an `.aab` or
  `.apk`, from its central directory), `api.ts` (`prepare`/`run`/`runAll` composition), `types.ts`
  (`BuildDeps` — the exact `project`/`tauri` slices the pipeline calls), `shared-target.ts` (the
  shared Rust cache: decision, game key, toolchain directories, stamp, pruning, legacy migration, owner
  map, `Cargo.lock`), `cargo-config.ts` (the `[build] target-dir` opt-out scan), `build-lock.ts` (the
  lock around it) and `seams.ts` (the impure parts of all three).
