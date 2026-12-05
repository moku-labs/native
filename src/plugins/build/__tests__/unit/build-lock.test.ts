import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { acquireBuildLock, type BuildLock, type LockOwner, type LockStep } from "../../build-lock";
import { createSandbox, createSeams, type Sandbox } from "./shared-fixtures";

/** A 12 hour ceiling plus a minute, in milliseconds. */
const OVER_TWELVE_HOURS = 12 * 60 * 60 * 1000 + 60_000;

/** A promise the test opens by hand, to hold one acquirer at a critical moment. */
type Gate = { promise: Promise<void>; open(): void };

/** Does nothing: a gate's opener before its promise exists. */
const noop = (): void => {};

/** Creates a closed {@link Gate}. */
const gate = (): Gate => {
  let open = noop;
  const promise = new Promise<void>(resolve => {
    open = resolve;
  });
  return { promise, open };
};

/** One macrotask: lets every other acquirer's pending filesystem work run. */
const tick = (): Promise<void> => new Promise<void>(resolve => setImmediate(resolve));

/** Polls an acquirer may spend before the test calls it stuck (a self-wait spins forever). */
const SPIN_LIMIT = 2000;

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

  /** The takeover lock beside the lock. */
  const takeoverDir = (): string => `${lockDir}.takeover`;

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

  it("R4-1: a DEAD pid recorded under another host name is stale at once (bug: macOS renamed the host with the network and a crashed build blocked the next one for 12 h)", async () => {
    await plantLock(owner({ hostname: "old-wifi-name", pid: 999 }));
    const sleep = vi.fn(async () => {});

    await acquire({ isAlive: pid => pid !== 999, sleep });

    expect(waits).toEqual([]);
    expect(sleep).not.toHaveBeenCalled();
    expect(await holderPid()).toBe(4242);
  });

  describe("a reused pid (R4-1): the holder's process start time", () => {
    const recordedStart = 1_700_000_000_000;

    it("an alive pid whose process started more than 5 s off the recorded start is stale (bug: a reused pid keeps a dead build's lock for 12 h)", async () => {
      await plantLock(owner({ processStartedAt: recordedStart }));
      const processStartedAt = vi.fn(async () => recordedStart + 60_000);
      const sleep = vi.fn(async () => {});

      await acquire({ processStartedAt, sleep });

      expect(waits).toEqual([]);
      expect(sleep).not.toHaveBeenCalled();
      expect(await holderPid()).toBe(4242);
      expect(processStartedAt).toHaveBeenCalledWith(777);
    });

    /** What `ps` answers for the holder's pid. */
    type StartProbe = () => Promise<number | undefined>;
    const cases: [string, StartProbe, boolean][] = [
      ["matches within 5 s", async () => recordedStart + 3000, true],
      ["cannot be told", async () => undefined, true],
      ["is far off but owner.json has no recorded start (an older build)", async () => 1, false]
    ];

    it.each(
      cases
    )("an alive pid whose start %s: waits (bug: a live build's lock is taken)", async (_label, processStartedAt, recorded) => {
      await plantLock(owner(recorded ? { processStartedAt: recordedStart } : {}));
      let sleeps = 0;
      const sleep = async () => {
        sleeps += 1;
        await rm(lockDir, { recursive: true });
      };

      await acquire({ processStartedAt, sleep });

      expect(waits).toEqual(["waiting for the build in /games/a (pid 777)"]);
      expect(sleeps).toBe(1);
    });

    it("the lock records this process's own start time (bug: nothing to compare, a reused pid is never noticed)", async () => {
      const processStartedAt = vi.fn(async (pid: number) => (pid === 4242 ? 123_456 : undefined));

      await acquire({ processStartedAt });

      expect(await readOwnerFile()).toMatchObject({ pid: 4242, processStartedAt: 123_456 });
    });
  });

  it("R4-1: past 60 min of waiting on a live holder, the acquire throws naming the copy, the pid and the lock to delete (bug: a wedged build hangs every later build forever)", async () => {
    let now = 1_700_000_000_000;
    await plantLock(owner({ startedAt: now }));
    let sleeps = 0;
    const sleep = async () => {
      sleeps += 1;
      now += 25 * 60 * 1000;
    };

    await expect(acquire({ now: () => now, sleep })).rejects.toThrow(
      `[native] Waited 60 min for the shared Rust cache, held by copy "/games/a" (pid 777).\n  If no build is running, delete "${lockDir}" and build again.`
    );
    expect(sleeps).toBe(3);
    expect(await holderPid()).toBe(777);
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

  it("takeover race: another build takes the dead holder's lock between the judgement and the takeover → exactly one holder, the loser leaves the live lock untouched and waits (bug: both builds believe they hold it)", async () => {
    await plantLock(owner({ pid: 999 }));
    const rival = owner({ pid: 555, projectDir: "/games/rival", startedAt: Date.now() });
    const seen: string[] = [];
    let raced = false;
    // The judgement asks isAlive(999); right then the rival wins the takeover and re-creates the lock.
    const isAlive = (pid: number) => {
      if (pid === 999 && !raced) {
        raced = true;
        const dead = `${lockDir}.rival-moved`;
        // synchronous swap, as the rival's takeover + mkdir + write would be, observed by the loser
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
  describe("races between acquirers (B3 revision 3: no live lock is ever moved or removed by anyone but its owner)", () => {
    /** One concurrent acquirer: its pid and project, what it was told to wait for, its lock. */
    type Racer = {
      waits: string[];
      lock: Promise<BuildLock>;
      /** Set once `lock` resolved. */
      held: { value: boolean };
    };

    /**
     * Starts an acquirer with its own pid. Every pid but 999 is alive. Its sleep is one macrotask
     * and gives up after {@link SPIN_LIMIT} polls, so a build waiting on itself fails the test.
     */
    const racer = (input: {
      pid: number;
      projectDir: string;
      probe?: (step: LockStep) => Promise<void>;
      onWait?: () => void;
      onSleep?: () => void;
    }): Racer => {
      const waits: string[] = [];
      const held = { value: false };
      let polls = 0;
      const lock = acquireBuildLock({
        lockDirectory: lockDir,
        projectDir: input.projectDir,
        seams: createSeams(sandbox, {
          pid: input.pid,
          isAlive: pid => pid !== 999,
          sleep: async () => {
            polls += 1;
            if (polls > SPIN_LIMIT) throw new Error(`pid ${input.pid} is stuck waiting`);
            input.onSleep?.();
            await tick();
          }
        }).sharedTarget,
        onWait: message => {
          waits.push(message);
          input.onWait?.();
        },
        ...(input.probe === undefined ? {} : { probe: input.probe })
      });
      lock.then(
        () => {
          held.value = true;
        },
        () => {}
      );
      return { waits, lock, held };
    };

    it.each([
      ["between its mkdir and its owner.json write", "created"],
      ["between its owner.json write and the re-read", "written"]
    ] as const)("two takers of one dead lock, the second acting %s of the first: exactly one holder, no self-wait, no ENOENT (bug: the winner waits 12 h on its own lock, or the compile phase fails on a raw ENOENT)", async (_label, moment: LockStep) => {
      await plantLock(owner({ pid: 999 }));
      const qJudged = gate();
      const qGo = gate();
      const qActing = gate();
      const pMoved = gate();
      const qWaiting = gate();
      let qStale = false;
      let pPaused = false;

      // Q judges the dead lock stale, then stands still.
      const q = racer({
        pid: 200,
        projectDir: "/games/q",
        probe: async step => {
          if (step === "stale" && !qStale) {
            qStale = true;
            qJudged.open();
            await qGo.promise;
          }
          if (step === "reread") {
            qActing.open();
            await pMoved.promise;
          }
        },
        onWait: () => qWaiting.open()
      });
      await qJudged.promise;

      // P takes the dead lock; at `moment` Q runs its takeover against P's fresh lock.
      const p = racer({
        pid: 100,
        projectDir: "/games/p",
        probe: async step => {
          if (step === moment && !pPaused) {
            pPaused = true;
            qGo.open();
            await qActing.promise;
          }
          if (step === "contended" && pPaused) {
            pMoved.open();
            await qWaiting.promise;
          }
        }
      });
      p.lock.finally(() => pMoved.open()).catch(() => {});

      const pLock = await p.lock;
      await qWaiting.promise;

      expect(p.waits).toEqual([]);
      expect(await holderPid()).toBe(100);
      expect(q.held.value).toBe(false);
      expect(q.waits).toEqual(["waiting for the build in /games/p (pid 100)"]);

      await pLock.release();
      const qLock = await q.lock;
      expect(await holderPid()).toBe(200);
      expect(existsSync(takeoverDir())).toBe(false);
      await qLock.release();
    });

    it("three acquirers: a taker that judged a dead lock stale never moves or removes the LIVE lock A took meanwhile, and C never writes into it (bug: two holders = two builds in one target = foreign JS)", async () => {
      await plantLock(owner({ pid: 999 }));
      const qJudged = gate();
      const qGo = gate();
      const qActing = gate();
      const cActed = gate();
      const qWaiting = gate();
      const violations: string[] = [];
      let aRecord = "";
      let aHolding = false;
      let qStale = false;

      /** While A holds, its owner.json must be there, byte for byte. */
      const checkA = async (): Promise<void> => {
        if (!aHolding) return;
        const text = await readFile(path.join(lockDir, "owner.json"), "utf8").catch(() => "gone");
        if (text !== aRecord) violations.push(text);
      };

      const q = racer({
        pid: 200,
        projectDir: "/games/q",
        probe: async step => {
          if (step === "stale" && !qStale) {
            qStale = true;
            qJudged.open();
            await qGo.promise;
          }
          if (step === "reread") {
            qActing.open();
            await cActed.promise;
          }
        },
        onWait: () => qWaiting.open(),
        onSleep: () => void checkA()
      });
      await qJudged.promise;

      // A takes the dead lock and holds it.
      const aLock = await racer({ pid: 100, projectDir: "/games/a" }).lock;
      aRecord = await readFile(path.join(lockDir, "owner.json"), "utf8");
      aHolding = true;

      // Q goes for the takeover it judged earlier; at its critical moment C arrives.
      qGo.open();
      await qActing.promise;
      const c = racer({
        pid: 300,
        projectDir: "/games/c",
        probe: async step => {
          if (step === "created") {
            cActed.open();
            await qWaiting.promise;
          }
        },
        onWait: () => cActed.open(),
        onSleep: () => void checkA()
      });
      await qWaiting.promise;
      for (let index = 0; index < 20; index += 1) await tick();
      await checkA();

      expect(violations).toEqual([]);
      expect(q.held.value).toBe(false);
      expect(c.held.value).toBe(false);
      expect(q.waits).toEqual(["waiting for the build in /games/a (pid 100)"]);
      expect(c.waits).toEqual(["waiting for the build in /games/a (pid 100)"]);

      aHolding = false;
      await aLock.release();
      const first = await Promise.race([q.lock, c.lock]);
      const firstPid = await holderPid();
      expect([q.held.value, c.held.value].filter(Boolean)).toHaveLength(1);
      await first.release();
      const second = await (firstPid === 200 ? c.lock : q.lock);
      expect(await holderPid()).toBe(firstPid === 200 ? 300 : 200);
      await second.release();
      expect(existsSync(takeoverDir())).toBe(false);
    });

    it("R4-2 A/B/C: B judged A's ownerless lock stale, C took it and re-created the lock fresh before B's takeover → B leaves C's lock alone and waits, exactly one holder (bug: B removes the lock C is about to own)", async () => {
      // A died between its mkdir and its owner.json: an ownerless lock past the grace minute.
      await plantLock(undefined);
      const longAgo = new Date(Date.now() - 120_000);
      await utimes(lockDir, longAgo, longAgo);
      const bJudged = gate();
      const bGo = gate();
      const cCreated = gate();
      const cGo = gate();
      const bWaiting = gate();
      let bStale = false;
      let cPaused = false;

      const b = racer({
        pid: 200,
        projectDir: "/games/b-racer",
        probe: async step => {
          if (step === "stale" && !bStale) {
            bStale = true;
            bJudged.open();
            await bGo.promise;
          }
        },
        onWait: () => bWaiting.open()
      });
      await bJudged.promise;

      // C takes A's dead lock itself and stands between its mkdir and its owner.json write.
      const c = racer({
        pid: 300,
        projectDir: "/games/c",
        probe: async step => {
          if (step === "created" && !cPaused) {
            cPaused = true;
            cCreated.open();
            await cGo.promise;
          }
        }
      });
      await cCreated.promise;

      // Now B runs the takeover it judged before C came.
      bGo.open();
      await Promise.race([bWaiting.promise, b.lock]);

      expect(b.held.value).toBe(false);
      expect(existsSync(lockDir)).toBe(true);
      expect(existsSync(path.join(lockDir, "owner.json"))).toBe(false);
      expect(b.waits).toEqual([`waiting for another build (lock ${lockDir})`]);

      cGo.open();
      const cLock = await c.lock;
      expect(await holderPid()).toBe(300);
      expect(b.held.value).toBe(false);

      await cLock.release();
      const bLock = await b.lock;
      expect(await holderPid()).toBe(200);
      expect(existsSync(takeoverDir())).toBe(false);
      await bLock.release();
    });

    it("two acquires of ONE process in the same millisecond: the second waits for the first, only the nonce tells them apart (bug: same pid and start time, both believe they hold)", async () => {
      const now = 1_700_000_000_000;
      const first = await acquire({ now: () => now });
      let sleeps = 0;
      const sleep = async () => {
        sleeps += 1;
        await first.release();
      };

      await acquire({ now: () => now, sleep });

      expect(waits).toEqual(["waiting for the build in /games/b (pid 4242)"]);
      expect(sleeps).toBe(1);
      expect(await holderPid()).toBe(4242);
    });

    it("an owner.json already in the directory it just created is someone else's: contended, never overwritten (bug: a late write takes another creator's lock)", async () => {
      let created = false;
      const seen: string[] = [];
      const probe = async (step: LockStep): Promise<void> => {
        if (step !== "created" || created) return;
        created = true;
        await writeFile(
          path.join(lockDir, "owner.json"),
          JSON.stringify(owner({ pid: 555, projectDir: "/games/rival" })),
          "utf8"
        );
      };
      const sleep = async () => {
        seen.push(await holderProject());
        await rm(lockDir, { recursive: true });
      };

      await acquireBuildLock({
        lockDirectory: lockDir,
        projectDir: "/games/b",
        seams: createSeams(sandbox, { sleep }).sharedTarget,
        onWait: message => waits.push(message),
        probe
      });

      expect(seen).toEqual(["/games/rival"]);
      expect(waits).toEqual(["waiting for the build in /games/rival (pid 555)"]);
      expect(await holderPid()).toBe(4242);
    });

    it("its fresh lock directory removed before owner.json is written: contended and retried, no ENOENT (bug: a raw ENOENT fails the compile phase)", async () => {
      let created = false;
      const probe = async (step: LockStep): Promise<void> => {
        if (step !== "created" || created) return;
        created = true;
        await rm(lockDir, { recursive: true });
      };

      await acquireBuildLock({
        lockDirectory: lockDir,
        projectDir: "/games/b",
        seams: createSeams(sandbox).sharedTarget,
        onWait: message => waits.push(message),
        probe
      });

      expect(await holderPid()).toBe(4242);
      expect(waits).toEqual([]);
    });

    it("a takeover lock left by a dead taker (older than 60 s) is cleared and the dead lock is taken (bug: one crashed taker blocks every build forever)", async () => {
      const now = 1_700_000_000_000;
      await plantLock(owner({ pid: 999, startedAt: now - 1000 }));
      await mkdir(takeoverDir());
      await utimes(takeoverDir(), new Date(now - 120_000), new Date(now - 120_000));
      const sleep = vi.fn(async () => {});

      await acquire({ isAlive: () => false, now: () => now, sleep });

      expect(await holderPid()).toBe(4242);
      expect(existsSync(takeoverDir())).toBe(false);
      expect(sleep).not.toHaveBeenCalled();
    });

    it("a young takeover lock is another taker at work: left alone, one poll waited, then the dead lock is taken (bug: two takers at once)", async () => {
      const now = 1_700_000_000_000;
      await plantLock(owner({ pid: 999, startedAt: now - 1000 }));
      await mkdir(takeoverDir());
      await utimes(takeoverDir(), new Date(now - 5000), new Date(now - 5000));
      const seen: boolean[] = [];
      const sleep = async () => {
        seen.push(existsSync(takeoverDir()));
        await rm(takeoverDir(), { recursive: true });
      };

      await acquire({ isAlive: () => false, now: () => now, sleep });

      expect(seen).toEqual([true]);
      expect(await holderPid()).toBe(4242);
    });
  });
});
