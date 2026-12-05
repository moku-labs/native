import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parseProcessStart, realBuildSeams } from "../../seams";
import type { BuildContext } from "../../types";

/** A context whose env is a spy: seams only ever read `ctx.env`. */
function ctxWithEnv(get: (key: string) => string | undefined): BuildContext {
  return { env: { get } } as unknown as BuildContext;
}

describe("parseProcessStart (R4-1: ps -o lstart=, read in UTC)", () => {
  it.each([
    ["Sat Dec  5 18:02:45 2026\n", Date.UTC(2026, 11, 5, 18, 2, 45)],
    ["Mon Jan 12 07:00:09 2026", Date.UTC(2026, 0, 12, 7, 0, 9)]
  ])("%j → its epoch milliseconds (bug: a misread month or day calls a live pid reused)", (text, expected) => {
    expect(parseProcessStart(text)).toBe(expected);
  });

  it.each([
    "",
    "garbage",
    "Sam Dez  5 18:02:45 2026"
  ])("%j → undefined (bug: a localised or empty answer is read as a start time)", text => {
    expect(parseProcessStart(text)).toBeUndefined();
  });
});

describe("realBuildSeams (B8)", () => {
  it("reads ctx.env only when the cache root is asked for (bug: every desktop build touches the environment)", () => {
    const get = vi.fn((_key: string): string | undefined => undefined);

    const seams = realBuildSeams(ctxWithEnv(get));
    expect(get).not.toHaveBeenCalled();

    const { cacheRoot } = seams.sharedTarget;
    expect(cacheRoot === undefined || path.isAbsolute(cacheRoot)).toBe(true);
    expect(get).toHaveBeenCalledExactlyOnceWith("XDG_CACHE_HOME");
  });

  it("isAlive: this process is alive, a pid that does not exist is not", () => {
    const { isAlive } = realBuildSeams(ctxWithEnv(() => undefined)).sharedTarget;

    expect(isAlive(process.pid)).toBe(true);
    // Above any real pid ceiling: kill(pid, 0) answers ESRCH.
    expect(isAlive(2_147_483_000)).toBe(false);
  });

  it("isAlive: a process of another user (EPERM) counts as alive (bug: a live build's lock is taken)", () => {
    const { isAlive } = realBuildSeams(ctxWithEnv(() => undefined)).sharedTarget;
    const kill = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    });

    try {
      expect(isAlive(1)).toBe(true);
    } finally {
      kill.mockRestore();
    }
  });

  it("isAlive: a probe that fails for any other reason counts as alive (bug: an odd errno frees a live build's lock)", () => {
    const { isAlive } = realBuildSeams(ctxWithEnv(() => undefined)).sharedTarget;
    const kill = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("invalid"), { code: "EINVAL" });
    });

    try {
      expect(isAlive(1)).toBe(true);
    } finally {
      kill.mockRestore();
    }
  });

  it("processStartedAt: this process's start, read from ps, within a few seconds of what node knows (bug: a misread start makes every live lock look reused, and it is taken)", async () => {
    const { processStartedAt } = realBuildSeams(ctxWithEnv(() => undefined)).sharedTarget;
    const known = Date.now() - process.uptime() * 1000;

    const started = await processStartedAt(process.pid);

    expect(started).toBeDefined();
    expect(Math.abs((started ?? 0) - known)).toBeLessThan(5000);
  });

  it("processStartedAt: a pid that does not exist → undefined, never a throw", async () => {
    const { processStartedAt } = realBuildSeams(ctxWithEnv(() => undefined)).sharedTarget;

    await expect(processStartedAt(2_147_483_000)).resolves.toBeUndefined();
  });

  it("carries this process's pid, the 2 s poll, a real clock, the host name and a working sleep", async () => {
    const { sharedTarget } = realBuildSeams(ctxWithEnv(() => undefined));
    await expect(sharedTarget.sleep(1)).resolves.toBeUndefined();
    expect(sharedTarget.hostname().length).toBeGreaterThan(0);

    expect(sharedTarget.pid).toBe(process.pid);
    expect(sharedTarget.pollMs).toBe(2000);
    expect(Math.abs(sharedTarget.now() - Date.now())).toBeLessThan(1000);
  });
});
