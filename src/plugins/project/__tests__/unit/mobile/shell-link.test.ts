import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Config } from "../../../../../config";
import { assertShellLinked, checkShellLinked } from "../../../mobile/shell-link";
import { baseGlobalConfig } from "../generators/fixtures";

/** The error a tree initialised before the shell was added fails with. */
const NOT_LINKED =
  "[native] the shell plugin is not linked into gen/android (tree initialised before the shell was added).\n  Run clean for android and build again.";

/**
 * `gen/android/tauri.settings.gradle` as the Tauri CLI writes it for one plugin: the Gradle
 * project is named after the cargo package, its directory is the crate's `android` folder. A
 * crates.io plugin lives in the cargo registry; a local crate lives under `plugins/`.
 */
const settingsFor = (
  plugin: string,
  directory = `/home/me/.cargo/registry/src/index.crates.io-1949cf8c6b5b557f/${plugin}-2.8.1`
) => `include ':${plugin}'\nproject(':${plugin}').projectDir = new File("${directory}/android")\n`;

/** The settings entry of a local crate generated under `<projectDir>/plugins/<crate>`. */
const localSettingsFor = (crate: string) =>
  settingsFor(`tauri-plugin-${crate}`, `../../../../plugins/${crate}`);

/** The settings entry a Windows host writes for a local crate, joined with `separator`. */
const windowsSettingsFor = (crate: string, separator: string) =>
  settingsFor(
    `tauri-plugin-${crate}`,
    ["C:", "repo", ".moku", "tauri", "plugins", crate].join(separator)
  );

/** The link check of an android store build over `global`. */
const androidStoreCheck = (global: Config) =>
  checkShellLinked({ global, target: "android", profile: "store" });

describe("shell linkage", () => {
  let dir: string;
  let genDir: string;
  let settingsPath: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "moku-native-shell-link-"));
    genDir = path.join(dir, "src-tauri", "gen", "android");
    settingsPath = path.join(genDir, "tauri.settings.gradle");
    await mkdir(genDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** A config composing exactly `system`. */
  const composing = (system: Config["system"]): Config => ({
    ...baseGlobalConfig,
    projectDir: dir,
    system,
    capabilities: {}
  });

  it("passes when tauri.settings.gradle names moku-shell", async () => {
    await writeFile(settingsPath, localSettingsFor("moku-shell"), "utf8");

    await expect(assertShellLinked({ genDirectory: genDir })).resolves.toBeUndefined();
  });

  it("fails with the clean-and-rebuild fix when moku-shell is not linked (bug: every __MOKU_NATIVE__ call fails at runtime with no build error)", async () => {
    await expect(assertShellLinked({ genDirectory: genDir })).rejects.toThrow(NOT_LINKED);

    await writeFile(settingsPath, settingsFor("tauri-plugin-haptics"), "utf8");
    await expect(assertShellLinked({ genDirectory: genDir })).rejects.toThrow(NOT_LINKED);
  });

  it("checks a debug android build even without a system entry (bug: a debug build without the console bridge passes the link check)", async () => {
    await writeFile(settingsPath, settingsFor("tauri-plugin-haptics"), "utf8");

    await expect(
      checkShellLinked({ global: composing([]), target: "android", profile: "debug" })
    ).rejects.toThrow(NOT_LINKED);
  });

  it("names the missing moku-purchases when only the shell is linked (bug: every purchases call fails at runtime with no build error)", async () => {
    const purchasesNotLinked =
      "[native] the moku-purchases plugin is not linked into gen/android (tree initialised before the moku-purchases was added).\n  Run clean for android and build again.";
    await writeFile(settingsPath, localSettingsFor("moku-shell"), "utf8");

    await expect(
      assertShellLinked({
        genDirectory: genDir,
        crates: ["plugins/moku-shell", "plugins/moku-purchases"]
      })
    ).rejects.toThrow(purchasesNotLinked);
    await expect(
      checkShellLinked({
        global: composing([{ name: "purchases" }]),
        target: "android",
        profile: "store"
      })
    ).rejects.toThrow(purchasesNotLinked);
  });

  it("passes a store build with purchases when both crates are linked", async () => {
    await writeFile(
      settingsPath,
      localSettingsFor("moku-shell") + localSettingsFor("moku-purchases"),
      "utf8"
    );

    await expect(
      checkShellLinked({
        global: composing([{ name: "purchases" }]),
        target: "android",
        profile: "store"
      })
    ).resolves.toBeUndefined();
  });

  describe("the notification crate (a patched copy of a crates.io plugin of the same name)", () => {
    const notificationNotLinked =
      "[native] the notification plugin is not linked into gen/android (tree initialised before the notification was added).\n  Run clean for android and build again.";

    it("fails when the tree links the crates.io plugin of the same name (bug: a gen/android made before this change builds the unpatched Kotlin)", async () => {
      await writeFile(settingsPath, settingsFor("tauri-plugin-notification"), "utf8");

      await expect(androidStoreCheck(composing([{ name: "notification" }]))).rejects.toThrow(
        notificationNotLinked
      );
    });

    it("passes once the tree links the local crate by its path", async () => {
      await writeFile(settingsPath, localSettingsFor("notification"), "utf8");

      await expect(
        androidStoreCheck(composing([{ name: "notification" }]))
      ).resolves.toBeUndefined();
    });

    it.each([
      [
        "a sibling crate whose name starts with the directory",
        "../../../../plugins/notification-extra"
      ],
      [
        "a project directory that merely contains plugins/notification",
        "/work/plugins/notification/app/.moku/tauri/gen"
      ]
    ])("does not pass for %s (bug: a bare directory substring links a crate that is not there)", async (_name, directory) => {
      await writeFile(settingsPath, settingsFor("tauri-plugin-notification", directory), "utf8");

      await expect(androidStoreCheck(composing([{ name: "notification" }]))).rejects.toThrow(
        notificationNotLinked
      );
    });

    it.each([
      ["single backslashes", "\\"],
      ["escaped backslashes", "\\\\"]
    ])("matches the crate path a Windows host writes with %s (bug: a correct Windows tree fails the check forever)", async (_name, separator) => {
      await writeFile(
        settingsPath,
        ["moku-shell", "moku-purchases", "notification"]
          .map(crate => windowsSettingsFor(crate, separator))
          .join(""),
        "utf8"
      );

      await expect(
        androidStoreCheck(composing([{ name: "purchases" }, { name: "notification" }]))
      ).resolves.toBeUndefined();
    });
  });

  it("is a no-op on ios even with shell and notification composed (bug: an iOS caller gets a gen/android error)", async () => {
    await expect(
      checkShellLinked({
        global: composing([{ name: "shell" }, { name: "notification" }]),
        target: "ios",
        profile: "store"
      })
    ).resolves.toBeUndefined();
  });

  it("is a no-op for a store build that does not compose shell", async () => {
    await expect(
      checkShellLinked({
        global: composing([{ name: "haptics" }]),
        target: "android",
        profile: "store"
      })
    ).resolves.toBeUndefined();
  });
});
