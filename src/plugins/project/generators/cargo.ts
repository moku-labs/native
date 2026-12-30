/**
 * @file project plugin generator — Cargo.toml with registry-pinned crate dependencies, the
 * path dependency of every generated local crate, the iOS-only and Android-only tables, the iOS
 * debug `devtools` feature, and the size profile of a release build.
 */
import path from "node:path";
import type { ResolvedCapability } from "../types";
import type { Artifact, GeneratorInput } from "./types";

/**
 * The `tauri` crate requirement: 2.12.x and nothing newer. The floor is 2.12 because the
 * `back` capability calls `exit()` and grants `core:app:allow-exit`, which exist only since
 * tauri 2.12.0. The ceiling is the tilde: a bare `"2.12"` is a caret in Cargo, so a fresh
 * resolve takes the newest 2.x (2.13), and the tauri CLI refuses a crate whose major.minor
 * differs from the app's `@tauri-apps/api` (2.12). The generated shell crate uses the same
 * requirement. `tauri-build` versions on its own 2.x line, so it stays `"2"`.
 *
 * @example
 * ```ts
 * import { TAURI_VERSION_REQ } from "../cargo";
 * const line = `tauri = { version = "${TAURI_VERSION_REQ}" }`; // 'tauri = { version = "~2.12" }'
 * ```
 */
export const TAURI_VERSION_REQ = "~2.12";

/**
 * The dependencies only an iOS build compiles: the safe-area hook in the generated
 * `lib.rs` reaches WKWebView through `objc2`. A target table, written for every target,
 * so no other target ever builds the crate and the table adds no per-target difference.
 */
const IOS_ONLY_DEPENDENCIES = [`[target.'cfg(target_os = "ios")'.dependencies]`, 'objc2 = "0.6"'];

/**
 * The dependencies only an Android build compiles: the generated `lib.rs` reads the web build
 * from the app's assets through the NDK. All four are crates Tauri's Android side already
 * builds, on the same lines: `ndk-context` holds the app context Tauri's window crate stored
 * there, so a second copy of it would be empty and the app would stop at start.
 */
const ANDROID_ONLY_DEPENDENCIES = [
  `[target.'cfg(target_os = "android")'.dependencies]`,
  'jni = "0.21"',
  'ndk = "0.9"',
  'ndk-context = "0.1"',
  'ndk-sys = "0.6"'
];

/**
 * The release profile, for every target and every build profile: the debug build is a
 * release build too, so what a phone measures is what the store ships. It trades compile
 * time for a smaller library, and `panic = "abort"` drops the unwinding tables. The `strip`
 * line closes it and differs by target: see {@link stripLine}.
 */
const RELEASE_PROFILE = [
  "[profile.release]",
  "codegen-units = 1",
  "lto = true",
  'opt-level = "s"',
  'panic = "abort"'
];

/**
 * The `strip` line of the release profile. Android keeps the symbol table and drops only
 * the debug info: Gradle copies that table into the `.aab` for the crash stacks of Play's
 * Android vitals and strips the `.so` it packs, so the download does not grow (the Gradle
 * side is `mobile/symbols.ts`). Every other target strips everything here, as before:
 * nothing downstream of Cargo extracts symbols there.
 *
 * @param target - The build target.
 * @returns The TOML line.
 * @example
 * ```ts
 * stripLine("android"); // 'strip = "debuginfo"'
 * stripLine("ios"); // "strip = true"
 * ```
 */
function stripLine(target: GeneratorInput["target"]): string {
  return target === "android" ? 'strip = "debuginfo"' : "strip = true";
}

/**
 * The `tauri` feature an iOS debug build adds. The debug build is a release build, and a
 * release build compiles the inspector only with it: the window's `devtools` flag alone does
 * nothing there.
 */
const IOS_DEBUG_FEATURE = "devtools";

/**
 * Derives a valid Cargo package name from the app's display name — lowercased,
 * non-alphanumeric runs collapsed to a single hyphen, and guaranteed to start with a
 * letter (Cargo package names must match `[a-z][a-z0-9_-]*`).
 *
 * @param appName - The consumer app's display name (`Config["app"]["name"]`).
 * @returns A Cargo-safe package name; falls back to `"moku-native-app"` when empty.
 * @example
 * ```ts
 * sanitizePackageName("My Cool App!"); // "my-cool-app"
 * ```
 */
export function sanitizePackageName(appName: string): string {
  const slug = appName
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .split("-")
    .filter(Boolean)
    .join("-");

  if (slug.length === 0) return "moku-native-app";
  return /^[a-z]/.test(slug) ? slug : `app-${slug}`;
}

/**
 * Converts a Cargo package name (may contain hyphens) into the underscored Rust crate
 * identifier used in `[lib] name` and in `use`/path expressions — Cargo package names
 * may hyphenate, but Rust identifiers may not.
 *
 * @param packageName - A Cargo-safe package name, e.g. from `sanitizePackageName`.
 * @returns The underscored Rust identifier form.
 * @example
 * ```ts
 * crateIdent("my-cool-app"); // "my_cool_app"
 * ```
 */
export function crateIdent(packageName: string): string {
  return packageName.replaceAll("-", "_");
}

/**
 * Renders the one dependency line a capability adds to `[dependencies]`: a pinned version
 * for a published crate, a path for a crate this plugin generates (relative to
 * `src-tauri`, POSIX), nothing for a feature-only or permission-only row.
 *
 * @param capability - A capability resolved for the target.
 * @returns The TOML line, or undefined when the row ships no crate.
 * @example
 * ```ts
 * dependencyLine(resolve("shell")); // 'tauri-plugin-moku-shell = { path = "../plugins/moku-shell" }'
 * dependencyLine(resolve("store")); // 'tauri-plugin-store = "^2"'
 * ```
 */
function dependencyLine(capability: ResolvedCapability): string | undefined {
  if (capability.localCrate) {
    const cratePath = path.posix.join("..", capability.localCrate.directory);
    return `${capability.localCrate.name} = { path = "${cratePath}" }`;
  }
  if (capability.crate && capability.crateRange) {
    return `${capability.crate} = "${capability.crateRange}"`;
  }
  return undefined;
}

/**
 * Generates `src-tauri/Cargo.toml` — the package manifest, the `tauri` dependency with
 * every cargo feature the composed capabilities ask for (tray's `tray-icon`; without it
 * the tray API is not compiled in at all), plus one dependency line per resolved
 * capability that ships a crate: pinned for a published one, by path for the generated
 * shell crate. Feature-only and permission-only rows contribute no dependency line. An iOS
 * debug build adds `devtools` to those features. The `[profile.release]` table follows (Android
 * keeps the symbol table there, every other target strips it), and
 * the Android-only and iOS-only tables close the file on every target.
 *
 * @param input - Frozen global config + capabilities resolved for the target.
 * @returns A single-artifact array for `src-tauri/Cargo.toml`.
 */
export function generateCargo(input: GeneratorInput): Artifact[] {
  // One dependency line per capability that ships a crate.
  const packageName = sanitizePackageName(input.global.app.name);
  const pinnedDeps = input.capabilities
    .map(capability => dependencyLine(capability))
    .filter(line => line !== undefined)
    .toSorted();

  // The `tauri` features: the capabilities', plus the Web Inspector of an iOS debug build.
  const iosDebug = input.target === "ios" && input.profile === "debug";
  const requested = input.capabilities.flatMap(capability => capability.cargoFeatures);
  const features = [...new Set([...requested, ...(iosDebug ? [IOS_DEBUG_FEATURE] : [])])]
    .toSorted()
    .map(feature => `"${feature}"`)
    .join(", ");

  // The manifest, table by table.
  const lines = [
    "[package]",
    `name = "${packageName}"`,
    `version = "${input.global.app.version ?? "0.1.0"}"`,
    'edition = "2021"',
    "",
    "[lib]",
    `name = "${crateIdent(packageName)}_lib"`,
    'crate-type = ["staticlib", "cdylib", "rlib"]',
    "",
    "[build-dependencies]",
    'tauri-build = { version = "2", features = [] }',
    "",
    "[dependencies]",
    `tauri = { version = "${TAURI_VERSION_REQ}", features = [${features}] }`,
    'serde = { version = "1", features = ["derive"] }',
    'serde_json = "1"',
    ...pinnedDeps,
    "",
    ...RELEASE_PROFILE,
    stripLine(input.target),
    "",
    ...ANDROID_ONLY_DEPENDENCIES,
    "",
    ...IOS_ONLY_DEPENDENCIES,
    ""
  ];

  return [{ path: "src-tauri/Cargo.toml", content: lines.join("\n") }];
}
