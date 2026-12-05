/**
 * @file build plugin — the cargo-config opt-out of the shared Rust cache (R4-3). A person who
 * chose a target directory in a cargo config file (`[build] target-dir`) keeps it: cargo reads
 * `.cargo/config.toml` (or the older `.cargo/config`) in the directory it runs in and every
 * ancestor, then in `$CARGO_HOME`. A `CARGO_TARGET_DIR` of ours would silently win over that
 * choice, so the build falls back to the copy's own target instead. Detection is a small line
 * scan, not a TOML parser; unreadable files are skipped.
 */
import path from "node:path";
import type { GitProbe } from "./types";

/** The cargo config file names, newest first. */
const CONFIG_NAMES = ["config.toml", "config"] as const;

/** The dotted key cargo reads the target directory from. */
const TARGET_DIR_KEY = "build.target-dir";

/** `[table]` or `[[array-of-tables]]`, the name captured. */
const HEADER_PATTERN = /^\[\[?([^[\]]*)\]\]?$/;

/** `key = value`, the key and the value captured. */
const ASSIGNMENT_PATTERN = /^([^=]+)=(.*)$/;

/** A `target-dir` key inside an inline table value: `{ jobs = 2, target-dir = "/t" }`. */
const INLINE_TARGET_DIR_PATTERN = /[{,]\s*["']?target-dir["']?\s*=/;

/**
 * Normalises a TOML key or table name: dotted parts trimmed and unquoted.
 *
 * @param raw - The key as written (`"target-dir"`, ` build `, `build.target-dir`).
 * @returns The plain dotted key.
 * @example
 * ```ts
 * normaliseKey(' "build" . target-dir '); // "build.target-dir"
 * ```
 */
function normaliseKey(raw: string): string {
  return raw
    .split(".")
    .map(part => part.trim().replaceAll(/^["']|["']$/g, ""))
    .join(".");
}

/**
 * Cuts a line's comment off. A `#` inside a quoted value cuts too early, which only ever shortens
 * a value — the key before it, which is all the scan reads, stays whole.
 *
 * @param line - One line of the file.
 * @returns The line up to its first `#`.
 * @example
 * ```ts
 * withoutComment('target-dir = "/t" # mine'); // 'target-dir = "/t" '
 * ```
 */
function withoutComment(line: string): string {
  const hash = line.indexOf("#");
  return hash === -1 ? line : line.slice(0, hash);
}

/**
 * Tells whether a cargo config text sets the build target directory: a `target-dir` key inside a
 * `[build]` table, a `build.target-dir` dotted key at the top, or a `build = { target-dir = … }`
 * inline table. Comments are ignored.
 *
 * @param text - The config file's text.
 * @returns Whether it chooses a target directory.
 * @example
 * ```ts
 * declaresTargetDirectory('[build]\ntarget-dir = "/Volumes/fast/target"\n'); // true
 * declaresTargetDirectory('[build]\ntarget = "aarch64-linux-android"\n'); // false
 * ```
 */
export function declaresTargetDirectory(text: string): boolean {
  let table = "";
  for (const raw of text.split(/\r?\n/)) {
    const line = withoutComment(raw).trim();
    const header = HEADER_PATTERN.exec(line);
    if (header !== null) {
      table = normaliseKey(header[1] ?? "");
      continue;
    }

    const assignment = ASSIGNMENT_PATTERN.exec(line);
    if (assignment === null) continue;
    const key = normaliseKey(assignment[1] ?? "");
    const fullKey = table === "" ? key : `${table}.${key}`;
    if (fullKey === TARGET_DIR_KEY) return true;
    if (fullKey === "build" && INLINE_TARGET_DIR_PATTERN.test(assignment[2] ?? "")) return true;
  }
  return false;
}

/**
 * Lists a directory and every ancestor up to the filesystem root, nearest first.
 *
 * @param start - The directory to start in.
 * @returns The directories.
 * @example
 * ```ts
 * selfAndAncestors("/games/a/src-tauri"); // ["/games/a/src-tauri", "/games/a", "/games", "/"]
 * ```
 */
function selfAndAncestors(start: string): string[] {
  const directories = [start];
  let current = start;
  while (path.dirname(current) !== current) {
    current = path.dirname(current);
    directories.push(current);
  }
  return directories;
}

/**
 * Finds the cargo config file that chooses the build target directory for a generated project:
 * `.cargo/config.toml` and `.cargo/config` in `<projectDir>/src-tauri` and every ancestor, then
 * `config.toml` and `config` in the cargo home.
 *
 * @param input - Where to look.
 * @param input.projectDir - The real project directory.
 * @param input.cargoHome - `$CARGO_HOME`, or `~/.cargo` when it is unset.
 * @param input.probe - The filesystem probe that reads the files.
 * @returns The first file that sets `build.target-dir`, or `undefined`.
 * @example
 * ```ts
 * findTargetDirectoryConfig({ projectDir: "/games/a/.moku/tauri", cargoHome: "/Users/ann/.cargo", probe });
 * // "/games/a/.cargo/config.toml" when the checkout's config sets [build] target-dir
 * ```
 */
export function findTargetDirectoryConfig(input: {
  projectDir: string;
  cargoHome: string;
  probe: GitProbe;
}): string | undefined {
  const { projectDir, cargoHome, probe } = input;
  const candidates = selfAndAncestors(path.join(projectDir, "src-tauri")).flatMap(directory =>
    CONFIG_NAMES.map(name => path.join(directory, ".cargo", name))
  );
  candidates.push(...CONFIG_NAMES.map(name => path.join(cargoHome, name)));

  return candidates.find(file => {
    const text = probe.readText(file);
    return text !== undefined && declaresTargetDirectory(text);
  });
}
