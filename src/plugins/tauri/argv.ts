/**
 * @file tauri plugin — pure per-verb argv builders (spike (b): D-013 invocation shape).
 *
 * Every builder returns the FULL argv tuple already prefixed with
 * `[nodePath, tauriJsPath, ...]` — callers never assemble the prefix themselves.
 * No `tauri init` verb exists here by design (D-013) — only `ios|android init`.
 */
import type { MobileTarget, Target } from "../../config";
import type { BuildArgvOptions } from "./types";

/**
 * The Rust ABIs a non-debug Android build compiles (N-ARM): `arm64-v8a` and `armeabi-v7a`,
 * the ABIs of every real phone; x86 and x86_64 serve emulators only.
 */
const ANDROID_ARM_TARGETS: readonly string[] = ["aarch64", "armv7"];

/**
 * Maps a host architecture to the iOS simulator rust target tauri expects:
 * an Intel host builds the `x86_64` simulator slice, everything else `aarch64-sim`.
 *
 * @param arch - Host architecture (`process.arch`-shaped).
 * @returns The `--target` value for a simulator build.
 * @example
 * ```ts
 * simulatorTarget("arm64"); // "aarch64-sim"
 * ```
 */
function simulatorTarget(arch: NodeJS.Architecture): string {
  return arch === "x64" ? "x86_64" : "aarch64-sim";
}

/**
 * Builds the argv for `tauri build` / `tauri ios|android build`.
 *
 * iOS: a `simulator` build pins the host's simulator rust target and never
 * exports (no `--export-method`, which only applies to a device archive);
 * a device build passes `--export-method` when the app configured one.
 * Android defaults to `--apk` (directly installable) and switches to `--aab`
 * (store submission) on request. A debug APK compiles only `aarch64` (N-ABI): the test
 * phones are arm64, and each extra Rust ABI costs gigabytes in the shared cache. Every other
 * Android build (store `.apk`, dev `.apk`, every `.aab`) compiles the two ARM ABIs only,
 * `aarch64` and `armv7` (N-ARM): every real phone is ARM, and the x86 ABIs serve emulators
 * alone. Desktop targets take no options.
 *
 * @param nodePath - Resolved `node` binary path.
 * @param tauriJsPath - Resolved `@tauri-apps/cli/tauri.js` entry path.
 * @param opts - Build options (target, simulator, exportMethod, aab, debug).
 * @param arch - Host architecture, injectable for tests. Defaults to `process.arch`.
 * @returns The full `[nodePath, tauriJsPath, ...]` argv tuple.
 * @example
 * ```ts
 * buildArgv("/usr/bin/node", "/.../tauri.js", { target: "ios", simulator: true }, "arm64");
 * // [..., "ios", "build", "--ci", "--target", "aarch64-sim"]
 * ```
 */
export function buildArgv(
  nodePath: string,
  tauriJsPath: string,
  opts: BuildArgvOptions,
  arch: NodeJS.Architecture = process.arch
): readonly string[] {
  const prefix = [nodePath, tauriJsPath];

  if (opts.target === "ios") {
    const ios = [...prefix, "ios", "build", "--ci"];
    if (opts.simulator) return [...ios, "--target", simulatorTarget(arch)];
    if (opts.exportMethod) return [...ios, "--export-method", opts.exportMethod];
    return ios;
  }

  if (opts.target === "android") {
    const android = [...prefix, "android", "build", "--ci"];
    if (opts.aab) return [...android, "--aab", "--target", ...ANDROID_ARM_TARGETS];
    // N-ABI: a debug APK goes to an arm64 test phone, so only that ABI is compiled.
    if (opts.debug) return [...android, "--apk", "--target", "aarch64"];
    return [...android, "--apk", "--target", ...ANDROID_ARM_TARGETS];
  }

  return [...prefix, "build", "--ci"];
}

/**
 * Builds the argv for the long-lived dev verb: `tauri dev` / `tauri ios|android dev`.
 * Mobile dev omits `--ci` (the CLI drives `TAURI_DEV_HOST` itself for device pairing).
 *
 * @param nodePath - Resolved `node` binary path.
 * @param tauriJsPath - Resolved `@tauri-apps/cli/tauri.js` entry path.
 * @param target - Packaging target (desktop targets and `undefined` are target-uniform).
 * @returns The full `[nodePath, tauriJsPath, ...]` argv tuple.
 * @example
 * ```ts
 * devArgv("/usr/bin/node", "/.../tauri.js", "android"); // [..., "android", "dev"]
 * ```
 */
export function devArgv(nodePath: string, tauriJsPath: string, target?: Target): readonly string[] {
  const prefix = [nodePath, tauriJsPath];
  if (target === "ios" || target === "android") return [...prefix, target, "dev"];
  return [...prefix, "dev", "--ci"];
}

/**
 * Builds the argv for `tauri icon` (regenerates the icon set from a source image).
 *
 * `--output` is always explicit: without it the CLI writes relative to its own
 * cwd, which is not the generated project's `src-tauri/icons`.
 *
 * @param nodePath - Resolved `node` binary path.
 * @param tauriJsPath - Resolved `@tauri-apps/cli/tauri.js` entry path.
 * @param source - Path to the source icon image.
 * @param outputDirectory - Absolute `<projectDir>/src-tauri/icons` directory to write the set into.
 * @returns The full `[nodePath, tauriJsPath, ...]` argv tuple.
 * @example
 * ```ts
 * iconArgv("/usr/bin/node", "/.../tauri.js", "icon.png", "/app/.moku/tauri/src-tauri/icons");
 * // [..., "icon", "icon.png", "--output", "/app/.moku/tauri/src-tauri/icons"]
 * ```
 */
export function iconArgv(
  nodePath: string,
  tauriJsPath: string,
  source: string,
  outputDirectory: string
): readonly string[] {
  return [nodePath, tauriJsPath, "icon", source, "--output", outputDirectory];
}

/**
 * Builds the argv for `tauri ios|android init` — the ONLY init verbs (D-013);
 * plain `tauri init` is never used since the desktop tree is project-generated.
 *
 * @param nodePath - Resolved `node` binary path.
 * @param tauriJsPath - Resolved `@tauri-apps/cli/tauri.js` entry path.
 * @param target - Mobile target to initialize.
 * @returns The full `[nodePath, tauriJsPath, ...]` argv tuple.
 * @example
 * ```ts
 * mobileInitArgv("/usr/bin/node", "/.../tauri.js", "ios"); // [..., "ios", "init", "--ci"]
 * ```
 */
export function mobileInitArgv(
  nodePath: string,
  tauriJsPath: string,
  target: MobileTarget
): readonly string[] {
  return [nodePath, tauriJsPath, target, "init", "--ci"];
}

/**
 * Builds the argv for `cargo clean` limited to named packages of the release profile —
 * the surgical clean the shared Rust target needs when another copy built different JS
 * into the local crates. Unlike every tauri verb it is a plain `cargo` invocation
 * (no node/tauri.js prefix).
 *
 * @param opts - Clean options.
 * @param opts.manifestPath - Absolute path of the `Cargo.toml` the clean runs against.
 * @param opts.targetDir - The (shared) cargo target directory to clean inside.
 * @param opts.packages - Package names to clean, one `-p` each.
 * @param opts.triple - Cross-compile triple (`--target`); omitted cleans the host directory.
 * @returns The full `["cargo", "clean", ...]` argv tuple.
 * @example
 * ```ts
 * cargoCleanArgv({ manifestPath: "/w/src-tauri/Cargo.toml", targetDir: "/c/target", packages: ["app"] });
 * // ["cargo", "clean", "--manifest-path", "/w/src-tauri/Cargo.toml", "--target-dir", "/c/target", "--release", "-p", "app"]
 * ```
 */
export function cargoCleanArgv(opts: {
  manifestPath: string;
  targetDir: string;
  packages: readonly string[];
  triple?: string | undefined;
}): readonly string[] {
  return [
    "cargo",
    "clean",
    "--manifest-path",
    opts.manifestPath,
    "--target-dir",
    opts.targetDir,
    "--release",
    ...(opts.triple ? ["--target", opts.triple] : []),
    ...opts.packages.flatMap(name => ["-p", name])
  ];
}

/**
 * Builds the argv for `tauri info` — the CLI presence/version probe used by `doctor`.
 *
 * @param nodePath - Resolved `node` binary path.
 * @param tauriJsPath - Resolved `@tauri-apps/cli/tauri.js` entry path.
 * @returns The full `[nodePath, tauriJsPath, ...]` argv tuple.
 * @example
 * ```ts
 * infoArgv("/usr/bin/node", "/.../tauri.js"); // [..., "info"]
 * ```
 */
export function infoArgv(nodePath: string, tauriJsPath: string): readonly string[] {
  return [nodePath, tauriJsPath, "info"];
}
