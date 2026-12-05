/**
 * @file build plugin — the lock around everything that touches the shared Rust cache. One
 * build at a time per game: an atomic `mkdir` makes the lock, `owner.json` names the holder, and
 * a lock whose holder is gone is taken over by an atomic rename, so two waiting builds can
 * never both believe they took it.
 */
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { SharedTargetSeams } from "./types";

/** The file inside the lock directory that names the build holding it. */
const OWNER_FILE = "owner.json";

/** A lock older than this is stale whatever its pid says — the ceiling against a reused pid. */
const STALE_AFTER_MS = 12 * 60 * 60 * 1000;

/** A lock directory without a readable owner is given this long to get its `owner.json`. */
const OWNERLESS_GRACE_MS = 60 * 1000;

/** The build holding a lock, as written to `owner.json`. */
export type LockOwner = {
  pid: number;
  hostname: string;
  /** The holder's real project directory — what a waiting build tells its user. */
  projectDir: string;
  /** The wall-clock time the holder acquired the lock, in epoch milliseconds. */
  startedAt: number;
};

/** A held lock. */
export type BuildLock = {
  /** Removes the lock directory, but only while `owner.json` still names this holder. */
  release(): Promise<void>;
};

/** What {@link acquireBuildLock} needs: where the lock is, who asks, and how to tell the user. */
export type AcquireInput = {
  /** The lock directory, `<cacheDir>/build.lock`. */
  lockDirectory: string;
  /** The acquirer's real project directory (written to `owner.json`). */
  projectDir: string;
  /** The clock, process table, host name and wait. */
  seams: SharedTargetSeams;
  /** Called once per distinct owner the acquirer has to wait for. */
  onWait(message: string): void;
};

/**
 * Reads the error code of a failed filesystem call.
 *
 * @param error - Whatever was thrown.
 * @returns The `code` (`ENOENT`, `EEXIST`, ...), or `undefined` for anything else.
 * @example
 * ```ts
 * errorCode(Object.assign(new Error("gone"), { code: "ENOENT" })); // "ENOENT"
 * ```
 */
export function errorCode(error: unknown): string | undefined {
  if (!(error instanceof Error) || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

/**
 * Narrows parsed JSON to a lock owner, field by field.
 *
 * @param value - The parsed `owner.json`.
 * @returns The owner, or `undefined` when any field is missing or of the wrong type.
 * @example
 * ```ts
 * toOwner({ pid: 4, hostname: "h", projectDir: "/p", startedAt: 1 }); // the same object
 * ```
 */
function toOwner(value: unknown): LockOwner | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { pid, hostname, projectDir, startedAt } = value as Record<string, unknown>;
  if (typeof pid !== "number" || typeof startedAt !== "number") return undefined;
  if (typeof hostname !== "string" || typeof projectDir !== "string") return undefined;
  return { pid, hostname, projectDir, startedAt };
}

/**
 * Reads the owner a lock directory names.
 *
 * @param lockDirectory - The lock directory.
 * @returns The owner, or `undefined` when the file is missing or unparsable.
 * @example
 * ```ts
 * await readOwner("/cache/game-1/build.lock"); // { pid: 4242, hostname: "mac", ... }
 * ```
 */
async function readOwner(lockDirectory: string): Promise<LockOwner | undefined> {
  try {
    return toOwner(JSON.parse(await readFile(path.join(lockDirectory, OWNER_FILE), "utf8")));
  } catch {
    return undefined;
  }
}

/**
 * Tests whether two readings of a lock's owner describe the same holder: the same pid and
 * start time, or both missing.
 *
 * @param left - One reading.
 * @param right - The other reading.
 * @returns Whether they are the same holder.
 * @example
 * ```ts
 * sameOwner(undefined, undefined); // true
 * ```
 */
function sameOwner(left: LockOwner | undefined, right: LockOwner | undefined): boolean {
  if (left === undefined || right === undefined) return left === right;
  return left.pid === right.pid && left.startedAt === right.startedAt;
}

/**
 * Judges whether the holder of a lock is gone: its process is dead (same host only — a pid on
 * another machine says nothing), it is older than twelve hours, or it never wrote an owner and
 * the directory is older than the grace minute.
 *
 * @param lockDirectory - The lock directory.
 * @param owner - The owner read from it, if any.
 * @param seams - The clock, process table and host name.
 * @returns `"stale"`, `"held"`, or `"gone"` when the lock directory no longer exists.
 * @example
 * ```ts
 * await judgeLock("/cache/game-1/build.lock", owner, seams); // "held"
 * ```
 */
async function judgeLock(
  lockDirectory: string,
  owner: LockOwner | undefined,
  seams: SharedTargetSeams
): Promise<"stale" | "held" | "gone"> {
  if (owner !== undefined) {
    if (owner.hostname === seams.hostname() && !seams.isAlive(owner.pid)) return "stale";
    return seams.now() - owner.startedAt > STALE_AFTER_MS ? "stale" : "held";
  }

  try {
    const { mtimeMs } = await stat(lockDirectory);
    return seams.now() - mtimeMs > OWNERLESS_GRACE_MS ? "stale" : "held";
  } catch {
    return "gone";
  }
}

/**
 * Tries to create the lock: an atomic `mkdir`, then `owner.json`, then a re-read of it.
 *
 * @param lockDirectory - The lock directory.
 * @param ours - The owner record this acquirer writes.
 * @returns `true` when the lock is ours, `false` when it is held or was taken from under us.
 * @throws {Error} Any filesystem failure but "the directory exists".
 * @example
 * ```ts
 * await tryCreate("/cache/game-1/build.lock", owner); // true
 * ```
 */
async function tryCreate(lockDirectory: string, ours: LockOwner): Promise<boolean> {
  try {
    await mkdir(lockDirectory);
  } catch (error) {
    if (errorCode(error) === "EEXIST") return false;
    throw error;
  }

  await writeFile(path.join(lockDirectory, OWNER_FILE), JSON.stringify(ours), "utf8");
  // Re-read: a takeover racing the write may have moved this very directory away.
  return sameOwner(await readOwner(lockDirectory), ours);
}

/**
 * Takes a stale lock by renaming it away — atomic, so of two takers exactly one succeeds. The
 * moved directory is then checked: when it names another holder than the one judged stale (a
 * fresh lock slipped in between the judgement and the rename), it is put back, untouched, and the
 * caller looks at it again as the live lock it is. When the rename finds nothing, someone else
 * won the takeover and the caller simply tries again.
 *
 * @param lockDirectory - The lock directory.
 * @param judged - The owner that was judged stale.
 * @param pid - This process's pid (part of the moved directory's name).
 * @returns Nothing; the caller retries the acquire.
 * @example
 * ```ts
 * await takeOver("/cache/game-1/build.lock", deadOwner, 4242);
 * ```
 */
async function takeOver(
  lockDirectory: string,
  judged: LockOwner | undefined,
  pid: number
): Promise<void> {
  const moved = `${lockDirectory}.stale-${pid}-${randomBytes(4).toString("hex")}`;
  try {
    await rename(lockDirectory, moved);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return;
    throw error;
  }

  if (sameOwner(await readOwner(moved), judged)) {
    await rm(moved, { recursive: true, force: true });
    return;
  }

  // Not the lock we judged: put it back unless the path has been taken again meanwhile.
  try {
    await rename(moved, lockDirectory);
  } catch {
    await rm(moved, { recursive: true, force: true });
  }
}

/**
 * Names what a waiting build is waiting for.
 *
 * @param lockDirectory - The lock directory.
 * @param owner - The holder, when it could be read.
 * @returns The message shown to the user.
 * @example
 * ```ts
 * waitMessage("/cache/game-1/build.lock", owner); // "waiting for the build in /games/a (pid 4242)"
 * ```
 */
function waitMessage(lockDirectory: string, owner: LockOwner | undefined): string {
  if (owner === undefined) return `waiting for another build (lock ${lockDirectory})`;
  return `waiting for the build in ${owner.projectDir} (pid ${owner.pid})`;
}

/**
 * Builds the handle that releases a lock — and only while `owner.json` still names the
 * holder, so a lock that was taken over (a stale judgement, a reused pid) is never removed
 * out from under its new holder.
 *
 * @param lockDirectory - The lock directory.
 * @param ours - The owner record written for this holder.
 * @returns The lock handle.
 * @example
 * ```ts
 * const lock = heldLock("/cache/game-1/build.lock", owner);
 * await lock.release();
 * ```
 */
function heldLock(lockDirectory: string, ours: LockOwner): BuildLock {
  return {
    /**
     * Removes the lock directory while `owner.json` still names this holder.
     *
     * @returns Nothing.
     */
    async release() {
      if (!sameOwner(await readOwner(lockDirectory), ours)) return;
      await rm(lockDirectory, { recursive: true, force: true });
    }
  };
}

/**
 * Takes the build lock, waiting for as long as another live build holds it. Waiting is
 * announced once per distinct holder through `onWait`; there is no timeout — a build that
 * outlives its holder simply proceeds the moment the lock is released or its holder is found
 * dead. Nothing is installed to release the lock on Ctrl-C: the next build sees the dead pid
 * and takes it.
 *
 * @param input - The lock path, the acquirer's project directory, the seams and the wait notice.
 * @returns The held lock.
 * @throws {Error} A filesystem failure other than contention (permissions, a read-only cache).
 */
export async function acquireBuildLock(input: AcquireInput): Promise<BuildLock> {
  const { lockDirectory, projectDir, seams, onWait } = input;
  const ours: LockOwner = {
    pid: seams.pid,
    hostname: seams.hostname(),
    projectDir,
    startedAt: seams.now()
  };
  const announced = new Set<string>();
  await mkdir(path.dirname(lockDirectory), { recursive: true });

  for (;;) {
    if (await tryCreate(lockDirectory, ours)) return heldLock(lockDirectory, ours);

    const owner = await readOwner(lockDirectory);
    const verdict = await judgeLock(lockDirectory, owner, seams);
    if (verdict === "gone") continue;
    if (verdict === "stale") {
      await takeOver(lockDirectory, owner, seams.pid);
      continue;
    }

    // Held by a live build: say so once per holder, then look again.
    const holder = owner === undefined ? "ownerless" : `${owner.pid}:${owner.startedAt}`;
    if (!announced.has(holder)) {
      announced.add(holder);
      onWait(waitMessage(lockDirectory, owner));
    }
    await seams.sleep(seams.pollMs);
  }
}
