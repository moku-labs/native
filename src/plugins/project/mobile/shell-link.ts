/**
 * @file project plugin — the local crate linkage check: `gen/android/tauri.settings.gradle`
 * must name every generated plugin crate (`moku-shell`, `moku-purchases`), or every call into
 * the missing one fails at runtime with no build error.
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { BuildProfile, Config, MobileTarget } from "../../../config";
import { genDirectoryPath } from "../layout";
import { resolveConfiguredCapabilities } from "../registry";

/**
 * The Gradle settings file the Tauri CLI writes from every plugin's Android library path.
 * Whether `tauri android build` regenerates it or only `tauri android init` does is
 * UNVERIFIED (research Q1) — which is exactly why it is checked after the compile.
 */
const TAURI_SETTINGS = "tauri.settings.gradle";

/** The shell crate's directory name, which the link error calls "the shell". */
const SHELL_CRATE = "moku-shell";

/**
 * Builds the link error for one crate: the shell keeps its long-standing wording, any other
 * crate gets the same sentence under its directory name.
 *
 * @param crate - The directory name of the crate that is not linked.
 * @returns The `[native]` error, with the clean-and-rebuild fix.
 * @example
 * ```ts
 * notLinkedError("moku-purchases").message.startsWith("[native] the moku-purchases plugin"); // true
 * ```
 */
function notLinkedError(crate: string): Error {
  const name = crate === SHELL_CRATE ? "shell" : crate;
  return new Error(
    `[native] the ${name} plugin is not linked into gen/android (tree initialised before the ${name} was added).\n  Run clean for android and build again.`
  );
}

/**
 * Fails with a `[native]` error when a generated plugin crate is not linked into
 * `gen/android`: the settings file is missing, or does not name the crate's directory.
 * The first missing crate, in the given order, is the one named.
 *
 * @param options - Where to look, and what for.
 * @param options.genDirectory - Absolute `src-tauri/gen/android` path.
 * @param options.crates - The crate directory names that must be linked; `["moku-shell"]`
 *   when omitted.
 * @returns Resolves once every listed crate is named in `tauri.settings.gradle`.
 * @throws {Error} `[native] the shell plugin is not linked into gen/android …`, or the same
 *   sentence naming another crate.
 * @example
 * ```ts
 * await assertShellLinked({ genDirectory: "/repo/.moku/tauri/src-tauri/gen/android" });
 * // rejects: [native] the shell plugin is not linked into gen/android … when tauri.settings.gradle has no moku-shell
 * ```
 */
export async function assertShellLinked(options: {
  genDirectory: string;
  crates?: readonly string[];
}): Promise<void> {
  const settingsPath = path.join(options.genDirectory, TAURI_SETTINGS);
  const settings = existsSync(settingsPath) ? await readFile(settingsPath, "utf8") : "";
  const missing = (options.crates ?? [SHELL_CRATE]).find(crate => !settings.includes(crate));
  if (missing !== undefined) throw notLinkedError(missing);
}

/**
 * Runs {@link assertShellLinked} over every composed row with a local crate for this target
 * and profile — the shell (named, or implied by the debug profile or by `purchases` on
 * android) and `purchases` — and does nothing when none is composed.
 *
 * @param options - The check options.
 * @param options.global - Frozen global config (`system`, `projectDir`).
 * @param options.target - The mobile platform that was compiled.
 * @param options.profile - The build profile.
 * @returns Resolves once the check passed or did not apply.
 * @throws {Error} When a composed local crate is not linked.
 */
export async function checkShellLinked(options: {
  global: Readonly<Config>;
  target: MobileTarget;
  profile: BuildProfile;
}): Promise<void> {
  const crates = resolveConfiguredCapabilities(options.global, options.target, options.profile)
    .flatMap(capability => (capability.localCrate ? [capability.localCrate.directory] : []))
    .map(directory => path.posix.basename(directory));
  if (crates.length === 0) return;

  await assertShellLinked({
    genDirectory: genDirectoryPath(options.global.projectDir, options.target),
    crates
  });
}
