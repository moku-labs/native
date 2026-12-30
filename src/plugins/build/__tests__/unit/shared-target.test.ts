import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AcquireInput, BuildLock } from "../../build-lock";
import {
  ANDROID_PACKAGES,
  cacheDirOf,
  createHarness,
  createProjectDir,
  createRepo,
  createSandbox,
  createSeams,
  createWorktree,
  type Harness,
  RUSTC,
  type Sandbox,
  toolchainDirOf
} from "./shared-fixtures";

/** The fake builds here write no app; the check has its own tests, and build.test.ts wires it. */
vi.mock("../../web-files", () => ({
  checkAndroidWebFiles: async () => {},
  checkIosWebFiles: async () => {}
}));

/** What the lock wrapper below records, and the failure it adds to `release`. */
const lockSpy = vi.hoisted(() => ({
  acquired: [] as string[],
  releaseFailure: undefined as Error | undefined
}));

// The real lock, wrapped: every acquire is recorded, and a release can be made to throw after it ran.
vi.mock("../../build-lock", async importOriginal => {
  const actual = await importOriginal<typeof import("../../build-lock")>();
  return {
    ...actual,
    acquireBuildLock: async (input: AcquireInput): Promise<BuildLock> => {
      lockSpy.acquired.push(input.lockDirectory);
      const lock = await actual.acquireBuildLock(input);
      return {
        release: async () => {
          await lock.release();
          if (lockSpy.releaseFailure !== undefined) throw lockSpy.releaseFailure;
        }
      };
    }
  };
});

/** The Cargo.lock of a copy's generated project. */
const lockOf = (projectDir: string): string => path.join(projectDir, "src-tauri", "Cargo.lock");

/** The two shell-side packages of an android build, the ones that embed a copy's JS. */
const SHELL_AND_PURCHASES = ["tauri-plugin-moku-shell", "tauri-plugin-moku-purchases"];

/** Writes `<directory>/.cargo/<name>` and returns its path. */
const writeConfig = async (
  directory: string,
  name: "config.toml" | "config",
  text: string
): Promise<string> => {
  const file = path.join(directory, ".cargo", name);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text, "utf8");
  return file;
};

describe("shared Rust cache", () => {
  let sandbox: Sandbox;
  let harness: Harness;
  let copyA: string;
  let copyB: string;
  let cacheDir: string;
  /** The default toolchain's directory: `<cacheDir>/toolchains/<key of RUSTC>`. */
  let keyDir: string;

  /** Reads a JSON file of the default toolchain's directory. */
  const readCache = async (file: string): Promise<Record<string, unknown>> =>
    JSON.parse(await readFile(path.join(keyDir, file), "utf8")) as Record<string, unknown>;

  /** A cache that has compiled before (valid stamp, a target), but has no owner record. */
  const plantCompiledCache = async (): Promise<void> => {
    await mkdir(path.join(keyDir, "target", "release"), { recursive: true });
    await writeFile(
      path.join(keyDir, "cache.json"),
      JSON.stringify({ format: 1, rustc: RUSTC }),
      "utf8"
    );
  };

  /** Plants a file inside the cached target so a wipe is visible. */
  const plantMarker = async (directory: string = keyDir): Promise<string> => {
    const marker = path.join(directory, "target", "marker");
    await mkdir(path.dirname(marker), { recursive: true });
    await writeFile(marker, "compiled", "utf8");
    return marker;
  };

  /** Plants the pre-toolchain layout: target, stamp and owners right in the cache directory. */
  const plantLegacy = async (rustc: string): Promise<void> => {
    await plantMarker(cacheDir);
    await writeFile(
      path.join(cacheDir, "cache.json"),
      JSON.stringify({ format: 1, rustc }),
      "utf8"
    );
    await writeFile(
      path.join(cacheDir, "owners.json"),
      JSON.stringify(Object.fromEntries(ANDROID_PACKAGES.map(pkg => [pkg, copyA]))),
      "utf8"
    );
  };

  /** The value of one key of a cache JSON file. */
  const cacheValue = async (file: string, key: string): Promise<unknown> => {
    const content = await readCache(file);
    return content[key];
  };

  beforeEach(async () => {
    lockSpy.acquired.length = 0;
    lockSpy.releaseFailure = undefined;
    sandbox = await createSandbox();
    harness = createHarness(sandbox);
    const main = await createRepo(sandbox, "memory_missing");
    copyA = await createProjectDir(await createWorktree(sandbox, main, "copy-a", "relative"));
    copyB = await createProjectDir(await createWorktree(sandbox, main, "copy-b", "absolute"));
    cacheDir = cacheDirOf(sandbox, copyA);
    keyDir = toolchainDirOf(cacheDir);
  });

  afterEach(async () => {
    await sandbox.dispose();
  });

  describe("the decision (B1)", () => {
    it("ios/android in a git repo: tauri.build env carries MOKU_NATIVE_PROFILE and CARGO_TARGET_DIR=<cacheRoot>/<key>/toolchains/<rustc key>/target (bug: the build compiles into the copy's own target)", async () => {
      await harness.build({ projectDir: copyA, target: "android" });

      expect(harness.buildEnvs).toEqual([
        { MOKU_NATIVE_PROFILE: "store", CARGO_TARGET_DIR: path.join(keyDir, "target") }
      ]);
      expect(path.relative(cacheDir, keyDir)).toMatch(/^toolchains\/[0-9a-f]{12}$/);
      expect(path.relative(sandbox.cacheRoot, cacheDir)).toMatch(/^memory-missing-[0-9a-f]{12}$/);
      expect(harness.log.info).toHaveBeenCalledWith("build:shared-target", { cacheDir });
    });

    it("a CARGO_TARGET_DIR of the person's own wins: env unchanged, no cache, no cargo, no rustc (bug: the opt-out is ignored)", async () => {
      harness.environment.set("CARGO_TARGET_DIR", "/my/own/target");

      await harness.build({ projectDir: copyA, target: "android" });

      expect(harness.buildEnvs).toEqual([{ MOKU_NATIVE_PROFILE: "store" }]);
      expect(harness.calls).toEqual(["build"]);
      expect(existsSync(sandbox.cacheRoot)).toBe(false);
      expect(harness.log.info).toHaveBeenCalledWith("build:shared-target", {
        fallback: "CARGO_TARGET_DIR"
      });
    });

    it.each([
      "CARGO_TARGET_DIR",
      "CARGO_BUILD_TARGET_DIR"
    ])("an EMPTY %s is no choice at all", async name => {
      harness.environment.set(name, "");

      await harness.build({ projectDir: copyA, target: "android" });

      expect(harness.buildEnvs[0]).toHaveProperty("CARGO_TARGET_DIR");
    });

    it("R4-3: a CARGO_BUILD_TARGET_DIR of the person's own wins too (bug: our CARGO_TARGET_DIR silently overrides cargo's other spelling of the same choice)", async () => {
      harness.environment.set("CARGO_BUILD_TARGET_DIR", "/my/own/target");

      await harness.build({ projectDir: copyA, target: "android" });

      expect(harness.buildEnvs).toEqual([{ MOKU_NATIVE_PROFILE: "store" }]);
      expect(harness.calls).toEqual(["build"]);
      expect(existsSync(sandbox.cacheRoot)).toBe(false);
      expect(harness.log.info).toHaveBeenCalledWith("build:shared-target", {
        fallback: "CARGO_BUILD_TARGET_DIR"
      });
    });

    describe("R4-3: `[build] target-dir` in a cargo config file is the person's choice", () => {
      it("in .cargo/config.toml of an ancestor of the project (the checkout) → fallback (bug: cargo is told two target dirs and ours wins over the person's)", async () => {
        const file = await writeConfig(
          path.dirname(path.dirname(copyA)),
          "config.toml",
          '[build]\ntarget-dir = "/my/own/target"\n'
        );

        await harness.build({ projectDir: copyA, target: "android" });

        expect(harness.buildEnvs).toEqual([{ MOKU_NATIVE_PROFILE: "store" }]);
        expect(harness.calls).toEqual(["build"]);
        expect(existsSync(sandbox.cacheRoot)).toBe(false);
        expect(harness.log.info).toHaveBeenCalledWith("build:shared-target", {
          fallback: `target-dir in ${file}`
        });
      });

      it("in .cargo/config (no extension) of src-tauri, as a dotted key → fallback", async () => {
        const file = await writeConfig(
          path.join(copyA, "src-tauri"),
          "config",
          'build.target-dir = "/my/own/target"\n'
        );

        await harness.build({ projectDir: copyA, target: "android" });

        expect(harness.buildEnvs).toEqual([{ MOKU_NATIVE_PROFILE: "store" }]);
        expect(harness.calls).toEqual(["build"]);
        expect(existsSync(sandbox.cacheRoot)).toBe(false);
        expect(harness.log.info).toHaveBeenCalledWith("build:shared-target", {
          fallback: `target-dir in ${file}`
        });
      });

      it("in $CARGO_HOME/config.toml → fallback (bug: a global target-dir is ignored)", async () => {
        const cargoHome = path.join(sandbox.root, "cargo-home");
        harness.environment.set("CARGO_HOME", cargoHome);
        const file = path.join(cargoHome, "config.toml");
        await mkdir(cargoHome, { recursive: true });
        await writeFile(file, '[build]\njobs = 4\ntarget-dir = "/t"\n', "utf8");

        await harness.build({ projectDir: copyA, target: "android" });

        expect(harness.buildEnvs).toEqual([{ MOKU_NATIVE_PROFILE: "store" }]);
        expect(harness.calls).toEqual(["build"]);
        expect(existsSync(sandbox.cacheRoot)).toBe(false);
        expect(harness.log.info).toHaveBeenCalledWith("build:shared-target", {
          fallback: `target-dir in ${file}`
        });
      });

      it("in ~/.cargo/config when CARGO_HOME is unset → fallback", async () => {
        const file = path.join(sandbox.home, ".cargo", "config");
        await writeConfig(sandbox.home, "config", '[build]\ntarget-dir = "/t"\n');

        await harness.build({ projectDir: copyA, target: "android" });

        expect(harness.buildEnvs).toEqual([{ MOKU_NATIVE_PROFILE: "store" }]);
        expect(harness.calls).toEqual(["build"]);
        expect(existsSync(sandbox.cacheRoot)).toBe(false);
        expect(harness.log.info).toHaveBeenCalledWith("build:shared-target", {
          fallback: `target-dir in ${file}`
        });
      });

      it("a config without a build target-dir keeps the shared cache (bug: any cargo config turns the cache off)", async () => {
        await writeConfig(
          path.dirname(path.dirname(copyA)),
          "config.toml",
          '[build]\ntarget = "aarch64-linux-android"\n# target-dir = "/old"\n[env]\ntarget-dir = "/not-cargo"\n'
        );

        await harness.build({ projectDir: copyA, target: "android" });

        expect(harness.buildEnvs[0]).toHaveProperty("CARGO_TARGET_DIR");
      });
    });

    it("a desktop target is untouched (bug: desktop bundles live under target/release and would vanish from the copy)", async () => {
      await harness.build({ projectDir: copyA, target: "macos" });

      expect(harness.buildEnvs).toEqual([{ MOKU_NATIVE_PROFILE: "store" }]);
      expect(harness.calls).toEqual(["build"]);
      expect(harness.log.debug).toHaveBeenCalledWith("build:shared-target:off", {
        reason: "desktop"
      });
    });

    it("no git above the project directory: unchanged (bug: a temp project dir writes into a shared cache)", async () => {
      const lonely = path.join(sandbox.root, "lonely");
      await mkdir(lonely);

      await harness.build({ projectDir: lonely, target: "ios" });

      expect(harness.buildEnvs).toEqual([{ MOKU_NATIVE_PROFILE: "store" }]);
      expect(harness.calls).toEqual(["build"]);
      expect(harness.log.debug).toHaveBeenCalledWith("build:shared-target:off", {
        reason: "no-git"
      });
    });

    it("a platform without a cache root: unchanged", async () => {
      await harness.build({
        projectDir: copyA,
        target: "android",
        seams: createSeams(sandbox, { cacheRoot: undefined })
      });

      expect(harness.buildEnvs).toEqual([{ MOKU_NATIVE_PROFILE: "store" }]);
      expect(harness.log.debug).toHaveBeenCalledWith("build:shared-target:off", {
        reason: "platform"
      });
    });
  });

  describe("the owner map (B5): a copy never ships another copy's JS", () => {
    it("first build into an empty cache: no cargo clean, owners written for every local package (bug: a needless full rebuild)", async () => {
      await harness.build({ projectDir: copyA, target: "android" });

      expect(harness.cleans).toEqual([]);
      expect(await readCache("owners.json")).toEqual({
        "memory-missing": copyA,
        "tauri-plugin-moku-shell": copyA,
        "tauri-plugin-moku-purchases": copyA
      });
    });

    it("copy A then copy B: cargo clean of exactly the app, the shell and purchases, for the host and the android triple (bug: B ships A's JS; or cleaning tauri = full rebuild)", async () => {
      await harness.build({ projectDir: copyA, target: "android" });

      await harness.build({ projectDir: copyB, target: "android" });

      expect(harness.cleans).toEqual([
        { copy: "copy-b", triple: undefined, packages: [...ANDROID_PACKAGES] },
        { copy: "copy-b", triple: "aarch64-linux-android", packages: [...ANDROID_PACKAGES] }
      ]);
      expect(await cacheValue("owners.json", "tauri-plugin-moku-shell")).toBe(copyB);
    });

    it("copy B again: nothing is foreign, no cargo clean (bug: every repeat build is a full rebuild)", async () => {
      await harness.build({ projectDir: copyA, target: "android" });
      await harness.build({ projectDir: copyB, target: "android" });
      const cleansBefore = harness.cleans.length;

      await harness.build({ projectDir: copyB, target: "android" });

      expect(harness.cleans).toHaveLength(cleansBefore);
    });

    it("A android → B ios → B android: ios cleans the app only, the later android build still cleans the shell and purchases A built (bug: the shell's old JS survives a detour through ios)", async () => {
      await harness.build({ projectDir: copyA, target: "android" });

      await harness.build({ projectDir: copyB, target: "ios" });
      expect(harness.cleans).toEqual([
        { copy: "copy-b", triple: undefined, packages: ["memory-missing"] },
        { copy: "copy-b", triple: "aarch64-linux-android", packages: ["memory-missing"] }
      ]);
      expect(await readCache("owners.json")).toEqual({
        "memory-missing": copyB,
        "tauri-plugin-moku-shell": copyA,
        "tauri-plugin-moku-purchases": copyA
      });

      harness.cleans.length = 0;
      await harness.build({ projectDir: copyB, target: "android" });

      expect(harness.cleans.map(clean => clean.triple)).toEqual([
        undefined,
        "aarch64-apple-ios",
        "aarch64-linux-android"
      ]);
      for (const clean of harness.cleans) expect(clean.packages).toEqual(SHELL_AND_PURCHASES);
    });

    it("tauri.build throws after the clean: the owners already name this copy (bug: the next copy trusts a half-built slot)", async () => {
      await harness.build({ projectDir: copyA, target: "android" });
      harness.onBuild.run = async () => {
        throw new Error("[native] gradle exploded");
      };

      await expect(harness.build({ projectDir: copyB, target: "android" })).rejects.toThrow(
        "gradle exploded"
      );

      expect(harness.cleans).not.toHaveLength(0);
      expect(Object.values(await readCache("owners.json"))).toEqual([copyB, copyB, copyB]);
    });

    it("a cargo clean that fails fails the build and leaves the owners as they were (bug: ownership claimed over output that was never cleaned)", async () => {
      await harness.build({ projectDir: copyA, target: "android" });
      harness.cleanFailure.error = new Error("[native] cargo clean failed");

      await expect(harness.build({ projectDir: copyB, target: "android" })).rejects.toThrow(
        "cargo clean failed"
      );

      expect(Object.values(await readCache("owners.json"))).toEqual([copyA, copyA, copyA]);
      expect(harness.buildEnvs).toHaveLength(1);
    });

    it("a target with no owner record at all counts every package as foreign", async () => {
      await plantCompiledCache();

      await harness.build({ projectDir: copyA, target: "android" });

      expect(harness.cleans[0]?.packages).toEqual([...ANDROID_PACKAGES]);
    });

    it("an unreadable owner map is read as empty, not as a crash", async () => {
      await plantCompiledCache();
      await writeFile(path.join(keyDir, "owners.json"), '["not", "a", "map"]', "utf8");

      await harness.build({ projectDir: copyA, target: "android" });

      expect(harness.cleans).not.toHaveLength(0);
      expect(await cacheValue("owners.json", "memory-missing")).toBe(copyA);
    });

    it("owner entries of another shape are dropped when the map is rewritten", async () => {
      await plantCompiledCache();
      await writeFile(
        path.join(keyDir, "owners.json"),
        JSON.stringify({ "memory-missing": copyA, "tauri-plugin-moku-shell": 42 }),
        "utf8"
      );

      await harness.build({ projectDir: copyA, target: "android" });

      // the shell had no valid owner → cleaned; the app was ours → not named
      expect(harness.cleans[0]?.packages).toEqual(SHELL_AND_PURCHASES);
    });
  });

  describe("the cache directory tag (B5)", () => {
    /** What cargo itself writes into a target directory it created. */
    const CARGO_TAG =
      "Signature: 8a477f597d28d172789f06886806bc55\n# This file is a cache directory tag created by cargo.\n# For information about cache directory tags see https://bford.info/cachedir/\n";

    it("copy A then B into a target cargo did not create: CACHEDIR.TAG exists when the first cargo clean runs (bug: real cargo refuses the clean and the phone build fails)", async () => {
      const tagFile = path.join(keyDir, "target", "CACHEDIR.TAG");
      await harness.build({ projectDir: copyA, target: "android" });
      expect(existsSync(tagFile)).toBe(false);
      const seenAtClean: (string | undefined)[] = [];
      harness.onClean.run = async () => {
        seenAtClean.push(existsSync(tagFile) ? await readFile(tagFile, "utf8") : undefined);
      };

      await harness.build({ projectDir: copyB, target: "android" });

      expect(seenAtClean).toHaveLength(2);
      expect(seenAtClean[0]).toBe(CARGO_TAG);
      expect(seenAtClean[0]?.startsWith("Signature: 8a477f597d28d172789f06886806bc55")).toBe(true);
    });

    it("a tag that is already there is left byte-identical (bug: cargo's own tag is overwritten)", async () => {
      await harness.build({ projectDir: copyA, target: "android" });
      const tagFile = path.join(keyDir, "target", "CACHEDIR.TAG");
      await writeFile(tagFile, "Signature: 8a477f597d28d172789f06886806bc55\n# mine\n", "utf8");

      await harness.build({ projectDir: copyB, target: "android" });

      expect(harness.cleans).not.toHaveLength(0);
      expect(await readFile(tagFile, "utf8")).toBe(
        "Signature: 8a477f597d28d172789f06886806bc55\n# mine\n"
      );
    });

    it("no clean needed: no tag is written (bug: the cache is touched when nothing runs)", async () => {
      await harness.build({ projectDir: copyA, target: "android" });
      await harness.build({ projectDir: copyA, target: "android" });

      expect(harness.cleans).toEqual([]);
      expect(existsSync(path.join(keyDir, "target", "CACHEDIR.TAG"))).toBe(false);
    });
  });

  describe("the toolchain stamp (B4) and the toolchain key (R4-5)", () => {
    /** One day in milliseconds. */
    const DAY = 24 * 60 * 60 * 1000;

    it("the first build writes the stamp with its last use and reports no reset (bug: no lastUsed, the pruning removes a cache in use)", async () => {
      const now = 1_800_000_000_000;

      await harness.build({
        projectDir: copyA,
        target: "android",
        seams: createSeams(sandbox, { now: () => now })
      });

      expect(await readCache("cache.json")).toEqual({ format: 1, rustc: RUSTC, lastUsed: now });
      expect(harness.progress).toEqual([]);
    });

    it("two toolchains do not wipe each other: each builds into its own toolchains/<key> (bug: copies with different rust-toolchain.toml rebuild from scratch on every switch)", async () => {
      await harness.build({ projectDir: copyA, target: "android" });
      const marker = await plantMarker();
      const newer = "rustc 1.92.0 (new)";
      harness.toolchain.rustc = newer;

      await harness.build({ projectDir: copyB, target: "android" });
      harness.toolchain.rustc = RUSTC;
      await harness.build({ projectDir: copyA, target: "android" });

      expect(harness.buildEnvs[1]).toEqual({
        MOKU_NATIVE_PROFILE: "store",
        CARGO_TARGET_DIR: path.join(toolchainDirOf(cacheDir, newer), "target")
      });
      expect(existsSync(marker)).toBe(true);
      expect(harness.progress).toEqual([]);
      expect(await readCache("cache.json")).toMatchObject({ format: 1, rustc: RUSTC });
    });

    it("a toolchain directory whose stamp names another rustc is still reset — the safety net inside one key (bug: output of another compiler is reused)", async () => {
      await harness.build({ projectDir: copyA, target: "android" });
      const marker = await plantMarker();
      await writeFile(
        path.join(keyDir, "cache.json"),
        JSON.stringify({ format: 1, rustc: "rustc 0.0.0 (other)", lastUsed: 1 }),
        "utf8"
      );

      await harness.build({ projectDir: copyB, target: "android" });

      expect(existsSync(marker)).toBe(false);
      expect(harness.progress).toEqual(["shared Rust cache reset (toolchain changed)"]);
      expect(await readCache("cache.json")).toMatchObject({ format: 1, rustc: RUSTC });
      // Owners were wiped with the target, so nothing is cleaned in a target that is gone.
      expect(harness.cleans).toEqual([]);
      expect(await cacheValue("owners.json", "memory-missing")).toBe(copyB);
    });

    it("another stamp format is a reset too", async () => {
      await mkdir(path.join(keyDir, "target"), { recursive: true });
      await writeFile(
        path.join(keyDir, "cache.json"),
        JSON.stringify({ format: 99, rustc: RUSTC }),
        "utf8"
      );
      const marker = await plantMarker();

      await harness.build({ projectDir: copyA, target: "android" });

      expect(existsSync(marker)).toBe(false);
      expect(await readCache("cache.json")).toMatchObject({ format: 1, rustc: RUSTC });
    });

    it("the same rustc keeps the cache (bug: every build starts from scratch)", async () => {
      await harness.build({ projectDir: copyA, target: "android" });
      const marker = await plantMarker();

      await harness.build({ projectDir: copyB, target: "android" });

      expect(existsSync(marker)).toBe(true);
      expect(harness.progress).toEqual([]);
    });

    it("rustc cannot be probed: the build goes to toolchains/unknown, the known toolchain's cache and stamp stay as they are (bug: a missing rustc wipes a good cache)", async () => {
      await harness.build({ projectDir: copyA, target: "android" });
      const marker = await plantMarker();
      const stamp = await readCache("cache.json");
      harness.toolchain.rustc = undefined;

      await harness.build({ projectDir: copyB, target: "android" });

      expect(existsSync(marker)).toBe(true);
      expect(await readCache("cache.json")).toEqual(stamp);
      expect(harness.buildEnvs[1]?.CARGO_TARGET_DIR).toBe(
        path.join(cacheDir, "toolchains", "unknown", "target")
      );
    });

    it("under the lock, a sibling toolchain unused for more than 14 days is removed; one used 13 days ago and one without a stamp stay (bug: every rustup update leaves gigabytes behind forever)", async () => {
      const now = 1_800_000_000_000;
      const stale = toolchainDirOf(cacheDir, "rustc 1.80.0");
      const recent = toolchainDirOf(cacheDir, "rustc 1.85.0");
      const unstamped = path.join(cacheDir, "toolchains", "unstamped");
      for (const [directory, rustc, age] of [
        [stale, "rustc 1.80.0", 15 * DAY],
        [recent, "rustc 1.85.0", 13 * DAY]
      ] as const) {
        await plantMarker(directory);
        await writeFile(
          path.join(directory, "cache.json"),
          JSON.stringify({ format: 1, rustc, lastUsed: now - age }),
          "utf8"
        );
      }
      await plantMarker(unstamped);

      await harness.build({
        projectDir: copyA,
        target: "android",
        seams: createSeams(sandbox, { now: () => now })
      });

      expect(existsSync(stale)).toBe(false);
      expect(existsSync(path.join(recent, "target", "marker"))).toBe(true);
      expect(existsSync(path.join(unstamped, "target", "marker"))).toBe(true);
    });

    it("the pruning stays inside <cacheDir>/toolchains: a sibling that is a symlink to elsewhere is left, and what it points at is untouched (bug: housekeeping deletes a foreign tree)", async () => {
      const now = 1_800_000_000_000;
      const outside = path.join(sandbox.root, "outside-toolchain");
      const marker = await plantMarker(outside);
      await writeFile(
        path.join(outside, "cache.json"),
        JSON.stringify({ format: 1, rustc: "rustc 1.80.0", lastUsed: now - 30 * DAY }),
        "utf8"
      );
      const link = path.join(cacheDir, "toolchains", "0123456789ab");
      await mkdir(path.dirname(link), { recursive: true });
      await symlink(outside, link);

      await harness.build({
        projectDir: copyA,
        target: "android",
        seams: createSeams(sandbox, { now: () => now })
      });

      expect(existsSync(link)).toBe(true);
      expect(await readFile(marker, "utf8")).toBe("compiled");
    });

    describe("a legacy <cacheDir>/target from before the toolchain key", () => {
      it("made by the same rustc is moved into its toolchain directory with its owners (bug: the upgrade throws a warm cache away, or every crate is cleaned)", async () => {
        await plantLegacy(RUSTC);

        await harness.build({ projectDir: copyA, target: "android" });

        expect(await readFile(path.join(keyDir, "target", "marker"), "utf8")).toBe("compiled");
        expect(harness.cleans).toEqual([]);
        expect(harness.progress).toEqual([]);
        for (const legacy of ["target", "cache.json", "owners.json"]) {
          expect(existsSync(path.join(cacheDir, legacy))).toBe(false);
        }
      });

      it("made by another rustc is removed (bug: a dead cache of gigabytes stays forever)", async () => {
        await plantLegacy("rustc 1.80.0 (old)");

        await harness.build({ projectDir: copyA, target: "android" });

        expect(existsSync(path.join(keyDir, "target", "marker"))).toBe(false);
        expect(harness.progress).toEqual(["shared Rust cache reset (toolchain changed)"]);
        for (const legacy of ["target", "cache.json", "owners.json"]) {
          expect(existsSync(path.join(cacheDir, legacy))).toBe(false);
        }
      });

      it("with a rustc that cannot be probed it is left as it is (bug: an unprobeable rustc wipes a good cache)", async () => {
        await plantLegacy(RUSTC);
        harness.toolchain.rustc = undefined;

        await harness.build({ projectDir: copyA, target: "android" });

        expect(existsSync(path.join(cacheDir, "target", "marker"))).toBe(true);
        expect(existsSync(path.join(cacheDir, "cache.json"))).toBe(true);
      });
    });

    it("a <key> that is a symlink out of the cache root is refused and nothing outside is wiped (bug: the reset deletes a foreign tree)", async () => {
      const elsewhere = path.join(sandbox.root, "elsewhere");
      const precious = path.join(elsewhere, "target", "precious");
      await mkdir(path.dirname(precious), { recursive: true });
      await writeFile(precious, "keep me", "utf8");
      await mkdir(sandbox.cacheRoot, { recursive: true });
      await symlink(elsewhere, cacheDir);

      await expect(harness.build({ projectDir: copyA, target: "android" })).rejects.toThrow(
        `[native] Refusing to reset the shared Rust cache at "${cacheDir}".\n  It is not inside "${sandbox.cacheRoot}".`
      );

      expect(await readFile(precious, "utf8")).toBe("keep me");
      expect(harness.calls).not.toContain("build");
      // Refused before the lock: nothing ran, and nothing was ever created outside the root.
      expect(lockSpy.acquired).toEqual([]);
      expect(harness.calls).toEqual([]);
      const outside = await readdir(elsewhere, { recursive: true });
      expect(outside.toSorted()).toEqual(["target", path.join("target", "precious")]);
    });
  });

  describe("the lock around a build (B3, B7)", () => {
    it("the lock is held while tauri.build runs, the stamp and the clean come first, and the lock is gone after (bug: two builds in one cache)", async () => {
      const lockDir = path.join(cacheDir, "build.lock");
      const seen: boolean[] = [];
      harness.onBuild.run = async () => {
        seen.push(existsSync(lockDir));
      };

      await harness.build({ projectDir: copyA, target: "android" });

      expect(seen).toEqual([true]);
      expect(existsSync(lockDir)).toBe(false);
      expect(harness.calls).toEqual(["rustcVersion", "getLocalCrates", "build"]);
    });

    it("abort: tauri.build throws → the lock directory is gone (bug: one failed build blocks the next)", async () => {
      harness.onBuild.run = async () => {
        throw new Error("[native] boom");
      };

      await expect(harness.build({ projectDir: copyA, target: "android" })).rejects.toThrow("boom");

      expect(existsSync(path.join(cacheDir, "build.lock"))).toBe(false);
    });

    it("a lock left by a dead pid is taken by the next build, without a wait message", async () => {
      const lockDir = path.join(cacheDir, "build.lock");
      await mkdir(lockDir, { recursive: true });
      await writeFile(
        path.join(lockDir, "owner.json"),
        JSON.stringify({
          pid: 999,
          hostname: "test-host",
          projectDir: copyB,
          startedAt: Date.now()
        }),
        "utf8"
      );

      await harness.build({
        projectDir: copyA,
        target: "android",
        seams: createSeams(sandbox, { isAlive: pid => pid !== 999 })
      });

      expect(harness.progress).toEqual([]);
      expect(harness.buildEnvs).toHaveLength(1);
    });

    it("a live build in another copy: compile progress and an info log say who is waited for, and the build proceeds after release", async () => {
      const lockDir = path.join(cacheDir, "build.lock");
      await mkdir(lockDir, { recursive: true });
      await writeFile(
        path.join(lockDir, "owner.json"),
        JSON.stringify({
          pid: 777,
          hostname: "test-host",
          projectDir: copyB,
          startedAt: Date.now()
        }),
        "utf8"
      );
      let sleeps = 0;
      const sleep = async () => {
        sleeps += 1;
        if (sleeps === 2) await rm(lockDir, { recursive: true });
      };

      await harness.build({
        projectDir: copyA,
        target: "android",
        seams: createSeams(sandbox, { sleep })
      });

      const message = `waiting for the build in ${copyB} (pid 777)`;
      expect(harness.progress).toEqual([message]);
      expect(harness.log.info).toHaveBeenCalledWith(message);
      expect(harness.buildEnvs).toHaveLength(1);
    });

    it("a release that throws after a FAILED build is a warn, and the build's own error is what surfaces (bug: a lock hiccup hides why the build failed)", async () => {
      harness.onBuild.run = async () => {
        throw new Error("[native] gradle exploded");
      };
      lockSpy.releaseFailure = new Error("EACCES: permission denied, rmdir build.lock");

      await expect(harness.build({ projectDir: copyA, target: "android" })).rejects.toThrow(
        "gradle exploded"
      );

      expect(harness.log.warn).toHaveBeenCalledWith("build:shared-target:lock-release", {
        lockDirectory: path.join(cacheDir, "build.lock"),
        reason: "EACCES: permission denied, rmdir build.lock"
      });
    });

    it("a release that throws after a PASSING build is a warn, not a failed build (bug: a finished build reported as failed)", async () => {
      lockSpy.releaseFailure = new Error("EACCES: permission denied, rmdir build.lock");

      await harness.build({ projectDir: copyA, target: "android" });

      expect(harness.buildEnvs).toHaveLength(1);
      expect(harness.log.warn).toHaveBeenCalledWith(
        "build:shared-target:lock-release",
        expect.objectContaining({ reason: "EACCES: permission denied, rmdir build.lock" })
      );
    });
  });

  describe("the shared Cargo.lock (B6)", () => {
    it("a copy without a Cargo.lock starts from the cached one (bug: crates.io versions drift between copies, extra compiles)", async () => {
      await mkdir(cacheDir, { recursive: true });
      await writeFile(path.join(cacheDir, "Cargo.lock"), "cached lock", "utf8");
      let seenByCargo = "";
      harness.onBuild.run = async () => {
        seenByCargo = await readFile(lockOf(copyA), "utf8");
      };

      await harness.build({ projectDir: copyA, target: "android" });

      expect(seenByCargo).toBe("cached lock");
    });

    it("the seed comes before the owner clean: a cargo clean that writes a fresh Cargo.lock into a copy without one does not beat the cached lock (bug: cargo clean -p resolves anew and the shared lock is never used)", async () => {
      await harness.build({ projectDir: copyA, target: "android" });
      await writeFile(path.join(cacheDir, "Cargo.lock"), "cached lock", "utf8");
      harness.onClean.run = async ({ manifestPath }) => {
        const fresh = path.join(path.dirname(manifestPath), "Cargo.lock");
        if (!existsSync(fresh)) await writeFile(fresh, "resolved by cargo clean", "utf8");
      };
      let seenByCargo = "";
      harness.onBuild.run = async () => {
        seenByCargo = await readFile(lockOf(copyB), "utf8");
      };

      await harness.build({ projectDir: copyB, target: "android" });

      expect(harness.cleans).not.toHaveLength(0);
      expect(seenByCargo).toBe("cached lock");
    });

    it("a copy with its own Cargo.lock keeps it, and its lock is what gets saved (bug: the cache overwrites a copy's lock)", async () => {
      await mkdir(cacheDir, { recursive: true });
      await writeFile(path.join(cacheDir, "Cargo.lock"), "cached lock", "utf8");
      await writeFile(lockOf(copyA), "own lock", "utf8");

      await harness.build({ projectDir: copyA, target: "android" });

      expect(await readFile(lockOf(copyA), "utf8")).toBe("own lock");
      expect(await readFile(path.join(cacheDir, "Cargo.lock"), "utf8")).toBe("own lock");
    });

    it("after a successful build the copy's lock is saved for the next copy", async () => {
      harness.onBuild.run = async () => {
        await writeFile(lockOf(copyA), "written by cargo", "utf8");
      };

      await harness.build({ projectDir: copyA, target: "android" });

      expect(await readFile(path.join(cacheDir, "Cargo.lock"), "utf8")).toBe("written by cargo");
    });

    it("a failed build saves nothing (bug: a lock of a broken resolve poisons the next copy)", async () => {
      harness.onBuild.run = async () => {
        await writeFile(lockOf(copyA), "half resolved", "utf8");
        throw new Error("[native] failed");
      };

      await expect(harness.build({ projectDir: copyA, target: "android" })).rejects.toThrow();

      expect(existsSync(path.join(cacheDir, "Cargo.lock"))).toBe(false);
    });

    it("a copy that fails (seed or save) is logged at warn and the build goes on (bug: an optimisation fails the build)", async () => {
      await mkdir(cacheDir, { recursive: true });
      await writeFile(path.join(cacheDir, "Cargo.lock"), "cached lock", "utf8");
      await rm(path.join(copyA, "src-tauri"), { recursive: true });

      await harness.build({ projectDir: copyA, target: "android" });

      expect(harness.buildEnvs).toHaveLength(1);
      const directions = harness.log.warn.mock.calls.map(
        call => (call[1] as { direction: string }).direction
      );
      expect(directions).toEqual(["seed", "save"]);
    });
  });
});
