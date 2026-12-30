import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  BuildProfile,
  Config as GlobalConfig,
  NativeCompleteEvent,
  NativePhaseEvent,
  Target,
  TauriRunner
} from "../../../../config";
import { PHASE_ORDER } from "../../../../config";
import { projectPlugin } from "../../../project";
import { bundleLayout } from "../../../project/layout";
import { comparableRealPath } from "../../../project/paths";
import type { CompletenessResult, PageAgentResult, StaleTree } from "../../../project/types";
import { tauriPlugin } from "../../../tauri";
import type { BuildOptions, RunResult, Api as TauriApi } from "../../../tauri/types";
import { createBuildApi } from "../../api";
import { bundleRoot, collectArtifacts } from "../../collect";
import { runCompileAndBundle } from "../../compile";
import { ICON_SOURCE_STAMP_FILE, runIcons } from "../../icons";
import { runCodegen, runPipeline, runPrepare, runScaffold } from "../../pipeline";
import { realBuildSeams } from "../../seams";
import type { BuildContext, BuildDeps } from "../../types";
import { checkAndroidWebFiles, checkIosWebFiles } from "../../web-files";
import { cacheDirOf, createSandbox, createSeams, type Sandbox } from "./shared-fixtures";

/** The fake builds here write no app; the check has its own tests, and build.test.ts wires it. */
vi.mock("../../web-files", () => ({
  checkAndroidWebFiles: vi.fn(async () => {}),
  checkIosWebFiles: vi.fn(async () => {})
}));

// A spy that calls through: the fixtures stay real, and a test can read what collect was handed.
vi.mock(import("../../collect"), async importOriginal => {
  const actual = await importOriginal();
  return { ...actual, collectArtifacts: vi.fn(actual.collectArtifacts) };
});

// R4-6: every build of this file that passes no seams gets fakes (temp cache root, no git), never
// the real ~/Library/Caches/moku-native. Tests of the cache itself pass `createSeams(sandbox)`.
vi.mock(import("../../seams"), async importOriginal => {
  const actual = await importOriginal();
  const { fakeBuildSeams } = await import("../fake-seams");
  return { ...actual, realBuildSeams: fakeBuildSeams };
});

/** The resolved runner pair the tauri mock hands to `project.patchMobile`. */
const RUNNER: TauriRunner = { nodePath: "/usr/bin/node", tauriJsPath: "/cli/tauri.js" };

/** The options `tauri.cargoClean` takes. */
type CargoCleanOptions = Parameters<TauriApi["cargoClean"]>[0];

/** A successful one-shot verb result. */
const okResult = (): RunResult => ({ code: 0, stdout: "", stderr: "", durationMs: 1 });

/** Minimal project-api mock — every method the pipeline phases call. */
function createProjectMock(iconSource: string) {
  return {
    generate: vi.fn(async () => ({ written: [], unchanged: [], skipped: [] })),
    getBundleLayout: vi.fn((opts: { target: Target }) => bundleLayout(opts.target)),
    getCompleteness: vi.fn((): CompletenessResult => ({ status: "complete" })),
    setAsideStaleTree: vi.fn(async (): Promise<StaleTree | undefined> => undefined),
    patchMobile: vi.fn(async () => ({ patched: [], unchanged: [] })),
    clearMobileBuildOutput: vi.fn(async () => ({ removed: [] as readonly string[] })),
    ensureIconSource: vi.fn(async () => iconSource),
    resolveDerivedPath: vi.fn((target: string) => comparableRealPath(target)),
    patchMobileIcons: vi.fn(async () => ({ patched: [], unchanged: [] })),
    detectPageAgent: vi.fn(async (): Promise<PageAgentResult> => ({ agent: false })),
    checkShellLinked: vi.fn((_opts: { target: "ios" | "android"; profile?: BuildProfile }) =>
      Promise.resolve()
    ),
    getLocalCrates: vi.fn(async () => ({
      manifestPath: "/unused/src-tauri/Cargo.toml",
      packages: [] as readonly string[]
    }))
  };
}

/** Minimal tauri-api mock — the four methods the codegen/icons/compile phases call. */
function createTauriMock() {
  return {
    mobileInit: vi.fn(async (): Promise<RunResult> => okResult()),
    icon: vi.fn(async (): Promise<RunResult> => okResult()),
    getRunner: vi.fn((): TauriRunner => RUNNER),
    build: vi.fn(async (opts: BuildOptions): Promise<RunResult> => {
      opts.onTick?.({ crate: "demo" });
      opts.onOutput?.("Bundling app.dmg");
      return okResult();
    }),
    cargoClean: vi.fn(async (_opts: CargoCleanOptions): Promise<RunResult> => okResult()),
    rustcVersion: vi.fn(async (): Promise<string | undefined> => undefined)
  };
}

type ProjectMock = ReturnType<typeof createProjectMock>;
type TauriMock = ReturnType<typeof createTauriMock>;

/** Builds a mock `BuildContext` + `BuildDeps` pair with a spy `emit`. */
function createMocks(overrides?: {
  projectDir?: string;
  outDir?: string;
  iconSource?: string;
  appIcon?: string;
  signing?: GlobalConfig["signing"];
  targets?: GlobalConfig["targets"];
  project?: ProjectMock;
  tauri?: TauriMock;
}): {
  ctx: BuildContext;
  deps: BuildDeps;
  emit: ReturnType<typeof vi.fn>;
  project: ProjectMock;
  tauri: TauriMock;
} {
  const project =
    overrides?.project ?? createProjectMock(overrides?.iconSource ?? "/icons/src.png");
  const tauri = overrides?.tauri ?? createTauriMock();
  const emit = vi.fn();

  const ctx: BuildContext = {
    global: {
      app: {
        name: "Test App",
        identifier: "com.example.testapp",
        ...(overrides?.appIcon === undefined ? {} : { icon: overrides.appIcon })
      },
      web: {
        build: "bun run build",
        devCommand: "bun run dev",
        devUrl: "https://x",
        dist: "dist"
      },
      system: [],
      capabilities: {},
      targets: overrides?.targets ?? ["macos"],
      projectDir: overrides?.projectDir ?? "/unused",
      outDir: overrides?.outDir ?? "dist-native",
      signing: overrides?.signing ?? {}
    },
    log: {
      info: vi.fn(),
      debug: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      trace: vi.fn(() => []),
      expect: vi.fn(),
      addSink: vi.fn(),
      reset: vi.fn(),
      clearSinks: vi.fn()
    },
    env: {
      get: vi.fn(() => undefined),
      require: vi.fn(),
      has: vi.fn(() => false),
      getPublic: vi.fn(() => ({})),
      getPublicMap: vi.fn(() => new Map<string, string>())
    },
    // build declares neither config nor state — core hands every plugin the empty objects.
    config: {},
    state: {},
    emit
  };

  return { ctx, deps: { project, tauri }, emit, project, tauri };
}

/** Projects the spy emit's calls into `"phase:status"` keys, in emission order. */
function phaseKeys(emit: ReturnType<typeof vi.fn>): string[] {
  return emit.mock.calls.map(call => {
    const payload = call[1] as NativePhaseEvent;
    return `${payload.phase}:${payload.status}`;
  });
}

describe("runScaffold", () => {
  let projectDir: string;

  beforeEach(async () => {
    projectDir = await mkdtemp(path.join(tmpdir(), "moku-native-pipeline-scaffold-"));
  });

  afterEach(async () => {
    await rm(projectDir, { recursive: true, force: true });
  });

  it("only ensures projectDir exists — the mobile gate moved into codegen", async () => {
    const nestedDir = path.join(projectDir, "nested");
    const { ctx, project, tauri } = createMocks({ projectDir: nestedDir });

    await runScaffold(ctx);

    expect(existsSync(nestedDir)).toBe(true);
    expect(project.getCompleteness).not.toHaveBeenCalled();
    expect(tauri.mobileInit).not.toHaveBeenCalled();
  });
});

describe("runCodegen", () => {
  it("desktop: calls project.generate only", async () => {
    const { ctx, deps, project, tauri } = createMocks();

    const result = await runCodegen(ctx, deps, "macos");

    expect(result).toEqual({ mobileInitRan: false });
    expect(project.generate).toHaveBeenCalledExactlyOnceWith({ target: "macos", profile: "store" });
    expect(project.patchMobile).not.toHaveBeenCalled();
    expect(tauri.mobileInit).not.toHaveBeenCalled();
  });

  it("mobile not-initialized: generate runs BEFORE mobileInit, then patchMobile gets the runner", async () => {
    const { ctx, deps, project, tauri } = createMocks();
    project.getCompleteness
      .mockReturnValueOnce({ status: "not-initialized" })
      .mockReturnValueOnce({ status: "complete" });

    const result = await runCodegen(ctx, deps, "ios");

    expect(result).toEqual({ mobileInitRan: true });
    // `tauri ios init --ci` needs tauri.conf.json on disk first: generate strictly first.
    const generateOrder = project.generate.mock.invocationCallOrder[0] ?? 0;
    const initOrder = tauri.mobileInit.mock.invocationCallOrder[0] ?? 0;
    const patchOrder = project.patchMobile.mock.invocationCallOrder[0] ?? 0;
    expect(generateOrder).toBeLessThan(initOrder);
    expect(initOrder).toBeLessThan(patchOrder);
    expect(tauri.mobileInit).toHaveBeenCalledExactlyOnceWith({ target: "ios" });
    expect(project.patchMobile).toHaveBeenCalledExactlyOnceWith({
      target: "ios",
      runner: RUNNER,
      profile: "store"
    });
  });

  it("mobile complete: skips mobileInit but still re-applies the idempotent patch pass", async () => {
    const { ctx, deps, project, tauri } = createMocks();

    const result = await runCodegen(ctx, deps, "android");

    expect(result).toEqual({ mobileInitRan: false });
    expect(tauri.mobileInit).not.toHaveBeenCalled();
    expect(project.patchMobile).toHaveBeenCalledExactlyOnceWith({
      target: "android",
      runner: RUNNER,
      profile: "store"
    });
  });

  it("android tree made for another id: set aside BEFORE the completeness read, then init runs (bug: a changed app id reuses the old gen/android and the build fails)", async () => {
    const { ctx, deps, project, tauri } = createMocks();
    project.setAsideStaleTree.mockResolvedValueOnce({
      found: "com.mokulabs.memorymissing",
      expected: "studio.kitto.memorymissing",
      movedTo: "/p/src-tauri/gen/android.old-com.mokulabs.memorymissing"
    });
    project.getCompleteness
      .mockReturnValueOnce({ status: "not-initialized" })
      .mockReturnValueOnce({ status: "complete" });

    const result = await runCodegen(ctx, deps, "android", "debug");

    expect(result).toEqual({ mobileInitRan: true });
    expect(project.setAsideStaleTree).toHaveBeenCalledExactlyOnceWith({ target: "android" });
    const asideOrder = project.setAsideStaleTree.mock.invocationCallOrder[0] ?? 0;
    const completenessOrder = project.getCompleteness.mock.invocationCallOrder[0] ?? 0;
    expect(asideOrder).toBeLessThan(completenessOrder);
    expect(tauri.mobileInit).toHaveBeenCalledExactlyOnceWith({ target: "android" });
  });

  it("mobile incomplete: fails with a [native] fix-it, never patching", async () => {
    const { ctx, deps, project, tauri } = createMocks();
    project.getCompleteness.mockReturnValue({
      status: "incomplete",
      missing: ["build.gradle.kts"]
    });

    await expect(runCodegen(ctx, deps, "android")).rejects.toThrow(
      /^\[native\] android project tree is incomplete\.\n {2}Missing build\.gradle\.kts — run `native doctor`/
    );
    expect(tauri.mobileInit).not.toHaveBeenCalled();
    expect(project.patchMobile).not.toHaveBeenCalled();
  });
});

describe("runIcons", () => {
  let projectDir: string;
  let iconSource: string;

  /** The stamp `runIcons` writes next to the generated set to record what it generated from. */
  const stampPath = (): string =>
    path.join(projectDir, "src-tauri", "icons", ICON_SOURCE_STAMP_FILE);

  /** Writes the generated `src-tauri/icons/icon.png`, newer than the source by an hour. */
  async function seedGeneratedIconNewerThanSource(): Promise<void> {
    const iconsDir = path.join(projectDir, "src-tauri", "icons");
    await mkdir(iconsDir, { recursive: true });
    await writeFile(path.join(iconsDir, "icon.png"), "generated", "utf8");
    const anHourAgo = new Date(Date.now() - 60 * 60 * 1000);
    await utimes(iconSource, anHourAgo, anHourAgo);
  }

  /** Records `source` as the icon set's origin — what a previous generating pass would leave. */
  async function seedStampFor(source: string): Promise<void> {
    const stats = await stat(source);
    await writeFile(
      stampPath(),
      [path.resolve(source), stats.size, stats.mtimeMs].join("\n"),
      "utf8"
    );
  }

  beforeEach(async () => {
    projectDir = await mkdtemp(path.join(tmpdir(), "moku-native-pipeline-icons-"));
    iconSource = path.join(projectDir, "app-icon.png");
    await writeFile(iconSource, "source", "utf8");
  });

  afterEach(async () => {
    await rm(projectDir, { recursive: true, force: true });
  });

  it("up to date: the stamp matches the source and no mobileInit → never spawns", async () => {
    await seedGeneratedIconNewerThanSource();
    await seedStampFor(iconSource);
    const { ctx, deps, tauri } = createMocks({ projectDir, iconSource, appIcon: iconSource });

    await expect(runIcons(ctx, deps, { mobileInitRan: false })).resolves.toEqual({
      detail: "up to date"
    });
    expect(tauri.icon).not.toHaveBeenCalled();
  });

  it("regenerates when the generated set carries no stamp, however new it is", async () => {
    await seedGeneratedIconNewerThanSource();
    const { ctx, deps, tauri } = createMocks({ projectDir, iconSource, appIcon: iconSource });

    await expect(runIcons(ctx, deps, { mobileInitRan: false })).resolves.toEqual({
      detail: "generated"
    });
    expect(tauri.icon).toHaveBeenCalledExactlyOnceWith({ source: iconSource });
  });

  it("regenerates when app.icon switched to an OLDER file than the generated set", async () => {
    await seedGeneratedIconNewerThanSource();
    const olderIcon = path.join(projectDir, "older-icon.png");
    await writeFile(olderIcon, "older", "utf8");
    const lastYear = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000);
    await utimes(olderIcon, lastYear, lastYear);
    await seedStampFor(iconSource);
    const { ctx, deps, tauri } = createMocks({
      projectDir,
      iconSource: olderIcon,
      appIcon: olderIcon
    });

    await expect(runIcons(ctx, deps, { mobileInitRan: false })).resolves.toEqual({
      detail: "generated"
    });
    expect(tauri.icon).toHaveBeenCalledExactlyOnceWith({ source: olderIcon });
  });

  it("writes the stamp after generating, so the next pass is a no-op", async () => {
    const { ctx, deps, tauri } = createMocks({ projectDir, iconSource, appIcon: iconSource });

    await runIcons(ctx, deps, { mobileInitRan: false });
    // The real `tauri icon` writes the set; the mock does not, so seed it here.
    await mkdir(path.join(projectDir, "src-tauri", "icons"), { recursive: true });
    await writeFile(path.join(projectDir, "src-tauri", "icons", "icon.png"), "generated", "utf8");

    const stamp = await readFile(stampPath(), "utf8");
    expect(stamp).toContain(path.resolve(iconSource));

    await expect(runIcons(ctx, deps, { mobileInitRan: false })).resolves.toEqual({
      detail: "up to date"
    });
    expect(tauri.icon).toHaveBeenCalledOnce();
  });

  it("generated: a configured app.icon with no generated set yet regenerates from the source", async () => {
    const { ctx, deps, tauri, project } = createMocks({
      projectDir,
      iconSource,
      appIcon: iconSource
    });

    await expect(runIcons(ctx, deps, { mobileInitRan: false })).resolves.toEqual({
      detail: "generated"
    });
    expect(project.ensureIconSource).toHaveBeenCalledOnce();
    expect(tauri.icon).toHaveBeenCalledExactlyOnceWith({ source: iconSource });
  });

  it("placeholder: no app.icon configured → the generated placeholder source is reported", async () => {
    const { ctx, deps, tauri } = createMocks({ projectDir, iconSource });

    await expect(runIcons(ctx, deps, { mobileInitRan: false })).resolves.toEqual({
      detail: "placeholder"
    });
    expect(tauri.icon).toHaveBeenCalledExactlyOnceWith({ source: iconSource });
  });

  it("mobileInit in this pass always regenerates, even with an up-to-date icon set", async () => {
    await seedGeneratedIconNewerThanSource();
    const { ctx, deps, tauri } = createMocks({ projectDir, iconSource, appIcon: iconSource });

    await expect(runIcons(ctx, deps, { mobileInitRan: true })).resolves.toEqual({
      detail: "generated"
    });
    expect(tauri.icon).toHaveBeenCalledExactlyOnceWith({ source: iconSource });
  });
});

describe("runCompileAndBundle", () => {
  it("emits compile done + bundle start LIVE, at the transition line", async () => {
    const tauri = createTauriMock();
    let keysAtTransition: string[] = [];
    const { ctx, deps, emit } = createMocks({ tauri });
    tauri.build.mockImplementation(async opts => {
      opts.onTick?.({ crate: "demo", index: 1, total: 2 });
      opts.onOutput?.("Bundling application (App.dmg)");
      keysAtTransition = phaseKeys(emit);
      return okResult();
    });

    const result = await runCompileAndBundle(ctx, deps, { target: "macos" });

    // The transition events were already emitted while the subprocess was still running.
    expect(keysAtTransition).toEqual([
      "compile:start",
      "compile:progress",
      "compile:done",
      "bundle:start"
    ]);
    expect(phaseKeys(emit)).toEqual([
      "compile:start",
      "compile:progress",
      "compile:done",
      "bundle:start",
      "bundle:done"
    ]);
    expect(result.compileDurationMs).toBeGreaterThanOrEqual(0);
    expect(result.bundleDurationMs).toBeGreaterThanOrEqual(0);
  });

  it("stops emitting compile progress once the bundle phase is open", async () => {
    const tauri = createTauriMock();
    tauri.build.mockImplementation(async opts => {
      opts.onTick?.({ crate: "before" });
      opts.onOutput?.("Bundling application (App.dmg)");
      opts.onTick?.({ crate: "after" });
      return okResult();
    });
    const { ctx, deps, emit } = createMocks({ tauri });

    await runCompileAndBundle(ctx, deps, { target: "macos" });

    expect(phaseKeys(emit)).toEqual([
      "compile:start",
      "compile:progress",
      "compile:done",
      "bundle:start",
      "bundle:done"
    ]);
    expect(emit).not.toHaveBeenCalledWith(
      "native:phase",
      expect.objectContaining({ detail: "Compiling after" })
    );
  });

  it("no transition line: compile done, bundle start and a zero-duration bundle done after exit", async () => {
    const tauri = createTauriMock();
    tauri.build.mockImplementation(async opts => {
      opts.onTick?.({ crate: "demo" });
      return okResult();
    });
    const { ctx, deps, emit } = createMocks({ tauri });

    const result = await runCompileAndBundle(ctx, deps, { target: "macos" });

    expect(phaseKeys(emit)).toEqual([
      "compile:start",
      "compile:progress",
      "compile:done",
      "bundle:start",
      "bundle:done"
    ]);
    expect(emit).toHaveBeenCalledWith("native:phase", {
      target: "macos",
      phase: "compile",
      status: "progress",
      detail: "Compiling demo"
    });
    // The event a progress UI renders, not only the returned timing, carries the zero.
    expect(emit).toHaveBeenCalledWith("native:phase", {
      target: "macos",
      phase: "bundle",
      status: "done",
      durationMs: 0
    });
    expect(result.bundleDurationMs).toBe(0);
  });

  it("a failure before the transition is reported on compile", async () => {
    const tauri = createTauriMock();
    tauri.build.mockRejectedValue(new Error("[native] tauri compile failed"));
    const { ctx, deps, emit } = createMocks({ tauri });

    await expect(runCompileAndBundle(ctx, deps, { target: "macos" })).rejects.toThrow(
      "[native] tauri compile failed"
    );
    expect(phaseKeys(emit)).toEqual(["compile:start", "compile:error"]);
  });

  it("clears the previous iOS build output BEFORE tauri.build runs", async () => {
    const { ctx, deps, project, tauri } = createMocks();

    await runCompileAndBundle(ctx, deps, { target: "ios", simulator: true });

    expect(project.clearMobileBuildOutput).toHaveBeenCalledWith({ target: "ios" });
    const clearedAt = project.clearMobileBuildOutput.mock.invocationCallOrder[0] ?? 0;
    const builtAt = tauri.build.mock.invocationCallOrder[0] ?? 0;
    expect(clearedAt).toBeLessThan(builtAt);
  });

  it("checks the web files of phone builds only, where that kind of build puts its app (bug: a device build looks for a simulator app, an .aab build for an .apk, and always fails)", async () => {
    const { ctx, deps } = createMocks();
    const ios = vi.mocked(checkIosWebFiles).mockClear();
    const android = vi.mocked(checkAndroidWebFiles).mockClear();

    await runCompileAndBundle(ctx, deps, { target: "macos" });
    await runCompileAndBundle(ctx, deps, { target: "ios" });
    await runCompileAndBundle(ctx, deps, { target: "ios", simulator: true });
    await runCompileAndBundle(ctx, deps, { target: "android" });
    await runCompileAndBundle(ctx, deps, { target: "android", aab: true });

    const { projectDir } = ctx.global;
    expect(ios.mock.calls).toEqual([
      [projectDir, false],
      [projectDir, true]
    ]);
    expect(android.mock.calls).toEqual([
      [projectDir, false],
      [projectDir, true]
    ]);
  });

  it("fails the open phase when the Android web files check refuses (bug: a build with a hole is collected)", async () => {
    const { ctx, deps, emit } = createMocks();
    vi.mocked(checkAndroidWebFiles).mockRejectedValueOnce(new Error("[native] misses 1 file"));

    await expect(runCompileAndBundle(ctx, deps, { target: "android" })).rejects.toThrow("misses 1");
    expect(phaseKeys(emit).at(-1)).toBe("bundle:error");
  });

  it("reports the clear as compile progress only when something was removed", async () => {
    const { ctx, deps, emit, project } = createMocks();
    project.clearMobileBuildOutput.mockResolvedValue({ removed: ["/p/gen/apple/build"] });

    await runCompileAndBundle(ctx, deps, { target: "ios" });

    expect(emit).toHaveBeenCalledWith("native:phase", {
      target: "ios",
      phase: "compile",
      status: "progress",
      detail: "cleared previous build output"
    });
  });

  it("stays silent when there was no previous iOS build output", async () => {
    const { ctx, deps, emit } = createMocks();

    await runCompileAndBundle(ctx, deps, { target: "ios" });

    expect(emit).not.toHaveBeenCalledWith(
      "native:phase",
      expect.objectContaining({ detail: "cleared previous build output" })
    );
  });

  it("never clears build output for a desktop target", async () => {
    const { ctx, deps, project } = createMocks();

    await runCompileAndBundle(ctx, deps, { target: "macos" });

    expect(project.clearMobileBuildOutput).not.toHaveBeenCalled();
  });

  it("attributes a failing clear to the compile phase, and never starts tauri.build", async () => {
    const { ctx, deps, emit, project, tauri } = createMocks();
    project.clearMobileBuildOutput.mockRejectedValue(
      new Error("[native] Refusing to remove build output outside projectDir: /elsewhere.")
    );

    await expect(runCompileAndBundle(ctx, deps, { target: "ios" })).rejects.toThrow(
      "[native] Refusing to remove build output outside projectDir"
    );
    expect(phaseKeys(emit)).toEqual(["compile:start", "compile:error"]);
    expect(tauri.build).not.toHaveBeenCalled();
  });

  it("a failure after the transition is reported on the open bundle phase", async () => {
    const tauri = createTauriMock();
    tauri.build.mockImplementation(async opts => {
      opts.onOutput?.("Bundling application (App.dmg)");
      throw new Error("[native] tauri bundling failed");
    });
    const { ctx, deps, emit } = createMocks({ tauri });

    await expect(runCompileAndBundle(ctx, deps, { target: "macos" })).rejects.toThrow(
      "[native] tauri bundling failed"
    );
    expect(phaseKeys(emit)).toEqual([
      "compile:start",
      "compile:done",
      "bundle:start",
      "bundle:error"
    ]);
  });

  it("forwards simulator/aab and the configured Apple export method to tauri.build", async () => {
    const { ctx, deps, tauri } = createMocks({
      signing: { apple: { exportMethod: "release-testing" } }
    });

    await runCompileAndBundle(ctx, deps, { target: "ios", simulator: true, aab: false });

    expect(tauri.build).toHaveBeenCalledWith(
      expect.objectContaining({
        target: "ios",
        simulator: true,
        aab: false,
        exportMethod: "release-testing"
      })
    );
  });
});

describe("runPrepare", () => {
  let projectDir: string;

  beforeEach(async () => {
    projectDir = await mkdtemp(path.join(tmpdir(), "moku-native-pipeline-prepare-"));
  });

  afterEach(async () => {
    await rm(projectDir, { recursive: true, force: true });
  });

  it("runs scaffold → codegen → icons only, never the build verb", async () => {
    const { ctx, deps, emit, tauri } = createMocks({ projectDir });

    const phases = await runPrepare(ctx, deps, "macos");

    expect(phases.map(phase => phase.phase)).toEqual(["scaffold", "codegen", "icons"]);
    expect(phaseKeys(emit)).toEqual([
      "scaffold:start",
      "scaffold:done",
      "codegen:start",
      "codegen:done",
      "icons:start",
      "icons:done"
    ]);
    expect(tauri.build).not.toHaveBeenCalled();
  });
});

describe("runPipeline", () => {
  let projectDir: string;
  let outDir: string;

  beforeEach(async () => {
    projectDir = await mkdtemp(path.join(tmpdir(), "moku-native-pipeline-full-"));
    outDir = await mkdtemp(path.join(tmpdir(), "moku-native-pipeline-out-"));
  });

  afterEach(async () => {
    await rm(projectDir, { recursive: true, force: true });
    await rm(outDir, { recursive: true, force: true });
  });

  it("runs every phase in PHASE_ORDER, records six timings, and emits native:complete", async () => {
    const dmgDir = path.join(bundleRoot(projectDir, bundleLayout("macos")), "bundle", "dmg");
    await mkdir(dmgDir, { recursive: true });
    await writeFile(path.join(dmgDir, "App.dmg"), "bytes", "utf8");

    const { ctx, deps, emit } = createMocks({ projectDir, outDir });

    const result = await runPipeline(ctx, deps, { target: "macos" });

    expect(result.phases.map(phase => phase.phase)).toEqual([...PHASE_ORDER]);
    for (const phase of result.phases) {
      expect(phase.durationMs).toBeGreaterThanOrEqual(0);
    }
    expect(result.artifacts).toEqual([path.join(outDir, "macos", "App.dmg")]);
    expect(result.outPath).toBe(path.join(outDir, "macos"));
    expect(emit).toHaveBeenCalledWith(
      "native:complete",
      expect.objectContaining({
        target: "macos",
        outPath: result.outPath,
        artifacts: result.artifacts
      })
    );
  });

  it("a simulator run collects the simulator .app instead of a device .ipa", async () => {
    const simulatorApp = path.join(
      bundleRoot(projectDir, bundleLayout("ios")),
      "gen",
      "apple",
      "build",
      "arm64-sim",
      "Test App.app"
    );
    await mkdir(simulatorApp, { recursive: true });
    await writeFile(path.join(simulatorApp, "Info.plist"), "plist", "utf8");

    const { ctx, deps } = createMocks({ projectDir, outDir });

    const result = await runPipeline(ctx, deps, { target: "ios", simulator: true });

    expect(result.artifacts).toEqual([path.join(outDir, "ios", "Test App.app")]);
    expect(existsSync(path.join(outDir, "ios", "Test App.app", "Info.plist"))).toBe(true);
  });

  it("stops at the first failing phase — later phases never start", async () => {
    const { ctx, deps, project, emit } = createMocks({ projectDir, outDir });
    project.generate.mockRejectedValue(new Error("[native] codegen exploded"));

    await expect(runPipeline(ctx, deps, { target: "macos" })).rejects.toThrow(
      "[native] codegen exploded"
    );
    expect(phaseKeys(emit)).toEqual([
      "scaffold:start",
      "scaffold:done",
      "codegen:start",
      "codegen:error"
    ]);
  });

  it("propagates the mobile completeness fix-it from codegen, before any compile work", async () => {
    const { ctx, deps, project, tauri, emit } = createMocks({ projectDir, outDir });
    project.getCompleteness.mockReturnValue({
      status: "incomplete",
      missing: ["build.gradle.kts"]
    });

    await expect(runPipeline(ctx, deps, { target: "android" })).rejects.toThrow(
      /project tree is incomplete/
    );

    expect(tauri.build).not.toHaveBeenCalled();
    expect(tauri.icon).not.toHaveBeenCalled();
    expect(phaseKeys(emit)).toEqual([
      "scaffold:start",
      "scaffold:done",
      "codegen:start",
      "codegen:error"
    ]);
  });
});

/**
 * Makes `Date.now` step backwards on every call (1_000_000, then -50 each call), the way
 * an NTP correction moves the wall clock under a running build.
 */
function spyBackwardsWallClock() {
  let now = 1_000_000;
  return vi.spyOn(Date, "now").mockImplementation(() => {
    now -= 50;
    return now;
  });
}

/** Every `durationMs` the spy emit carried on a `native:phase` or `native:complete` event. */
function emittedDurations(emit: ReturnType<typeof vi.fn>): number[] {
  return emit.mock.calls.flatMap(call => {
    const payload = call[1] as Partial<NativePhaseEvent | NativeCompleteEvent>;
    return payload.durationMs === undefined ? [] : [payload.durationMs];
  });
}

/** Asserts each duration is a whole, non-negative number of milliseconds. */
function expectMonotonicDurations(durations: readonly number[]): void {
  expect(durations.length).toBeGreaterThan(0);
  for (const durationMs of durations) {
    expect(durationMs).toBeGreaterThanOrEqual(0);
    expect(Number.isInteger(durationMs)).toBe(true);
  }
}

describe("durations stay monotonic when the wall clock steps back", () => {
  let projectDir: string;
  let outDir: string;
  let wallClock: ReturnType<typeof spyBackwardsWallClock>;

  beforeEach(async () => {
    projectDir = await mkdtemp(path.join(tmpdir(), "moku-native-pipeline-clock-"));
    outDir = await mkdtemp(path.join(tmpdir(), "moku-native-pipeline-clock-out-"));
    wallClock = spyBackwardsWallClock();
  });

  afterEach(async () => {
    wallClock.mockRestore();
    await rm(projectDir, { recursive: true, force: true });
    await rm(outDir, { recursive: true, force: true });
  });

  it("runPipeline: every phase timing, the total and every emitted duration are >= 0 integers", async () => {
    const dmgDir = path.join(bundleRoot(projectDir, bundleLayout("macos")), "bundle", "dmg");
    await mkdir(dmgDir, { recursive: true });
    await writeFile(path.join(dmgDir, "App.dmg"), "bytes", "utf8");
    const { ctx, deps, emit } = createMocks({ projectDir, outDir });

    const result = await runPipeline(ctx, deps, { target: "macos" });

    expectMonotonicDurations(result.phases.map(phase => phase.durationMs));
    expectMonotonicDurations([result.durationMs]);
    expectMonotonicDurations(emittedDurations(emit));
  });

  it("runPrepare: a phase duration is the delta of two performance.now readings", async () => {
    const monotonicClock = vi
      .spyOn(performance, "now")
      .mockReturnValueOnce(1000)
      .mockReturnValueOnce(1042.4);
    const { ctx, deps, emit } = createMocks({ projectDir, outDir });

    try {
      const phases = await runPrepare(ctx, deps, "macos");

      expect(phases[0]).toEqual({ phase: "scaffold", durationMs: 42 });
      expect(emit).toHaveBeenCalledWith(
        "native:phase",
        expect.objectContaining<Partial<NativePhaseEvent>>({
          phase: "scaffold",
          status: "done",
          durationMs: 42
        })
      );
    } finally {
      monotonicClock.mockRestore();
    }
  });

  it("runCompileAndBundle without a transition line: compile duration is a >= 0 integer", async () => {
    const tauri = createTauriMock();
    tauri.build.mockImplementation(async () => okResult());
    const { ctx, deps, emit } = createMocks({ tauri });

    const result = await runCompileAndBundle(ctx, deps, { target: "macos" });

    expectMonotonicDurations([result.compileDurationMs, result.bundleDurationMs]);
    expectMonotonicDurations(emittedDurations(emit));
  });

  it("a failing phase reports a >= 0 integer duration on its error event", async () => {
    const { ctx, deps, project, emit } = createMocks({ projectDir, outDir });
    project.generate.mockRejectedValue(new Error("[native] codegen exploded"));

    await expect(runPipeline(ctx, deps, { target: "macos" })).rejects.toThrow(
      "[native] codegen exploded"
    );
    expectMonotonicDurations(emittedDurations(emit));
  });

  it("a failing bundle reports a >= 0 integer duration on its error event", async () => {
    const tauri = createTauriMock();
    tauri.build.mockImplementation(async opts => {
      opts.onOutput?.("Bundling application (App.dmg)");
      throw new Error("[native] tauri bundling failed");
    });
    const { ctx, deps, emit } = createMocks({ tauri });

    await expect(runCompileAndBundle(ctx, deps, { target: "macos" })).rejects.toThrow(
      "[native] tauri bundling failed"
    );
    expectMonotonicDurations(emittedDurations(emit));
  });
});

describe("projectPlugin/tauriPlugin identity", () => {
  it("both plugin instances carry the names the build plugin wires them in by", () => {
    expect(projectPlugin.name).toBe("project");
    expect(tauriPlugin.name).toBe("tauri");
  });
});

describe("debug and dev profiles (A26, F133)", () => {
  let projectDir: string;
  let outDir: string;

  /** The release apk name `tauri android build` writes, and collect delivers. */
  const APK = "app-universal-release.apk";

  /** Drops a release apk where the collect phase globs for it. */
  async function seedAndroidApk(): Promise<void> {
    const layout = bundleLayout("android");
    const apkDirectory = path.join(
      bundleRoot(projectDir, layout),
      layout.genDirectory ?? "",
      "app",
      "build",
      "outputs",
      "apk",
      "universal",
      "release"
    );
    await mkdir(apkDirectory, { recursive: true });
    await writeFile(path.join(apkDirectory, APK), "apk-bytes", "utf8");
  }

  /** Drops the simulator `.app` directory where the collect phase globs for it. */
  async function seedIosSimulatorApp(): Promise<void> {
    const layout = bundleLayout("ios");
    const app = path.join(
      bundleRoot(projectDir, layout),
      layout.genDirectory ?? "",
      "build",
      "arm64-sim",
      "Test App.app"
    );
    await mkdir(app, { recursive: true });
    await writeFile(path.join(app, "Info.plist"), "plist", "utf8");
  }

  /** Drops a dmg where the collect phase globs for a macos installer. */
  async function seedMacosDmg(): Promise<void> {
    const dmgDirectory = path.join(bundleRoot(projectDir, bundleLayout("macos")), "bundle", "dmg");
    await mkdir(dmgDirectory, { recursive: true });
    await writeFile(path.join(dmgDirectory, "App.dmg"), "bytes", "utf8");
  }

  beforeEach(async () => {
    projectDir = await mkdtemp(path.join(tmpdir(), "moku-native-pipeline-debug-"));
    outDir = await mkdtemp(path.join(tmpdir(), "moku-native-pipeline-debug-out-"));
  });

  afterEach(async () => {
    await rm(projectDir, { recursive: true, force: true });
    await rm(outDir, { recursive: true, force: true });
  });

  it("debug on macos throws before any phase event (bug: half a build, then a confusing failure)", async () => {
    const { ctx, deps, emit, project } = createMocks({ projectDir, outDir });

    await expect(runPipeline(ctx, deps, { target: "macos", debug: true })).rejects.toThrow(
      "[native] --debug builds Android and iOS only for now (asked for macos).\n  Build the debug profile for android or ios, or drop debug to build macos."
    );
    expect(emit).not.toHaveBeenCalled();
    expect(project.generate).not.toHaveBeenCalled();
  });

  it("debug on ios runs the pipeline in the debug profile, delivered beside the store app (bug: N4 refused, or iOS debug laid over the store build)", async () => {
    await seedIosSimulatorApp();
    const { ctx, deps, project, tauri } = createMocks({ projectDir, outDir });

    const result = await runPipeline(ctx, deps, { target: "ios", simulator: true, debug: true });

    expect(result.profile).toBe("debug");
    expect(result.artifacts).toEqual([path.join(outDir, "ios-debug", "Test App.app")]);
    expect(project.generate).toHaveBeenCalledExactlyOnceWith({ target: "ios", profile: "debug" });
    expect(project.patchMobile).toHaveBeenCalledExactlyOnceWith({
      target: "ios",
      runner: RUNNER,
      profile: "debug"
    });
    expect(tauri.build).toHaveBeenCalledWith(
      expect.objectContaining({ env: { MOKU_NATIVE_PROFILE: "debug" } })
    );
  });

  it("runAll with debug refuses the whole run before the first phase when one target is neither Android nor iOS (bug: android half-built, then macos refused)", async () => {
    const { ctx, deps, emit } = createMocks({ projectDir, outDir });

    await expect(
      createBuildApi(ctx, deps).runAll({ targets: ["android", "macos"], debug: true })
    ).rejects.toThrow("(asked for macos)");
    expect(emit).not.toHaveBeenCalled();
  });

  it("prepare with debug refuses a target that is neither Android nor iOS before scaffold (bug: a debug tree generated for macos)", async () => {
    const { ctx, deps, emit } = createMocks({ projectDir, outDir });

    await expect(
      createBuildApi(ctx, deps).prepare({ target: "macos", debug: true })
    ).rejects.toThrow("(asked for macos)");
    expect(emit).not.toHaveBeenCalled();
  });

  it("debug + dev: run refuses before any phase event, whatever the target (bug: a half-built tree in an undefined profile, or a fix-it that names the wrong problem)", async () => {
    const { ctx, deps, emit, project } = createMocks({ projectDir, outDir });

    await expect(
      runPipeline(ctx, deps, { target: "macos", debug: true, dev: true })
    ).rejects.toThrow(
      "[native] debug and dev cannot be combined.\n  Build one profile: debug for the local app, dev for the store-signed test app."
    );
    expect(emit).not.toHaveBeenCalled();
    expect(project.generate).not.toHaveBeenCalled();
  });

  it("debug + dev: runAll refuses up front, whatever the targets (bug: a half-built tree in an undefined profile, or the pair passing unseen)", async () => {
    const { ctx, deps, emit } = createMocks({ projectDir, outDir });
    const api = createBuildApi(ctx, deps);

    await expect(
      api.runAll({ targets: ["android", "macos"], debug: true, dev: true })
    ).rejects.toThrow("[native] debug and dev cannot be combined.");
    // No target means no per-run check: only the up-front one can answer here.
    await expect(api.runAll({ targets: [], debug: true, dev: true })).rejects.toThrow(
      "[native] debug and dev cannot be combined."
    );
    expect(emit).not.toHaveBeenCalled();
  });

  it("dev reaches generate, patchMobile, the shell check and MOKU_NATIVE_PROFILE (bug: a dev page built as release, the agent stripped)", async () => {
    await seedAndroidApk();
    const { ctx, deps, project, tauri } = createMocks({ projectDir, outDir });

    await runPipeline(ctx, deps, { target: "android", dev: true });

    expect(project.generate).toHaveBeenCalledExactlyOnceWith({ target: "android", profile: "dev" });
    expect(project.patchMobile).toHaveBeenCalledExactlyOnceWith({
      target: "android",
      runner: RUNNER,
      profile: "dev"
    });
    expect(project.checkShellLinked).toHaveBeenCalledExactlyOnceWith({
      target: "android",
      profile: "dev"
    });
    expect(tauri.build).toHaveBeenCalledWith(
      expect.objectContaining({ env: { MOKU_NATIVE_PROFILE: "dev" } })
    );
  });

  it("dev + agent page: collected into android, native:complete says dev (bugs: every dev build refused; a dev build dropped in the debug folder)", async () => {
    await seedAndroidApk();
    const { ctx, deps, project, emit } = createMocks({ projectDir, outDir });
    project.detectPageAgent.mockResolvedValue({ agent: true, file: "page/main.js" });

    const result = await runPipeline(ctx, deps, { target: "android", dev: true });

    expect(result.outPath).toBe(path.join(outDir, "android"));
    expect(result.artifacts).toEqual([path.join(outDir, "android", APK)]);
    expect(result.profile).toBe("dev");
    expect(emit).toHaveBeenCalledWith(
      "native:complete",
      expect.objectContaining({ outPath: result.outPath, profile: "dev" })
    );
  });

  it("run hands dev to collect (bug: collect looks for another build than the one made; the delivery alone cannot show it, deliveryName reads debug only)", async () => {
    await seedAndroidApk();
    vi.mocked(collectArtifacts).mockClear();
    const { ctx, deps } = createMocks({ projectDir, outDir });

    await runPipeline(ctx, deps, { target: "android", dev: true });

    expect(collectArtifacts).toHaveBeenCalledExactlyOnceWith(
      projectDir,
      "android",
      outDir,
      bundleLayout("android"),
      expect.objectContaining({ dev: true })
    );
  });

  it("runAll({ dev: true }) carries the profile on every run (bug: the flag is lost in runAll, or the second target falls back to store)", async () => {
    await seedAndroidApk();
    await seedMacosDmg();
    const { ctx, deps } = createMocks({ projectDir, outDir });

    const results = await createBuildApi(ctx, deps).runAll({
      targets: ["android", "macos"],
      dev: true
    });

    expect(results.map(result => result.profile)).toEqual(["dev", "dev"]);
  });

  it("runAll({ debug: true }) passes debug to every pipeline run (bug: the flag is lost in runAll)", async () => {
    await seedAndroidApk();
    const { ctx, deps, project } = createMocks({ projectDir, outDir, targets: ["android"] });

    const [result] = await createBuildApi(ctx, deps).runAll({ debug: true });

    expect(result?.profile).toBe("debug");
    expect(result?.outPath).toBe(path.join(outDir, "android-debug"));
    expect(project.generate).toHaveBeenCalledExactlyOnceWith({
      target: "android",
      profile: "debug"
    });
  });

  it.each([
    "debug",
    "store"
  ] as const)("prepare hands generate and patchMobile profile %s (bug: debug patches never applied, or applied to a store build)", async profile => {
    const { ctx, deps, project } = createMocks({ projectDir, outDir });

    await createBuildApi(ctx, deps).prepare({ target: "android", debug: profile === "debug" });

    expect(project.generate).toHaveBeenCalledExactlyOnceWith({ target: "android", profile });
    expect(project.patchMobile).toHaveBeenCalledExactlyOnceWith({
      target: "android",
      runner: RUNNER,
      profile
    });
  });

  it("patchMobileIcons runs after tauri.icon (bug: tauri icon overwrites the inset)", async () => {
    const { ctx, deps, project, tauri } = createMocks({ projectDir, outDir });

    await runPrepare(ctx, deps, "android");

    expect(project.patchMobileIcons).toHaveBeenCalledExactlyOnceWith({ target: "android" });
    const iconAt = tauri.icon.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY;
    const insetAt = project.patchMobileIcons.mock.invocationCallOrder[0] ?? 0;
    expect(iconAt).toBeLessThan(insetAt);
  });

  it("patchMobileIcons runs when the icon set is up to date too (bug: the inset lost when tauri icon is skipped)", async () => {
    const iconSource = path.join(projectDir, "app-icon.png");
    await writeFile(iconSource, "source", "utf8");
    const iconsDirectory = path.join(projectDir, "src-tauri", "icons");
    await mkdir(iconsDirectory, { recursive: true });
    await writeFile(path.join(iconsDirectory, "icon.png"), "generated", "utf8");
    const stats = await stat(iconSource);
    await writeFile(
      path.join(iconsDirectory, ICON_SOURCE_STAMP_FILE),
      [path.resolve(iconSource), stats.size, stats.mtimeMs].join("\n"),
      "utf8"
    );
    const { ctx, deps, project, tauri, emit } = createMocks({
      projectDir,
      outDir,
      iconSource,
      appIcon: iconSource
    });

    await runPrepare(ctx, deps, "android");

    expect(tauri.icon).not.toHaveBeenCalled();
    expect(project.patchMobileIcons).toHaveBeenCalledExactlyOnceWith({ target: "android" });
    expect(emit).toHaveBeenCalledWith(
      "native:phase",
      expect.objectContaining({ phase: "icons", status: "done", detail: "up to date" })
    );
  });

  it.each([
    [true, "debug"],
    [false, "store"]
  ] as const)("debug: %s → tauri.build gets env.MOKU_NATIVE_PROFILE %s (bug: the web build cannot tell a store page from a debug page)", async (debug, profile) => {
    const { ctx, deps, tauri } = createMocks({ projectDir, outDir });

    await runCompileAndBundle(ctx, deps, { target: "android", debug });

    expect(tauri.build).toHaveBeenCalledWith(
      expect.objectContaining({ env: { MOKU_NATIVE_PROFILE: profile } })
    );
  });

  it.each([
    [{ debug: true }, true],
    [{ dev: true }, false],
    [{}, false]
  ] as const)("flavor %o → tauri.build gets debug: %s (bug N-ABI: a debug apk compiled all four Rust ABIs)", async (flavor, debug) => {
    const { ctx, deps, tauri } = createMocks({ projectDir, outDir });

    await runCompileAndBundle(ctx, deps, { target: "android", ...flavor });

    expect(tauri.build).toHaveBeenCalledWith(expect.objectContaining({ debug }));
  });

  it("checks the shell link with the profile, and a stale tree stops the run before collect (bug: a debug apk whose shell calls all fail)", async () => {
    await seedAndroidApk();
    const { ctx, deps, project, emit } = createMocks({ projectDir, outDir });
    project.checkShellLinked.mockRejectedValue(
      new Error("[native] the shell plugin is not linked into gen/android.")
    );

    await expect(runPipeline(ctx, deps, { target: "android", debug: true })).rejects.toThrow(
      "not linked into gen/android"
    );
    expect(project.checkShellLinked).toHaveBeenCalledExactlyOnceWith({
      target: "android",
      profile: "debug"
    });
    expect(phaseKeys(emit)).not.toContain("collect:start");
  });

  it("store + agent page: refused after the compile, collect never runs, the error names the file (bug: an agent page shipped to the store)", async () => {
    await seedAndroidApk();
    const { ctx, deps, project, emit } = createMocks({ projectDir, outDir });
    project.detectPageAgent.mockResolvedValue({ agent: true, file: "page/main-4f2a.js" });

    await expect(runPipeline(ctx, deps, { target: "android" })).rejects.toThrow(
      "[native] store build refused: the page carries the editor agent (dist/page/main-4f2a.js)."
    );
    expect(phaseKeys(emit)).not.toContain("collect:start");
    expect(existsSync(path.join(outDir, "android"))).toBe(false);
    expect(emit).not.toHaveBeenCalledWith("native:complete", expect.anything());
  });

  it("debug + agent page: collected into android-debug beside the untouched store apk, native:complete says debug (bugs: debug refused; debug overwrites store; CLI marks debug as store)", async () => {
    await seedAndroidApk();
    const storeApk = path.join(outDir, "android", APK);
    await mkdir(path.dirname(storeApk), { recursive: true });
    await writeFile(storeApk, "store-apk", "utf8");
    const { ctx, deps, project, emit } = createMocks({ projectDir, outDir });
    project.detectPageAgent.mockResolvedValue({ agent: true, file: "page/main.js" });

    const result = await runPipeline(ctx, deps, { target: "android", debug: true });

    expect(result.outPath).toBe(path.join(outDir, "android-debug"));
    expect(result.artifacts).toEqual([path.join(outDir, "android-debug", APK)]);
    expect(result.profile).toBe("debug");
    expect(await readFile(storeApk, "utf8")).toBe("store-apk");
    expect(emit).toHaveBeenCalledWith(
      "native:complete",
      expect.objectContaining({ outPath: result.outPath, profile: "debug" })
    );
  });

  it("store + clean page: scanned, then collected into android, native:complete says store (bug: every old game refused)", async () => {
    await seedAndroidApk();
    const { ctx, deps, project, emit } = createMocks({ projectDir, outDir });

    const result = await runPipeline(ctx, deps, { target: "android" });

    expect(project.detectPageAgent).toHaveBeenCalledOnce();
    expect(result.outPath).toBe(path.join(outDir, "android"));
    expect(result.artifacts).toEqual([path.join(outDir, "android", APK)]);
    expect(result.profile).toBe("store");
    expect(emit).toHaveBeenCalledWith(
      "native:complete",
      expect.objectContaining({ outPath: result.outPath, profile: "store" })
    );
  });
});

describe("the default seams of this file (R4-6)", () => {
  it("createBuildApi and runCompileAndBundle without seams get fakes: a temp cache root and no git (bug: a test build writes into the real ~/Library/Caches/moku-native while another session builds there)", () => {
    const { ctx } = createMocks();

    const { cacheRoot, fs } = realBuildSeams(ctx).sharedTarget;

    expect(cacheRoot?.startsWith(tmpdir())).toBe(true);
    expect(cacheRoot?.startsWith(homedir())).toBe(false);
    expect(fs.hasEntry(path.join(process.cwd(), ".git"))).toBe(false);
  });
});

describe("the shared Rust cache through createBuildApi (B8)", () => {
  let projectDir: string;
  let outDir: string;
  let sandbox: Sandbox;

  /** Drops a release apk where the collect phase globs for it. */
  async function seedAndroidApk(): Promise<void> {
    const layout = bundleLayout("android");
    const apkDirectory = path.join(
      bundleRoot(projectDir, layout),
      layout.genDirectory ?? "",
      "app/build/outputs/apk/universal/release"
    );
    await mkdir(apkDirectory, { recursive: true });
    await writeFile(path.join(apkDirectory, "app-universal-release.apk"), "apk-bytes", "utf8");
  }

  beforeEach(async () => {
    sandbox = await createSandbox();
    projectDir = path.join(sandbox.root, "memory", ".moku", "tauri");
    outDir = path.join(sandbox.root, "out");
    // The project directory sits in a git repository, so the shared cache applies.
    await mkdir(path.join(sandbox.root, "memory", ".git"), { recursive: true });
    await mkdir(projectDir, { recursive: true });
    await seedAndroidApk();
  });

  afterEach(async () => {
    await sandbox.dispose();
  });

  it("run threads the seams to compile: the android build gets CARGO_TARGET_DIR in the fake cache (bug: seams dropped on the way, the real cache is used)", async () => {
    const { ctx, deps, tauri } = createMocks({ projectDir, outDir });

    await createBuildApi(ctx, deps, createSeams(sandbox)).run({ target: "android" });

    expect(tauri.build).toHaveBeenCalledWith(
      expect.objectContaining({
        env: {
          MOKU_NATIVE_PROFILE: "store",
          CARGO_TARGET_DIR: path.join(
            cacheDirOf(sandbox, projectDir),
            "toolchains",
            "unknown",
            "target"
          )
        }
      })
    );
  });

  it("runAll threads the seams to every target's compile (bug: runAll falls back to the real seams)", async () => {
    const { ctx, deps, tauri } = createMocks({ projectDir, outDir, targets: ["android"] });

    await createBuildApi(ctx, deps, createSeams(sandbox)).runAll();

    expect(tauri.build).toHaveBeenCalledWith(
      expect.objectContaining({
        env: expect.objectContaining({
          CARGO_TARGET_DIR: path.join(
            cacheDirOf(sandbox, projectDir),
            "toolchains",
            "unknown",
            "target"
          )
        })
      })
    );
  });
});
