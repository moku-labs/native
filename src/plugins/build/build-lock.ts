/**
 * @file build plugin — the lock around everything that touches the shared Rust cache. One
 * build at a time per game: an atomic `mkdir` makes the lock, `owner.json` (written exclusively,
 * with a random nonce and the holder's process start time) names the holder, and a lock whose
 * holder is gone (dead or reused pid, past twelve hours) is removed only under a
 * second lock, `build.lock.takeover`, and only while it still holds exactly the owner judged
 * stale. No live lock is ever moved or removed by anyone but its owner; `build.lock` is never
 * renamed.
 */
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { SharedTargetSeams } from "./types";

/** The file inside the lock directory that names the build holding it. */
const OWNER_FILE = "owner.json";

/** The suffix of the directory that serialises takeovers of a stale lock. */
const TAKEOVER_SUFFIX = ".takeover";

/** A lock older than this is stale whatever its pid says — the ceiling against a reused pid. */
const STALE_AFTER_MS = 12 * 60 * 60 * 1000;

/**
 * How far a live pid's process start may be from the one the lock recorded and still be the
 * same process (`ps` reports whole seconds).
 */
const START_TOLERANCE_MS = 5000;

/** The longest a build waits for the lock before it gives up and names the lock to delete. */
export const LOCK_WAIT_LIMIT_MS = 60 * 60 * 1000;

/**
 * A lock directory without a readable owner is given this long to get its `owner.json`; a
 * takeover directory this old belongs to a taker that died mid-takeover.
 */
const GRACE_MS = 60 * 1000;

/** The build holding a lock, as written to `owner.json`. */
export type LockOwner = {
  pid: number;
  hostname: string;
  /** The holder's real project directory — what a waiting build tells its user. */
  projectDir: string;
  /** The wall-clock time the holder acquired the lock, in epoch milliseconds. */
  startedAt: number;
  /**
   * When the holder's process started, in epoch milliseconds. A live pid whose process started
   * more than 5 s off this was reused by another program. Absent when it could not be told, and
   * in a record of an older build, which then counts as alive while its pid is.
   */
  processStartedAt?: number;
  /**
   * Random hex, new for every acquire: the holder's identity. Two acquires of one process in the
   * same millisecond share pid and start time, never the nonce. Absent in a record of another
   * writer, which then is never "ours".
   */
  nonce?: string;
};

/** A held lock. */
export type BuildLock = {
  /** Removes the lock directory, but only while `owner.json` still names this holder. */
  release(): Promise<void>;
};

/**
 * A critical moment of an acquire, where a test can hold one acquirer still to stage a race:
 * `created` (its `mkdir` succeeded, `owner.json` not yet written), `written` (before the
 * re-read), `contended` (the lock was not won this turn), `stale` (the holder was judged gone,
 * before the takeover) and `reread` (holding the takeover lock, before re-reading the owner).
 */
export type LockStep = "created" | "written" | "contended" | "stale" | "reread";

/** The hook awaited at each {@link LockStep}. */
type Probe = (step: LockStep) => Promise<void>;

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
  /** Test seam: awaited at each critical moment of the acquire. The build passes none. */
  probe?: Probe;
};

/** One reading of `owner.json`: its exact text (the takeover compares it) and the parsed owner. */
type OwnerReading = {
  /** The file's text, or `undefined` when it is missing. */
  text: string | undefined;
  /** The owner, or `undefined` when the file is missing or unparsable. */
  owner: LockOwner | undefined;
};

/** What one turn of the acquire loop decided after the lock was not won. */
type Move = { move: "held" | "retry" | "poll" } | { move: "wait"; owner: LockOwner | undefined };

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
 * @returns The owner, or `undefined` when a required field is missing or of the wrong type.
 * @example
 * ```ts
 * toOwner({ pid: 4, hostname: "h", projectDir: "/p", startedAt: 1, nonce: "9f" }); // the same object
 * ```
 */
function toOwner(value: unknown): LockOwner | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { pid, hostname, projectDir, startedAt, nonce, processStartedAt } = value as Record<
    string,
    unknown
  >;
  if (typeof pid !== "number" || typeof startedAt !== "number") return undefined;
  if (typeof hostname !== "string" || typeof projectDir !== "string") return undefined;
  const owner: LockOwner = { pid, hostname, projectDir, startedAt };
  if (typeof nonce === "string") owner.nonce = nonce;
  if (typeof processStartedAt === "number") owner.processStartedAt = processStartedAt;
  return owner;
}

/**
 * Reads the owner a lock directory names.
 *
 * @param lockDirectory - The lock directory.
 * @returns The file's text and the parsed owner; both `undefined` when the file is missing.
 * @example
 * ```ts
 * await readOwner("/cache/game-1/build.lock"); // { text: '{"pid":4242,...}', owner: { pid: 4242, ... } }
 * ```
 */
async function readOwner(lockDirectory: string): Promise<OwnerReading> {
  let text: string;
  try {
    text = await readFile(path.join(lockDirectory, OWNER_FILE), "utf8");
  } catch {
    return { text: undefined, owner: undefined };
  }
  try {
    return { text, owner: toOwner(JSON.parse(text)) };
  } catch {
    return { text, owner: undefined };
  }
}

/**
 * Tests whether an owner record is this acquirer's own: the same nonce.
 *
 * @param owner - The record read from `owner.json`, if any.
 * @param ours - The record this acquirer wrote.
 * @returns Whether the record is ours.
 * @example
 * ```ts
 * isOurs({ ...ours }, ours); // true
 * ```
 */
function isOurs(owner: LockOwner | undefined, ours: LockOwner): boolean {
  return owner !== undefined && owner.nonce === ours.nonce;
}

/**
 * Measures how long ago a directory was last modified.
 *
 * @param directory - The directory.
 * @param seams - The clock.
 * @returns The age in milliseconds, or `undefined` when the directory is gone.
 * @example
 * ```ts
 * await ageOf("/cache/game-1/build.lock", seams); // 5000
 * ```
 */
async function ageOf(directory: string, seams: SharedTargetSeams): Promise<number | undefined> {
  try {
    const { mtimeMs } = await stat(directory);
    return seams.now() - mtimeMs;
  } catch {
    return undefined;
  }
}

/**
 * Tells whether a live pid still runs the process that took the lock: its start time must lie
 * within a few seconds of the recorded one. A record without a start time (an older build) or a
 * start that cannot be told counts as the same process — a wrong "reused" would take a live
 * build's lock.
 *
 * @param owner - The owner read from `owner.json`.
 * @param seams - The process table.
 * @returns Whether the pid was reused by another program.
 * @example
 * ```ts
 * await isReusedPid({ ...owner, processStartedAt: 1_700_000_000_000 }, seams); // true when ps says 1_700_000_060_000
 * ```
 */
async function isReusedPid(owner: LockOwner, seams: SharedTargetSeams): Promise<boolean> {
  if (owner.processStartedAt === undefined) return false;
  const actual = await seams.processStartedAt(owner.pid);
  if (actual === undefined) return false;
  return Math.abs(actual - owner.processStartedAt) > START_TOLERANCE_MS;
}

/**
 * Judges whether the holder of a lock is gone: its process is dead, its pid now runs another
 * process (the start time differs from the recorded one), it is older than twelve hours, or it
 * never wrote an owner and the directory is older than the grace minute. The host name is not
 * compared: the cache is always local, and macOS renames the host with the network.
 *
 * @param lockDirectory - The lock directory.
 * @param owner - The owner read from it, if any.
 * @param seams - The clock and process table.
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
    if (seams.now() - owner.startedAt > STALE_AFTER_MS) return "stale";
    if (!seams.isAlive(owner.pid)) return "stale";
    return (await isReusedPid(owner, seams)) ? "stale" : "held";
  }

  const age = await ageOf(lockDirectory, seams);
  if (age === undefined) return "gone";
  return age > GRACE_MS ? "stale" : "held";
}

/**
 * Tries to create the lock: an atomic `mkdir`, then `owner.json` written exclusively (`wx`),
 * then a re-read of it. An `owner.json` already there (another creator's late write) or a
 * directory that vanished before the write is contention, never an error and never an overwrite.
 *
 * @param lockDirectory - The lock directory.
 * @param ours - The owner record this acquirer writes.
 * @param probe - The test hook.
 * @returns `true` when the lock is ours, `false` when it is held or was lost.
 * @throws {Error} Any filesystem failure but contention (permissions, a read-only cache).
 * @example
 * ```ts
 * await tryCreate("/cache/game-1/build.lock", ours, probe); // true
 * ```
 */
async function tryCreate(lockDirectory: string, ours: LockOwner, probe: Probe): Promise<boolean> {
  try {
    await mkdir(lockDirectory);
  } catch (error) {
    if (errorCode(error) === "EEXIST") return false;
    throw error;
  }

  await probe("created");
  try {
    await writeFile(path.join(lockDirectory, OWNER_FILE), JSON.stringify(ours), {
      encoding: "utf8",
      flag: "wx"
    });
  } catch (error) {
    const code = errorCode(error);
    if (code === "EEXIST" || code === "ENOENT") return false;
    throw error;
  }

  await probe("written");
  const { owner } = await readOwner(lockDirectory);
  return isOurs(owner, ours);
}

/**
 * Takes the takeover lock, `build.lock.takeover`, by an atomic `mkdir`. One older than the
 * grace minute was left by a taker that died mid-takeover and is removed first.
 *
 * @param takeoverDirectory - The takeover lock directory.
 * @param seams - The clock.
 * @returns `"held"`, `"busy"` while another taker works, or `"retry"` when it vanished meanwhile.
 * @throws {Error} Any filesystem failure but contention.
 * @example
 * ```ts
 * await claimTakeover("/cache/game-1/build.lock.takeover", seams); // "held"
 * ```
 */
async function claimTakeover(
  takeoverDirectory: string,
  seams: SharedTargetSeams
): Promise<"held" | "busy" | "retry"> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await mkdir(takeoverDirectory);
      return "held";
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
    }

    const age = await ageOf(takeoverDirectory, seams);
    if (age === undefined) return "retry";
    if (age <= GRACE_MS || attempt > 0) return "busy";
    await rm(takeoverDirectory, { recursive: true, force: true });
  }
}

/**
 * Tells whether the lock seen under the takeover lock is still the one judged stale: the same
 * `owner.json`, byte for byte. A lock judged without an owner must, besides, still be older than
 * the grace minute — an ownerless lock that is young again was re-created by a new acquirer
 * between its `mkdir` and its `owner.json` write, and is not the dead one.
 *
 * @param lockDirectory - The lock directory.
 * @param judged - The owner reading that was judged stale.
 * @param seams - The clock.
 * @returns Whether the lock may be removed.
 * @example
 * ```ts
 * await isStillJudged("/cache/game-1/build.lock", { text: undefined, owner: undefined }, seams); // false for a lock made 2 s ago
 * ```
 */
async function isStillJudged(
  lockDirectory: string,
  judged: OwnerReading,
  seams: SharedTargetSeams
): Promise<boolean> {
  const current = await readOwner(lockDirectory);
  if (current.text !== judged.text) return false;
  if (judged.owner !== undefined) return true;
  const age = await ageOf(lockDirectory, seams);
  return age !== undefined && age > GRACE_MS;
}

/**
 * Takes over a lock judged stale, serialised by the takeover lock: holding it, re-read
 * `owner.json` and remove `build.lock` only when it still holds exactly the record judged stale
 * (byte for byte, or missing both times — and then still past the grace minute). A fresh lock
 * that slipped in meanwhile is left alone, and the taker goes back to the loop, where it waits.
 *
 * @param lockDirectory - The lock directory.
 * @param judged - The owner reading that was judged stale.
 * @param seams - The clock.
 * @param probe - The test hook.
 * @returns `"retry"` to try the lock again at once, `"wait"` when another taker is at work.
 * @example
 * ```ts
 * await takeOver("/cache/game-1/build.lock", deadOwnerReading, seams, probe); // "retry"
 * ```
 */
async function takeOver(
  lockDirectory: string,
  judged: OwnerReading,
  seams: SharedTargetSeams,
  probe: Probe
): Promise<"retry" | "wait"> {
  const takeoverDirectory = `${lockDirectory}${TAKEOVER_SUFFIX}`;
  const claim = await claimTakeover(takeoverDirectory, seams);
  if (claim === "busy") return "wait";
  if (claim === "retry") return "retry";

  try {
    await probe("reread");
    if (await isStillJudged(lockDirectory, judged, seams)) {
      await rm(lockDirectory, { recursive: true, force: true });
    }
  } finally {
    await rm(takeoverDirectory, { recursive: true, force: true });
  }
  return "retry";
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
 * Builds the error of a wait that ran out: who holds the lock, and what to delete when nobody
 * really does.
 *
 * @param lockDirectory - The lock directory.
 * @param owner - The last holder seen, when one could be read.
 * @returns A formatted `[native] ...` error.
 * @example
 * ```ts
 * throw waitLimitError("/cache/game-1/build.lock", owner);
 * // [native] Waited 60 min for the shared Rust cache, held by copy "/games/a" (pid 777).
 * //   If no build is running, delete "/cache/game-1/build.lock" and build again.
 * ```
 */
function waitLimitError(lockDirectory: string, owner: LockOwner | undefined): Error {
  const copy = owner?.projectDir ?? "unknown";
  const pid = owner === undefined ? "unknown" : String(owner.pid);
  return new Error(
    `[native] Waited ${LOCK_WAIT_LIMIT_MS / 60_000} min for the shared Rust cache, held by copy "${copy}" (pid ${pid}).\n  If no build is running, delete "${lockDirectory}" and build again.`
  );
}

/**
 * Builds the handle that releases a lock — and only while `owner.json` still names the
 * holder (its nonce), so a lock that was taken over (a stale judgement, a reused pid) is never
 * removed out from under its new holder.
 *
 * @param lockDirectory - The lock directory.
 * @param ours - The owner record written for this holder.
 * @returns The lock handle.
 * @example
 * ```ts
 * const lock = heldLock("/cache/game-1/build.lock", ours);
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
      const { owner } = await readOwner(lockDirectory);
      if (!isOurs(owner, ours)) return;
      await rm(lockDirectory, { recursive: true, force: true });
    }
  };
}

/**
 * One turn of the acquire loop after the lock was not won: `owner.json` decides whether the lock
 * is ours after all, gone (try again), stale (take it over) or held by a live build (wait).
 *
 * @param lockDirectory - The lock directory.
 * @param ours - The owner record this acquirer wrote.
 * @param seams - The clock, process table and host name.
 * @param probe - The test hook.
 * @returns `held` (ours), `retry` (try at once), `poll` (another taker works: wait one poll), or
 *   `wait` with the live holder to announce.
 * @example
 * ```ts
 * await nextMove("/cache/game-1/build.lock", ours, seams, probe); // { move: "retry" }
 * ```
 */
async function nextMove(
  lockDirectory: string,
  ours: LockOwner,
  seams: SharedTargetSeams,
  probe: Probe
): Promise<Move> {
  const reading = await readOwner(lockDirectory);
  if (isOurs(reading.owner, ours)) return { move: "held" };

  const verdict = await judgeLock(lockDirectory, reading.owner, seams);
  if (verdict === "gone") return { move: "retry" };
  if (verdict === "held") return { move: "wait", owner: reading.owner };

  await probe("stale");
  const taken = await takeOver(lockDirectory, reading, seams, probe);
  return { move: taken === "retry" ? "retry" : "poll" };
}

/**
 * Builds the owner record an acquirer writes: its pid, host, project, the time it began to
 * acquire (the wait limit counts from it), a fresh nonce and its process start time when `ps`
 * can tell it.
 *
 * @param seams - The process table, clock and host name.
 * @param projectDirectory - The acquirer's real project directory.
 * @returns The record.
 * @example
 * ```ts
 * await ownRecord(seams, "/games/b"); // { pid: 4242, hostname: "mac", projectDir: "/games/b", startedAt: ..., nonce: "9f..." }
 * ```
 */
async function ownRecord(seams: SharedTargetSeams, projectDirectory: string): Promise<LockOwner> {
  const ours: LockOwner = {
    pid: seams.pid,
    hostname: seams.hostname(),
    projectDir: projectDirectory,
    startedAt: seams.now(),
    nonce: randomBytes(8).toString("hex")
  };
  const processStartedAt = await seams.processStartedAt(seams.pid);
  if (processStartedAt !== undefined) ours.processStartedAt = processStartedAt;
  return ours;
}

/**
 * Names a holder for "announce once per holder".
 *
 * @param owner - The holder, when it could be read.
 * @returns A key that differs for every acquire of every build.
 * @example
 * ```ts
 * holderKey(undefined); // "ownerless"
 * ```
 */
function holderKey(owner: LockOwner | undefined): string {
  return owner === undefined ? "ownerless" : `${owner.pid}:${owner.startedAt}:${owner.nonce}`;
}

/**
 * Takes the build lock, waiting while another live build holds it. Waiting is announced once
 * per distinct holder through `onWait`; the build proceeds the moment the lock is released or
 * its holder is found gone (dead pid, reused pid, past twelve hours). After
 * {@link LOCK_WAIT_LIMIT_MS} of waiting it gives up with an error naming the holder and the lock
 * directory to delete. Nothing is installed to release the lock on Ctrl-C: the next build sees
 * the dead pid and takes it.
 *
 * @param input - The lock path, the acquirer's project directory, the seams and the wait notice.
 * @returns The held lock.
 * @throws {Error} `[native] Waited 60 min for the shared Rust cache, held by copy "<dir>" (pid N).`
 *   past the wait limit; a filesystem failure other than contention (permissions, a read-only
 *   cache).
 * @example
 * ```ts
 * const lock = await acquireBuildLock({
 *   lockDirectory: "/Users/ann/Library/Caches/moku-native/memory-missing-9f2c41d07a3b/build.lock",
 *   projectDir: "/games/memory-copy/.moku/tauri",
 *   seams: realBuildSeams(ctx).sharedTarget,
 *   // a live build in another copy holds it: "waiting for the build in /games/memory/.moku/tauri (pid 4242)"
 *   onWait: message => ctx.log.info(message)
 * });
 * try {
 *   await deps.tauri.build({ target: "android", env: { CARGO_TARGET_DIR: targetDir } });
 * } finally {
 *   await lock.release();
 * }
 * ```
 */
export async function acquireBuildLock(input: AcquireInput): Promise<BuildLock> {
  const { lockDirectory, projectDir, seams, onWait } = input;
  const probe: Probe = input.probe ?? (async () => {});
  const ours = await ownRecord(seams, projectDir);
  const announced = new Set<string>();
  let lastHolder: LockOwner | undefined;
  await mkdir(path.dirname(lockDirectory), { recursive: true });

  for (;;) {
    if (await tryCreate(lockDirectory, ours, probe)) return heldLock(lockDirectory, ours);
    await probe("contended");

    const next = await nextMove(lockDirectory, ours, seams, probe);
    if (next.move === "held") return heldLock(lockDirectory, ours);
    if (next.move === "retry") continue;

    if (next.move === "wait") {
      // Held by a live build: say so once per holder, then look again.
      lastHolder = next.owner;
      const holder = holderKey(next.owner);
      if (!announced.has(holder)) {
        announced.add(holder);
        onWait(waitMessage(lockDirectory, next.owner));
      }
    }
    if (seams.now() - ours.startedAt > LOCK_WAIT_LIMIT_MS) {
      throw waitLimitError(lockDirectory, lastHolder);
    }
    await seams.sleep(seams.pollMs);
  }
}
