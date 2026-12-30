/**
 * @file project plugin generator — tauri.conf.json (identity, build wiring, the main
 * window with its iOS debug inspector, bundle metadata, Apple signing, the Android
 * versionCode, plugin blocks).
 */
import path from "node:path";
import process from "node:process";
import type { MobileTarget } from "../../../config";
import { stagedWebPath } from "../layout";
import type { ResolvedCapability, TauriConfFragment } from "../types";
import { entitlementsPath } from "./entitlements";
import { relativeToTauriRoot } from "./paths";
import type { Artifact, GeneratorInput } from "./types";

/**
 * The icon set `tauri icon` writes into `src-tauri/icons`. Tauri reads `bundle.icon` at
 * bundle time and fails when the list is empty, so it is declared here and never derived.
 */
const BUNDLE_ICONS = [
  "icons/32x32.png",
  "icons/128x128.png",
  "icons/128x128@2x.png",
  "icons/icon.icns",
  "icons/icon.ico"
];

/**
 * The iOS deployment target used when `signing.apple.iosMinimumSystemVersion` is unset.
 * Tauri's own default is 14.0, which Xcode 27 rejects outright ("the range of supported
 * deployment target versions is 15.0 to 27.0.x", xcodebuild exit 65), so every iOS build
 * on a current Xcode failed until the person found and set this value themselves.
 */
export const DEFAULT_IOS_MINIMUM_SYSTEM_VERSION = "15.0";

/** A whole number without leading zeros: the only shape Gradle's `versionCode` takes. */
const VERSION_CODE_PATTERN = /^[1-9]\d*$/;

/** The highest `versionCode` Google Play accepts. */
const MAX_VERSION_CODE = 2_100_000_000;

/**
 * Drops the entries whose value is unset, so an unconfigured store/signing field is
 * ABSENT from the JSON rather than present-and-null (Tauri rejects null there).
 *
 * @param entries - Candidate key/value pairs.
 * @returns A record holding only the pairs with a defined value.
 * @example
 * ```ts
 * compact([["bundleVersion", "42"], ["developmentTeam", undefined]]); // { bundleVersion: "42" }
 * ```
 */
function compact(
  entries: ReadonlyArray<readonly [string, string | undefined]>
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of entries) {
    if (value !== undefined) result[key] = value;
  }
  return result;
}

/**
 * Reads the Android `versionCode` from `app.buildNumber`, as the JSON number Tauri asks for.
 * Checked here and not at composition: `"1.0.3"` stays a legal macOS/iOS bundle version, and
 * `build.run({ targets })` may name a target outside `config.targets`.
 *
 * @param input - Frozen global config + the target being generated for.
 * @returns The `versionCode` on android with a build number set, undefined otherwise.
 * @throws {Error} `[native]` on android when the build number is not a whole number from 1
 *   to 2100000000.
 * @example
 * ```ts
 * androidVersionCode({ global: { app: { buildNumber: "42" } }, target: "android" }); // 42
 * ```
 */
function androidVersionCode(input: GeneratorInput): number | undefined {
  const { buildNumber } = input.global.app;
  if (input.target !== "android" || buildNumber === undefined) return undefined;

  const versionCode = Number(buildNumber);
  if (VERSION_CODE_PATTERN.test(buildNumber) && versionCode <= MAX_VERSION_CODE) return versionCode;

  throw new Error(
    `[native] app.buildNumber "${buildNumber}" is not a valid Android versionCode.\n  Use a whole number from 1 to ${MAX_VERSION_CODE}, such as "42".`
  );
}

/**
 * Quotes one path for the `sh` that runs Tauri's before-commands.
 *
 * @param value - The raw path.
 * @returns The path as one single-quoted shell word.
 * @example
 * ```ts
 * shellQuote("/apps/Ann's game"); // "'/apps/Ann'\\''s game'"
 * ```
 */
function shellQuote(value: string): string {
  const escaped = value.replaceAll("'", String.raw`'\''`);
  return `'${escaped}'`;
}

/** What `cmd` splits an argument at, or reads as its own syntax. */
const CMD_UNSAFE = /[\s"%&()<>^|,;=]/;

/**
 * The staging step of a Windows host, where tauri hands the command to `cmd`. Relative paths
 * keep it free of quotes, which would not survive the way there, so a path that needs them is
 * refused. The brackets keep an `a || b` web build one step of the chain.
 *
 * @param build - The configured `web.build` command.
 * @param dist - The absolute web build directory.
 * @param web - The absolute staged web folder.
 * @param cwd - The directory the command runs in.
 * @returns The before-build command for `cmd`.
 * @throws {Error} `[native]` when a relative path holds a space or a character `cmd` reads.
 * @example
 * ```ts
 * stageOnWindows("bun run build", "C:\\app\\dist", "C:\\app\\web", "C:\\app");
 * // "(bun run build) && (if exist web rmdir /s /q web) && xcopy dist web\\ /e /h /i /q /y"
 * ```
 */
function stageOnWindows(build: string, dist: string, web: string, cwd: string): string {
  // Relative paths, and a refusal for one that `cmd` would split or expand.
  const [from, to] = [dist, web].map(folder => path.relative(cwd, folder).replaceAll("/", "\\"));
  const awkward = [from, to].find(folder => CMD_UNSAFE.test(folder ?? ""));
  if (awkward !== undefined) {
    throw new Error(
      `[native] A Windows host cannot stage the web build: "${awkward}" has a space or a special character.\n  Rename the folder, or change web.dist or projectDir.`
    );
  }

  // Build, drop the previous copy, copy.
  return [
    `(${build})`,
    `(if exist ${to} rmdir /s /q ${to})`,
    String.raw`xcopy ${from} ${to}\ /e /h /i /q /y`
  ].join(" && ");
}

/**
 * Appends to a phone's web build the step that stages its output as files: the dist replaces
 * the folder {@link stagedWebPath} names, which ships inside the app and which the generated
 * `lib.rs` reads. It belongs in the before-build command because that is the one moment between
 * the web build and Xcode or Gradle. The old copy is removed first, so a file the game dropped
 * does not ship. On macOS `cp -c` clones on APFS (a second copy of the art takes no disk) and
 * copies elsewhere; `-L` follows links, as Tauri's embedding does. A failed web build stops the
 * chain. The bracket closes on its own line, so a `# comment` at the end of `web.build` does not
 * swallow the rest.
 *
 * @param opts - The web build and where it goes.
 * @param opts.build - The configured `web.build` command.
 * @param opts.dist - The absolute web build directory.
 * @param opts.cwd - The directory the command runs in.
 * @param opts.projectDirectory - The Tauri project root (contains `src-tauri/`).
 * @param opts.target - The phone the build is for.
 * @param host - The host platform id (`process.platform`).
 * @returns The before-build command of a phone build.
 * @example
 * ```ts
 * stagePhoneWebBuild({ build: "bun run build", dist: "/app/dist", cwd: "/app", projectDirectory: "/app/.moku/tauri", target: "ios" });
 * // "(bun run build\n) && rm -rf '…/gen/apple/assets/web' && mkdir -p '…/gen/apple/assets' && cp -cRL '/app/dist' '…/gen/apple/assets/web'"
 * ```
 */
export function stagePhoneWebBuild(
  opts: {
    build: string;
    dist: string;
    cwd: string;
    projectDirectory: string;
    target: MobileTarget;
  },
  host: NodeJS.Platform = process.platform
): string {
  const folder = path.resolve(stagedWebPath(opts.projectDirectory, opts.target));
  if (host === "win32") return stageOnWindows(opts.build, opts.dist, folder, opts.cwd);

  // Build, drop the old copy, lay the new one; any failure stops the chain.
  const web = shellQuote(folder);
  const clone = host === "darwin" ? "-cRL" : "-RL";
  return [
    `(${opts.build}\n)`,
    `rm -rf ${web}`,
    `mkdir -p ${shellQuote(path.dirname(folder))}`,
    `cp ${clone} ${shellQuote(opts.dist)} ${web}`
  ].join(" && ");
}

/**
 * Whether a platform block carries anything worth writing.
 *
 * @param block - A compacted block.
 * @returns True when the block has at least one key.
 * @example
 * ```ts
 * hasEntries({}); // false
 * ```
 */
function hasEntries(block: Record<string, string>): boolean {
  return Object.keys(block).length > 0;
}

/**
 * Builds the `bundle` block — icon set, optional store metadata, and the signing
 * identifiers. `iOS` and `android` always exist (Tauri expects the keys), `iOS` always
 * carries a deployment target Xcode accepts, and `android` carries a `versionCode` on an
 * android build with a build number; `macOS` and `windows` appear only when something is
 * actually configured for them.
 *
 * @param input - Frozen global config + capabilities resolved for the target.
 * @returns The `bundle` object for tauri.conf.json.
 * @example
 * ```ts
 * buildBundle({ global: { app: { name: "App" }, signing: {} }, target: "ios", capabilities: [], profile: "store" }).iOS;
 * // { minimumSystemVersion: "15.0" }
 * ```
 */
function buildBundle(input: GeneratorInput) {
  // Each platform block holds only what is configured.
  const { app, signing } = input.global;
  const apple = signing.apple ?? {};
  const windows = compact([["certificateThumbprint", signing.windows?.certificateThumbprint]]);
  const versionCode = androidVersionCode(input);

  const macOS = compact([
    ["signingIdentity", apple.signingIdentity],
    ["providerShortName", apple.providerShortName],
    ["entitlements", entitlementsPath(input)],
    ["minimumSystemVersion", apple.macosMinimumSystemVersion],
    ["bundleVersion", app.buildNumber]
  ]);

  // `iOS` and `android` always exist; `macOS` and `windows` only with something in them.
  return {
    active: true,
    targets: "all",
    icon: BUNDLE_ICONS,
    ...compact([["category", app.category]]),
    iOS: compact([
      ["developmentTeam", apple.teamId],
      ["minimumSystemVersion", apple.iosMinimumSystemVersion ?? DEFAULT_IOS_MINIMUM_SYSTEM_VERSION],
      ["bundleVersion", app.buildNumber]
    ]),
    ...(hasEntries(macOS) ? { macOS } : {}),
    ...(hasEntries(windows) ? { windows } : {}),
    android: versionCode === undefined ? {} : { versionCode }
  };
}

/**
 * Builds the `plugins` block — one `plugins.<name>` key per capability that actually
 * carries config.
 *
 * A capability whose Tauri plugin takes NO config (store, clipboard-manager) deserializes
 * its config slot as `unit`, so an empty map there is a TYPE error that aborts the app at
 * startup: `PluginInitialization("clipboard-manager", "… invalid type: map, expected unit")`.
 * An empty fragment therefore produces no key at all. `notification` is the exception: its
 * vendored crate takes an optional map (patch P4), and the packager always writes
 * `{ icon }`, so the key exists on every target and desktop and iOS ignore the icon. The
 * `plugins` object itself always exists — Tauri accepts it empty.
 *
 * @param capabilities - Capabilities resolved and platform-filtered for this target.
 * @returns The `plugins` object for tauri.conf.json, keyed by capability name.
 * @example
 * ```ts
 * buildPlugins([resolve("store"), resolve("deep-link", { mode: "scheme", scheme: "app" })]);
 * // { "deep-link": { desktop: …, mobile: … } } — store contributes no key
 * buildPlugins([resolve("notification")]); // { notification: { icon: "moku_notification_icon" } }
 * ```
 */
function buildPlugins(
  capabilities: readonly ResolvedCapability[]
): Record<string, TauriConfFragment> {
  const plugins: Record<string, TauriConfFragment> = {};
  for (const capability of capabilities) {
    if (Object.keys(capability.conf).length > 0) plugins[capability.name] = capability.conf;
  }
  return plugins;
}

/**
 * Generates `src-tauri/tauri.conf.json` — app identity, the web build/dev wiring, with
 * `removeUnusedCommands` in the store profile only (a debug or dev page may call what a
 * store page does not), the main window (its title, plus `app.backgroundColor` when set, and
 * `devtools` in an iOS debug build, so Safari Web Inspector can attach: the debug build is a
 * release build, where Tauri closes the inspector), the bundle/signing metadata, and a
 * `plugins.<name>` block per CONFIGURED capability (see
 * {@link buildPlugins}; this is where deep-link's scheme rides — per D-011/D-012 the whole
 * v1 mobile-permission story is conf-only). Both path-shaped fields are rebased onto
 * `src-tauri`, which is where Tauri resolves them from, and the before-commands carry an
 * explicit `cwd` so a monorepo consumer's web build runs in its own package. On a phone
 * the before-build command also stages the web build as files ({@link stagePhoneWebBuild}).
 *
 * @param input - Frozen global config + capabilities resolved for the target.
 * @returns A single-artifact array for `src-tauri/tauri.conf.json`.
 * @throws {Error} `[native]` on android when `app.buildNumber` is not a valid `versionCode`.
 * @example
 * ```ts
 * generateTauriConf({ global, target: "ios", capabilities: [], profile: "store" })[0]?.path;
 * // "src-tauri/tauri.conf.json"
 * ```
 */
export function generateTauriConf(input: GeneratorInput): Artifact[] {
  const { global, capabilities } = input;
  const webRoot = path.resolve(global.web.cwd ?? ".");
  const dist = path.resolve(webRoot, global.web.dist);
  const { build: webBuild } = global.web;
  const build =
    input.target === "ios" || input.target === "android"
      ? stagePhoneWebBuild({
          build: webBuild,
          dist,
          cwd: webRoot,
          projectDirectory: global.projectDir,
          target: input.target
        })
      : webBuild;
  const inspectable = input.target === "ios" && input.profile === "debug";
  const conf = {
    productName: global.app.name,
    identifier: global.app.identifier,
    version: global.app.version ?? "0.1.0",
    build: {
      beforeDevCommand: { script: global.web.devCommand, cwd: webRoot },
      beforeBuildCommand: { script: build, cwd: webRoot },
      devUrl: global.web.devUrl,
      frontendDist: relativeToTauriRoot(global.projectDir, dist),
      ...(input.profile === "store" ? { removeUnusedCommands: true } : {})
    },
    app: {
      // The first entry carries no `label`, so tauri names it `main` — the window the
      // capability file and the generated lib.rs safe-area hook both address.
      windows: [
        {
          title: global.app.name,
          ...compact([["backgroundColor", global.app.backgroundColor]]),
          ...(inspectable ? { devtools: true } : {})
        }
      ]
    },
    bundle: buildBundle(input),
    plugins: buildPlugins(capabilities)
  };

  return [
    { path: "src-tauri/tauri.conf.json", content: `${JSON.stringify(conf, undefined, 2)}\n` }
  ];
}
