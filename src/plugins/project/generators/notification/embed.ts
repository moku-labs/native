/**
 * @file project plugin generator — reads the vendored `tauri-plugin-notification` tree into the
 * text list `vendored.ts` embeds. Used by `scripts/vendor-notification.ts` and by the test that
 * keeps the committed `vendored.ts` in step with `vendor/`. This file does disk I/O inside
 * `generators/` ON PURPOSE, the one exception to "generators are pure and string-only": the
 * spec puts it here so `tsc` and the tests see it. No generator imports it, and nothing at
 * runtime does; only the script and the sync test.
 */
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

/** One file of the vendored crate: its POSIX path inside the crate and its text. */
export type VendoredFile = { readonly path: string; readonly content: string };

/** Names no copy of the crate may carry: local build output, lockfiles and the vendoring notes. */
const SKIPPED_NAMES: ReadonlySet<string> = new Set([
  "target",
  "Cargo.lock",
  "Package.resolved",
  "UPSTREAM.md"
]);

/**
 * Whether a directory entry is part of the crate that ships: dotfiles (`.gitignore`,
 * `.tauri/`), cargo's `target/` and `Cargo.lock`, SwiftPM's `Package.resolved` (an iOS build
 * writes it) and `UPSTREAM.md` are not. A `target`
 * segment would also make the writer refuse the file.
 *
 * @param name - The entry's file or directory name.
 * @returns True when the entry is embedded.
 * @example
 * ```ts
 * isEmbedded("lib.rs"); // true
 * isEmbedded(".gitignore"); // false
 * ```
 */
function isEmbedded(name: string): boolean {
  return !name.startsWith(".") && !SKIPPED_NAMES.has(name);
}

/**
 * Lists the files below `directory` (relative to the crate root), depth first.
 *
 * @param root - The crate root on disk.
 * @param directory - The directory to read, POSIX-relative to `root`; empty for the root.
 * @returns The embedded files below it, in directory order.
 * @example
 * ```ts
 * await walk("/repo/vendor/tauri-plugin-notification", "src"); // [{ path: "src/lib.rs", content: "…" }, …]
 * ```
 */
async function walk(root: string, directory: string): Promise<VendoredFile[]> {
  const entries = await readdir(path.join(root, directory), { withFileTypes: true });
  const nested = await Promise.all(
    entries
      .filter(entry => isEmbedded(entry.name))
      .map(async entry => {
        const relative = directory === "" ? entry.name : `${directory}/${entry.name}`;
        if (entry.isDirectory()) return walk(root, relative);
        return [{ path: relative, content: await readFile(path.join(root, relative), "utf8") }];
      })
  );
  return nested.flat();
}

/**
 * Reads a vendored crate directory into the list `vendored.ts` embeds: every file as UTF-8
 * text with a POSIX path, sorted by path so the generated file never churns. Skips `target/`,
 * `Cargo.lock`, `UPSTREAM.md` and dotfiles.
 *
 * @param root - The crate directory, such as `vendor/tauri-plugin-notification`.
 * @returns The embedded files, sorted by path.
 * @example
 * ```ts
 * const files = await embedVendor("vendor/tauri-plugin-notification");
 * files[0]?.path; // "Cargo.toml" sorts among the capitals first: "Cargo.toml", "LICENSE.spdx", …
 * ```
 */
export async function embedVendor(root: string): Promise<VendoredFile[]> {
  const files = await walk(root, "");
  // Plain code-unit order, not locale order: the same list on every host.
  return files.toSorted((a, b) => Number(a.path > b.path) - Number(a.path < b.path));
}
