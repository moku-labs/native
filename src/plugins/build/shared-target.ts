/**
 * @file build plugin — the shared Rust cache. An ios/android build compiles into one Cargo
 * target directory per game (every git worktree of one repository), so a second copy of the game
 * reuses what the first one compiled. This file decides when that applies (B1, with the opt-outs
 * of R4-3), derives the game's key (B2), and keeps the cache honest: one directory per toolchain
 * with its stamp, the legacy migration and the pruning of unused toolchains (B4, R4-5), the
 * per-package owner map that forces a copy's own crates to recompile when another copy built them
 * last (B5) and the shared `Cargo.lock` (B6). The lock around all of it is `build-lock.ts` (B3).
 */
import { createHash } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Target } from "../../config";
import { acquireBuildLock, type BuildLock } from "./build-lock";
import { findTargetDirectoryConfig } from "./cargo-config";
import { isStrictlyInside } from "./collect";
import { emitPhase } from "./phase";
import { ensureTauriActivity } from "./tauri-activity";
import type { BuildContext, BuildDeps, BuildSeams, GitProbe } from "./types";

/** The lock directory's name inside the cache directory. */
const LOCK_DIRECTORY = "build.lock";

/** The toolchain stamp's file name. */
const STAMP_FILE = "cache.json";

/** The stamp's layout version: another version is read as "not ours" and resets the cache. */
const STAMP_FORMAT = 1;

/** The per-package owner map's file name. */
const OWNERS_FILE = "owners.json";

/** The shared `Cargo.lock` copy's file name. */
const CARGO_LOCK_FILE = "Cargo.lock";

/** The cache directory tag's file name (the cachedir.org convention cargo follows). */
const CACHEDIR_TAG_FILE = "CACHEDIR.TAG";

/**
 * What cargo itself writes into a target directory it creates. Newer cargo refuses
 * `cargo clean` in a directory without this tag, and a target created by something else (a seed,
 * tauri or xcode before cargo) has none.
 */
const CACHEDIR_TAG_CONTENT =
  "Signature: 8a477f597d28d172789f06886806bc55\n" +
  "# This file is a cache directory tag created by cargo.\n" +
  "# For information about cache directory tags see https://bford.info/cachedir/\n";

/** The longest game slug in a cache directory's name. */
const MAX_SLUG_LENGTH = 40;

/** Compile-phase detail reported when the toolchain changed and the cache was wiped. */
const RESET_DETAIL = "shared Rust cache reset (toolchain changed)";

/** The environment variables by which a person chooses a target directory of their own. */
const OPT_OUT_VARIABLES = ["CARGO_TARGET_DIR", "CARGO_BUILD_TARGET_DIR"] as const;

/** The directory under the cache directory that holds one directory per toolchain. */
const TOOLCHAINS_DIRECTORY = "toolchains";

/** The toolchain key of a build whose `rustc -V` cannot be probed. */
const UNKNOWN_TOOLCHAIN = "unknown";

/** The Cargo target directory's name, in a toolchain directory and (legacy) in the cache directory. */
const TARGET_DIRECTORY = "target";

/** A sibling toolchain directory unused for longer than this is removed. */
const PRUNE_AFTER_MS = 14 * 24 * 60 * 60 * 1000;

/** Where one game's shared Rust cache lives, for one build. */
export type SharedTarget = {
  /** The platform's cache root (`~/Library/Caches/moku-native`). */
  cacheRoot: string;
  /** `<cacheRoot>/<key>` — everything of one game: the lock, `Cargo.lock`, the toolchains. */
  cacheDir: string;
  /** This copy's real project directory — its name in the owner map and in the lock. */
  projectDir: string;
};

/**
 * One toolchain's part of a game's cache: `<cacheDir>/toolchains/<key>`, with its Cargo target,
 * owner map and stamp. Copies on different toolchains (a `rust-toolchain.toml` of their own)
 * never share it, so they never wipe each other.
 */
type ToolchainPlace = {
  /** `<cacheDir>/toolchains/<first 12 hex of sha256 of rustc -V>`, or `.../unknown`. */
  directory: string;
  /** `<directory>/target` — the Cargo target directory handed to `tauri build`. */
  targetDir: string;
};

/**
 * Resolves a path to its real form without requiring it to exist: the deepest existing ancestor
 * is resolved through the probe and the missing tail is appended, so a `projectDir` before its
 * first build is judged where it will really land.
 *
 * @param target - The path, absolute or relative to the process cwd.
 * @param probe - The filesystem probe.
 * @returns The absolute, symlink-resolved path.
 * @example
 * ```ts
 * resolveReal("/tmp/link-to-games/new-copy/.moku/tauri", probe); // "/Users/ann/games/new-copy/.moku/tauri"
 * ```
 */
function resolveReal(target: string, probe: GitProbe): string {
  const resolved = path.resolve(target);

  let existing = resolved;
  const missingSegments: string[] = [];
  while (!probe.hasEntry(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) return resolved;
    missingSegments.unshift(path.basename(existing));
    existing = parent;
  }
  return path.join(probe.realpath(existing), ...missingSegments);
}

/**
 * Walks up from `start` to the nearest `.git` entry. The walk stops before the home directory
 * (a dotfiles repository in `$HOME` must never make every project "one game") and before the
 * filesystem root.
 *
 * @param start - The directory to start in (already real).
 * @param home - The real home directory.
 * @param probe - The filesystem probe.
 * @returns The `.git` entry's path, or `undefined` when there is none.
 * @example
 * ```ts
 * findGitEntry("/games/memory/packages/app", "/Users/ann", probe); // "/games/memory/.git"
 * ```
 */
function findGitEntry(start: string, home: string, probe: GitProbe): string | undefined {
  let current = start;
  while (current !== path.dirname(current) && current !== home) {
    const entry = path.join(current, ".git");
    if (probe.hasEntry(entry)) return entry;
    current = path.dirname(current);
  }
  return undefined;
}

/**
 * Finds the git common directory a `.git` entry belongs to. A directory is its own common
 * directory. A `.git` FILE (a worktree) says `gitdir: <path>`, relative to the directory holding
 * the file unless absolute; that git directory's `commondir` file, when it has one, points at the
 * main repository's directory (relative to the git directory unless absolute).
 *
 * @param entry - The `.git` entry (file or directory).
 * @param probe - The filesystem probe.
 * @returns The common directory, or `undefined` when the entry is unreadable or malformed.
 * @example
 * ```ts
 * commonDirectoryOf("/games/memory-copy/.git", probe); // "/games/memory/.git"
 * ```
 */
function commonDirectoryOf(entry: string, probe: GitProbe): string | undefined {
  if (probe.isDirectory(entry)) return entry;

  const [firstLine = ""] = (probe.readText(entry) ?? "").split(/\r?\n/);
  if (!firstLine.startsWith("gitdir:")) return undefined;
  const declared = firstLine.slice("gitdir:".length).trim();
  if (declared.length === 0) return undefined;

  const gitDirectory = path.resolve(path.dirname(entry), declared);
  if (!probe.isDirectory(gitDirectory)) return undefined;

  const [commonLine = ""] = (probe.readText(path.join(gitDirectory, "commondir")) ?? "")
    .trim()
    .split(/\r?\n/);
  const common = commonLine.length === 0 ? gitDirectory : path.resolve(gitDirectory, commonLine);
  return probe.isDirectory(common) ? common : undefined;
}

/**
 * Turns a directory name into a cache-directory slug: lowercase, every run of characters outside
 * `[a-z0-9]` one dash, no dash at either end, at most forty characters, `game` when nothing is
 * left.
 *
 * @param name - The directory name (the repository's folder).
 * @returns The slug.
 * @example
 * ```ts
 * slugOf("Memory_Missing!"); // "memory-missing"
 * ```
 */
function slugOf(name: string): string {
  const dashed = name.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-");
  const slug = dashed.replaceAll(/^-|-$/g, "").slice(0, MAX_SLUG_LENGTH).replaceAll(/-$/g, "");
  return slug.length === 0 ? "game" : slug;
}

/**
 * Derives a game's identity from its project directory: the key of the git common directory of
 * the repository above it, `<slug>-<sha256 first 12 hex of the real common directory>`. Two
 * worktrees of one repository share a key; two repositories never do. Pure over the probe.
 *
 * @param projectDirectory - The configured project directory (it need not exist yet).
 * @param probe - The filesystem probe.
 * @param home - The home directory the upward walk stops before.
 * @returns The real project directory and the game key, or `undefined` when no usable `.git` is
 *   above the project directory.
 * @example
 * ```ts
 * gameOf("/games/memory-copy/.moku/tauri", probe, "/Users/ann");
 * // { projectDir: "/games/memory-copy/.moku/tauri", key: "memory-9f2c41d07a3b" }
 * ```
 */
export function gameOf(
  projectDirectory: string,
  probe: GitProbe,
  home: string
): { projectDir: string; key: string } | undefined {
  const real = resolveReal(projectDirectory, probe);
  const entry = findGitEntry(real, probe.realpath(home), probe);
  if (entry === undefined) return undefined;

  const common = commonDirectoryOf(entry, probe);
  if (common === undefined) return undefined;

  const commonReal = probe.realpath(common);
  const hash = createHash("sha256").update(commonReal).digest("hex").slice(0, 12);
  const slug = slugOf(path.basename(path.dirname(commonReal)));
  return { projectDir: real, key: `${slug}-${hash}` };
}

/**
 * Names the cargo home: `CARGO_HOME` when set, else `~/.cargo` (cargo's own default).
 *
 * @param ctx - The build pipeline's domain context (`env` carries `CARGO_HOME`).
 * @param home - The user's home directory.
 * @returns The absolute cargo home.
 */
function cargoHomeOf(ctx: BuildContext, home: string): string {
  const configured = ctx.env.get("CARGO_HOME") ?? "";
  return configured.length > 0 ? path.resolve(configured) : path.join(home, ".cargo");
}

/**
 * Decides whether this build uses the shared Rust cache, and where it is. All of these must hold,
 * otherwise the build runs exactly as it always did: the target is ios or android, the person
 * chose no target directory of their own (`CARGO_TARGET_DIR`, `CARGO_BUILD_TARGET_DIR`, or
 * `[build] target-dir` in a cargo config file — the opt-outs), the platform has a cache root, and
 * a git repository is above the project directory. The decision is logged once: an opt-out at
 * info as `build:shared-target` with its `fallback`, any other reason at debug.
 *
 * @param ctx - The build pipeline's domain context (`env` carries the opt-outs and `CARGO_HOME`).
 * @param seams - The cache root, home and git probe.
 * @param target - The packaging target being built.
 * @returns The cache locations, or `undefined` for a build that stays as it is.
 * @example
 * ```ts
 * // An android build in a worktree of ~/games/memory_missing, nothing opted out:
 * resolveSharedTarget(ctx, realBuildSeams(ctx), "android");
 * // { cacheRoot: "~/Library/Caches/moku-native", cacheDir: ".../memory-missing-9f2c41d07a3b", projectDir: "..." }
 *
 * // The same build with CARGO_BUILD_TARGET_DIR=/Volumes/fast/target in the environment:
 * resolveSharedTarget(ctx, realBuildSeams(ctx), "android");
 * // undefined, logged as build:shared-target { fallback: "CARGO_BUILD_TARGET_DIR" }
 * ```
 */
export function resolveSharedTarget(
  ctx: BuildContext,
  seams: BuildSeams,
  target: Target
): SharedTarget | undefined {
  /**
   * Logs why the shared cache is not used.
   *
   * @param reason - Which of the conditions failed.
   * @returns Always `undefined`, so a caller can `return off(...)`.
   */
  const off = (reason: "desktop" | "platform" | "no-git"): undefined => {
    ctx.log.debug("build:shared-target:off", { reason });
    return undefined;
  };

  /**
   * Logs which choice of the person's own the build falls back to.
   *
   * @param fallback - The variable or the config file that chose a target directory.
   * @returns Always `undefined`, so a caller can `return optedOut(...)`.
   */
  const optedOut = (fallback: string): undefined => {
    ctx.log.info("build:shared-target", { fallback });
    return undefined;
  };

  if (target !== "ios" && target !== "android") return off("desktop");
  for (const variable of OPT_OUT_VARIABLES) {
    if ((ctx.env.get(variable) ?? "").length > 0) return optedOut(variable);
  }

  const { cacheRoot, home, fs } = seams.sharedTarget;
  if (cacheRoot === undefined) return off("platform");

  const game = gameOf(ctx.global.projectDir, fs, home);
  if (game === undefined) return off("no-git");

  const cargoHome = cargoHomeOf(ctx, home);
  const config = findTargetDirectoryConfig({ projectDir: game.projectDir, cargoHome, probe: fs });
  if (config !== undefined) return optedOut(`target-dir in ${config}`);

  const cacheDirectory = path.join(cacheRoot, game.key);
  ctx.log.info("build:shared-target", { cacheDir: cacheDirectory });
  return { cacheRoot, cacheDir: cacheDirectory, projectDir: game.projectDir };
}

/**
 * Tests whether a directory exists.
 *
 * @param target - The path to test.
 * @returns Whether it exists and is a directory.
 * @example
 * ```ts
 * await directoryExists("/cache/game-1/target"); // true
 * ```
 */
async function directoryExists(target: string): Promise<boolean> {
  try {
    const stats = await stat(target);
    return stats.isDirectory();
  } catch {
    return false;
  }
}

/**
 * Tests whether a file exists.
 *
 * @param target - The path to test.
 * @returns Whether something exists there.
 * @example
 * ```ts
 * await fileExists("/cache/game-1/Cargo.lock"); // true
 * ```
 */
async function fileExists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * Reads a JSON file, treating an absent or unparsable one as "nothing there".
 *
 * @param file - The file to read.
 * @returns The parsed value (still unvalidated — the caller narrows it), or `undefined`.
 * @example
 * ```ts
 * await readJson("/cache/game-1/cache.json"); // { format: 1, rustc: "rustc 1.91.0" }
 * ```
 */
async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return undefined;
  }
}

/**
 * Tests whether a stamp reading matches the toolchain now in use.
 *
 * @param stamp - What `cache.json` held (unvalidated).
 * @param rustc - The current `rustc -V` line.
 * @returns Whether the stamp is of this format and names this toolchain.
 * @example
 * ```ts
 * isCurrentStamp({ format: 1, rustc: "rustc 1.91.0" }, "rustc 1.91.0"); // true
 * ```
 */
function isCurrentStamp(stamp: unknown, rustc: string): boolean {
  if (typeof stamp !== "object" || stamp === null) return false;
  const { format, rustc: stamped } = stamp as { format?: unknown; rustc?: unknown };
  return format === STAMP_FORMAT && stamped === rustc;
}

/**
 * Builds the refusal for a cache that is not inside the cache root.
 *
 * @param offending - The directory that would have been wiped.
 * @param cacheRoot - The root it has to stay inside.
 * @returns A formatted `[native] ...` error.
 * @example
 * ```ts
 * throw refuseReset("/other/target", "/cache/moku-native");
 * ```
 */
function refuseReset(offending: string, cacheRoot: string): Error {
  return new Error(
    `[native] Refusing to reset the shared Rust cache at "${offending}".\n  It is not inside "${cacheRoot}".`
  );
}

/**
 * Names one toolchain's part of the cache: the key is the first 12 hex of the SHA-256 of the
 * `rustc -V` line, `unknown` when it could not be probed.
 *
 * @param shared - The cache locations.
 * @param rustc - The `rustc -V` line, if any.
 * @returns The toolchain directory and its Cargo target.
 * @example
 * ```ts
 * toolchainPlace(shared, "rustc 1.91.0 (f8297e351 2025-10-28)");
 * // { directory: "<cacheDir>/toolchains/9a7e1364beea", targetDir: "<cacheDir>/toolchains/9a7e1364beea/target" }
 * ```
 */
function toolchainPlace(shared: SharedTarget, rustc: string | undefined): ToolchainPlace {
  const key =
    rustc === undefined
      ? UNKNOWN_TOOLCHAIN
      : createHash("sha256").update(rustc).digest("hex").slice(0, 12);
  const directory = path.join(shared.cacheDir, TOOLCHAINS_DIRECTORY, key);
  return { directory, targetDir: path.join(directory, TARGET_DIRECTORY) };
}

/**
 * Refuses a removal or a move of a cache directory that does not really sit inside the cache
 * root, on real paths — a directory that is a symlink to elsewhere is never wiped.
 *
 * @param deps - The resolved project/tauri APIs (`resolveDerivedPath`).
 * @param shared - The cache locations.
 * @param directory - The directory about to be removed or moved.
 * @throws {Error} `[native] Refusing to reset the shared Rust cache ...` when it resolves outside.
 */
function assertInsideCacheRoot(deps: BuildDeps, shared: SharedTarget, directory: string): void {
  const root = deps.project.resolveDerivedPath(shared.cacheRoot);
  if (!isStrictlyInside(deps.project.resolveDerivedPath(directory), root)) {
    throw refuseReset(directory, shared.cacheRoot);
  }
}

/**
 * Tells the user the cache was reset because the toolchain changed.
 *
 * @param ctx - The build pipeline's domain context.
 * @param target - The packaging target being built (the progress message's phase owner).
 * @param context - What the log carries: where, and which rustc.
 */
function reportReset(ctx: BuildContext, target: Target, context: Record<string, unknown>): void {
  emitPhase(ctx, target, "compile", "progress", { detail: RESET_DETAIL });
  ctx.log.info(RESET_DETAIL, context);
}

/**
 * Brings a cache from before the toolchain key into the new layout. A legacy `<cacheDir>/target`
 * stamped with the current `rustc` is moved, with its owner map and stamp, into this toolchain's
 * directory (when that has no target yet); one of another `rustc` is removed. The legacy stamp and
 * owner map never stay behind. A `rustc` that cannot be probed leaves the legacy cache alone.
 *
 * @param ctx - The build pipeline's domain context.
 * @param deps - The resolved project/tauri APIs.
 * @param input - The cache locations, this toolchain's place, the `rustc -V` line and the target.
 * @param input.shared - The cache locations.
 * @param input.place - This toolchain's part of the cache.
 * @param input.rustc - The `rustc -V` line.
 * @param input.target - The packaging target being built.
 * @returns Nothing.
 * @throws {Error} `[native] Refusing to reset the shared Rust cache ...` when the legacy target
 *   resolves outside the cache root.
 */
async function migrateLegacyTarget(
  ctx: BuildContext,
  deps: BuildDeps,
  input: { shared: SharedTarget; place: ToolchainPlace; rustc: string; target: Target }
): Promise<void> {
  const { shared, place, rustc, target } = input;
  const legacyTarget = path.join(shared.cacheDir, TARGET_DIRECTORY);
  const legacyStamp = path.join(shared.cacheDir, STAMP_FILE);
  const legacyOwners = path.join(shared.cacheDir, OWNERS_FILE);

  if (await directoryExists(legacyTarget)) {
    assertInsideCacheRoot(deps, shared, legacyTarget);
    const sameToolchain = isCurrentStamp(await readJson(legacyStamp), rustc);
    if (sameToolchain && !(await fileExists(place.targetDir))) {
      await mkdir(place.directory, { recursive: true });
      await rename(legacyTarget, place.targetDir);
      if (await fileExists(legacyOwners)) {
        await rename(legacyOwners, path.join(place.directory, OWNERS_FILE));
      }
      await rename(legacyStamp, path.join(place.directory, STAMP_FILE));
    } else {
      await rm(legacyTarget, { recursive: true, force: true });
      if (!sameToolchain) reportReset(ctx, target, { cacheDir: shared.cacheDir, rustc });
    }
  }
  await rm(legacyOwners, { force: true });
  await rm(legacyStamp, { force: true });
}

/**
 * The toolchain stamp of one toolchain directory, `cache.json` `{ format, rustc, lastUsed }`. The
 * directory's key already names the toolchain, so a stamp of another `rustc` or format is only a
 * safety net (a collision, a hand edit): the target and the owner map are removed. Every build
 * refreshes `lastUsed`, which the pruning of sibling toolchains reads. With a `rustc` that cannot
 * be probed nothing is checked, only `lastUsed` is refreshed.
 *
 * @param ctx - The build pipeline's domain context.
 * @param deps - The resolved project/tauri APIs.
 * @param input - The cache locations, this toolchain's place, the `rustc -V` line, the target and
 *   the time of this use.
 * @param input.shared - The cache locations.
 * @param input.place - This toolchain's part of the cache.
 * @param input.rustc - The `rustc -V` line, if any.
 * @param input.target - The packaging target being built.
 * @param input.now - This use, in epoch milliseconds.
 * @returns Nothing.
 * @throws {Error} `[native] Refusing to reset the shared Rust cache ...` when the target resolves
 *   outside the cache root.
 */
async function ensureToolchainStamp(
  ctx: BuildContext,
  deps: BuildDeps,
  input: {
    shared: SharedTarget;
    place: ToolchainPlace;
    rustc: string | undefined;
    target: Target;
    now: number;
  }
): Promise<void> {
  const { shared, place, rustc, target, now } = input;
  const stampFile = path.join(place.directory, STAMP_FILE);
  const stamp = await readJson(stampFile);

  if (rustc !== undefined && !isCurrentStamp(stamp, rustc)) {
    assertInsideCacheRoot(deps, shared, place.targetDir);
    const hadTarget = await directoryExists(place.targetDir);
    await rm(place.targetDir, { recursive: true, force: true });
    await rm(path.join(place.directory, OWNERS_FILE), { force: true });
    if (hadTarget) reportReset(ctx, target, { cacheDir: place.directory, rustc });
  }

  const kept = typeof stamp === "object" && stamp !== null ? stamp : { format: STAMP_FORMAT };
  const next =
    rustc === undefined
      ? { ...kept, lastUsed: now }
      : { format: STAMP_FORMAT, rustc, lastUsed: now };
  await mkdir(place.directory, { recursive: true });
  await writeFile(stampFile, JSON.stringify(next), "utf8");
}

/**
 * Reads the last use a toolchain directory's stamp records.
 *
 * @param stamp - What `cache.json` held (unvalidated).
 * @returns `lastUsed` in epoch milliseconds, or `undefined` when there is none.
 * @example
 * ```ts
 * lastUsedOf({ format: 1, rustc: "rustc 1.91.0", lastUsed: 1_800_000_000_000 }); // 1_800_000_000_000
 * ```
 */
function lastUsedOf(stamp: unknown): number | undefined {
  if (typeof stamp !== "object" || stamp === null) return undefined;
  const { lastUsed } = stamp as { lastUsed?: unknown };
  return typeof lastUsed === "number" ? lastUsed : undefined;
}

/**
 * Removes the sibling toolchain directories nobody built with for fourteen days — every `rustup`
 * update would otherwise leave gigabytes behind. Only entries that really sit inside
 * `<cacheDir>/toolchains` (on real paths: a symlink to elsewhere is left alone) and whose stamp
 * records a `lastUsed` are judged; one without a stamp is kept.
 *
 * @param ctx - The build pipeline's domain context.
 * @param deps - The resolved project/tauri APIs.
 * @param place - This toolchain's part of the cache (never removed).
 * @param now - This use, in epoch milliseconds.
 * @returns Nothing.
 */
async function pruneToolchains(
  ctx: BuildContext,
  deps: BuildDeps,
  place: ToolchainPlace,
  now: number
): Promise<void> {
  const toolchains = path.dirname(place.directory);
  const boundary = deps.project.resolveDerivedPath(toolchains);
  const names = await readdir(toolchains);

  for (const name of names) {
    const sibling = path.join(toolchains, name);
    if (sibling === place.directory) continue;
    if (!isStrictlyInside(deps.project.resolveDerivedPath(sibling), boundary)) continue;

    const lastUsed = lastUsedOf(await readJson(path.join(sibling, STAMP_FILE)));
    if (lastUsed === undefined || now - lastUsed <= PRUNE_AFTER_MS) continue;
    await rm(sibling, { recursive: true, force: true });
    ctx.log.info("build:shared-target:pruned", { toolchain: sibling, lastUsed });
  }
}

/**
 * Writes cargo's cache directory tag into a target directory that has none, so `cargo clean`
 * accepts it. An existing tag (cargo's own, or any other) is never overwritten.
 *
 * @param targetDirectory - The cache's own target directory (already proved inside the cache root).
 * @returns Nothing.
 * @example
 * ```ts
 * await ensureCacheDirectoryTag("/cache/game-1/target"); // writes /cache/game-1/target/CACHEDIR.TAG
 * ```
 */
async function ensureCacheDirectoryTag(targetDirectory: string): Promise<void> {
  try {
    await writeFile(path.join(targetDirectory, CACHEDIR_TAG_FILE), CACHEDIR_TAG_CONTENT, {
      encoding: "utf8",
      flag: "wx"
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

/**
 * Reads the owner map: package name to the real project directory that built it last.
 *
 * @param place - This toolchain's part of the cache.
 * @returns The map; empty when the file is absent or unreadable.
 * @example
 * ```ts
 * await readOwners(place); // { "tauri-plugin-moku-shell": "/games/memory" }
 * ```
 */
async function readOwners(place: ToolchainPlace): Promise<Record<string, string>> {
  const parsed = await readJson(path.join(place.directory, OWNERS_FILE));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};

  const owners: Record<string, string> = {};
  for (const [pkg, owner] of Object.entries(parsed)) {
    if (typeof owner === "string") owners[pkg] = owner;
  }
  return owners;
}

/**
 * Lists the cross-compile triple directories a target directory holds: direct child directories
 * named like a triple (they contain a dash) that carry a `release/` output.
 *
 * @param targetDirectory - The shared Cargo target directory.
 * @returns The triple names, sorted.
 * @example
 * ```ts
 * await tripleDirectories("/cache/game-1/target"); // ["aarch64-apple-ios", "aarch64-linux-android"]
 * ```
 */
async function tripleDirectories(targetDirectory: string): Promise<string[]> {
  const entries = await readdir(targetDirectory, { withFileTypes: true });
  const triples: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.includes("-")) continue;
    if (await directoryExists(path.join(targetDirectory, entry.name, "release"))) {
      triples.push(entry.name);
    }
  }
  return triples.toSorted();
}

/**
 * The owner rule: Cargo names a path package by its path relative to the workspace root, which
 * is the same in every copy of a game, so two copies share one slot for their own crates — the
 * app (a desktop one embeds its assets) and the shell (its page script is embedded) — and file times
 * could pass one copy's output off as fresh for another. So before a build, every local package
 * whose recorded owner is another copy (or nobody) is `cargo clean`ed, for the host and every
 * triple directory in the cache; then this copy becomes the owner of all its local packages,
 * written BEFORE the build so a build that fails still makes the next copy clean. Packages this
 * build does not have keep their owner. A first build into an empty cache cleans nothing.
 *
 * The owner map lives per toolchain: a copy on another toolchain compiles into another target.
 *
 * @param deps - The resolved project/tauri APIs.
 * @param shared - The cache locations.
 * @param place - This toolchain's part of the cache.
 * @returns Nothing.
 * @throws {Error} A failed `cargo clean` (the phase fails; the owner map is left as it was).
 */
async function reconcileOwners(
  deps: BuildDeps,
  shared: SharedTarget,
  place: ToolchainPlace
): Promise<void> {
  const { manifestPath, packages } = await deps.project.getLocalCrates();
  const owners = await readOwners(place);
  const foreign = packages.filter(pkg => owners[pkg] !== shared.projectDir);

  if (foreign.length > 0 && (await directoryExists(place.targetDir))) {
    const triples: (string | undefined)[] = [
      undefined,
      ...(await tripleDirectories(place.targetDir))
    ];
    await ensureCacheDirectoryTag(place.targetDir);
    for (const triple of triples) {
      await deps.tauri.cargoClean({
        manifestPath,
        targetDir: place.targetDir,
        packages: foreign,
        ...(triple === undefined ? {} : { triple })
      });
    }
  }

  const claimed = {
    ...owners,
    ...Object.fromEntries(packages.map(pkg => [pkg, shared.projectDir]))
  };
  await writeFile(path.join(place.directory, OWNERS_FILE), JSON.stringify(claimed), "utf8");
}

/**
 * Copies one `Cargo.lock`, logging a failure instead of throwing: the shared lock is an
 * optimisation, and a build must never fail because of it.
 *
 * @param ctx - The build pipeline's domain context.
 * @param direction - Which copy this is, for the log.
 * @param from - The lock to copy.
 * @param to - Where to copy it.
 * @returns Nothing.
 */
async function copyLockQuietly(
  ctx: BuildContext,
  direction: "seed" | "save",
  from: string,
  to: string
): Promise<void> {
  try {
    await copyFile(from, to);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    ctx.log.warn("build:shared-target:cargo-lock", { direction, from, to, reason });
  }
}

/**
 * The shared `Cargo.lock`: a copy with no lock of its own starts from the cached one, so the
 * crates.io versions match what the cache compiled. A copy that has a lock keeps it — cargo
 * adapts, at worst with extra compiles. It is cargo's file, not a generated one, hence a plain
 * copy by build; the destination is only ever `<projectDir>/src-tauri/Cargo.lock`.
 *
 * @param ctx - The build pipeline's domain context.
 * @param shared - The cache locations.
 * @returns Nothing.
 */
async function seedCargoLock(ctx: BuildContext, shared: SharedTarget): Promise<void> {
  const own = path.join(shared.projectDir, "src-tauri", CARGO_LOCK_FILE);
  const cached = path.join(shared.cacheDir, CARGO_LOCK_FILE);
  if ((await fileExists(own)) || !(await fileExists(cached))) return;
  await copyLockQuietly(ctx, "seed", cached, own);
}

/**
 * Saves the copy's `Cargo.lock` into the cache after a successful build, for the next copy.
 *
 * @param ctx - The build pipeline's domain context.
 * @param shared - The cache locations.
 * @returns Nothing.
 */
async function saveCargoLock(ctx: BuildContext, shared: SharedTarget): Promise<void> {
  const own = path.join(shared.projectDir, "src-tauri", CARGO_LOCK_FILE);
  await copyLockQuietly(ctx, "save", own, path.join(shared.cacheDir, CARGO_LOCK_FILE));
}

/**
 * Releases the lock, logging a failure instead of throwing: a release that throws in `finally`
 * would replace the build's own error, and after a passing build it would fail a finished build.
 * A lock left behind is taken by the next build once this process is gone.
 *
 * @param ctx - The build pipeline's domain context.
 * @param lock - The held lock.
 * @param lockDirectory - The lock directory, for the log.
 * @returns Nothing.
 */
async function releaseQuietly(
  ctx: BuildContext,
  lock: BuildLock,
  lockDirectory: string
): Promise<void> {
  try {
    await lock.release();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    ctx.log.warn("build:shared-target:lock-release", { lockDirectory, reason });
  }
}

/**
 * Runs the build step inside the shared cache's lock: refuse a cache directory that resolves out
 * of the cache root (before anything is written), acquire the lock (waiting for another live
 * build, reported as compile progress), probe `rustc -V` and pick this toolchain's directory,
 * move or drop a legacy pre-toolchain cache, stamp the toolchain directory (resetting it on a
 * stamp mismatch), prune sibling toolchains unused for fourteen days, seed `Cargo.lock`, clean
 * the crates another copy built last, on android write this copy's `TauriActivity.kt`
 * (`tauri-activity.ts`), run the build with this toolchain's Cargo target, save
 * `Cargo.lock`, and release the lock whether the build passed or threw (a failing release is a
 * warn, never the build's error). With no shared cache the step simply runs, with no target.
 *
 * @param ctx - The build pipeline's domain context.
 * @param deps - The resolved project/tauri APIs.
 * @param input - The seams and the cache decision ({@link resolveSharedTarget}), plus the target.
 * @param input.seams - The build seams.
 * @param input.shared - The cache locations, or `undefined` when the build stays as it is.
 * @param input.target - The packaging target being built.
 * @param run - The step: `tauri build` plus the built-tree checks, handed the Cargo target
 *   directory to pass as `CARGO_TARGET_DIR` (none without a shared cache).
 * @returns Nothing.
 * @throws {Error} `[native] Refusing to reset the shared Rust cache ...` when the cache directory
 *   resolves outside the cache root; `[native] Waited 60 min for the shared Rust cache ...` when
 *   the lock never came free; whatever the stamp, the owner clean or `run` throws (the lock is
 *   released first).
 * @example
 * ```ts
 * const shared = resolveSharedTarget(ctx, seams, "android");
 * await runWithSharedCache(ctx, deps, { seams, shared, target: "android" }, async cargoTargetDirectory => {
 *   // cargoTargetDirectory: "~/Library/Caches/moku-native/memory-missing-9f2c41d07a3b/toolchains/9a7e1364beea/target"
 *   const env = cargoTargetDirectory === undefined ? {} : { CARGO_TARGET_DIR: cargoTargetDirectory };
 *   await deps.tauri.build({ target: "android", env: { MOKU_NATIVE_PROFILE: "store", ...env } });
 * });
 * ```
 */
export async function runWithSharedCache(
  ctx: BuildContext,
  deps: BuildDeps,
  input: { seams: BuildSeams; shared: SharedTarget | undefined; target: Target },
  run: (cargoTargetDirectory?: string) => Promise<void>
): Promise<void> {
  const { seams, shared, target } = input;
  if (shared === undefined) {
    await run();
    return;
  }

  // Before the lock: a <key> that resolves out of the cache root gets nothing written into it.
  assertInsideCacheRoot(deps, shared, shared.cacheDir);

  const lock = await acquireBuildLock({
    lockDirectory: path.join(shared.cacheDir, LOCK_DIRECTORY),
    projectDir: shared.projectDir,
    seams: seams.sharedTarget,
    /**
     * Tells the user which build this one waits for.
     *
     * @param message - The wait notice.
     */
    onWait: message => {
      emitPhase(ctx, target, "compile", "progress", { detail: message });
      ctx.log.info(message);
    }
  });
  try {
    const rustc = await deps.tauri.rustcVersion();
    const place = toolchainPlace(shared, rustc);
    const now = seams.sharedTarget.now();
    if (rustc !== undefined) await migrateLegacyTarget(ctx, deps, { shared, place, rustc, target });
    await ensureToolchainStamp(ctx, deps, { shared, place, rustc, target, now });
    await pruneToolchains(ctx, deps, place, now);
    // Seed before the owner clean: `cargo clean -p` resolves and writes a fresh Cargo.lock in a
    // copy without one, which would then win over the cached lock.
    await seedCargoLock(ctx, shared);
    await reconcileOwners(deps, shared, place);
    // tauri's build script may stay fresh on another copy's TauriActivity.kt: write this copy's.
    if (target === "android") {
      await ensureTauriActivity(ctx, {
        projectDir: shared.projectDir,
        cargoHome: cargoHomeOf(ctx, seams.sharedTarget.home),
        identifier: ctx.global.app.identifier
      });
    }
    await run(place.targetDir);
    await saveCargoLock(ctx, shared);
  } finally {
    await releaseQuietly(ctx, lock, path.join(shared.cacheDir, LOCK_DIRECTORY));
  }
}
