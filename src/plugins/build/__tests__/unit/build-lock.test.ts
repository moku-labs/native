import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { acquireBuildLock, type LockOwner } from "../../build-lock";
import { createSandbox, createSeams, type Sandbox } from "./shared-fixtures";

/** A 12 hour ceiling plus a minute, in milliseconds. */
const OVER_TWELVE_HOURS = 12 * 60 * 60 * 1000 + 60_000;

/** The owner of a lock some other build wrote. */
const owner = (overrides: Partial<LockOwner> = {}): LockOwner => ({
  pid: 777,
  hostname: "test-host",
  projectDir: "/games/a",
  startedAt: Date.now(),
  ...overrides
});

describe("acquireBuildLock (B3)", () => {
  let sandbox: Sandbox;
  let lockDir: string;
  const waits: string[] = [];

  /** Writes a lock directory held by `holder` (or without an owner file). */
  const plantLock = async (holder: LockOwner | undefined): Promise<void> => {
    await mkdir(lockDir, { recursive: true });
    if (holder !== undefined) {
      await writeFile(path.join(lockDir, "owner.json"), JSON.stringify(holder), "utf8");
    }
  };

  const readOwnerFile = async (): Promise<LockOwner> =>
    JSON.parse(await readFile(path.join(lockDir, "owner.json"), "utf8")) as LockOwner;

  /** Directories a takeover left beside the lock. */
  const staleLeftovers = async (): Promise<string[]> => {
    const names = await readdir(path.dirname(lockDir));
    return names.filter(name => name.includes("stale"));
  };

  /** The pid `owner.json` names now. */
  const holderPid = async (): Promise<number> => {
    const held = await readOwnerFile();
    return held.pid;
  };

  /** The project directory `owner.json` names now. */
  const holderProject = async (): Promise<string> => {
    const held = await readOwnerFile();
    return held.projectDir;
  };

  beforeEach(async () => {
    sandbox = await createSandbox();
    lockDir = path.join(sandbox.cacheRoot, "game-1", "build.lock");
    waits.length = 0;
  });

  afterEach(async () => {
    await sandbox.dispose();
  });

  const acquire = (overrides: Parameters<typeof createSeams>[1] = {}) =>
    acquireBuildLock({
      lockDirectory: lockDir,
      projectDir: "/games/b",
      seams: createSeams(sandbox, overrides).sharedTarget,
      onWait: message => waits.push(message)
    });

  it("an empty cache: the lock is created with an owner naming this build, without waiting", async () => {
    await acquire();

    expect(await readOwnerFile()).toMatchObject({
      pid: 4242,
      hostname: "test-host",
      projectDir: "/games/b"
    });
    expect(waits).toEqual([]);
  });

  it("a lock left by a DEAD pid on this host is taken at once, no waiting (bug: a Ctrl-C leaves every later build stuck)", async () => {
    await plantLock(owner({ pid: 999 }));
    const isAlive = vi.fn((pid: number) => pid !== 999);

    await acquire({ isAlive });

    expect(waits).toEqual([]);
    expect(await holderPid()).toBe(4242);
    expect(isAlive).toHaveBeenCalledWith(999);
  });

  it("the dead holder's lock directory is not left behind as build.lock.stale-*", async () => {
    await plantLock(owner({ pid: 999 }));

    await acquire({ isAlive: () => false });

    expect(await staleLeftovers()).toEqual([]);
  });

  it("a LIVE holder: one wait message naming its project and pid, then the build proceeds once it is released (bug: silent hang, or a message every poll)", async () => {
    await plantLock(owner());
    let sleeps = 0;
    const sleep = async () => {
      sleeps += 1;
      if (sleeps === 3) await rm(lockDir, { recursive: true });
    };

    await acquire({ sleep });

    expect(waits).toEqual(["waiting for the build in /games/a (pid 777)"]);
    expect(sleeps).toBe(3);
    expect(await holderPid()).toBe(4242);
  });

  it("a NEW holder appearing while waiting is announced too (bug: the user is told about the first build only)", async () => {
    await plantLock(owner());
    let sleeps = 0;
    const sleep = async () => {
      sleeps += 1;
      if (sleeps === 1) {
        await writeFile(
          path.join(lockDir, "owner.json"),
          JSON.stringify(owner({ pid: 888, projectDir: "/games/c" })),
          "utf8"
        );
      }
      if (sleeps === 2) await rm(lockDir, { recursive: true });
    };

    await acquire({ sleep });

    expect(waits).toEqual([
      "waiting for the build in /games/a (pid 777)",
      "waiting for the build in /games/c (pid 888)"
    ]);
  });

  it("a pid on ANOTHER host is not judged dead — only the 12 h ceiling frees it (bug: a shared home steals a live build's lock)", async () => {
    await plantLock(owner({ hostname: "other-host", pid: 999 }));
    let sleeps = 0;
    const sleep = async () => {
      sleeps += 1;
      await rm(lockDir, { recursive: true });
    };

    await acquire({ isAlive: () => false, sleep });

    expect(waits).toHaveLength(1);
    expect(sleeps).toBe(1);
  });

  it("a lock older than 12 hours is stale whatever its pid says (bug: a reused pid blocks builds forever)", async () => {
    const now = Date.now();
    await plantLock(owner({ startedAt: now - OVER_TWELVE_HOURS }));

    await acquire({ isAlive: () => true, now: () => now });

    expect(waits).toEqual([]);
    expect(await holderPid()).toBe(4242);
  });

  it("a lock without an owner file, younger than 60 s: waits with the owner-less message (bug: taking a lock mid-creation)", async () => {
    const now = 1_700_000_000_000;
    await plantLock(undefined);
    await utimes(lockDir, new Date(now - 5000), new Date(now - 5000));
    const sleep = async () => {
      await rm(lockDir, { recursive: true });
    };

    await acquire({ now: () => now, sleep });

    expect(waits).toEqual([`waiting for another build (lock ${lockDir})`]);
  });

  it("a lock without an owner file, older than 60 s: taken (bug: a crash between mkdir and owner.json blocks forever)", async () => {
    const now = 1_700_000_000_000;
    await plantLock(undefined);
    await utimes(lockDir, new Date(now - 120_000), new Date(now - 120_000));

    await acquire({ now: () => now });

    expect(waits).toEqual([]);
    expect(await holderPid()).toBe(4242);
  });

  it("an unparsable owner file counts as no owner", async () => {
    const now = 1_700_000_000_000;
    await mkdir(lockDir, { recursive: true });
    await writeFile(path.join(lockDir, "owner.json"), "{ not json", "utf8");
    await utimes(lockDir, new Date(now - 120_000), new Date(now - 120_000));

    await acquire({ now: () => now });

    expect(waits).toEqual([]);
  });

  it("takeover race: another build takes the dead holder's lock between the judgement and the rename → exactly one holder, the loser puts the live lock back and waits (bug: both builds believe they hold it)", async () => {
    await plantLock(owner({ pid: 999 }));
    const rival = owner({ pid: 555, projectDir: "/games/rival", startedAt: Date.now() });
    const seen: string[] = [];
    let raced = false;
    // The judgement asks isAlive(999); right then the rival wins the takeover and re-creates the lock.
    const isAlive = (pid: number) => {
      if (pid === 999 && !raced) {
        raced = true;
        const dead = `${lockDir}.rival-moved`;
        // synchronous swap, as the rival's rename + mkdir + write would be, observed by the loser
        renameSync(lockDir, dead);
        mkdirSync(lockDir);
        writeFileSync(path.join(lockDir, "owner.json"), JSON.stringify(rival), "utf8");
        rmSync(dead, { recursive: true });
        return false;
      }
      return true;
    };
    let sleeps = 0;
    const sleep = async () => {
      sleeps += 1;
      // The loser has already put the rival's lock back: it is intact and still the rival's.
      seen.push(await holderProject());
      if (sleeps === 2) await rm(lockDir, { recursive: true });
    };

    await acquire({ isAlive, sleep });

    expect(seen).toEqual(["/games/rival", "/games/rival"]);
    expect(waits).toEqual(["waiting for the build in /games/rival (pid 555)"]);
    expect(await holderPid()).toBe(4242);
    expect(await staleLeftovers()).toEqual([]);
  });

  it("a takeover that finds the lock already gone retries at once instead of waiting (bug: a poll interval lost per race)", async () => {
    await plantLock(owner({ pid: 999 }));
    let raced = false;
    const isAlive = (pid: number) => {
      if (pid === 999 && !raced) {
        raced = true;
        rmSync(lockDir, { recursive: true });
      }
      return false;
    };
    const sleep = vi.fn(async () => {});

    await acquire({ isAlive, sleep });

    expect(sleep).not.toHaveBeenCalled();
    expect(await holderPid()).toBe(4242);
  });

  it("release removes the lock while it still names this build", async () => {
    const lock = await acquire();

    await lock.release();

    expect(existsSync(lockDir)).toBe(false);
  });

  it("release never removes a lock that names another pid (bug: a build that was taken over deletes its successor's lock)", async () => {
    const lock = await acquire();
    await writeFile(
      path.join(lockDir, "owner.json"),
      JSON.stringify(owner({ pid: 31_337, projectDir: "/games/successor" })),
      "utf8"
    );

    await lock.release();

    expect(await holderPid()).toBe(31_337);
  });

  it("release leaves a lock of the same pid but another start time (bug: pid reuse)", async () => {
    const lock = await acquire();
    const { startedAt } = await readOwnerFile();
    await writeFile(
      path.join(lockDir, "owner.json"),
      JSON.stringify(owner({ pid: 4242, projectDir: "/games/b", startedAt: startedAt + 1 })),
      "utf8"
    );

    await lock.release();

    expect(existsSync(lockDir)).toBe(true);
  });

  it("release after the lock vanished is a no-op", async () => {
    const lock = await acquire();
    await rename(lockDir, `${lockDir}.moved`);

    await expect(lock.release()).resolves.toBeUndefined();
  });
});
