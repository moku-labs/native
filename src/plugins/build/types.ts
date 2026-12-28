/**
 * @file build plugin — type definitions.
 */

import type { EnvApi, LogApi } from "@moku-labs/common";
import type { PluginCtx } from "@moku-labs/core";
import type {
  BuildFlavor,
  BuildProfile,
  Events,
  Config as GlobalConfig,
  NativePhase,
  Target
} from "../../config";
import type { Api as ProjectApi } from "../project/types";
import type { Api as TauriApi } from "../tauri/types";

/** One pipeline phase's measured duration, in execution order. */
export type PhaseTiming = { phase: NativePhase; durationMs: number };

/** Result of one target's full pipeline pass — `phases` always carries all six entries. */
export type BuildResult = {
  target: Target;
  /** `<outDir>/<target>` for a store or dev build, `<outDir>/<target>-debug` for a debug one. */
  outPath: string;
  artifacts: readonly string[];
  durationMs: number;
  phases: readonly PhaseTiming[];
  /** The profile the artifacts were built in — the same value `native:complete` carries. */
  profile: BuildProfile;
};

/**
 * Options for a prepare pass: the target, and `debug` for the debug profile (Android, iOS).
 * It takes no `dev` on purpose: a dev build is only ever a full `run`.
 *
 * @example
 * ```ts
 * const opts: PrepareOptions = { target: "ios", debug: true };
 * ```
 */
export type PrepareOptions = { target: Target; debug?: boolean | undefined };

/**
 * Options for one target's pipeline pass. Platform-specific flags are ignored elsewhere.
 *
 * @example
 * ```ts
 * const opts: RunOptions = { target: "android", aab: true, dev: true };
 * ```
 */
export type RunOptions = BuildFlavor & { target: Target };

/** Options for a sequential multi-target pass (default targets: `ctx.global.targets`). */
export type RunAllOptions = BuildFlavor & { targets?: readonly Target[] | undefined };

/**
 * Resolves a path to the comparable form containment is measured in — real path, symlinks
 * followed, case folded. Always `project.resolveDerivedPath`: the project plugin owns that
 * rule, and the collect guard must answer exactly what the clean guard answers.
 */
export type PathResolver = (target: string) => string;

/**
 * The dependency API slices the pipeline calls, resolved ONCE in `createBuildApi` and
 * threaded through every phase — `Pick` rather than the whole `Api`, so the exact
 * cross-plugin surface build depends on (D-007) is readable in one place. The one exception is
 * `ios-web-files.ts`, which imports the iOS web folder's path constants from `../project/layout`.
 */
export type BuildDeps = {
  readonly project: Pick<
    ProjectApi,
    | "generate"
    | "getBundleLayout"
    | "getCompleteness"
    | "setAsideStaleTree"
    | "patchMobile"
    | "clearMobileBuildOutput"
    | "ensureIconSource"
    | "resolveDerivedPath"
    | "patchMobileIcons"
    | "detectPageAgent"
    | "checkShellLinked"
    | "getLocalCrates"
  >;
  readonly tauri: Pick<
    TauriApi,
    "build" | "mobileInit" | "icon" | "getRunner" | "cargoClean" | "rustcVersion"
  >;
};

/**
 * The filesystem facts the game-key walk and the shared target need, injectable so the key
 * is a pure function over plain strings and a test describes a repository layout without
 * a real one.
 */
export type GitProbe = {
  /** Whether a directory entry (file, directory or link) exists at `target`. */
  hasEntry(target: string): boolean;
  /** Whether `target` is a directory. */
  isDirectory(target: string): boolean;
  /** The text content of `target`, or `undefined` when it is absent or unreadable. */
  readText(target: string): string | undefined;
  /** The real path of `target` (symlinks followed); `target` itself when it cannot be resolved. */
  realpath(target: string): string;
};

/**
 * Everything impure the shared Rust cache touches, behind one seam: where the cache lives,
 * the git facts, process liveness, the clock and the wait. Tests pass fakes; the real ones are
 * {@link BuildSeams} from `realBuildSeams`.
 */
export type SharedTargetSeams = {
  /** The cache root for this platform, or `undefined` where the shared cache is not used. */
  readonly cacheRoot: string | undefined;
  /** The user's home directory — the game-key walk stops before it. */
  readonly home: string;
  /** The git probe the game-key walk reads. */
  readonly fs: GitProbe;
  /** Whether a process with this pid is running (a permission-denied probe counts as alive). */
  isAlive(pid: number): boolean;
  /**
   * When the process with this pid started, in epoch milliseconds, or `undefined` when that
   * cannot be told. A live pid whose start differs from the one a lock recorded was reused.
   */
  processStartedAt(pid: number): Promise<number | undefined>;
  /** The wall clock, in milliseconds since the epoch (lock ages are measured with it). */
  now(): number;
  /** Waits `ms` milliseconds (the lock poll interval). */
  sleep(ms: number): Promise<void>;
  /** The machine's host name, recorded in a lock's owner for the person reading it. */
  hostname(): string;
  /** This process's pid. */
  readonly pid: number;
  /** The lock poll interval in milliseconds. */
  readonly pollMs: number;
};

/** The seams the build plugin's impure parts go through; the third argument of `createBuildApi`. */
export type BuildSeams = { readonly sharedTarget: SharedTargetSeams };

/** Public API of the build plugin — the per-target pipeline orchestrator. */
export type Api = {
  /**
   * Brings the generated project to a buildable state — scaffold, codegen, icons — and stops
   * there, in the store profile or, with `debug`, the debug one. `dev` calls it before
   * handing the tree to `tauri dev`, so a dev session never compiles a stale tree.
   *
   * @param opts - The target to prepare, and `debug` for the debug profile.
   * @returns Nothing; the tree under `projectDir` is ready for the build verb.
   * @throws {Error} `[native] --debug builds Android and iOS only for now (asked for <target>).`
   *   when `debug` is set for any target but android and ios — before any phase runs.
   * @example
   * ```ts
   * // A consumer prepares the debug tree of the phone build to open it in Android Studio: the
   * // shell crate is generated and the debug patches are applied, nothing is compiled.
   * await app.build.prepare({ target: "android", debug: true });
   * ```
   */
  prepare(opts: PrepareOptions): Promise<void>;
  /**
   * Runs the full `scaffold → codegen → icons → compile → bundle → collect` pipeline for one
   * target, emitting `native:phase` per phase and `native:complete` on success. A store build
   * whose page carries the editor agent is refused after the compile, before anything is
   * collected; a debug build is delivered into `<outDir>/<target>-debug`, beside the store one.
   * A dev build is the store build with the agent allowed: same signing, same delivery.
   *
   * @param opts - The target plus the platform flags (`simulator`, `aab`, `debug`, `dev`).
   * @returns The completed pipeline's result.
   * @throws {Error} The first failing phase's error; before any phase,
   *   `[native] --debug builds Android and iOS only …` for `debug` on another target and
   *   `[native] debug and dev cannot be combined.` for both flags together.
   * @example
   * ```ts
   * // A debug build for the phone, installed beside the store app.
   * const result = await app.build.run({ target: "android", debug: true });
   * // result.outPath === "dist-native/android-debug", result.profile === "debug"
   *
   * // The bundle a tester gets from the Play track, its page carrying the editor agent.
   * const test = await app.build.run({ target: "android", aab: true, dev: true });
   * // test.outPath === "dist-native/android", test.profile === "dev"
   * ```
   */
  run(opts: RunOptions): Promise<BuildResult>;
  /**
   * Runs the pipeline sequentially for every target in `opts.targets` (default: the configured
   * `targets`), stopping at the first failing target. With `debug`, every target is checked up
   * front and the whole run is refused when one is neither android nor ios; `debug` and `dev`
   * together are refused up front too — nothing is half-built.
   *
   * @param opts - The targets plus the platform flags threaded into every run.
   * @returns Every completed target's result, in target order.
   * @throws {Error} The up-front refusals, or whatever the first failing target's pipeline throws.
   * @example
   * ```ts
   * // targets: ["android"] in the app config
   * const [phone] = await app.build.runAll({ debug: true });
   * // phone.profile === "debug", phone.outPath === "dist-native/android-debug"
   *
   * // The test app of both phones in one pass, each in the dev profile.
   * const results = await app.build.runAll({ targets: ["android", "ios"], dev: true });
   * // results.map(result => result.profile) is ["dev", "dev"]
   * ```
   */
  runAll(opts?: RunAllOptions): Promise<readonly BuildResult[]>;
};

/**
 * Domain context for the build plugin's pipeline: core's `PluginCtx` (build declares no
 * config and no state, and emits the framework's own `Events`) plus `global` and the `log`
 * and `env` core APIs (MC2, MC3). No `require`: the two dependency APIs are resolved once at the wiring
 * point by the real `ctx.require` and travel as {@link BuildDeps}.
 */
export type BuildContext = PluginCtx<Record<string, never>, Record<string, never>, Events> & {
  readonly global: Readonly<GlobalConfig>;
  readonly log: LogApi;
  /** The resolved environment (`CARGO_TARGET_DIR` opt-out, `XDG_CACHE_HOME`) — MC3. */
  readonly env: EnvApi;
};
