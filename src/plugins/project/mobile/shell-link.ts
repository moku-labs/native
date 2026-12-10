/**
 * @file project plugin — the local crate linkage check: `gen/android/tauri.settings.gradle`
 * must name the directory of every generated plugin crate (`moku-shell`, `moku-purchases`,
 * `notification`), or every call into the missing one fails at runtime with no build error
 * (for `notification`: the crates.io plugin of the same name runs, without its patches).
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

/** The shell crate's directory, relative to `projectDir`; the link error calls it "the shell". */
const SHELL_DIRECTORY = "plugins/moku-shell";

/**
 * Writes a path with forward slashes only. A Windows host writes `\` (Gradle may even escape
 * it as `\\`) into the settings file, while the registry's crate directories are POSIX.
 *
 * @param text - A path, or the whole settings text.
 * @returns The text with every run of backslashes turned into one `/`.
 * @example
 * ```ts
 * posixSlashes(String.raw`C:\repo\plugins\notification`); // "C:/repo/plugins/notification"
 * ```
 */
function posixSlashes(text: string): string {
  return text.replaceAll(/\\+/g, "/");
}

/**
 * Builds the link error for one crate: the shell keeps its long-standing wording, any other
 * crate gets the same sentence under its directory name.
 *
 * @param directory - The directory of the crate that is not linked, relative to `projectDir`.
 * @returns The `[native]` error, with the clean-and-rebuild fix.
 * @example
 * ```ts
 * notLinkedError("plugins/moku-purchases").message.startsWith("[native] the moku-purchases plugin"); // true
 * ```
 */
function notLinkedError(directory: string): Error {
  const crate = path.posix.basename(posixSlashes(directory));
  const name = crate === path.posix.basename(SHELL_DIRECTORY) ? "shell" : crate;
  return new Error(
    `[native] the ${name} plugin is not linked into gen/android (tree initialised before the ${name} was added).\n  Run clean for android and build again.`
  );
}

/**
 * Whether the settings text names a crate's Android library: `<directory>/android`, closed by a
 * quote, which is how the Tauri CLI writes a plugin's `projectDir`. The directory alone is not
 * enough: `plugins/notification` also begins `plugins/notification-something/...`, and a
 * project directory may contain it without the crate being generated there.
 *
 * @param settings - The settings text, already with forward slashes only.
 * @param directory - The crate directory, relative to `projectDir` (POSIX).
 * @returns True when a quoted path ends in `<directory>/android`.
 * @example
 * ```ts
 * isLinked('new File("../../plugins/notification/android")', "plugins/notification"); // true
 * isLinked('new File("../../plugins/notification-x/android")', "plugins/notification"); // false
 * ```
 */
function isLinked(settings: string, directory: string): boolean {
  const library = `${posixSlashes(directory)}/android`;
  return ['"', "'"].some(
    quote =>
      settings.includes(`/${library}${quote}`) || settings.includes(`${quote}${library}${quote}`)
  );
}

/**
 * Fails with a `[native]` error when a generated plugin crate is not linked into
 * `gen/android`: the settings file is missing, or does not name the crate's Android library
 * (`<directory>/android`). The match is on that path, not the crate's name, so a tree that
 * linked a crates.io plugin of the same name does not pass for the vendored one. The
 * first missing crate, in the given order, is the one named.
 *
 * @param options - Where to look, and what for.
 * @param options.genDirectory - Absolute `src-tauri/gen/android` path.
 * @param options.crates - The crate directories, relative to `projectDir` (POSIX), that must
 *   be linked; `["plugins/moku-shell"]` when omitted.
 * @returns Resolves once every listed crate's `<directory>/android` is named in `tauri.settings.gradle`.
 * @throws {Error} `[native] the shell plugin is not linked into gen/android …`, or the same
 *   sentence naming another crate by its directory's last segment.
 * @example
 * ```ts
 * await assertShellLinked({ genDirectory: "/repo/.moku/tauri/src-tauri/gen/android" });
 * // rejects: [native] the shell plugin is not linked into gen/android … when tauri.settings.gradle has no plugins/moku-shell
 * ```
 */
export async function assertShellLinked(options: {
  genDirectory: string;
  crates?: readonly string[];
}): Promise<void> {
  const settingsPath = path.join(options.genDirectory, TAURI_SETTINGS);
  const settings = existsSync(settingsPath)
    ? posixSlashes(await readFile(settingsPath, "utf8"))
    : "";
  const missing = (options.crates ?? [SHELL_DIRECTORY]).find(
    directory => !isLinked(settings, directory)
  );
  if (missing !== undefined) throw notLinkedError(missing);
}

/**
 * Runs {@link assertShellLinked} over every composed row with a local crate for this target
 * and profile — the shell (named, or implied by the debug profile or by `purchases` on
 * android), `purchases` and `notification` — and does nothing when none is composed.
 * Android only; a no-op on iOS, which has no `gen/android` tree to read.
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
  if (options.target !== "android") return;

  const crates = resolveConfiguredCapabilities(
    options.global,
    options.target,
    options.profile
  ).flatMap(capability => (capability.localCrate ? [capability.localCrate.directory] : []));
  if (crates.length === 0) return;

  await assertShellLinked({
    genDirectory: genDirectoryPath(options.global.projectDir, options.target),
    crates
  });
}
