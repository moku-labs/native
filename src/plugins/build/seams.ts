/**
 * @file build plugin — the real seams of the shared Rust cache: where the cache root is, the
 * git probe, process liveness, the clock and the wait. Everything impure the cache logic
 * touches comes through {@link BuildSeams}, so its tests pass fakes and never the real
 * `~/Library/Caches`.
 */
import { execFile } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import type { BuildContext, BuildSeams, GitProbe } from "./types";

/** The cache directory's name under the platform's cache location. */
const CACHE_DIRECTORY_NAME = "moku-native";

/** The lock poll interval: a waiting build looks again every two seconds. */
const LOCK_POLL_MS = 2000;

/**
 * Picks the platform's cache root: `<home>/Library/Caches/moku-native` on darwin,
 * `$XDG_CACHE_HOME/moku-native` on linux when that variable is set and absolute (the XDG rule:
 * a relative value is ignored), else `<home>/.cache/moku-native`. Any other platform has no
 * shared cache.
 *
 * @param platform - The host platform.
 * @param home - The user's home directory.
 * @param xdgCacheHome - The value of `XDG_CACHE_HOME`, when set.
 * @returns The cache root, or `undefined` where the shared cache is not used.
 * @example
 * ```ts
 * cacheRootFor("linux", "/home/ann", "/var/cache/ann"); // "/var/cache/ann/moku-native"
 * ```
 */
export function cacheRootFor(
  platform: NodeJS.Platform,
  home: string,
  xdgCacheHome: string | undefined
): string | undefined {
  if (platform === "darwin") return path.join(home, "Library", "Caches", CACHE_DIRECTORY_NAME);
  if (platform !== "linux") return undefined;

  const xdgUsable = xdgCacheHome !== undefined && path.isAbsolute(xdgCacheHome);
  const base = xdgUsable ? xdgCacheHome : path.join(home, ".cache");
  return path.join(base, CACHE_DIRECTORY_NAME);
}

/**
 * Reads a file's text, treating any failure (absent, a directory, no permission) as "no text".
 *
 * @param target - The file to read.
 * @returns The text, or `undefined`.
 * @example
 * ```ts
 * readTextOrUndefined("/repo/.git"); // "gitdir: /main/.git/worktrees/copy\n"
 * ```
 */
function readTextOrUndefined(target: string): string | undefined {
  try {
    return readFileSync(target, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * Tests whether a path is a directory, treating an absent path as "no".
 *
 * @param target - The path to test.
 * @returns Whether it exists and is a directory.
 * @example
 * ```ts
 * isDirectoryOnDisk("/repo/.git"); // true
 * ```
 */
function isDirectoryOnDisk(target: string): boolean {
  return statSync(target, { throwIfNoEntry: false })?.isDirectory() === true;
}

/**
 * Resolves symlinks, handing back the path itself when it cannot be resolved.
 *
 * @param target - The path to resolve.
 * @returns The real path, or `target`.
 * @example
 * ```ts
 * realpathOrSame("/tmp/link"); // "/private/tmp/target"
 * ```
 */
function realpathOrSame(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return target;
  }
}

/** The real {@link GitProbe}: the host filesystem. */
export const realGitProbe: GitProbe = {
  hasEntry: existsSync,
  isDirectory: isDirectoryOnDisk,
  readText: readTextOrUndefined,
  realpath: realpathOrSame
};

/**
 * Waits `ms` milliseconds.
 *
 * @param ms - The delay.
 * @returns A promise that resolves after the delay.
 * @example
 * ```ts
 * await delay(2000);
 * ```
 */
function delay(ms: number): Promise<void> {
  return new Promise<void>(resolve => {
    setTimeout(resolve, ms);
  });
}

/**
 * Tests whether a process with `pid` is running, by sending it signal 0. `ESRCH` means it is
 * gone; `EPERM` means it exists under another user, and any other failure is read the safe way
 * (alive), because a wrong "dead" would take a live build's lock.
 *
 * @param pid - The process id to probe.
 * @returns Whether the process is, or may be, alive.
 * @example
 * ```ts
 * isProcessAlive(process.pid); // true
 * ```
 */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    return code !== "ESRCH";
  }
}

/** The month abbreviations `ps` prints under the C locale, in calendar order. */
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** `ps -o lstart=` under the C locale: `Sat Dec  5 18:02:45 2026`. */
const LSTART_PATTERN =
  /^[A-Z][a-z]{2}\s+([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$/;

/** How long a `ps` probe may take before it counts as "cannot tell". */
const PS_TIMEOUT_MS = 5000;

/**
 * `ps` by its fixed path, never looked up on `PATH`: `/bin/ps` on macOS and on Linux (where
 * `/bin` is `/usr/bin` on merged systems). Missing → "cannot tell", the safe answer.
 */
const PS_PATH = "/bin/ps";

/**
 * Reads the start time `ps -o lstart=` prints, run with `TZ=UTC` and `LC_ALL=C`.
 *
 * @param text - The `ps` output.
 * @returns The start in epoch milliseconds, or `undefined` for anything else.
 * @example
 * ```ts
 * parseProcessStart("Sat Dec  5 18:02:45 2026\n"); // Date.UTC(2026, 11, 5, 18, 2, 45)
 * ```
 */
export function parseProcessStart(text: string): number | undefined {
  const match = LSTART_PATTERN.exec(text.trim());
  if (match === null) return undefined;
  const [, month = "", day, hours, minutes, seconds, year] = match;
  const monthIndex = MONTHS.indexOf(month);
  if (monthIndex === -1) return undefined;
  return Date.UTC(
    Number(year),
    monthIndex,
    Number(day),
    Number(hours),
    Number(minutes),
    Number(seconds)
  );
}

/**
 * Asks `ps` when a process started. The child gets only `TZ=UTC` and `LC_ALL=C`, so the answer
 * is English and in UTC whatever the person's shell says; any failure (no such pid, no `ps`, a
 * timeout, an unreadable answer) is "cannot tell".
 *
 * @param pid - The process id.
 * @returns The start in epoch milliseconds, or `undefined`.
 * @example
 * ```ts
 * await processStartedAtByPs(process.pid); // 1796490166000
 * ```
 */
function processStartedAtByPs(pid: number): Promise<number | undefined> {
  return new Promise(resolve => {
    execFile(
      PS_PATH,
      ["-o", "lstart=", "-p", String(pid)],
      { env: { TZ: "UTC", LC_ALL: "C" }, timeout: PS_TIMEOUT_MS, encoding: "utf8" },
      (error, stdout) => {
        resolve(error === null ? parseProcessStart(stdout) : undefined);
      }
    );
  });
}

/**
 * Builds the real seams of one build context. The cache root reads `ctx.env` on use, not here,
 * so a build that never reaches the ios/android path never touches the environment.
 *
 * @param ctx - The build pipeline's domain context (its `env` carries `XDG_CACHE_HOME`).
 * @returns The seams over the real filesystem, process table, clock and host.
 * @example
 * ```ts
 * // What the plugin wiring passes by default; a test passes fakes over a temp cache root instead.
 * const api = createBuildApi(ctx, { project, tauri }, realBuildSeams(ctx));
 * await api.run({ target: "android" }); // compiles into ~/Library/Caches/moku-native/<game>/...
 * ```
 */
export function realBuildSeams(ctx: BuildContext): BuildSeams {
  const home = os.homedir();
  return {
    sharedTarget: {
      /**
       * The platform's cache root, read from `ctx.env` on use.
       *
       * @returns The cache root, or `undefined` where there is none.
       */
      get cacheRoot() {
        return cacheRootFor(process.platform, home, ctx.env.get("XDG_CACHE_HOME"));
      },
      home,
      fs: realGitProbe,
      isAlive: isProcessAlive,
      processStartedAt: processStartedAtByPs,
      now: Date.now,
      sleep: delay,
      hostname: os.hostname,
      pid: process.pid,
      pollMs: LOCK_POLL_MS
    }
  };
}
