/**
 * @file project plugin — the local Cargo packages of the generated `src-tauri/Cargo.toml`: the
 * app package and every generated plugin crate linked by path (the shell, purchases, and the
 * vendored notification crate). The build
 * plugin names them for `cargo clean -p`, so the shared Rust cache never keeps another copy's
 * output of a crate that lives at the same relative path in every copy.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";

/** What {@link readLocalCrates} found in the generated manifest. */
export type LocalCrates = {
  /** Absolute path of the generated `src-tauri/Cargo.toml`. */
  readonly manifestPath: string;
  /** The app package first, then every path dependency, sorted. */
  readonly packages: readonly string[];
};

/** A `[table]` header line; captures the table name. */
const TABLE_HEADER = /^\[([^\]]+)\]\s*$/;

/** A `name = "value"` line; captures the value. */
const NAME_LINE = /^name\s*=\s*"([^"]+)"/;

/** A `<name> = { …path = "…"… }` dependency line; captures the dependency key. */
const PATH_DEPENDENCY = /^([\w-]+)\s*=\s*\{[^}]*\bpath\s*=\s*"[^"]*"/;

/**
 * Reads the local Cargo packages out of a generated manifest: the `[package]` name, then the
 * key of every `[dependencies]` line written as an inline table with a `path` (how
 * `generators/cargo.ts` writes the generated plugin crates, the vendored notification one included). A crates.io crate, a
 * `[build-dependencies]` entry and a target-specific table are never local crates. The order is
 * fixed: the app package first, then the dependencies sorted by name, so the same manifest always
 * gives the same list.
 *
 * @param manifest - The text of a generated `src-tauri/Cargo.toml`.
 * @returns The app package (when the manifest names one) followed by the sorted local crates.
 * @example
 * ```ts
 * parseLocalCrates(
 *   [
 *     "[package]",
 *     'name = "memory-missing"',
 *     "[dependencies]",
 *     'tauri = { version = "2" }',
 *     'tauri-plugin-moku-shell = { path = "plugins/moku-shell" }',
 *     'tauri-plugin-moku-purchases = { path = "plugins/moku-purchases" }',
 *     'tauri-plugin-notification = { path = "plugins/notification" }'
 *   ].join("\n")
 * );
 * // ["memory-missing", "tauri-plugin-moku-purchases", "tauri-plugin-moku-shell", "tauri-plugin-notification"]
 * ```
 */
export function parseLocalCrates(manifest: string): readonly string[] {
  let table = "";
  let appPackage: string | undefined;
  const dependencies: string[] = [];

  for (const rawLine of manifest.split(/\r?\n/)) {
    const line = rawLine.trim();
    const header = TABLE_HEADER.exec(line);
    if (header) {
      table = header[1] ?? "";
    } else if (table === "package" && appPackage === undefined) {
      appPackage = NAME_LINE.exec(line)?.[1];
    } else if (table === "dependencies") {
      const key = PATH_DEPENDENCY.exec(line)?.[1];
      if (key !== undefined) dependencies.push(key);
    }
  }

  return [...(appPackage === undefined ? [] : [appPackage]), ...dependencies.toSorted()];
}

/**
 * Reads `<projectDir>/src-tauri/Cargo.toml` and returns its absolute path with the local
 * packages {@link parseLocalCrates} finds in it.
 *
 * @param projectDirectory - The generated project directory (`config.projectDir`).
 * @returns The absolute manifest path and the local package names.
 * @throws {Error} `[native]` when the manifest does not exist yet, with the way out.
 * @example
 * ```ts
 * await readLocalCrates("/games/memory/.moku/tauri");
 * // {
 * //   manifestPath: "/games/memory/.moku/tauri/src-tauri/Cargo.toml",
 * //   packages: ["memory-missing", "tauri-plugin-moku-purchases", "tauri-plugin-moku-shell", "tauri-plugin-notification"]
 * // }
 * ```
 */
export async function readLocalCrates(projectDirectory: string): Promise<LocalCrates> {
  const manifestPath = path.resolve(projectDirectory, "src-tauri", "Cargo.toml");
  let manifest: string;
  try {
    manifest = await readFile(manifestPath, "utf8");
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    throw new Error(
      `[native] No generated Cargo.toml at "${manifestPath}".\n  Run the build again; codegen writes it.`,
      { cause: error }
    );
  }
  return { manifestPath, packages: parseLocalCrates(manifest) };
}
