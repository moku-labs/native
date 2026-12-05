/**
 * Shared fixtures of the shared-Rust-cache tests: fake git repositories on disk, fake seams
 * (cache root, home, clock, process table) and a build harness whose "cargo" is a recorded
 * `cargoClean` and whose `tauri build` only writes the directories cargo would. No Rust, no real
 * cache root.
 */
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { vi } from "vitest";
import type { Target } from "../../../../config";
import { bundleLayout } from "../../../project/layout";
import { comparableRealPath } from "../../../project/paths";
import type { BuildOptions, RunResult } from "../../../tauri/types";
import { runCompileAndBundle } from "../../compile";
import { realGitProbe } from "../../seams";
import { gameOf } from "../../shared-target";
import type { BuildContext, BuildDeps, BuildSeams, SharedTargetSeams } from "../../types";

/** The default `rustc -V` line of the fake toolchain. */
export const RUSTC = "rustc 1.91.0 (f8297e351 2025-10-28)";

/** The package names a generated android project has: the app, the shell and purchases. */
export const ANDROID_PACKAGES = [
  "memory-missing",
  "tauri-plugin-moku-shell",
  "tauri-plugin-moku-purchases"
] as const;

/** The package names a generated ios project has in this fixture: the app only. */
export const IOS_PACKAGES = ["memory-missing"] as const;

/** A disposable directory tree: where repositories, the cache root and the fake home live. */
export type Sandbox = {
  /** The temp root every other path is under. */
  root: string;
  /** The fake cache root (`<root>/cache`). */
  cacheRoot: string;
  /** The fake home directory (`<root>/home`). */
  home: string;
  /** Removes the whole tree. */
  dispose(): Promise<void>;
};

/**
 * Creates a sandbox with a cache root and a home directory.
 *
 * @returns The sandbox.
 */
export async function createSandbox(): Promise<Sandbox> {
  // realpath: macOS's tmpdir is a symlink, and the key hashes real paths.
  const root = comparableRealPath(
    await mkdtemp(path.join(tmpdir(), "moku-native-shared-")),
    "linux"
  );
  const cacheRoot = path.join(root, "cache");
  const home = path.join(root, "home");
  await mkdir(home, { recursive: true });
  return { root, cacheRoot, home, dispose: () => rm(root, { recursive: true, force: true }) };
}

/**
 * Creates a main checkout: `<root>/<name>/.git/` as a directory.
 *
 * @param sandbox - The sandbox.
 * @param name - The checkout's folder name.
 * @returns The checkout directory.
 */
export async function createRepo(sandbox: Sandbox, name: string): Promise<string> {
  const repo = path.join(sandbox.root, name);
  await mkdir(path.join(repo, ".git"), { recursive: true });
  return repo;
}

/**
 * Creates a linked worktree of `repo`: `<root>/<name>/.git` is a FILE naming
 * `<repo>/.git/worktrees/<name>`, whose `commondir` points back at `<repo>/.git`.
 *
 * @param sandbox - The sandbox.
 * @param repo - The main checkout.
 * @param name - The worktree's folder name.
 * @param commondir - Whether the `commondir` file is relative (git's own) or absolute.
 * @returns The worktree directory.
 */
export async function createWorktree(
  sandbox: Sandbox,
  repo: string,
  name: string,
  commondir: "relative" | "absolute"
): Promise<string> {
  const worktree = path.join(sandbox.root, name);
  const gitDirectory = path.join(repo, ".git", "worktrees", name);
  await mkdir(gitDirectory, { recursive: true });
  await mkdir(worktree, { recursive: true });
  await writeFile(path.join(worktree, ".git"), `gitdir: ${gitDirectory}\n`, "utf8");
  const pointer = commondir === "relative" ? "../.." : path.join(repo, ".git");
  await writeFile(path.join(gitDirectory, "commondir"), `${pointer}\n`, "utf8");
  return worktree;
}

/**
 * Names the generated project directory inside a checkout, creating its `src-tauri`.
 *
 * @param checkout - The checkout directory.
 * @returns The project directory (`<checkout>/.moku/tauri`).
 */
export async function createProjectDir(checkout: string): Promise<string> {
  const projectDir = path.join(checkout, ".moku", "tauri");
  await mkdir(path.join(projectDir, "src-tauri"), { recursive: true });
  return projectDir;
}

/** What a test overrides in the fake seams. */
export type SeamOverrides = Partial<Omit<SharedTargetSeams, "fs">>;

/**
 * Builds fake seams over the real git probe: the sandbox's cache root and home, every pid alive,
 * the real clock, an instant sleep.
 *
 * @param sandbox - The sandbox.
 * @param overrides - Seam members to replace.
 * @returns The seams.
 */
export function createSeams(sandbox: Sandbox, overrides: SeamOverrides = {}): BuildSeams {
  return {
    sharedTarget: {
      cacheRoot: sandbox.cacheRoot,
      home: sandbox.home,
      fs: realGitProbe,
      isAlive: () => true,
      processStartedAt: async () => undefined,
      now: () => Date.now(),
      sleep: async () => {},
      hostname: () => "test-host",
      pid: 4242,
      pollMs: 1,
      ...overrides
    }
  };
}

/**
 * Computes the cache directory a project directory belongs to, the way the build does.
 *
 * @param sandbox - The sandbox.
 * @param projectDir - A project directory inside a checkout.
 * @returns `<cacheRoot>/<key>`.
 */
export function cacheDirOf(sandbox: Sandbox, projectDir: string): string {
  const game = gameOf(projectDir, realGitProbe, sandbox.home);
  if (game === undefined) throw new Error("fixture: no game key");
  return path.join(sandbox.cacheRoot, game.key);
}

/**
 * Computes the directory of one toolchain inside a game's cache, the way the build does:
 * `<cacheDir>/toolchains/<first 12 hex of sha256 of the rustc -V line>`.
 *
 * @param cacheDir - The game's cache directory.
 * @param rustc - The `rustc -V` line (default: the fixture's toolchain).
 * @returns The toolchain directory.
 */
export function toolchainDirOf(cacheDir: string, rustc: string = RUSTC): string {
  const key = createHash("sha256").update(rustc).digest("hex").slice(0, 12);
  return path.join(cacheDir, "toolchains", key);
}

/** The recorded cargo and tauri calls of a harness. */
export type Harness = {
  /** Runs one `runCompileAndBundle` for a copy. */
  build(options: BuildInput): Promise<void>;
  /** Every `tauri.cargoClean` call, with the copy it was made for. */
  cleans: { copy: string; triple: string | undefined; packages: readonly string[] }[];
  /** Every `tauri.build` call's env, in order. */
  buildEnvs: (Record<string, string> | undefined)[];
  /** Every `native:phase` progress detail, in order. */
  progress: string[];
  /** The log spies (`info`, `warn`, `debug`). */
  log: Record<"info" | "warn" | "debug", ReturnType<typeof vi.fn>>;
  /** What `rustc -V` says now; change it to simulate a toolchain update. */
  toolchain: { rustc: string | undefined };
  /** What `tauri.build` does after cargo "ran"; replace it to throw. */
  onBuild: { run: (opts: BuildOptions) => Promise<void> };
  /** What the environment holds (`CARGO_TARGET_DIR` opt-out, ...). */
  environment: Map<string, string>;
  /** Names of the dependency calls the build made, in order (`rustcVersion`, `getLocalCrates`, ...). */
  calls: string[];
  /** Set to make every `cargoClean` throw this error. */
  cleanFailure: { error: Error | undefined };
  /** What a recorded `cargoClean` does on disk; replace it to act like real cargo. */
  onClean: { run: (opts: { manifestPath: string }) => Promise<void> };
};

/** One build of the harness. */
export type BuildInput = {
  /** The copy's project directory. */
  projectDir: string;
  target: Target;
  /** The local packages `project.getLocalCrates` reports; default per target. */
  packages?: readonly string[];
  /** The seams for this build (default: {@link createSeams}). */
  seams?: BuildSeams;
};

/**
 * Creates a harness whose cargo is fake: `tauri.build` creates the output directories real cargo
 * would (`<CARGO_TARGET_DIR>/release` and the target's triple directory), `cargoClean` is recorded.
 *
 * @param sandbox - The sandbox.
 * @returns The harness.
 */
export function createHarness(sandbox: Sandbox): Harness {
  const cleans: Harness["cleans"] = [];
  const buildEnvs: Harness["buildEnvs"] = [];
  const progress: string[] = [];
  const environment = new Map<string, string>();
  const calls: string[] = [];
  const cleanFailure: Harness["cleanFailure"] = { error: undefined };
  const toolchain: Harness["toolchain"] = { rustc: RUSTC };
  const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
  const triples: Partial<Record<Target, string>> = {
    android: "aarch64-linux-android",
    ios: "aarch64-apple-ios"
  };
  const ok: RunResult = { code: 0, stdout: "", stderr: "", durationMs: 1 };
  const onClean: Harness["onClean"] = { run: async () => {} };

  const onBuild: Harness["onBuild"] = {
    run: async opts => {
      const targetDir = opts.env?.CARGO_TARGET_DIR;
      if (targetDir === undefined) return;
      const triple = triples[opts.target];
      await mkdir(path.join(targetDir, "release"), { recursive: true });
      if (triple !== undefined)
        await mkdir(path.join(targetDir, triple, "release"), { recursive: true });
    }
  };

  const build = async (input: BuildInput): Promise<void> => {
    const { projectDir, target } = input;
    const copy = path.basename(path.dirname(path.dirname(projectDir)));
    const packages = input.packages ?? (target === "android" ? ANDROID_PACKAGES : IOS_PACKAGES);

    const ctx = {
      global: {
        app: { name: "Memory Missing", identifier: "com.example.memory" },
        web: {
          build: "bun run build",
          devCommand: "bun run dev",
          devUrl: "https://x",
          dist: "dist"
        },
        system: [],
        capabilities: {},
        targets: [target],
        projectDir,
        outDir: "dist-native",
        signing: {}
      },
      log: {
        ...log,
        error: vi.fn(),
        trace: vi.fn(() => []),
        expect: vi.fn(),
        addSink: vi.fn(),
        reset: vi.fn(),
        clearSinks: vi.fn()
      },
      env: {
        get: (key: string) => environment.get(key),
        require: vi.fn(),
        has: (key: string) => environment.has(key),
        getPublic: () => ({}),
        getPublicMap: () => new Map<string, string>()
      },
      config: {},
      state: {},
      emit: (_event: string, payload: { status: string; detail?: string }) => {
        if (payload.status === "progress" && payload.detail !== undefined)
          progress.push(payload.detail);
      }
    } as unknown as BuildContext;

    const deps = {
      project: {
        getBundleLayout: (opts: { target: Target }) => bundleLayout(opts.target),
        clearMobileBuildOutput: async () => ({ removed: [] as readonly string[] }),
        resolveDerivedPath: (candidate: string) => comparableRealPath(candidate),
        detectPageAgent: async () => ({ agent: false }),
        checkShellLinked: async () => {},
        getLocalCrates: async () => {
          calls.push("getLocalCrates");
          return {
            manifestPath: path.join(projectDir, "src-tauri", "Cargo.toml"),
            packages
          };
        }
      },
      tauri: {
        build: async (opts: BuildOptions) => {
          calls.push("build");
          buildEnvs.push(opts.env);
          await onBuild.run(opts);
          return ok;
        },
        cargoClean: async (opts: {
          manifestPath: string;
          packages: readonly string[];
          triple?: string | undefined;
        }) => {
          calls.push("cargoClean");
          if (cleanFailure.error !== undefined) throw cleanFailure.error;
          cleans.push({ copy, triple: opts.triple, packages: opts.packages });
          await onClean.run(opts);
          return ok;
        },
        rustcVersion: async () => {
          calls.push("rustcVersion");
          return toolchain.rustc;
        }
      }
    } as unknown as BuildDeps;

    await runCompileAndBundle(ctx, deps, { target }, input.seams ?? createSeams(sandbox));
  };

  return {
    build,
    cleans,
    buildEnvs,
    progress,
    log,
    toolchain,
    onBuild,
    environment,
    calls,
    cleanFailure,
    onClean
  };
}
