import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { generateTauriConf, stagePhoneWebBuild } from "../../../generators/tauri-conf";
import { resolve } from "../../../registry";
import { generatorInputComposing, generatorInputFor, generatorInputWith } from "./fixtures";

const confFor = (...args: Parameters<typeof generatorInputFor>) => {
  const [artifact] = generateTauriConf(generatorInputFor(...args));
  return JSON.parse(artifact?.content ?? "{}");
};

/** The generated tauri.conf.json text for an explicit capability composition. */
const contentComposing = (...args: Parameters<typeof generatorInputComposing>) =>
  generateTauriConf(generatorInputComposing(...args))[0]?.content ?? "";

const deepLinkConf = {
  desktop: { schemes: ["mycoolapp"] },
  mobile: [{ scheme: ["mycoolapp"], appLink: false }]
};

const notificationConf = { icon: "moku_notification_icon" };

/** The conf of a target whose `app.buildNumber` is `buildNumber`. */
const confWithBuildNumber = (target: "android" | "ios" | "macos", buildNumber: string) => {
  const app = { name: "My Cool App", identifier: "com.example.mycoolapp", buildNumber };
  const [artifact] = generateTauriConf(generatorInputWith(target, { app }));
  return JSON.parse(artifact?.content ?? "{}");
};

describe("generateTauriConf", () => {
  it("emits bundle.windows.certificateThumbprint only when it is configured", () => {
    const signed = JSON.parse(
      generateTauriConf(
        generatorInputWith("windows", { signing: { windows: { certificateThumbprint: "A1B2C3" } } })
      )[0]?.content ?? "{}"
    );
    const unsigned = confFor("windows");

    expect(signed.bundle.windows.certificateThumbprint).toBe("A1B2C3");
    expect(unsigned.bundle.windows).toBeUndefined();
  });

  it("writes a single src-tauri/tauri.conf.json artifact", () => {
    const artifacts = generateTauriConf(generatorInputFor("macos"));
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]?.path).toBe("src-tauri/tauri.conf.json");
  });

  it("carries app identity", () => {
    const conf = confFor("macos");
    expect(conf.productName).toBe("My Cool App");
    expect(conf.identifier).toBe("com.example.mycoolapp");
  });

  it("wires beforeDevCommand/beforeBuildCommand in object form with an explicit web cwd", () => {
    const conf = confFor("macos");
    expect(conf.build).toEqual({
      beforeDevCommand: { script: "bun run dev", cwd: path.resolve(".") },
      beforeBuildCommand: { script: "bun run build", cwd: path.resolve(".") },
      devUrl: "http://localhost:5173",
      frontendDist: "../../../dist",
      removeUnusedCommands: true
    });
  });

  it("resolves frontendDist from src-tauri, honouring web.cwd, in POSIX form", () => {
    const input = generatorInputWith("macos", {
      web: {
        build: "bun run build",
        devCommand: "bun run dev",
        devUrl: "http://localhost:5173",
        dist: "build",
        cwd: "apps/web"
      }
    });
    const [artifact] = generateTauriConf(input);
    const conf = JSON.parse(artifact?.content ?? "{}");

    expect(conf.build.frontendDist).toBe("../../../apps/web/build");
    expect(conf.build.beforeBuildCommand.cwd).toBe(path.resolve("apps/web"));
  });

  it("clones the art on macOS only, and gives cmd on Windows a line without quotes (bug: a Linux or Windows host cannot build for Android)", () => {
    const opts = {
      build: "bun run build",
      dist: path.resolve("dist"),
      cwd: path.resolve("."),
      projectDirectory: path.resolve(".moku/tauri"),
      target: "android"
    } as const;

    expect(stagePhoneWebBuild(opts, "darwin")).toContain(" && cp -cRL '");
    expect(stagePhoneWebBuild(opts, "linux")).toContain(" && cp -RL '");
    const web = String.raw`.moku\tauri\src-tauri\gen\android\webassets\src\main\assets\web`;
    expect(stagePhoneWebBuild(opts, "win32")).toBe(
      String.raw`(bun run build) && (if exist ${web} rmdir /s /q ${web}) && xcopy dist ${web}\ /e /h /i /q /y`
    );
    for (const folder of ["web build", "web,build", "web;build", "web=build"]) {
      expect(() => stagePhoneWebBuild({ ...opts, dist: path.resolve(folder) }, "win32")).toThrow(
        `[native] A Windows host cannot stage the web build: "${folder}"`
      );
    }
  });

  // A Windows host hands the command to cmd, not to sh.
  describe.skipIf(process.platform === "win32")("the before-build command, run by sh", () => {
    let root: string;

    beforeEach(() => {
      // A space and a quote: both are legal in a macOS folder name.
      root = mkdtempSync(path.join(os.tmpdir(), "ann's game "));
    });
    afterEach(() => rmSync(root, { recursive: true, force: true }));

    /** Runs the generated command the way tauri does and returns the staged web directory. */
    const stage = (build: string, target: "android" | "ios" = "ios"): string => {
      const web = {
        build,
        devCommand: "true",
        devUrl: "http://localhost:5173",
        dist: "dist",
        cwd: root
      };
      const [artifact] = generateTauriConf(
        generatorInputWith(target, { web, projectDir: path.join(root, ".moku/tauri") })
      );
      const { script, cwd } = JSON.parse(artifact?.content ?? "{}").build.beforeBuildCommand;
      execFileSync("/bin/sh", ["-c", script], { cwd, stdio: "ignore" });
      const assets =
        target === "ios" ? "gen/apple/assets" : "gen/android/webassets/src/main/assets";
      return path.join(root, ".moku/tauri/src-tauri", assets, "web");
    };

    it("stages an Android build into the pack's assets, over the old copy (bug: the pack ships empty, or with dropped art)", () => {
      stage("mkdir -p dist && echo old > dist/gone.webp", "android");
      const web = stage("rm dist/gone.webp; echo page > dist/index.html", "android");

      expect(readFileSync(path.join(web, "index.html"), "utf8")).toBe("page\n");
      expect(existsSync(path.join(web, "gone.webp"))).toBe(false);
    });

    it("replaces the staged build with the fresh one (bug: art the game dropped keeps shipping)", () => {
      stage("mkdir -p dist/board && echo old > dist/gone.webp && echo 1 > dist/board/a.ktx2");
      const web = stage("rm dist/gone.webp; echo 2 > dist/board/a.ktx2");

      expect(readFileSync(path.join(web, "board/a.ktx2"), "utf8")).toBe("2\n");
      expect(existsSync(path.join(web, "gone.webp"))).toBe(false);
    });

    it("ships the file behind a link (bug: the link points outside the app and the picture is missing)", () => {
      mkdirSync(path.join(root, "dist"));
      writeFileSync(path.join(root, "art.webp"), "art");
      symlinkSync(path.join(root, "art.webp"), path.join(root, "dist/art.webp"));
      const web = stage("true");
      rmSync(path.join(root, "art.webp"));

      expect(readFileSync(path.join(web, "art.webp"), "utf8")).toBe("art");
    });

    it("runs a web build that ends in a comment (bug: the comment swallows the copy, sh fails)", () => {
      const web = stage("mkdir -p dist && echo page > dist/index.html # release");

      expect(readFileSync(path.join(web, "index.html"), "utf8")).toBe("page\n");
    });

    it("fails when the web build fails, and keeps its exit code (bug: an old build ships as the new one)", () => {
      mkdirSync(path.join(root, "dist"));
      expect(() => stage("true; exit 3")).toThrow(expect.objectContaining({ status: 3 }));
    });
  });

  it("declares the five bundle icon paths tauri icon produces", () => {
    const conf = confFor("macos");
    expect(conf.bundle.icon).toEqual([
      "icons/32x32.png",
      "icons/128x128.png",
      "icons/128x128@2x.png",
      "icons/icon.icns",
      "icons/icon.ico"
    ]);
  });

  it("keeps the android block empty and gives iOS only its minimum when nothing is set", () => {
    const conf = confFor("macos");
    expect(conf.bundle.iOS).toEqual({ minimumSystemVersion: "15.0" });
    expect(conf.bundle.android).toEqual({});
    expect(conf.bundle.macOS).toBeUndefined();
    expect(conf.bundle.category).toBeUndefined();
  });

  it("emits store metadata keys only when configured", () => {
    const input = generatorInputWith("macos", {
      app: {
        name: "My Cool App",
        identifier: "com.example.mycoolapp",
        version: "1.2.3",
        category: "Productivity",
        buildNumber: "42"
      },
      signing: {
        apple: { macosMinimumSystemVersion: "12.0", iosMinimumSystemVersion: "16.4" }
      }
    });
    const [artifact] = generateTauriConf(input);
    const conf = JSON.parse(artifact?.content ?? "{}");

    expect(conf.bundle.category).toBe("Productivity");
    expect(conf.bundle.iOS).toEqual({ minimumSystemVersion: "16.4", bundleVersion: "42" });
    expect(conf.bundle.macOS).toEqual({ minimumSystemVersion: "12.0", bundleVersion: "42" });
  });

  it("threads Apple signing identifiers into the iOS and macOS bundle blocks", () => {
    const input = generatorInputWith("macos", {
      signing: {
        apple: {
          teamId: "ABCDE12345",
          signingIdentity: "Developer ID Application: Alex (ABCDE12345)",
          providerShortName: "AlexCo",
          entitlements: "apple/App.entitlements"
        }
      }
    });
    const [artifact] = generateTauriConf(input);
    const conf = JSON.parse(artifact?.content ?? "{}");

    expect(conf.bundle.iOS).toEqual({
      developmentTeam: "ABCDE12345",
      minimumSystemVersion: "15.0"
    });
    expect(conf.bundle.macOS).toEqual({
      signingIdentity: "Developer ID Application: Alex (ABCDE12345)",
      providerShortName: "AlexCo",
      entitlements: "../../../apple/App.entitlements"
    });
  });

  it("points macOS entitlements at the generated sandbox plist for an App Store build", () => {
    const input = generatorInputWith("macos", { signing: { apple: { appStore: true } } });
    const [artifact] = generateTauriConf(input);
    const conf = JSON.parse(artifact?.content ?? "{}");

    expect(conf.bundle.macOS).toEqual({ entitlements: "Entitlements.plist" });
  });

  it("carries a plugins block holding ONLY the capabilities that have config", () => {
    const conf = confFor("macos");
    // All five are composed; deep-link and notification are the two whose plugin takes config.
    expect(conf.plugins).toEqual({ "deep-link": deepLinkConf, notification: notificationConf });
  });

  it("keeps an empty plugins object when nothing is composed", () => {
    const content = contentComposing("macos", []);
    expect(JSON.parse(content).plugins).toEqual({});
    expect(content).toContain('"plugins": {}');
  });

  it("writes NO key for a capability whose Tauri plugin deserializes unit", () => {
    // store and clipboard-manager take no config at all: a `{}` map under their key aborts
    // startup with `invalid type: map, expected unit`.
    const content = contentComposing("macos", [
      resolve("store"),
      resolve("clipboard-manager"),
      resolve("tray")
    ]);

    expect(JSON.parse(content).plugins).toEqual({});
    expect(content).not.toContain("clipboard-manager");
  });

  it.each([
    "macos",
    "windows",
    "linux",
    "ios",
    "android"
  ] as const)("writes plugins.notification.icon on %s (bug: Android shows the default icon, or a target gets no map and the vendored crate's config is never exercised)", target => {
    const conf = JSON.parse(contentComposing(target, [resolve("notification")]));

    expect(conf.plugins.notification.icon).toBe("moku_notification_icon");
  });

  it("writes the deep-link key in desktop+mobile form, and only that key", () => {
    const content = contentComposing("macos", [
      resolve("store"),
      resolve("deep-link", { mode: "scheme", scheme: "mycoolapp" })
    ]);

    expect(JSON.parse(content).plugins).toEqual({ "deep-link": deepLinkConf });
  });

  it("omits tray's plugins block on a mobile target (platform-filtered upstream)", () => {
    const conf = confFor("ios");
    expect(conf.plugins).toEqual({ "deep-link": deepLinkConf, notification: notificationConf });
  });

  it("writes the first window with its title only when no background colour is set", () => {
    expect(confFor("ios").app.windows).toEqual([{ title: "My Cool App" }]);
  });

  it("paints the first window with app.backgroundColor when it is set", () => {
    const input = generatorInputWith("ios", {
      app: { name: "My Cool App", identifier: "com.example.mycoolapp", backgroundColor: "#10161d" }
    });
    const conf = JSON.parse(generateTauriConf(input)[0]?.content ?? "{}");

    expect(conf.app.windows).toEqual([{ title: "My Cool App", backgroundColor: "#10161d" }]);
  });

  describe("bundle.android.versionCode", () => {
    it("is a JSON number on android (bug: Tauri refuses a string versionCode)", () => {
      expect(confWithBuildNumber("android", "42").bundle.android).toStrictEqual({
        versionCode: 42
      });
    });

    it.each([
      ["1", 1],
      ["2100000000", 2_100_000_000]
    ])("accepts the bound %s (bug: an edge a store accepts is refused)", (buildNumber, versionCode) => {
      expect(confWithBuildNumber("android", buildNumber).bundle.android).toEqual({ versionCode });
    });

    it.each([
      "0",
      "2100000001",
      "1.0.3",
      "007",
      "99999999999999999999"
    ])("refuses %s on android (bug: Tauri fails on it deep inside the build)", buildNumber => {
      expect(() => confWithBuildNumber("android", buildNumber)).toThrow(
        `[native] app.buildNumber "${buildNumber}" is not a valid Android versionCode.\n  Use a whole number from 1 to 2100000000, such as "42".`
      );
    });

    it.each([
      "ios",
      "macos"
    ] as const)("leaves %s alone (bug: a legal bundle version is refused, or a number leaks onto another platform)", target => {
      const conf = confWithBuildNumber(target, "1.0.3");

      expect(conf.bundle.android).toEqual({});
      expect(JSON.stringify(conf.bundle.android)).not.toContain("versionCode");
    });

    it("keeps android empty without a build number", () => {
      expect(confFor("android").bundle.android).toEqual({});
    });
  });

  describe("build.removeUnusedCommands", () => {
    it.each([
      "macos",
      "android"
    ] as const)("strips unused commands from a store build on %s (bug: every plugin command stays in the binary)", target => {
      expect(confFor(target, "store").build.removeUnusedCommands).toBe(true);
    });

    it("stays out of a debug build (bug: the debug page loses a command it calls)", () => {
      expect(confFor("android", "debug").build).not.toHaveProperty("removeUnusedCommands");
    });

    it("stays out of a dev build (bug: a dev page loses the agent's commands)", () => {
      expect(confFor("android", "dev").build).not.toHaveProperty("removeUnusedCommands");
    });
  });

  describe("the main window's devtools", () => {
    it("is on for ios in the debug profile (bug: Safari Web Inspector cannot attach)", () => {
      expect(confFor("ios", "debug").app.windows).toEqual([
        { title: "My Cool App", devtools: true }
      ]);
    });

    it.each([
      ["android", "debug"],
      ["ios", "store"],
      ["ios", "dev"]
    ] as const)("is absent on %s in the %s profile (bug: the inspector open in a tester's or player's build, or Android debug output changed)", (target, profile) => {
      expect(confFor(target, profile).app.windows).toEqual([{ title: "My Cool App" }]);
    });
  });
});
