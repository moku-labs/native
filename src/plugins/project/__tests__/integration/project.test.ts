import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";

import type { BuildProfile, Target } from "../../../../config";
import { coreConfig, createCore } from "../../../../config";
import { projectPlugin } from "../../index";
import {
  CLEAN_INFO_PLIST,
  DEBUG_INFO_PLIST,
  mainActivityPath,
  REAL_MAIN_ACTIVITY,
  REAL_PBXPROJ,
  REAL_PROJECT_YML,
  SIGNING
} from "../unit/mobile/fixtures";

// ---------------------------------------------------------------------------
// Complex tier: project plugin (integration)
// ---------------------------------------------------------------------------

const validAppConfig = {
  app: { name: "Test App", identifier: "com.example.testapp" },
  web: {
    build: "bun run build",
    devCommand: "bun run dev",
    devUrl: "http://localhost:5173",
    dist: "dist"
  },
  system: [{ name: "store" }, { name: "deep-link" }],
  capabilities: { "deep-link": { mode: "scheme" as const, scheme: "testapp" } }
};

/** A manifest whose one MAIN activity carries `extra` as its first attribute line. */
const manifestWithMainActivity = (extra: string) =>
  [
    "<manifest>",
    '    <application android:theme="@style/Theme.test_app">',
    "        <activity",
    ...(extra ? [`            ${extra}`] : []),
    '            android:name=".MainActivity">',
    '            <action android:name="android.intent.action.MAIN" />',
    "        </activity>",
    "    </application>",
    "</manifest>",
    ""
  ].join("\n");

/** The day `themes.xml` of a gen/android tree, where the app theme lives. */
const themesPath = (genDir: string) =>
  path.join(genDir, "app", "src", "main", "res", "values", "themes.xml");

/** A captured pre-change artifact. */
const baseline = (name: string) =>
  readFile(new URL(`fixtures/${name}.baseline`, import.meta.url), "utf8");

/** Seeds gen/android as `tauri android init` left it for `identifier`. */
const seedAndroidTreeFor = async (projectDir: string, identifier: string) => {
  const appDir = path.join(projectDir, "src-tauri", "gen", "android", "app");
  await mkdir(appDir, { recursive: true });
  await writeFile(
    path.join(appDir, "build.gradle.kts"),
    `android {\n    defaultConfig {\n        applicationId = "${identifier}"\n    }\n}\n`,
    "utf8"
  );
};

const seedAppleTreeFor = async (projectDir: string, identifier: string) => {
  const genDir = path.join(projectDir, "src-tauri", "gen", "apple");
  await mkdir(genDir, { recursive: true });
  await writeFile(
    path.join(genDir, "project.yml"),
    `settingGroups:\n  app:\n    base:\n      PRODUCT_BUNDLE_IDENTIFIER: ${identifier}\n`,
    "utf8"
  );
};

describe("complex tier: project plugin (integration)", () => {
  let projectDir: string;

  beforeEach(async () => {
    projectDir = await mkdtemp(path.join(tmpdir(), "moku-native-project-integration-"));
  });

  afterEach(async () => {
    await rm(projectDir, { recursive: true, force: true });
  });

  const createTestApp = () => {
    const framework = createCore(coreConfig, { plugins: [projectPlugin] });
    return framework.createApp({ config: { ...validAppConfig, projectDir } });
  };

  /** An app composing back + haptics, with a dark window and an optional lock. */
  const createMobileApp = (orientation?: "portrait" | "any") => {
    const framework = createCore(coreConfig, { plugins: [projectPlugin] });
    return framework.createApp({
      config: {
        ...validAppConfig,
        projectDir,
        app: {
          ...validAppConfig.app,
          backgroundColor: "#10161d",
          ...(orientation ? { orientation } : {})
        },
        system: [{ name: "back" }, { name: "haptics" }],
        capabilities: {}
      }
    });
  };

  /**
   * Seeds the gen/android files the Android patch pass reads: the manifest, the
   * generated MainActivity.kt the status bar style is written into, and the app theme the
   * window background is written into.
   */
  const seedAndroid = async (manifest: string) => {
    const genDir = path.join(projectDir, "src-tauri", "gen", "android");
    const manifestPath = path.join(genDir, "app", "src", "main", "AndroidManifest.xml");
    const activityPath = mainActivityPath(genDir);
    await mkdir(path.dirname(activityPath), { recursive: true });
    await writeFile(path.join(genDir, "app", "build.gradle.kts"), "plugins {}\n", "utf8");
    await writeFile(path.join(genDir, "settings.gradle"), "include ':app'\n", "utf8");
    await writeFile(path.join(genDir, "gradle.properties"), "org.gradle.jvmargs=-Xmx2048m\n");
    await writeFile(manifestPath, manifest, "utf8");
    await writeFile(activityPath, REAL_MAIN_ACTIVITY, "utf8");
    await mkdir(path.dirname(themesPath(genDir)), { recursive: true });
    await writeFile(
      themesPath(genDir),
      '<resources>\n    <style name="Theme.test_app" parent="Theme.Material3.DayNight.NoActionBar">\n    </style>\n</resources>\n',
      "utf8"
    );
    return manifestPath;
  };

  /**
   * The fixtures under `fixtures/` were captured from this app BEFORE the shell existed;
   * the Cargo one has since gained the `[profile.release]` table every app gets, with the
   * Android `strip = "debuginfo"` that keeps the symbol table for Play.
   */
  const createAndroidApp = (system: ReadonlyArray<{ name: string }>) => {
    const framework = createCore(coreConfig, { plugins: [projectPlugin] });
    return framework.createApp({
      config: {
        ...validAppConfig,
        projectDir,
        app: { ...validAppConfig.app, version: "1.2.3", buildNumber: "7" },
        system,
        capabilities: {}
      }
    });
  };

  /** Seeds the real files of a kept gen/apple tree; returns their paths. */
  const seedApple = async () => {
    const genDir = path.join(projectDir, "src-tauri", "gen", "apple");
    const projectYml = path.join(genDir, "project.yml");
    const pbxproj = path.join(genDir, "store-probe.xcodeproj", "project.pbxproj");
    await mkdir(path.dirname(pbxproj), { recursive: true });
    await writeFile(projectYml, REAL_PROJECT_YML, "utf8");
    await writeFile(pbxproj, REAL_PBXPROJ, "utf8");
    return { projectYml, pbxproj, manifest: path.join(genDir, "PrivacyInfo.xcprivacy") };
  };

  /** A generated file below `src-tauri`. */
  const generated = (...segments: string[]) =>
    readFile(path.join(projectDir, "src-tauri", ...segments), "utf8");

  // -------------------------------------------------------------------------
  // Runtime: generate writes the full tree
  // -------------------------------------------------------------------------

  describe("runtime: generate", () => {
    it("writes the full pure artifact tree for a desktop target", async () => {
      const app = createTestApp();

      const result = await app.project.generate({ target: "macos" });

      expect(result.written.length).toBeGreaterThan(0);
      expect(existsSync(path.join(projectDir, "src-tauri", "tauri.conf.json"))).toBe(true);
      expect(existsSync(path.join(projectDir, "src-tauri", "Cargo.toml"))).toBe(true);
      expect(existsSync(path.join(projectDir, "src-tauri", "src", "lib.rs"))).toBe(true);
      expect(existsSync(path.join(projectDir, "src-tauri", "src", "main.rs"))).toBe(true);
      expect(existsSync(path.join(projectDir, "src-tauri", "capabilities", "default.json"))).toBe(
        true
      );
    });

    it("second run reports all-unchanged, preserving mtime", async () => {
      const app = createTestApp();
      await app.project.generate({ target: "macos" });

      const confPath = path.join(projectDir, "src-tauri", "tauri.conf.json");
      const before = await stat(confPath);

      const second = await app.project.generate({ target: "macos" });
      const after = await stat(confPath);

      expect(second.written).toEqual([]);
      expect(second.unchanged.length).toBeGreaterThan(0);
      expect(after.mtimeMs).toBe(before.mtimeMs);
    });

    it("mobile generate does not create the gen/ tree", async () => {
      const app = createTestApp();

      await app.project.generate({ target: "ios" });

      expect(existsSync(path.join(projectDir, "src-tauri", "gen"))).toBe(false);
    });

    it("re-generating macos then ios rewrites the target-scoped artifacts in place", async () => {
      const app = createTestApp();
      await app.project.generate({ target: "macos" });

      const result = await app.project.generate({ target: "ios" });

      // build.rs is target-independent, the capability set is not.
      expect(result.unchanged).toContain(path.join(projectDir, "src-tauri", "build.rs"));
      expect(result.written).toContain(
        path.join(projectDir, "src-tauri", "capabilities", "default.json")
      );

      const capabilities = JSON.parse(
        await readFile(path.join(projectDir, "src-tauri", "capabilities", "default.json"), "utf8")
      );
      expect(capabilities.platforms).toEqual(["iOS"]);
    });

    it("writes build.rs so tauri_build runs at compile time", async () => {
      const app = createTestApp();
      await app.project.generate({ target: "macos" });

      expect(await readFile(path.join(projectDir, "src-tauri", "build.rs"), "utf8")).toBe(
        "fn main() {\n  tauri_build::build()\n}\n"
      );
    });
  });

  // -------------------------------------------------------------------------
  // Runtime: mobile presentation — orientation, window colour, back + haptics
  // -------------------------------------------------------------------------

  describe("runtime: a gen/android tree made for another app id", () => {
    it("moves it aside and says so in one warn line (bug: the old tree is reused silently and the build fails)", async () => {
      await seedAndroidTreeFor(projectDir, "com.mokulabs.memorymissing");
      const app = createTestApp();

      const aside = await app.project.setAsideStaleTree({ target: "android" });

      const genRoot = path.join(projectDir, "src-tauri", "gen");
      expect(aside?.movedTo).toBe(path.join(genRoot, "android.old-com.mokulabs.memorymissing"));
      expect(existsSync(path.join(genRoot, "android"))).toBe(false);
      const warns = app.log.trace().filter(entry => entry.level === "warn");
      expect(warns.map(entry => entry.event)).toEqual([
        "gen/android was made for com.mokulabs.memorymissing, not com.example.testapp: moved it to android.old-com.mokulabs.memorymissing and generating it again"
      ]);
    });

    it("leaves gen/android alone on an iOS build (bug: building iOS moves the Android tree aside)", async () => {
      await seedAndroidTreeFor(projectDir, "com.mokulabs.memorymissing");
      const app = createTestApp();

      await expect(app.project.setAsideStaleTree({ target: "ios" })).resolves.toBeUndefined();
      expect(existsSync(path.join(projectDir, "src-tauri", "gen", "android"))).toBe(true);
    });

    it("keeps a tree made for the configured id, with no warn line", async () => {
      await seedAndroidTreeFor(projectDir, "com.example.testapp");
      const app = createTestApp();

      await expect(app.project.setAsideStaleTree({ target: "android" })).resolves.toBeUndefined();
      expect(existsSync(path.join(projectDir, "src-tauri", "gen", "android"))).toBe(true);
      expect(app.log.trace().filter(entry => entry.level === "warn")).toEqual([]);
    });
  });

  describe("runtime: a gen/apple tree made for another app id", () => {
    it("moves it aside and says so in one warn line (bug: the Xcode project keeps the old bundle id)", async () => {
      await seedAppleTreeFor(projectDir, "com.mokulabs.memorymissing");
      const app = createTestApp();

      const aside = await app.project.setAsideStaleTree({ target: "ios" });

      const genRoot = path.join(projectDir, "src-tauri", "gen");
      expect(aside?.movedTo).toBe(path.join(genRoot, "apple.old-com.mokulabs.memorymissing"));
      expect(existsSync(path.join(genRoot, "apple"))).toBe(false);
      const warns = app.log.trace().filter(entry => entry.level === "warn");
      expect(warns.map(entry => entry.event)).toEqual([
        "gen/apple was made for com.mokulabs.memorymissing, not com.example.testapp: moved it to apple.old-com.mokulabs.memorymissing and generating it again"
      ]);
    });

    it("keeps a tree made for the configured id, with no warn line", async () => {
      await seedAppleTreeFor(projectDir, "com.example.testapp");
      const app = createTestApp();

      await expect(app.project.setAsideStaleTree({ target: "ios" })).resolves.toBeUndefined();
      expect(existsSync(path.join(projectDir, "src-tauri", "gen", "apple"))).toBe(true);
      expect(app.log.trace().filter(entry => entry.level === "warn")).toEqual([]);
    });
  });

  describe("runtime: mobile presentation", () => {
    it("generates the iOS lock, the window colour, and haptics (not back) for ios", async () => {
      const app = createMobileApp("portrait");

      await app.project.generate({ target: "ios" });

      const srcTauri = path.join(projectDir, "src-tauri");
      const plist = await readFile(path.join(srcTauri, "Info.ios.plist"), "utf8");
      expect(plist).toContain("<key>UISupportedInterfaceOrientations</key>");
      expect(plist).toContain("<key>UIRequiresFullScreen</key>\n  <true/>");

      const conf = JSON.parse(await readFile(path.join(srcTauri, "tauri.conf.json"), "utf8"));
      expect(conf.app.windows).toEqual([{ title: "Test App", backgroundColor: "#10161d" }]);

      const capabilities = JSON.parse(
        await readFile(path.join(srcTauri, "capabilities", "default.json"), "utf8")
      );
      expect(capabilities.permissions).toEqual([
        "core:default",
        "haptics:allow-impact-feedback",
        "haptics:allow-notification-feedback",
        "haptics:allow-selection-feedback",
        "haptics:allow-vibrate"
      ]);

      const cargo = await readFile(path.join(srcTauri, "Cargo.toml"), "utf8");
      expect(cargo).toContain('tauri-plugin-haptics = "^2"');
      expect(cargo).toContain('objc2 = "0.6"');
      const lib = await readFile(path.join(srcTauri, "src", "lib.rs"), "utf8");
      expect(lib).toContain(".plugin(tauri_plugin_haptics::init())");
      expect(lib).toContain(".setup(|_app| {");
    });

    it("grants back's exit and haptics' commands on android", async () => {
      const app = createMobileApp();

      await app.project.generate({ target: "android" });

      const capabilities = JSON.parse(
        await readFile(path.join(projectDir, "src-tauri", "capabilities", "default.json"), "utf8")
      );
      expect(capabilities.permissions).toEqual([
        "core:default",
        "core:app:allow-exit",
        "haptics:allow-impact-feedback",
        "haptics:allow-notification-feedback",
        "haptics:allow-selection-feedback",
        "haptics:allow-vibrate"
      ]);
    });

    it("drops both mobile-only rows from a desktop build", async () => {
      const app = createMobileApp();

      await app.project.generate({ target: "macos" });

      const srcTauri = path.join(projectDir, "src-tauri");
      const capabilities = JSON.parse(
        await readFile(path.join(srcTauri, "capabilities", "default.json"), "utf8")
      );
      expect(capabilities.permissions).toEqual(["core:default"]);
      expect(await readFile(path.join(srcTauri, "Cargo.toml"), "utf8")).not.toContain(
        "tauri-plugin-haptics"
      );
      expect(existsSync(path.join(srcTauri, "Info.ios.plist"))).toBe(false);
    });

    it("patchMobile writes the orientation lock onto the Android main activity", async () => {
      const manifestPath = await seedAndroid(manifestWithMainActivity(""));
      const app = createMobileApp("portrait");

      const result = await app.project.patchMobile({ target: "android" });

      expect(result.patched).toContain(manifestPath);
      expect(await readFile(manifestPath, "utf8")).toBe(
        manifestWithMainActivity('android:screenOrientation="portrait"')
      );
    });

    it("patchMobile gives a dark window light Android status bar icons", async () => {
      await seedAndroid(manifestWithMainActivity(""));
      const activityPath = mainActivityPath(path.join(projectDir, "src-tauri", "gen", "android"));
      const app = createMobileApp();

      const result = await app.project.patchMobile({ target: "android" });

      expect(result.patched).toContain(activityPath);
      expect(await readFile(activityPath, "utf8")).toContain(
        "enableEdgeToEdge(statusBarStyle = SystemBarStyle.dark(Color.TRANSPARENT), navigationBarStyle = SystemBarStyle.dark(Color.TRANSPARENT))"
      );
    });

    it("patchMobile paints the Android window and icon splash in app.backgroundColor", async () => {
      const genDir = path.join(projectDir, "src-tauri", "gen", "android");
      await seedAndroid(manifestWithMainActivity(""));
      const app = createMobileApp();

      await app.project.patchMobile({ target: "android" });

      const themes = await readFile(themesPath(genDir), "utf8");
      expect(themes).toContain(
        '<item name="android:windowBackground">@color/moku_window_background</item>'
      );
      expect(themes).toContain('<item name="android:windowSplashScreenBackground"');
      expect(
        await readFile(
          path.join(path.dirname(themesPath(genDir)), "moku_window_background.xml"),
          "utf8"
        )
      ).toContain('<color name="moku_window_background">#10161d</color>');
    });

    it("patchMobile carries app.launch into the Android pass (bug: the config never reaches the patch)", async () => {
      const genDir = path.join(projectDir, "src-tauri", "gen", "android");
      await seedAndroid(manifestWithMainActivity(""));
      const image = path.join(projectDir, "studio.png");
      await writeFile(image, Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      const framework = createCore(coreConfig, { plugins: [projectPlugin] });
      const app = framework.createApp({
        config: {
          ...validAppConfig,
          projectDir,
          app: {
            ...validAppConfig.app,
            launch: {
              still: {
                image,
                frame: { width: 1024, height: 1536 },
                rect: { x: 215, y: 402, width: 600, height: 640 }
              },
              holdMaxMs: 5000
            }
          }
        }
      });

      await app.project.patchMobile({ target: "android" });

      const activityPath = mainActivityPath(genDir);
      expect(await readFile(activityPath, "utf8")).toContain("MokuLaunch.attach(this)");
      const kotlin = await readFile(path.join(path.dirname(activityPath), "MokuLaunch.kt"), "utf8");
      expect(kotlin).toContain("private const val HOLD_MAX_MS = 5000L");
      // No aspect configured: the engine's default range, 4/3 to 21/9.
      expect(kotlin).toContain("private const val ASPECT_MIN = 1.333333f");
      expect(await readFile(themesPath(genDir), "utf8")).toContain(
        '<item name="android:windowIsTranslucent">@bool/moku_launch_translucent</item>'
      );
    });

    it("rejects a launch still placed off its canvas at createApp", () => {
      const framework = createCore(coreConfig, { plugins: [projectPlugin] });
      const still = {
        image: "studio.png",
        frame: { width: 100, height: 100 },
        rect: { x: 50, y: 0, width: 60, height: 10 }
      };

      expect(() =>
        framework.createApp({
          config: {
            ...validAppConfig,
            projectDir,
            app: { ...validAppConfig.app, launch: { still } }
          }
        })
      ).toThrow("[native] app.launch.still.rect reaches past app.launch.still.frame");
    });

    it("patchMobile removes a stale Android lock when the orientation is unset", async () => {
      const manifestPath = await seedAndroid(
        manifestWithMainActivity('android:screenOrientation="portrait"')
      );
      const app = createMobileApp();

      await app.project.patchMobile({ target: "android" });

      expect(await readFile(manifestPath, "utf8")).toBe(manifestWithMainActivity(""));
    });

    it("rejects an invalid orientation or colour at createApp", () => {
      const framework = createCore(coreConfig, { plugins: [projectPlugin] });

      expect(() =>
        framework.createApp({
          config: {
            ...validAppConfig,
            projectDir,
            app: { ...validAppConfig.app, backgroundColor: "black" }
          }
        })
      ).toThrow('[native] app.backgroundColor "black" is not a valid colour.');
    });
  });

  // -------------------------------------------------------------------------
  // Runtime: the shell capability and the debug profile
  // -------------------------------------------------------------------------

  describe("runtime: the shell capability and the debug profile", () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("generate android with shell writes the crate, links it in lib.rs and grants moku-shell:default", async () => {
      const app = createAndroidApp([{ name: "store" }, { name: "shell" }]);

      await app.project.generate({ target: "android" });

      const crate = path.join(projectDir, "plugins", "moku-shell");
      for (const file of [
        "Cargo.toml",
        "build.rs",
        "src/lib.rs",
        "src/page.js",
        "permissions/default.toml",
        "android/build.gradle.kts",
        "android/src/main/AndroidManifest.xml",
        "android/src/main/java/app/moku/shell/MokuShellPlugin.kt",
        "android/src/main/java/app/moku/shell/MokuShellProfile.kt"
      ]) {
        expect(existsSync(path.join(crate, file)), file).toBe(true);
      }
      expect(await generated("src", "lib.rs")).toContain(
        ".plugin(tauri_plugin_moku_shell::init())"
      );
      expect(JSON.parse(await generated("capabilities", "default.json")).permissions).toContain(
        "moku-shell:default"
      );
      expect(await generated("Cargo.toml")).toContain(
        'tauri-plugin-moku-shell = { path = "../plugins/moku-shell" }'
      );
    });

    it("generate ios with shell writes the crate tree and its grant (bug: iOS gets no device read)", async () => {
      const app = createAndroidApp([{ name: "store" }, { name: "shell" }]);

      await app.project.generate({ target: "ios" });

      const crate = path.join(projectDir, "plugins", "moku-shell");
      for (const file of [
        "Cargo.toml",
        "build.rs",
        "src/lib.rs",
        "src/page.js",
        "permissions/default.toml",
        "android/build.gradle.kts",
        "android/src/main/java/app/moku/shell/MokuShellPlugin.kt"
      ]) {
        expect(existsSync(path.join(crate, file)), file).toBe(true);
      }
      expect(await readFile(path.join(crate, "src", "page.js"), "utf8")).toContain(
        'var PLATFORM = "ios";'
      );
      expect(await generated("src", "lib.rs")).toContain(
        ".plugin(tauri_plugin_moku_shell::init())"
      );
      expect(JSON.parse(await generated("capabilities", "default.json")).permissions).toContain(
        "moku-shell:default"
      );
    });

    it("generate android with purchases writes both crates and a page that carries the purchases member (bug: api.ts never generates the purchases crate, cargo fails on a missing path)", async () => {
      const app = createAndroidApp([{ name: "purchases" }]);

      await app.project.generate({ target: "android" });

      const plugins = path.join(projectDir, "plugins");
      for (const file of [
        "moku-purchases/Cargo.toml",
        "moku-purchases/src/lib.rs",
        "moku-purchases/android/src/main/java/app/moku/purchases/MokuPurchasesPlugin.kt",
        "moku-shell/Cargo.toml"
      ]) {
        expect(existsSync(path.join(plugins, file)), file).toBe(true);
      }
      expect(await readFile(path.join(plugins, "moku-shell", "src", "page.js"), "utf8")).toContain(
        "var PURCHASES = true;"
      );
    });

    it("without shell and with profile omitted the output is byte-identical to before the change, no plugins/ dir", async () => {
      const app = createAndroidApp([{ name: "store" }, { name: "back" }, { name: "haptics" }]);

      await app.project.generate({ target: "android" });

      expect(existsSync(path.join(projectDir, "plugins"))).toBe(false);
      expect(await generated("Cargo.toml")).toBe(await baseline("Cargo.toml"));
      expect(await generated("src", "lib.rs")).toBe(await baseline("lib.rs"));
      expect(await generated("capabilities", "default.json")).toBe(await baseline("default.json"));
    });

    it("patchMobile in debug signs with the keystore read through ctx.env and installs beside the store app", async () => {
      // A Windows-shaped host: no HOME, the profile directory in USERPROFILE. The home stays
      // outside the temp root, which the projectDir guard would otherwise stop trusting.
      const home = await mkdtemp(path.join(tmpdir(), "moku-native-home-"));
      const keystore = path.join(home, ".android", "debug.keystore");
      await mkdir(path.dirname(keystore), { recursive: true });
      await writeFile(keystore, "keystore", "utf8");
      vi.stubEnv("HOME", undefined);
      vi.stubEnv("USERPROFILE", home);
      const manifestPath = await seedAndroid(manifestWithMainActivity(""));
      const app = createAndroidApp([]);

      await app.project.patchMobile({ target: "android", profile: "debug" });
      await rm(home, { recursive: true, force: true });

      const gradle = await readFile(
        path.join(projectDir, "src-tauri", "gen", "android", "app", "build.gradle.kts"),
        "utf8"
      );
      expect(gradle).toContain('applicationIdSuffix = ".debug"');
      expect(gradle).toContain(`storeFile = file("${keystore}")`);
      expect(await readFile(manifestPath, "utf8")).toContain(
        'android:networkSecurityConfig="@xml/network_security_config"'
      );
    });

    it("getDebugKeystore reads the home through ctx.env, USERPROFILE behind an empty HOME (bug: doctor checks another keystore than the build signs with)", () => {
      vi.stubEnv("HOME", "");
      vi.stubEnv("USERPROFILE", "/users/me");
      const app = createAndroidApp([]);

      expect(app.project.getDebugKeystore().path).toBe(
        path.join("/users/me", ".android", "debug.keystore")
      );
    });

    it("getLocalCrates reads the manifest generate wrote under projectDir (bug: the build cleans packages of another tree than the one it compiles)", async () => {
      const app = createTestApp();
      await app.project.generate({ target: "macos" });

      const result = await app.project.getLocalCrates();

      expect(result).toEqual({
        manifestPath: path.join(projectDir, "src-tauri", "Cargo.toml"),
        packages: ["test-app"]
      });
    });

    it("patchMobileIcons wraps the Android icon with app.adaptiveIconInset; ios gets nothing", async () => {
      const mipmap = path.join(
        projectDir,
        "src-tauri",
        "gen",
        "android",
        "app",
        "src",
        "main",
        "res",
        "mipmap-anydpi-v26"
      );
      await mkdir(mipmap, { recursive: true });
      await writeFile(
        path.join(mipmap, "ic_launcher.xml"),
        '<adaptive-icon>\n  <foreground android:drawable="@mipmap/fg"/>\n</adaptive-icon>\n',
        "utf8"
      );
      const framework = createCore(coreConfig, { plugins: [projectPlugin] });
      const app = framework.createApp({
        config: {
          ...validAppConfig,
          projectDir,
          app: { ...validAppConfig.app, adaptiveIconInset: 19.44 }
        }
      });

      expect(await app.project.patchMobileIcons({ target: "ios" })).toEqual({
        patched: [],
        unchanged: []
      });
      await app.project.patchMobileIcons({ target: "android" });

      expect(await readFile(path.join(mipmap, "ic_launcher.xml"), "utf8")).toContain(
        '<foreground><inset android:drawable="@mipmap/fg" android:inset="19.44%"/></foreground>'
      );
    });

    it("detectPageAgent scans web.dist below web.cwd (bug: a monorepo page is never scanned)", async () => {
      const web = path.join(projectDir, "web");
      await mkdir(path.join(web, "out"), { recursive: true });
      await writeFile(path.join(web, "out", "main.js"), 'fetch("/__editor/hello");\n', "utf8");
      const framework = createCore(coreConfig, { plugins: [projectPlugin] });
      const app = framework.createApp({
        config: {
          ...validAppConfig,
          projectDir,
          web: { ...validAppConfig.web, cwd: web, dist: "out" }
        }
      });

      expect(await app.project.detectPageAgent()).toEqual({ agent: true, file: "main.js" });
    });

    it("checkShellLinked checks a debug android tree, and an omitted profile is the store one", async () => {
      await seedAndroid(manifestWithMainActivity(""));
      const app = createAndroidApp([]);

      await expect(app.project.checkShellLinked({ target: "android" })).resolves.toBeUndefined();
      await expect(
        app.project.checkShellLinked({ target: "android", profile: "debug" })
      ).rejects.toThrow("[native] the shell plugin is not linked into gen/android");
    });

    it("type-level: generate rejects a profile outside BuildProfile", () => {
      const app = createAndroidApp([]);

      // @ts-expect-error -- "beta" is not a BuildProfile
      const misuse = () => app.project.generate({ target: "android", profile: "beta" });

      expectTypeOf(misuse).toBeFunction();
      expectTypeOf(app.project.generate)
        .parameter(0)
        .toEqualTypeOf<{ target: Target; profile?: BuildProfile | undefined }>();
    });
  });

  // -------------------------------------------------------------------------
  // Runtime: store builds
  // -------------------------------------------------------------------------

  describe("runtime: store builds", () => {
    it("the profile reaches tauri.conf.json, an omitted one is the store one (bug: a store build keeps every command, or a debug build loses one)", async () => {
      const app = createAndroidApp([]);

      await app.project.generate({ target: "android" });
      expect(await generated("tauri.conf.json")).toContain('"removeUnusedCommands": true');

      await app.project.generate({ target: "android", profile: "debug" });
      expect(await generated("tauri.conf.json")).not.toContain("removeUnusedCommands");
    });

    it("patchMobile moves a kept iOS tree to the configured minimum and carries config.ios into it (bug: the config never reaches the patch)", async () => {
      const { projectYml, pbxproj, manifest } = await seedApple();
      const source = path.join(projectDir, "app.xcprivacy");
      await writeFile(source, "<plist/>\n", "utf8");
      const framework = createCore(coreConfig, { plugins: [projectPlugin] });
      const app = framework.createApp({
        config: {
          ...validAppConfig,
          projectDir,
          signing: { apple: { iosMinimumSystemVersion: "26.0" } },
          ios: { privacyManifest: source, infoPlist: { ITSAppUsesNonExemptEncryption: false } }
        }
      });

      await app.project.generate({ target: "ios" });
      await app.project.patchMobile({ target: "ios" });

      expect(await generated("Info.ios.plist")).toContain(
        "  <key>ITSAppUsesNonExemptEncryption</key>\n  <false/>"
      );
      expect(await readFile(manifest, "utf8")).toBe("<plist/>\n");
      expect(await readFile(projectYml, "utf8")).toContain("    iOS: 26.0\n");
      expect(await readFile(pbxproj, "utf8")).toContain("IPHONEOS_DEPLOYMENT_TARGET = 26.0;");
    });

    it("patchMobile carries app.localizations into both platforms (bug: the config never reaches the patch)", async () => {
      const { projectYml, pbxproj } = await seedApple();
      const manifestPath = await seedAndroid(manifestWithMainActivity(""));
      const framework = createCore(coreConfig, { plugins: [projectPlugin] });
      const app = framework.createApp({
        config: {
          ...validAppConfig,
          projectDir,
          app: { ...validAppConfig.app, localizations: ["en", "ru"] }
        }
      });

      await app.project.patchMobile({ target: "ios" });
      await app.project.patchMobile({ target: "android" });

      expect(await readFile(projectYml, "utf8")).toContain("- path: Localizations/ru.lproj\n");
      expect(await readFile(pbxproj, "utf8")).toContain('path = "Localizations/ru.lproj";');
      expect(await readFile(manifestPath, "utf8")).toContain(
        'android:localeConfig="@xml/locales_config"'
      );
      expect(
        await readFile(
          path.join(path.dirname(manifestPath), "res", "xml", "locales_config.xml"),
          "utf8"
        )
      ).toContain('<locale android:name="ru" />');
    });

    it("rejects a relative ios.privacyManifest at createApp", () => {
      const framework = createCore(coreConfig, { plugins: [projectPlugin] });

      expect(() =>
        framework.createApp({
          config: { ...validAppConfig, projectDir, ios: { privacyManifest: "app.xcprivacy" } }
        })
      ).toThrow('[native] ios.privacyManifest "app.xcprivacy" must be an absolute path.');
    });
  });

  // -------------------------------------------------------------------------
  // Runtime: the dev profile, and debug on iOS
  // -------------------------------------------------------------------------

  describe("runtime: the dev profile and iOS debug", () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("patchMobile in dev is the store pass: the game's key, no .debug block, no debug keystore needed (bug: a dev build signed with the debug key)", async () => {
      // A home with no keystore: a pass on the debug branch refuses here. USERPROFILE and not
      // HOME, as above, or the projectDir guard stops trusting the temp root.
      const home = await mkdtemp(path.join(tmpdir(), "moku-native-home-"));
      vi.stubEnv("HOME", undefined);
      vi.stubEnv("USERPROFILE", home);
      await seedAndroid(manifestWithMainActivity(""));
      const framework = createCore(coreConfig, { plugins: [projectPlugin] });
      const app = framework.createApp({
        config: {
          ...validAppConfig,
          projectDir,
          signing: { android: SIGNING }
        }
      });

      await app.project.patchMobile({ target: "android", profile: "dev" });
      const store = await app.project.patchMobile({ target: "android" });
      await rm(home, { recursive: true, force: true });

      const gradle = await readFile(
        path.join(projectDir, "src-tauri", "gen", "android", "app", "build.gradle.kts"),
        "utf8"
      );
      expect(gradle).toContain('storeFile = file("release.jks")');
      expect(gradle).not.toContain(".debug");
      // Nothing left for the store pass to change: dev wrote exactly its bytes.
      expect(store.patched).toEqual([]);
    });

    it("patchMobile keeps the iOS debug keys in debug, the next pass with no profile drops them (bug: a store build ships the loosened ATS after a debug build of the same projectDir)", async () => {
      await seedApple();
      const infoPlist = path.join(
        projectDir,
        "src-tauri",
        "gen",
        "apple",
        "store-probe_iOS",
        "Info.plist"
      );
      await mkdir(path.dirname(infoPlist), { recursive: true });
      await writeFile(infoPlist, DEBUG_INFO_PLIST, "utf8");
      const app = createTestApp();

      await app.project.patchMobile({ target: "ios", profile: "debug" });
      expect(await readFile(infoPlist, "utf8")).toBe(DEBUG_INFO_PLIST);

      await app.project.patchMobile({ target: "ios" });
      expect(await readFile(infoPlist, "utf8")).toBe(CLEAN_INFO_PLIST);
    });
  });

  // -------------------------------------------------------------------------
  // Runtime: icon source
  // -------------------------------------------------------------------------

  describe("runtime: ensureIconSource", () => {
    it("writes a valid 1024x1024 placeholder PNG when app.icon is unset", async () => {
      const app = createTestApp();

      const source = await app.project.ensureIconSource();

      expect(source).toBe(path.join(projectDir, "placeholder-icon.png"));
      const bytes = await readFile(source);
      expect([...bytes.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      expect(bytes.readUInt32BE(16)).toBe(1024);
      expect(bytes.readUInt32BE(20)).toBe(1024);
    });

    it("throws a [native] error when a configured app.icon is missing", async () => {
      const framework = createCore(coreConfig, { plugins: [projectPlugin] });
      const app = framework.createApp({
        config: { ...validAppConfig, projectDir, app: { ...validAppConfig.app, icon: "nope.png" } }
      });

      await expect(app.project.ensureIconSource()).rejects.toThrow(
        '[native] app.icon "nope.png" was not found'
      );
    });
  });

  // -------------------------------------------------------------------------
  // Runtime: completeness / clean
  // -------------------------------------------------------------------------

  describe("runtime: completeness and clean", () => {
    it("completeness reports not-initialized before any mobile init", async () => {
      const app = createTestApp();
      expect(app.project.getCompleteness({ target: "android" })).toEqual({
        status: "not-initialized"
      });
    });

    it("clean removes the generated tree", async () => {
      const app = createTestApp();
      await app.project.generate({ target: "macos" });

      const result = await app.project.clean();

      expect(existsSync(projectDir)).toBe(false);
      expect(result.removed).toEqual([projectDir]);
    });
  });

  // -------------------------------------------------------------------------
  // Runtime: config validation
  // -------------------------------------------------------------------------

  describe("runtime: config validation failures", () => {
    it("throws a [native]-prefixed error for a missing identifier", () => {
      const framework = createCore(coreConfig, { plugins: [projectPlugin] });

      expect(() =>
        framework.createApp({
          config: {
            app: { name: "Test App", identifier: "" },
            web: validAppConfig.web,
            system: [],
            capabilities: {},
            projectDir
          }
        })
      ).toThrow(/^\[native\]/);
    });

    it("throws for an unknown config.system capability name", () => {
      const framework = createCore(coreConfig, { plugins: [projectPlugin] });

      expect(() =>
        framework.createApp({
          config: {
            app: { name: "Test App", identifier: "com.example.testapp" },
            web: validAppConfig.web,
            system: [{ name: "bogus-capability" }],
            capabilities: {},
            projectDir
          }
        })
      ).toThrow('[native] Unknown capability "bogus-capability"');
    });

    it("throws when deep-link is composed without a scheme", () => {
      const framework = createCore(coreConfig, { plugins: [projectPlugin] });

      expect(() =>
        framework.createApp({
          config: {
            app: { name: "Test App", identifier: "com.example.testapp" },
            web: validAppConfig.web,
            system: [{ name: "deep-link" }],
            capabilities: {},
            projectDir
          }
        })
      ).toThrow("[native] deep-link is composed in config.system");
    });

    it("succeeds with a fully valid config", () => {
      expect(() => createTestApp()).not.toThrow();
    });
  });

  // -------------------------------------------------------------------------
  // Types: API surface
  // -------------------------------------------------------------------------

  describe("types: API surface", () => {
    it("plugin name is the literal type 'project'", () => {
      expect(projectPlugin.name).toBe("project");
    });

    it("exposes registryRows and requiredFiles for doctor", () => {
      const app = createTestApp();
      expect(app.project.getRegistryRows()).toHaveLength(10);
      expect(app.project.getRequiredFiles({ target: "android" }).length).toBeGreaterThan(0);
    });
  });
});
