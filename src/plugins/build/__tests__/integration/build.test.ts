/* eslint-disable unicorn/no-null -- fixtures mirror real Node child_process/SpawnFn result
   shapes (`signal: string | null`, `code: number | null`), which stay `| null` per spec/02's
   Node-mirroring reconciliation — not a lazy `null` fallback (matches tauri's own tests). */
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import type { NativeCompleteEvent, NativePhaseEvent } from "../../../../config";
import { coreConfig, createCore, createPlugin, PHASE_ORDER } from "../../../../config";
import { projectPlugin } from "../../../project";
import { tauriPlugin } from "../../../tauri";
import type { SpawnFn } from "../../../tauri/types";
import { buildPlugin } from "../../index";
import { realBuildSeams } from "../../seams";
import type { BuildContext, RunOptions } from "../../types";
import { zipOf } from "../zip-fixture";

// R4-6: the app's build plugin passes no seams, so it would get the real ones — the real
// ~/Library/Caches/moku-native. Every app of this file gets fakes (temp cache root, no git).
vi.mock(import("../../seams"), async importOriginal => {
  const actual = await importOriginal();
  const { fakeBuildSeams } = await import("../fake-seams");
  return { ...actual, realBuildSeams: fakeBuildSeams };
});

// Scoped harness: composes project + tauri + build (build's real dependency graph),
// so this test never depends on sibling plugins (doctor/cli) being implemented.

const validAppConfig = {
  app: { name: "Test App", identifier: "com.example.testapp" },
  web: {
    build: "bun run build",
    devCommand: "bun run dev",
    devUrl: "http://localhost:5173",
    dist: "dist"
  },
  system: [],
  capabilities: {}
};

/** A recorded `native:phase`/`native:complete` event, captured via a hook plugin. */
type RecordedEvent =
  | { name: "native:phase"; payload: NativePhaseEvent }
  | { name: "native:complete"; payload: NativeCompleteEvent };

/**
 * The two simulator hosts, pinned so no assertion reads the real `process.arch`: Tauri
 * names the Intel simulator slice `x86_64` and every other one `<arch>-sim`, and writes the
 * `.app` under a `build/<that name>/` directory.
 */
const SIMULATOR_HOSTS = [
  { arch: "arm64", rustTarget: "aarch64-sim" },
  { arch: "x64", rustTarget: "x86_64" }
] as const;

/**
 * A fake `tauri` subprocess: emits a compile-tick line then a bundling-transition line
 * before resolving successfully — for every verb, including `icon`.
 */
const spawnBuildSucceeds: SpawnFn = async opts => {
  opts.onLine?.("[1/1] Compiling demo v0.1.0");
  opts.onLine?.("Bundling application (App.dmg)");
  return { code: 0, signal: null, stdout: "built", stderr: "" };
};

describe("build plugin integration", () => {
  let projectDir: string;
  let outDir: string;
  let spawnCalls: Array<readonly string[]>;
  /** An empty web root: the page scan never reads the repo's own ./dist. */
  let webDir: string;

  beforeEach(async () => {
    webDir = await mkdtemp(path.join(tmpdir(), "moku-native-build-integration-web-"));
    projectDir = await mkdtemp(path.join(tmpdir(), "moku-native-build-integration-project-"));
    outDir = await mkdtemp(path.join(tmpdir(), "moku-native-build-integration-out-"));
    spawnCalls = [];
  });

  afterEach(async () => {
    await rm(webDir, { recursive: true, force: true });
    await rm(projectDir, { recursive: true, force: true });
    await rm(outDir, { recursive: true, force: true });
  });

  /**
   * Composes a scoped app with a recorder hook plugin capturing every native:* event.
   * `arch` pins the host architecture the simulator argv is derived from.
   */
  const createTestApp = (
    spawnImpl: SpawnFn,
    recordedEvents: RecordedEvent[],
    arch: NodeJS.Architecture = "arm64",
    webCwd: string = webDir
  ) => {
    const recordingSpawn: SpawnFn = spawnOpts => {
      spawnCalls.push(spawnOpts.cmd);
      return spawnImpl(spawnOpts);
    };
    const recorderPlugin = createPlugin("recorder", {
      hooks: () => ({
        "native:phase": payload => {
          recordedEvents.push({ name: "native:phase", payload });
        },
        "native:complete": payload => {
          recordedEvents.push({ name: "native:complete", payload });
        }
      })
    });
    const framework = createCore(coreConfig, {
      plugins: [projectPlugin, tauriPlugin, buildPlugin, recorderPlugin]
    });
    return framework.createApp({
      config: {
        ...validAppConfig,
        web: { ...validAppConfig.web, cwd: webCwd },
        projectDir,
        outDir
      },
      pluginConfigs: { tauri: { spawnImpl: recordingSpawn, nodePath: "/usr/bin/node", arch } }
    });
  };

  /** The tauri verb (argv past the `[node, tauri.js]` prefix) of each recorded spawn. */
  const spawnVerbs = (): Array<readonly string[]> => spawnCalls.map(argv => argv.slice(2));

  it("R4-6: the plugin's default seams in this file are fakes over a temp cache root, with no git (bug: an integration build writes into the real cache while another session builds there)", () => {
    const { cacheRoot, fs } = realBuildSeams({} as BuildContext).sharedTarget;

    expect(cacheRoot?.startsWith(tmpdir())).toBe(true);
    expect(cacheRoot?.startsWith(homedir())).toBe(false);
    expect(fs.hasEntry(path.join(process.cwd(), ".git"))).toBe(false);
  });

  describe("run", () => {
    it("emits the exact ordered event sequence and copies fixture artifacts to dist-native/<target>/", async () => {
      const dmgDir = path.join(projectDir, "src-tauri", "target", "release", "bundle", "dmg");
      await mkdir(dmgDir, { recursive: true });
      await writeFile(path.join(dmgDir, "App_1.0.0.dmg"), "dmg-bytes", "utf8");

      const recordedEvents: RecordedEvent[] = [];
      const app = createTestApp(spawnBuildSucceeds, recordedEvents);

      const result = await app.build.run({ target: "macos" });

      expect(result.target).toBe("macos");
      expect(result.outPath).toBe(path.join(outDir, "macos"));
      expect(result.artifacts).toEqual([path.join(outDir, "macos", "App_1.0.0.dmg")]);
      expect(existsSync(result.artifacts[0] as string)).toBe(true);
      expect(result.phases.map(phase => phase.phase)).toEqual([...PHASE_ORDER]);

      const phaseEvents = recordedEvents.filter(
        (event): event is Extract<RecordedEvent, { name: "native:phase" }> =>
          event.name === "native:phase"
      );
      expect(phaseEvents.map(event => `${event.payload.phase}:${event.payload.status}`)).toEqual([
        "scaffold:start",
        "scaffold:done",
        "codegen:start",
        "codegen:done",
        "icons:start",
        "icons:done",
        "compile:start",
        "compile:progress",
        "compile:done",
        "bundle:start",
        "bundle:done",
        "collect:start",
        "collect:done"
      ]);
      expect(phaseEvents.every(event => event.payload.target === "macos")).toBe(true);

      // No app.icon configured: the icons phase regenerates from the generated placeholder.
      const iconsDone = phaseEvents.find(
        event => event.payload.phase === "icons" && event.payload.status === "done"
      );
      expect(iconsDone?.payload.detail).toBe("placeholder");
      expect(existsSync(path.join(projectDir, "placeholder-icon.png"))).toBe(true);
      expect(spawnVerbs()).toEqual([
        [
          "icon",
          path.join(projectDir, "placeholder-icon.png"),
          "--output",
          path.join(projectDir, "src-tauri", "icons")
        ],
        ["build", "--ci"]
      ]);

      const completeEvents = recordedEvents.filter(event => event.name === "native:complete");
      expect(completeEvents).toHaveLength(1);
      expect(completeEvents[0]?.payload).toMatchObject({
        target: "macos",
        outPath: result.outPath,
        artifacts: result.artifacts
      });
    });

    it("zero matched artifacts fails the collect phase (no silent empty success)", async () => {
      const recordedEvents: RecordedEvent[] = [];
      const app = createTestApp(spawnBuildSucceeds, recordedEvents);

      await expect(app.build.run({ target: "macos" })).rejects.toThrow(
        /^\[native\] No macos installer artifacts found\./
      );

      const collectError = recordedEvents.find(
        event =>
          event.name === "native:phase" &&
          event.payload.phase === "collect" &&
          event.payload.status === "error"
      );
      expect(collectError?.payload).toMatchObject({ phase: "collect", status: "error" });
    });
  });

  describe("prepare", () => {
    it("runs scaffold/codegen/icons and stops — the build verb never spawns", async () => {
      const recordedEvents: RecordedEvent[] = [];
      const app = createTestApp(spawnBuildSucceeds, recordedEvents);

      await expect(app.build.prepare({ target: "macos" })).resolves.toBeUndefined();

      expect(
        recordedEvents.map(event =>
          event.name === "native:phase" ? `${event.payload.phase}:${event.payload.status}` : "done"
        )
      ).toEqual([
        "scaffold:start",
        "scaffold:done",
        "codegen:start",
        "codegen:done",
        "icons:start",
        "icons:done"
      ]);
      expect(existsSync(path.join(projectDir, "src-tauri", "tauri.conf.json"))).toBe(true);
      expect(spawnVerbs().map(verb => verb[0])).toEqual(["icon"]);
    });
  });

  describe("ios simulator", () => {
    it.each(
      SIMULATOR_HOSTS
    )("on an $arch host: initializes gen/apple after codegen, patches the runner, and collects the .app directory", async ({
      arch,
      rustTarget
    }) => {
      const genAppleDir = path.join(projectDir, "src-tauri", "gen", "apple");
      let xcodeCopies = true;

      const iosSpawn: SpawnFn = async opts => {
        const verb = opts.cmd.slice(2);

        if (verb[0] === "ios" && verb[1] === "init") {
          // `tauri ios init --ci` only runs once tauri.conf.json exists.
          if (!existsSync(path.join(projectDir, "src-tauri", "tauri.conf.json"))) {
            throw new Error("ios init ran before codegen");
          }
          await mkdir(path.join(genAppleDir, "Sources"), { recursive: true });
          await mkdir(path.join(genAppleDir, "Assets.xcassets"), { recursive: true });
          await writeFile(
            path.join(genAppleDir, "project.yml"),
            "options:\n  deploymentTarget:\n    iOS: 15.0\ntargets:\n  app:\n    script: node tauri ios xcode-script -v --platform iOS\n",
            "utf8"
          );
          await writeFile(path.join(genAppleDir, "ExportOptions.plist"), "<plist/>\n", "utf8");
          return { code: 0, signal: null, stdout: "initialized", stderr: "" };
        }

        if (verb[0] === "ios" && verb[1] === "build") {
          // Tauri writes the `.app` under the very arch directory it was told to target.
          const simulatorDir = path.join(genAppleDir, "build", rustTarget, "Test App.app");
          await mkdir(simulatorDir, { recursive: true });
          await writeFile(path.join(simulatorDir, "Info.plist"), "<plist/>\n", "utf8");
          // The before-build command stages the page, and Xcode copies it into the app.
          for (const assets of [genAppleDir, simulatorDir].slice(0, xcodeCopies ? 2 : 1)) {
            await mkdir(path.join(assets, "assets", "web"), { recursive: true });
            await writeFile(path.join(assets, "assets", "web", "index.html"), "<html/>", "utf8");
          }
          opts.onLine?.("Bundling application (Test App.app)");
          return { code: 0, signal: null, stdout: "built", stderr: "" };
        }

        return { code: 0, signal: null, stdout: "", stderr: "" };
      };

      const recordedEvents: RecordedEvent[] = [];
      const app = createTestApp(iosSpawn, recordedEvents, arch);

      const result = await app.build.run({ target: "ios", simulator: true });

      // Verb order: codegen's init runs AFTER generate, icons regenerate because init ran.
      expect(spawnVerbs().map(verb => `${verb[0]} ${verb[1] ?? ""}`.trim())).toEqual([
        "ios init",
        `icon ${path.join(projectDir, "placeholder-icon.png")}`,
        "ios build"
      ]);

      // The build verb targets the INJECTED host's simulator slice, not the runner's.
      const buildVerb = spawnVerbs().at(-1) ?? [];
      expect(buildVerb.slice(-2)).toEqual(["--target", rustTarget]);

      // patchMobile received tauri.runner(): the bare `node tauri` command is gone.
      const projectYml = await readFile(path.join(genAppleDir, "project.yml"), "utf8");
      expect(projectYml).not.toContain("node tauri ios xcode-script");
      expect(projectYml).toContain('"/usr/bin/node"');

      // Collect took the simulator `.app` DIRECTORY (spaces in the name included).
      expect(result.artifacts).toEqual([path.join(outDir, "ios", "Test App.app")]);
      expect(existsSync(path.join(outDir, "ios", "Test App.app", "Info.plist"))).toBe(true);

      // The next build loses its page on the way into the app: it stops before collect.
      xcodeCopies = false;
      await expect(app.build.run({ target: "ios", simulator: true })).rejects.toThrow(
        "misses 1 of 1 web files"
      );
      expect(recordedEvents.filter(event => event.name === "native:complete")).toHaveLength(1);
    });
  });

  describe("debug android", () => {
    it("a debug run applies the debug patches in the gen tree and delivers to <outDir>/android-debug (bug: debug patches never reach a real tree, or the debug apk lands on the store one)", async () => {
      // The debug keystore lives in the home directory; a clean page in its own web root.
      // The home is handed over as USERPROFILE: a temp HOME would move os.homedir(), and
      // with it the projectDir guard's anchor.
      const home = await mkdtemp(path.join(tmpdir(), "moku-native-build-home-"));
      const webRoot = await mkdtemp(path.join(tmpdir(), "moku-native-build-web-"));
      await mkdir(path.join(home, ".android"), { recursive: true });
      await writeFile(path.join(home, ".android", "debug.keystore"), "keystore", "utf8");
      vi.stubEnv("HOME", undefined);
      vi.stubEnv("USERPROFILE", home);

      // A complete gen/android tree, as `tauri android init` leaves it.
      const genDir = path.join(projectDir, "src-tauri", "gen", "android");
      await mkdir(path.join(genDir, "app", "src", "main"), { recursive: true });
      for (const file of ["build.gradle.kts", "settings.gradle", "gradle.properties"]) {
        await writeFile(path.join(genDir, file), "generated\n", "utf8");
      }
      await writeFile(path.join(genDir, "app", "build.gradle.kts"), "plugins {\n}\n", "utf8");
      const manifestPath = path.join(genDir, "app", "src", "main", "AndroidManifest.xml");
      await writeFile(
        manifestPath,
        '<manifest>\n    <application>\n        <activity android:name=".MainActivity">\n        </activity>\n    </application>\n</manifest>\n',
        "utf8"
      );

      let buildEnv: Readonly<Record<string, string>> | undefined;
      const androidSpawn: SpawnFn = async opts => {
        if (opts.cmd[2] === "android" && opts.cmd[3] === "build") {
          buildEnv = opts.env;
          const apkDir = path.join(
            genDir,
            "app",
            "build",
            "outputs",
            "apk",
            "universal",
            "release"
          );
          await mkdir(apkDir, { recursive: true });
          await writeFile(
            path.join(apkDir, "app-universal-release.apk"),
            zipOf(["assets/web/index.html"])
          );
          // The web build ran inside tauri and staged its page where the generated tree reads it.
          const staged = path.join(genDir, "webassets", "src", "main", "assets", "web");
          await mkdir(staged, { recursive: true });
          await writeFile(path.join(staged, "index.html"), "<html></html>", "utf8");
          // tauri links the generated shell crate into the Gradle settings during the build,
          // by the crate's directory under plugins/.
          await writeFile(
            path.join(genDir, "tauri.settings.gradle"),
            "include ':tauri-plugin-moku-shell'\nproject(':tauri-plugin-moku-shell').projectDir = new File(\"../../../../plugins/moku-shell/android\")\n",
            "utf8"
          );
          opts.onLine?.("Bundling application (app-universal-release.apk)");
        }
        return { code: 0, signal: null, stdout: "", stderr: "" };
      };

      try {
        const app = createTestApp(androidSpawn, [], "arm64", webRoot);

        const result = await app.build.run({ target: "android", debug: true });

        const gradle = await readFile(path.join(genDir, "app", "build.gradle.kts"), "utf8");
        expect(gradle).toContain('applicationIdSuffix = ".debug"');
        expect(gradle).toContain(path.join(home, ".android", "debug.keystore"));
        expect(await readFile(manifestPath, "utf8")).toContain(
          'android:networkSecurityConfig="@xml/network_security_config"'
        );
        expect(buildEnv).toMatchObject({ MOKU_NATIVE_PROFILE: "debug" });
        expect(result.profile).toBe("debug");
        expect(result.outPath).toBe(path.join(outDir, "android-debug"));
        expect(result.artifacts).toEqual([
          path.join(outDir, "android-debug", "app-universal-release.apk")
        ]);
        expect(existsSync(path.join(outDir, "android"))).toBe(false);
      } finally {
        vi.unstubAllEnvs();
        await rm(home, { recursive: true, force: true });
        await rm(webRoot, { recursive: true, force: true });
      }
    });
  });

  describe("runAll", () => {
    it("runs targets sequentially and stops at the first failing target", async () => {
      let buildCallCount = 0;
      const spawnFirstSucceedsThenFails: SpawnFn = async opts => {
        if (opts.cmd[2] !== "build") return { code: 0, signal: null, stdout: "", stderr: "" };
        buildCallCount += 1;
        if (buildCallCount === 1) {
          opts.onLine?.("Bundling application (App.dmg)");
          return { code: 0, signal: null, stdout: "built", stderr: "" };
        }
        return { code: 1, signal: null, stdout: "", stderr: "error: build failed" };
      };

      const dmgDir = path.join(projectDir, "src-tauri", "target", "release", "bundle", "dmg");
      await mkdir(dmgDir, { recursive: true });
      await writeFile(path.join(dmgDir, "App_1.0.0.dmg"), "dmg-bytes", "utf8");

      const recordedEvents: RecordedEvent[] = [];
      const app = createTestApp(spawnFirstSucceedsThenFails, recordedEvents);

      await expect(app.build.runAll({ targets: ["macos", "windows", "linux"] })).rejects.toThrow();

      // Exactly two build invocations: macos (succeeds), windows (fails) — linux is
      // never attempted (no partial-continue, v1).
      expect(buildCallCount).toBe(2);
    });
  });

  describe("types: API surface", () => {
    it("plugin name is the literal type 'build'", () => {
      expect(buildPlugin.name).toBe("build");
    });

    it("run() takes the extended RunOptions and rejects an invalid target at compile time", async () => {
      const app = createTestApp(spawnBuildSucceeds, []);
      expectTypeOf(app.build.run).parameter(0).toEqualTypeOf<RunOptions>();
      expectTypeOf(app.build.prepare).parameter(0).toEqualTypeOf<{
        target: import("../../../../config").Target;
        debug?: boolean | undefined;
      }>();
      // @ts-expect-error — "amiga" is not a valid Target
      await expect(app.build.run({ target: "amiga" })).rejects.toBeDefined();
    });

    it("app.emit accepts every NativePhase in PHASE_ORDER and rejects an unknown phase", () => {
      const app = createTestApp(spawnBuildSucceeds, []);
      expect(() =>
        app.emit("native:phase", { target: "macos", phase: "collect", status: "start" })
      ).not.toThrow();
      // @ts-expect-error — "lint" is not a NativePhase
      app.emit("native:phase", { target: "macos", phase: "lint", status: "start" });
    });

    it("native:complete payload matches its exact shape", () => {
      const app = createTestApp(spawnBuildSucceeds, []);
      expect(() =>
        app.emit("native:complete", {
          target: "macos",
          outPath: "dist-native/macos",
          artifacts: [],
          durationMs: 1,
          profile: "store"
        })
      ).not.toThrow();
      // @ts-expect-error — native:complete has no `phase` field
      app.emit("native:complete", { target: "macos", phase: "collect" });
    });
  });
});
