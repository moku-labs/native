/**
 * @file project plugin — type definitions.
 */
import type { EnvApi, LogApi } from "@moku-labs/common";
import type { PluginCtx } from "@moku-labs/core";
import type {
  BuildProfile,
  CapabilityConfigMap,
  Config,
  MobileTarget,
  PlistValue,
  Target,
  TauriRunner
} from "../../config";
import type { BundleLayout } from "./layout";

export type { PlistValue } from "../../config";

/**
 * What one `generate` pass did to each artifact, as paths under `projectDir`: written
 * because its content changed, or left unchanged because it was already current.
 * `skipped` stays empty — the writer never skips an artifact.
 */
export type GenerateResult = {
  readonly written: readonly string[];
  readonly unchanged: readonly string[];
  readonly skipped: readonly string[];
};

/** Mobile gen/-tree gate — completeness (required-file set), not existence. */
export type CompletenessResult =
  | { status: "not-applicable" }
  | { status: "not-initialized" }
  | { status: "incomplete"; missing: readonly string[] }
  | { status: "complete" };

/**
 * Result of the idempotent mobile patch pass: Android release signing and the main
 * activity's manifest attributes, the iOS Xcode build settings, deployment target, privacy
 * manifest and `Info.plist`, and the runner command on both platforms. A file several
 * patches touched is listed once; a file a patch removed is listed as patched.
 */
export type PatchResult = {
  readonly patched: readonly string[];
  readonly unchanged: readonly string[];
};

/**
 * Options for one mobile patch pass. The runner patch is skipped when `runner` is absent;
 * an absent `profile` is the store profile.
 */
export type PatchMobileOptions = {
  target: MobileTarget;
  runner?: TauriRunner | undefined;
  profile?: BuildProfile | undefined;
};

/**
 * The build profile one Android patch pass applies, with what that profile needs: the
 * debug profile names the app `"<name> (debug)"` and signs with the debug keystore the
 * caller resolved from `ctx.env`. The `dev` build profile applies as `store`: it is the
 * store build a tester installs, signed with the game's key. `log` receives the warning about
 * a network security config this plugin did not write.
 *
 * @example
 * ```ts
 * const profile: AndroidProfile = { profile: "debug", appName: "Demo", debugKeystore: "/home/me/.android/debug.keystore" };
 * ```
 */
export type AndroidProfile =
  | { readonly profile: "store"; readonly log?: Pick<LogApi, "warn"> | undefined }
  | {
      readonly profile: "debug";
      readonly appName: string;
      readonly debugKeystore: string;
      readonly log?: Pick<LogApi, "warn"> | undefined;
    };

/**
 * A rectangle in some canvas's units: the still's place on its canvas, or a place in the
 * window.
 *
 * @example
 * ```ts
 * const rect: LaunchRect = { x: 215, y: 402, width: 600, height: 640 };
 * ```
 */
export type LaunchRect = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};

/**
 * `app.launch` with every default filled: the image as an absolute path (resolved against
 * the cwd, as `app.icon` is), the aspect range, the orientation it is read in, and the hold.
 * The Android patch pass and the placement maths take this, never the raw config.
 *
 * @example
 * ```ts
 * const launch: ResolvedLaunch = {
 *   image: "/games/memory-missing/assets/splash/studio.webp",
 *   frame: { width: 1024, height: 1536 },
 *   rect: { x: 215, y: 402, width: 600, height: 640 },
 *   aspect: { min: 4 / 3, max: 21 / 9 },
 *   orientation: "portrait",
 *   holdMaxMs: 8000
 * };
 * ```
 */
export type ResolvedLaunch = {
  /** The still's absolute path. */
  readonly image: string;
  /** The canvas the still's place is given in. */
  readonly frame: { readonly width: number; readonly height: number };
  /** Where the still lies on that canvas. */
  readonly rect: LaunchRect;
  /** The game frame's long / short side range; 4/3 to 21/9 when the config sets none. */
  readonly aspect: { readonly min: number; readonly max: number };
  /** The orientation the aspect range is read in. */
  readonly orientation: "portrait" | "landscape";
  /** How long the still waits for `ready()`, in ms. */
  readonly holdMaxMs: number;
};

/**
 * What a scan of the built page found: whether the editor agent ships in it, and the
 * first `.js` file (relative to `web.dist`, POSIX separators) that carries it.
 *
 * @example
 * ```ts
 * const found: PageAgentResult = { agent: true, file: "page/main-4f2a.js" };
 * ```
 */
export type PageAgentResult = { agent: boolean; file?: string };

/**
 * What one `clean` or `clearMobileBuildOutput` pass deleted, one path per removed file or
 * directory; empty when there was nothing to remove.
 */
export type CleanResult = { removed: readonly string[] };

/**
 * A mobile `gen/` tree set aside because it was initialised for another app id.
 *
 * @example
 * ```ts
 * const aside: StaleTree = {
 *   found: "com.mokulabs.memorymissing",
 *   expected: "studio.kitto.memorymissing",
 *   movedTo: "/repo/.moku/tauri/src-tauri/gen/android.old-com.mokulabs.memorymissing"
 * };
 * ```
 */
export type StaleTree = {
  /** The id the tree was initialised for. */
  readonly found: string;
  /** The configured `app.identifier`. */
  readonly expected: string;
  /** The absolute path the tree was renamed to. */
  readonly movedTo: string;
};

/**
 * The Android SDK debug keystore the debug profile signs with, and the shell command that
 * creates it. `path` is undefined when the environment names no home directory.
 *
 * @example
 * ```ts
 * const keystore: DebugKeystore = {
 *   path: "/home/me/.android/debug.keystore",
 *   createCommand: 'mkdir -p "/home/me/.android" && keytool -genkeypair -v -keystore "/home/me/.android/debug.keystore" …'
 * };
 * ```
 */
export type DebugKeystore = { readonly path: string | undefined; readonly createCommand: string };

/**
 * One capability registry row — packaging metadata with per-row research confidence.
 * A row is backed by a real Tauri plugin (crate + npm package + Rust init), by a core
 * Tauri cargo feature (tray), by core permissions alone (back), or by a plugin crate this
 * plugin generates itself (shell, purchases, notification: `localCrate`), so every plugin-only
 * field is optional and `cargoFeatures` is always present. A row has `crate` + `crateRange` or
 * `localCrate`, never both. A local crate may still have an npm package: `notification` is a
 * vendored copy of the official Tauri plugin, so the page keeps using
 * `@tauri-apps/plugin-notification`.
 */
export type RegistryRow = {
  name: keyof CapabilityConfigMap;
  npmPackage?: `@tauri-apps/plugin-${string}`;
  crate?: `tauri-plugin-${string}`;
  crateRange?: string;
  /**
   * A generated plugin crate, linked by path: its package name, and its directory
   * relative to `projectDir` (POSIX).
   */
  localCrate?: {
    readonly name:
      | "tauri-plugin-moku-shell"
      | "tauri-plugin-moku-purchases"
      | "tauri-plugin-notification";
    readonly directory: string;
  };
  npmRange?: string;
  rustInit?: string;
  /** Cargo features this capability enables on the `tauri` dependency. */
  cargoFeatures: readonly string[];
  permissions: readonly string[];
  platforms: readonly Target[];
  confidence: "high" | "medium" | "low";
};

/** The tauri.conf.json `plugins["deep-link"]` shape — desktop and mobile are separate keys. */
export type DeepLinkConf = {
  desktop: { schemes: readonly string[] };
  mobile: ReadonlyArray<{ scheme: readonly string[]; appLink: boolean }>;
};

/**
 * The tauri.conf.json `plugins.notification` shape the vendored crate reads: the name of the
 * Android drawable used as the small status bar icon. Desktop and iOS ignore it.
 *
 * @example
 * ```ts
 * const conf: NotificationConf = { icon: "moku_notification_icon" };
 * ```
 */
export type NotificationConf = { icon: string };

/**
 * A tauri.conf.json `plugins.<name>` contribution — the union of the real v1 shapes. The
 * empty member is the "this plugin takes no config" case: it is never written to
 * tauri.conf.json, because such a plugin deserializes `unit` and a `{}` map there aborts
 * the app at startup.
 */
export type TauriConfFragment = Record<string, never> | DeepLinkConf | NotificationConf;

/**
 * An Info.ios.plist sidecar entry (src-tauri root, outside gen/), which Tauri merges into
 * the app's Info.plist on every iOS build. No registry row carries one today; the
 * orientation lock, `ios.infoPlist` and the iOS debug profile do.
 */
export type PlistEntry = { key: string; value: PlistValue };

/**
 * An AndroidManifest need. `activity-attribute` sets one attribute on the main
 * `<activity>`, or removes it when `value` is `undefined`; the orientation lock is one.
 * `application-attribute` does the same on the `<application>` start tag; the debug
 * profile's network security config is one. `child` is the seam for a child element and
 * the patch pass does not apply it. No registry row carries any kind: official plugins
 * self-merge via build.rs.
 */
export type ManifestEntry =
  | { kind: "child"; parentTag: string; xml: string }
  | { kind: "activity-attribute"; name: `android:${string}`; value: string | undefined }
  | { kind: "application-attribute"; name: `android:${string}`; value: string | undefined };

/** A capability resolved against consumer config. */
export type ResolvedCapability = RegistryRow & {
  conf: TauriConfFragment;
  sidecarPlist: readonly PlistEntry[];
  manifest: readonly ManifestEntry[];
};

/**
 * Domain context for the project plugin's API factory: core's `PluginCtx` (this plugin
 * declares neither config nor state nor events — D-005, it reads global config only) plus
 * the fields core composes in per framework: `global`, the `log` core API (MC2) and the
 * `env` core API (MC3), which resolves the debug keystore's home directory.
 */
export type ProjectContext = PluginCtx<Record<string, never>, Record<string, never>> & {
  readonly global: Readonly<Config>;
  readonly log: LogApi;
  readonly env: EnvApi;
};

/** Public API of the project plugin. */
export type Api = {
  /**
   * Writes or refreshes every pure artifact of one target into `projectDir`, through the
   * write-if-changed writer. When the `shell` capability is composed for the target (named
   * in `config.system`, or implied by the debug profile on android or by `purchases`), the
   * `tauri-plugin-moku-shell` crate is generated under `plugins/moku-shell/` too, with the
   * profile baked into its page script. When `purchases` is composed (android and ios), the
   * `tauri-plugin-moku-purchases` crate follows it under `plugins/moku-purchases/`, and the
   * shell's page script carries `__MOKU_NATIVE__.purchases`. Without the shell, the profile changes one key: the
   * store profile sets `build.removeUnusedCommands` in `tauri.conf.json`, and the debug and
   * dev profiles do not. An iOS build in the debug profile also opens to Safari Web Inspector
   * (`devtools` on the main window and in the `tauri` features) and to the editor on the local
   * network (`NSLocalNetworkUsageDescription` and `NSAppTransportSecurity` in `Info.ios.plist`).
   *
   * @param opts - The generate options.
   * @param opts.target - The packaging target to generate for.
   * @param opts.profile - The build profile; `"store"` when omitted.
   * @returns Which paths were written, left unchanged, or skipped.
   * @example
   * ```ts
   * // A debug build of an Android app: the shell crate is generated even without a system entry.
   * await app.project.generate({ target: "android", profile: "debug" });
   * // { written: [".moku/tauri/src-tauri/tauri.conf.json", …, ".moku/tauri/plugins/moku-shell/src/page.js", …],
   * //   unchanged: [], skipped: [] }
   * ```
   */
  generate(opts: { target: Target; profile?: BuildProfile | undefined }): Promise<GenerateResult>;
  /**
   * Returns where one target's build output lands inside the generated project, read from
   * `layout.ts`, the one owner of that table: the output root (relative to `projectDir`),
   * the desktop bundle-format directories with their artifact globs, and the mobile
   * `gen/<platform>` directory. Build's collect phase globs against it instead of keeping
   * a copy.
   *
   * @param opts - The lookup options.
   * @param opts.target - The packaging target.
   * @returns The output root, the bundle formats, and the mobile `gen/` directory.
   * @example
   * ```ts
   * // Collect an iOS build: the output lives in the gen/apple tree, not under bundle/.
   * app.project.getBundleLayout({ target: "ios" });
   * // { root: "src-tauri", formats: [], genDirectory: "gen/apple" }
   * ```
   */
  getBundleLayout(opts: { target: Target }): BundleLayout;
  /**
   * Checks a mobile `gen/<platform>` tree against its required-file set, not mere
   * existence: a partial `tauri <platform> init` leaves some files out. A desktop target is
   * `"not-applicable"`, a missing tree `"not-initialized"`, a partial one `"incomplete"`
   * with the missing paths.
   *
   * @param opts - The check options.
   * @param opts.target - The packaging target to check.
   * @returns The completeness verdict.
   * @example
   * ```ts
   * // Before the first android build nothing has run `tauri android init` yet.
   * app.project.getCompleteness({ target: "android" }); // { status: "not-initialized" }
   * app.project.getCompleteness({ target: "macos" }); // { status: "not-applicable" }
   * ```
   */
  getCompleteness(opts: { target: Target }): CompletenessResult;
  /**
   * Sets a `gen/android` or `gen/apple` tree aside when it was initialised for another app id
   * than `app.identifier` (Android: `applicationId` in `app/build.gradle.kts`; iOS:
   * `PRODUCT_BUNDLE_IDENTIFIER` in `project.yml`): renames it to `gen/<platform>.old-<old id>`
   * (never deletes it, it may hold a keystore or hand edits) and logs one line, so the build's
   * mobile init writes a fresh tree. The build plugin calls it before the completeness read.
   * A missing tree and a tree whose id cannot be read get undefined.
   *
   * @param opts - The check options.
   * @param opts.target - The mobile platform whose tree to check.
   * @returns What was set aside, or undefined when the tree was kept.
   * @example
   * ```ts
   * // app.identifier changed from com.mokulabs.memorymissing to studio.kitto.memorymissing.
   * await app.project.setAsideStaleTree({ target: "android" });
   * // { found: "com.mokulabs.memorymissing", expected: "studio.kitto.memorymissing",
   * //   movedTo: "/repo/.moku/tauri/src-tauri/gen/android.old-com.mokulabs.memorymissing" }
   * ```
   */
  setAsideStaleTree(opts: { target: MobileTarget }): Promise<StaleTree | undefined>;
  /**
   * Runs the idempotent mobile post-init patch pass. Android gets its build-profile
   * patches (debug: the `.debug` id suffix, the `"<name> (debug)"` label, a cleartext
   * network security config; store and dev: all three reverted to the bytes before), its
   * release signing (the debug keystore under `HOME` ?? `USERPROFILE` in the debug profile), the
   * native debug symbols block (Play's crash stacks, every profile), the main activity's
   * manifest attributes (the orientation lock among them), the status bar style in MainActivity.kt (light icons on a dark `app.backgroundColor`, dark icons
   * on a light one), the window background, and with `app.launch` the launch still: a
   * translucent start on Android 11+, `MokuLaunch.kt` beside MainActivity.kt drawing the
   * still from the first frame, and `window.__mokuLaunch.ready()` for the page (unset
   * removes all of it again); iOS gets the Xcode entitlements-modification setting, the deployment
   * target (`signing.apple.iosMinimumSystemVersion`, or its default) and the privacy manifest
   * (`ios.privacyManifest`; unset removes one an earlier pass added), each in `project.yml`
   * and `project.pbxproj`, because a kept tree never runs xcodegen again, and outside the
   * debug profile it loses the debug keys an earlier debug build merged into
   * `<slug>_iOS/Info.plist`. With `app.localizations` iOS gets one
   * `Localizations/<tag>.lproj` folder per tag in both project files, and Android
   * `res/xml/locales_config.xml` with `android:localeConfig`; unset removes what an earlier
   * pass declared, iOS restoring the `Info.plist` language keys too. Both platforms get the
   * Xcode/Android-Studio runner-command rewrite when a `runner` is supplied. The build
   * plugin calls it after the mobile init pass, with the runner from `tauri.getRunner()`.
   * A `gen/apple` tree that was never initialised reports nothing.
   *
   * @param opts - The patch options.
   * @param opts.target - The mobile platform to patch.
   * @param opts.runner - The absolute Node/`tauri.js` pair from `tauri.getRunner()`.
   * @param opts.profile - The build profile; `"store"` when omitted.
   * @returns The paths patched vs. left unchanged.
   * @throws {Error} `[native]` in the debug profile when the debug keystore is missing,
   *   with the `keytool` command that creates it; when `app.launch.still.image` is missing or
   *   not a PNG or WebP, before anything is written; when `ios.privacyManifest` names no file,
   *   before anything is written; with `app.localizations`, when `locales_config.xml` or the
   *   `android:localeConfig` attribute is the game's own, before anything is written; when
   *   `project.yml` or `project.pbxproj` lacks a line a patch needs; when a key the pass
   *   removes from `Info.plist` has no value.
   * @example
   * ```ts
   * // app.orientation is "portrait", app.backgroundColor is "#10161d", app.identifier is
   * // "com.acme.demo", projectDir is the default, and neither is written yet
   * await app.project.patchMobile({ target: "android" });
   * // { patched: [".moku/tauri/src-tauri/gen/android/app/build.gradle.kts",
   * //             ".moku/tauri/src-tauri/gen/android/app/src/main/AndroidManifest.xml",
   * //             ".moku/tauri/src-tauri/gen/android/app/src/main/java/com/acme/demo/MainActivity.kt"],
   * //   unchanged: [] }
   * ```
   */
  patchMobile(opts: PatchMobileOptions): Promise<PatchResult>;
  /**
   * Wraps the Android adaptive icon foreground (`ic_launcher.xml` and the round icon) in an
   * `<inset>` of `app.adaptiveIconInset` percent per side, or restores the plain foreground
   * when the inset is unset. `tauri icon` rewrites these files, so the build plugin calls
   * this after its icons phase, on every build. Idempotent; iOS and a tree without the
   * adaptive icon directory get an empty result.
   *
   * @param opts - The patch options.
   * @param opts.target - The mobile platform whose icons to patch.
   * @returns The icon files patched vs. left unchanged.
   * @example
   * ```ts
   * // app.adaptiveIconInset is 19.44 and `tauri icon` just rewrote the launcher icons.
   * await app.project.patchMobileIcons({ target: "android" });
   * // { patched: [".moku/tauri/src-tauri/gen/android/app/src/main/res/mipmap-anydpi-v26/ic_launcher.xml",
   * //             ".moku/tauri/src-tauri/gen/android/app/src/main/res/mipmap-anydpi-v26/ic_launcher_round.xml"],
   * //   unchanged: [] }
   * ```
   */
  patchMobileIcons(opts: { target: MobileTarget }): Promise<PatchResult>;
  /**
   * Scans every `.js` file of the built page (`<web.cwd ?? .>/<web.dist>`) for the editor
   * agent's marker strings — `"/__editor/hello"` and `"[moku-editor]"`, the two the engine's
   * own release refusal uses. Source maps, HTML and symlinks out of the dist are never read.
   * A missing dist is no agent.
   *
   * @returns `{ agent: true, file }` for the first file that carries the agent (relative to
   *   the dist), `{ agent: false }` otherwise.
   * @example
   * ```ts
   * // The build plugin refuses a store build whose page still carries the editor agent.
   * const page = await ctx.require(projectPlugin).detectPageAgent();
   * // { agent: true, file: "page/main-4f2a.js" }
   * ```
   */
  detectPageAgent(): Promise<PageAgentResult>;
  /**
   * Checks, after the compile phase, that every generated plugin crate is linked into the
   * generated Gradle project: for each composed row with a local crate (`shell`,
   * `purchases`, `notification`), `gen/android/tauri.settings.gradle` must name its directory
   * (`plugins/moku-shell`, `plugins/moku-purchases`, `plugins/notification`), a path match
   * that also rejects a tree which linked the crates.io plugin of the same name. A tree
   * initialised before the crate was added fails here instead of failing every
   * `__MOKU_NATIVE__` call at runtime or running unpatched Kotlin. A target or profile
   * without a local crate is a no-op. Android only; a no-op on iOS, which has no `gen/android`
   * tree to read.
   *
   * @param opts - The check options.
   * @param opts.target - The mobile platform that was compiled.
   * @param opts.profile - The build profile; `"store"` when omitted.
   * @returns Resolves once every composed local crate is linked, or at once when none applies.
   * @throws {Error} `[native] the shell plugin is not linked into gen/android …` with the
   *   clean-and-rebuild fix; any other crate gets the same sentence as `[native] the <name>
   *   plugin is not linked into gen/android …` (`<name>` is its directory's last segment, such as
   *   `moku-purchases` or `notification`).
   * @example
   * ```ts
   * // The build plugin, after the android compile: a stale tree fails before collect.
   * const project = ctx.require(projectPlugin);
   * await project.checkShellLinked({ target: "android", profile: "debug" });
   * // rejects: [native] the shell plugin is not linked into gen/android (tree initialised …)
   * ```
   */
  checkShellLinked(opts: {
    target: MobileTarget;
    profile?: BuildProfile | undefined;
  }): Promise<void>;
  /**
   * Deletes derived state: the whole `projectDir` when `target` is omitted, the
   * `gen/<platform>` tree for a mobile target, that target's bundle-format directories for
   * a desktop one. `projectDir` must be derived state (inside the cwd or the temp root) and
   * every candidate inside it; only paths that existed are removed and listed.
   *
   * @param opts - The clean options; omit them to clean the whole `projectDir`.
   * @param opts.target - The packaging target to scope the clean to.
   * @returns The absolute paths actually removed.
   * @throws {Error} `[native]` when `projectDir` is not derived state, or a path falls outside it.
   * @example
   * ```ts
   * // Start android over from `tauri android init`; the cwd is /repo/app, projectDir the default.
   * await app.project.clean({ target: "android" });
   * // { removed: ["/repo/app/.moku/tauri/src-tauri/gen/android"] }
   * ```
   */
  clean(opts?: { target?: Target | undefined }): Promise<CleanResult>;
  /**
   * Removes a mobile target's previous build output so the next compile writes into an
   * empty tree: `gen/apple/build` on iOS (`tauri ios build` fails the second build of a tree
   * with `Directory not empty`). Android always gets an empty result: Gradle manages its own
   * `app/build`. Guarded like {@link Api.clean}: the output must be a real directory inside
   * a derived `projectDir`.
   *
   * @param opts - The clear options.
   * @param opts.target - The mobile platform whose previous build output to remove.
   * @returns The paths removed — empty when there was nothing to remove.
   * @throws {Error} `[native] Refusing to remove build output outside projectDir …` for a link out of the tree.
   * @example
   * ```ts
   * // The build plugin clears the last iOS build before it compiles again.
   * await ctx.require(projectPlugin).clearMobileBuildOutput({ target: "ios" });
   * // { removed: ["/repo/app/.moku/tauri/src-tauri/gen/apple/build"] }
   * ```
   */
  clearMobileBuildOutput(opts: { target: MobileTarget }): Promise<CleanResult>;
  /**
   * Resolves a path to the one form every containment guard of this framework compares in:
   * absolute, symlinks followed, NFC-normalized, and case-folded on a case-insensitive
   * platform. Build's collect guard borrows it so a single symlink cannot walk around a
   * lexical check. For comparison only: never a path to display or to hand to the filesystem.
   *
   * @param target - The path to resolve, absolute or relative to the process cwd.
   * @returns The comparable form of the real path.
   * @example
   * ```ts
   * // Build checks that a delivery directory sits inside outDir; the cwd is /repo/app.
   * app.project.resolveDerivedPath("dist-native/macos"); // "/repo/app/dist-native/macos"
   * ```
   */
  resolveDerivedPath(target: string): string;
  /**
   * Resolves the 1024x1024 source PNG `tauri icon` expands into the platform icon sets. A
   * configured `app.icon` is used as is (resolved against the cwd); otherwise an embedded
   * placeholder is written into `projectDir`, so a brand-new app packages without drawing
   * an icon first.
   *
   * @returns The absolute path to the icon source.
   * @throws {Error} `[native] app.icon "<path>" was not found at …` when `app.icon` names no file.
   * @example
   * ```ts
   * // No app.icon configured, the cwd is /repo/app: the placeholder is written and used.
   * await app.project.ensureIconSource(); // "/repo/app/.moku/tauri/placeholder-icon.png"
   * ```
   */
  ensureIconSource(): Promise<string>;
  /**
   * Resolves one registry row against its optional packaging config into the full
   * contribution: the row plus its tauri.conf fragment and the Info.plist-sidecar and
   * manifest seams (both empty for every row today).
   *
   * @param name - A capability name known at compile time.
   * @param config - The capability's packaging parameters (deep-link needs a scheme).
   * @returns The resolved capability.
   * @throws {Error} `[native] deep-link capability requires a non-empty scheme.` without a scheme.
   * @example
   * ```ts
   * // What a custom URL scheme adds to tauri.conf.json.
   * app.project.resolve("deep-link", { mode: "scheme", scheme: "myapp" }).conf;
   * // { desktop: { schemes: ["myapp"] }, mobile: [{ scheme: ["myapp"], appLink: false }] }
   * ```
   */
  resolve<K extends keyof CapabilityConfigMap>(
    name: K,
    config?: CapabilityConfigMap[K]
  ): ResolvedCapability;
  /**
   * Narrows a capability name that arrives as a plain string (a `config.system` entry) to
   * one the registry knows, before it is handed to {@link Api.resolve}.
   *
   * @param name - A capability name to test against the registry.
   * @returns True, narrowing `name`, when the registry has a row for it.
   * @example
   * ```ts
   * // A system entry typed by hand: only registry names resolve.
   * app.project.isKnownCapability("store"); // true
   * app.project.isKnownCapability("camera"); // false
   * ```
   */
  isKnownCapability(name: string): name is keyof CapabilityConfigMap;
  /**
   * Lists every capability registry row — pinned crate and npm ranges, permissions,
   * platforms and research confidence — as fresh copies, so a caller can never mutate the
   * registry. Doctor checks the installed versions against them.
   *
   * @returns A copy of every registry row, in registry order.
   * @example
   * ```ts
   * // Doctor walks the rows to compare pinned ranges with what is installed.
   * ctx.require(projectPlugin).getRegistryRows().map(row => row.name);
   * // ["store", "notification", "clipboard-manager", "tray", "deep-link", "back", "haptics", "opener", "shell", "purchases"]
   * ```
   */
  getRegistryRows(): ReadonlyArray<RegistryRow>;
  /**
   * Returns the required-file set a mobile `gen/<platform>` tree must carry — the set
   * {@link Api.getCompleteness} checks, for doctor to name in its report.
   *
   * @param opts - The lookup options.
   * @param opts.target - The mobile platform to list required files for.
   * @returns The required paths, relative to `src-tauri/gen/<platform>`.
   * @example
   * ```ts
   * // Doctor reports how many required files a complete iOS tree carries.
   * ctx.require(projectPlugin).getRequiredFiles({ target: "ios" });
   * // ["project.yml", "Assets.xcassets", "Sources", "ExportOptions.plist"]
   * ```
   */
  getRequiredFiles(opts: { target: MobileTarget }): readonly string[];
  /**
   * Resolves the Android SDK debug keystore the debug profile signs with,
   * `<home>/.android/debug.keystore`, and the shell command that creates it. Home is `HOME`,
   * or `USERPROFILE` when `HOME` is unset or empty — the same rule {@link Api.patchMobile}
   * signs by, so doctor's check and the build never disagree. Never throws: without a home
   * directory `path` is undefined and the command names an unquoted `~/.android`. Reads the
   * environment only, never the filesystem.
   *
   * @returns The keystore path and the `mkdir -p … && keytool -genkeypair …` command.
   * @example
   * ```ts
   * // Doctor warns before a debug build that could not be signed; HOME is /home/me.
   * ctx.require(projectPlugin).getDebugKeystore();
   * // { path: "/home/me/.android/debug.keystore",
   * //   createCommand: 'mkdir -p "/home/me/.android" && keytool -genkeypair -v -keystore "/home/me/.android/debug.keystore" …' }
   * ```
   */
  getDebugKeystore(): DebugKeystore;
  /**
   * Names the local Cargo packages of the generated `<projectDir>/src-tauri/Cargo.toml`: its
   * `[package]` name, then the key of every `[dependencies]` line written as
   * `<name> = { path = "…" }` (the generated shell and purchases crates and the vendored
   * notification crate). A crates.io crate is
   * never listed. The order is fixed: the app package first, then the path crates sorted by
   * name. The build plugin hands the list to `cargo clean -p` when the shared Rust cache holds
   * another copy's output of these crates. Reads the file `generate` wrote, so call it after
   * the generate phase.
   *
   * @returns The absolute manifest path and the local package names, the app package first.
   * @throws {Error} `[native] No generated Cargo.toml at "<path>".` when codegen has not
   *   written the manifest yet.
   * @example
   * ```ts
   * // The build plugin, before the compile: which crates a foreign copy may have left in the shared target.
   * const { manifestPath, packages } = await ctx.require(projectPlugin).getLocalCrates();
   * // manifestPath: "/repo/app/.moku/tauri/src-tauri/Cargo.toml"
   * // packages: ["a-memory-missing", "tauri-plugin-moku-purchases", "tauri-plugin-moku-shell", "tauri-plugin-notification"]
   * ```
   */
  getLocalCrates(): Promise<{ manifestPath: string; packages: readonly string[] }>;
};
