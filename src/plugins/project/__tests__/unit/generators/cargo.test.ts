import { describe, expect, it } from "vitest";

import { generateCargo, sanitizePackageName } from "../../../generators/cargo";
import { resolve } from "../../../registry";
import { generatorInputComposing, generatorInputFor } from "./fixtures";

/** The Android-only dependency table: the crates that read the asset pack. */
const ANDROID_TARGET_TABLE = [
  `[target.'cfg(target_os = "android")'.dependencies]`,
  'jni = "0.21"',
  'ndk = "0.9"',
  'ndk-context = "0.1"',
  'ndk-sys = "0.6"'
].join("\n");

/** The iOS-only dependency table every generated Cargo.toml ends with. */
const IOS_TARGET_TABLE = [`[target.'cfg(target_os = "ios")'.dependencies]`, 'objc2 = "0.6"'].join(
  "\n"
);

/** The size profile every generated Cargo.toml carries, up to its per-target `strip` line. */
const RELEASE_PROFILE = [
  "[profile.release]",
  "codegen-units = 1",
  "lto = true",
  'opt-level = "s"',
  'panic = "abort"'
].join("\n");

/** The generated Cargo.toml for an explicit capability composition. */
const cargoFor = (...args: Parameters<typeof generatorInputComposing>) =>
  generateCargo(generatorInputComposing(...args))[0]?.content ?? "";

/** The plain `[dependencies]` table of a Cargo.toml, up to the next table header. */
const dependenciesTable = (toml: string) =>
  toml.slice(toml.indexOf("[dependencies]"), toml.indexOf("[profile.release]"));

describe("sanitizePackageName", () => {
  it("lowercases and hyphenates a display name", () => {
    expect(sanitizePackageName("My Cool App!")).toBe("my-cool-app");
  });

  it("falls back for an empty name", () => {
    expect(sanitizePackageName("")).toBe("moku-native-app");
  });

  it("prefixes a numeric-leading slug so it starts with a letter", () => {
    expect(sanitizePackageName("2Fast")).toBe("app-2fast");
  });
});

describe("generateCargo", () => {
  it("writes a single src-tauri/Cargo.toml artifact", () => {
    const artifacts = generateCargo(generatorInputFor("macos"));
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]?.path).toBe("src-tauri/Cargo.toml");
  });

  it("names the package from the sanitized app name, lib name underscored", () => {
    const [artifact] = generateCargo(generatorInputFor("macos"));
    expect(artifact?.content).toContain('name = "my-cool-app"');
    expect(artifact?.content).toContain('name = "my_cool_app_lib"');
  });

  it("pins one crate dependency per capability that carries a crate", () => {
    const [artifact] = generateCargo(generatorInputFor("macos"));
    expect(artifact?.content).toContain('tauri-plugin-store = "^2"');
    expect(artifact?.content).toContain('tauri-plugin-deep-link = "^2"');
  });

  it("does not pin a crate for tray (a core Tauri cargo feature, not a plugin)", () => {
    const [artifact] = generateCargo(generatorInputFor("macos"));
    expect(artifact?.content).not.toContain("tauri-plugin-tray");
  });

  it("enables tray's cargo feature on the tauri dependency", () => {
    const [artifact] = generateCargo(generatorInputFor("macos"));
    expect(artifact?.content).toContain('tauri = { version = "~2.12", features = ["tray-icon"] }');
  });

  it("emits an empty feature list when no capability contributes a cargo feature", () => {
    const [artifact] = generateCargo(generatorInputFor("ios"));
    expect(artifact?.content).toContain('tauri = { version = "~2.12", features = [] }');
  });

  it("pins tauri to 2.12.x with a tilde (bug: a bare 2.12 is a caret, so cargo takes tauri 2.13 against @tauri-apps/api 2.12) — tauri-build keeps its own 2.x line", () => {
    const toml = cargoFor("macos", []);
    expect(toml).toContain('tauri = { version = "~2.12", features = [] }');
    expect(toml).toContain('tauri-build = { version = "2", features = [] }');
  });

  it.each([
    "macos",
    "windows",
    "linux",
    "ios",
    "android"
  ] as const)("ends with the Android-only and iOS-only tables on %s (bug: a desktop or iOS build compiles the NDK crates)", target => {
    const tail = `\n\n${ANDROID_TARGET_TABLE}\n\n${IOS_TARGET_TABLE}\n`;
    expect(cargoFor(target, []).slice(-tail.length)).toBe(tail);
  });

  it("keeps objc2 out of the plain [dependencies] table", () => {
    const toml = cargoFor("ios", [resolve("store")]);
    expect(dependenciesTable(toml)).not.toContain("objc2");
    expect(toml.match(/objc2/g)).toHaveLength(1);
  });

  it("pins the haptics crate on its 2.x line", () => {
    expect(cargoFor("ios", [resolve("haptics")])).toContain('tauri-plugin-haptics = "^2"');
  });

  it("pins the opener crate on its 2.x line", () => {
    expect(cargoFor("android", [resolve("opener")])).toContain('tauri-plugin-opener = "^2"');
  });

  it("adds no dependency line for back (core permissions only)", () => {
    expect(dependenciesTable(cargoFor("android", [resolve("back")]))).toBe(
      [
        "[dependencies]",
        'tauri = { version = "~2.12", features = [] }',
        'serde = { version = "1", features = ["derive"] }',
        'serde_json = "1"',
        "",
        ""
      ].join("\n")
    );
  });

  it("links the shell as a path crate, never a version (bug: plugin not linked / published crate looked up)", () => {
    const dependencies = dependenciesTable(cargoFor("android", [resolve("shell")]));

    expect(dependencies).toContain('tauri-plugin-moku-shell = { path = "../plugins/moku-shell" }');
    expect(dependencies).not.toContain('tauri-plugin-moku-shell = "');
  });

  it("links purchases as a second path crate beside the shell (bug: lib.rs calls a crate cargo never resolves)", () => {
    const dependencies = dependenciesTable(
      cargoFor("android", [resolve("purchases"), resolve("shell")])
    );

    expect(dependencies).toContain(
      'tauri-plugin-moku-purchases = { path = "../plugins/moku-purchases" }'
    );
    expect(dependencies).toContain('tauri-plugin-moku-shell = { path = "../plugins/moku-shell" }');
  });

  it("links notification as a path crate, never the crates.io line (bug: the app builds the unpatched published plugin)", () => {
    const dependencies = dependenciesTable(cargoFor("ios", [resolve("notification")]));

    expect(dependencies).toContain(
      'tauri-plugin-notification = { path = "../plugins/notification" }'
    );
    expect(dependencies).not.toContain('tauri-plugin-notification = "');
  });

  it("writes the exact Cargo.toml for a composed mobile app", () => {
    expect(cargoFor("ios", [resolve("store"), resolve("haptics")])).toBe(
      [
        "[package]",
        'name = "my-cool-app"',
        'version = "1.2.3"',
        'edition = "2021"',
        "",
        "[lib]",
        'name = "my_cool_app_lib"',
        'crate-type = ["staticlib", "cdylib", "rlib"]',
        "",
        "[build-dependencies]",
        'tauri-build = { version = "2", features = [] }',
        "",
        "[dependencies]",
        'tauri = { version = "~2.12", features = [] }',
        'serde = { version = "1", features = ["derive"] }',
        'serde_json = "1"',
        'tauri-plugin-haptics = "^2"',
        'tauri-plugin-store = "^2"',
        "",
        RELEASE_PROFILE,
        "strip = true",
        "",
        ANDROID_TARGET_TABLE,
        "",
        IOS_TARGET_TABLE,
        ""
      ].join("\n")
    );
  });

  it.each([
    ["macos", "store"],
    ["windows", "store"],
    ["linux", "store"],
    ["ios", "store"],
    ["ios", "debug"]
  ] as const)("carries the size profile and strips everything on %s in the %s profile (bug: a 40 MB library in the store)", (target, profile) => {
    const [artifact] = generateCargo(generatorInputFor(target, profile));

    expect(artifact?.content).toContain(`\n\n${RELEASE_PROFILE}\nstrip = true\n\n`);
  });

  it.each([
    "store",
    "debug"
  ] as const)("keeps the symbol table on android in the %s profile, dropping only the debug info (bug: Play gets native code without debug symbols)", profile => {
    const [artifact] = generateCargo(generatorInputFor("android", profile));

    expect(artifact?.content).toContain(`\n\n${RELEASE_PROFILE}\nstrip = "debuginfo"\n\n`);
  });

  describe("the devtools feature", () => {
    it("is on for ios in the debug profile (bug: the window flag alone does nothing in a release build)", () => {
      const [artifact] = generateCargo(generatorInputFor("ios", "debug"));

      expect(artifact?.content).toContain('tauri = { version = "~2.12", features = ["devtools"] }');
    });

    it.each([
      ["android", "debug"],
      ["ios", "store"],
      ["ios", "dev"]
    ] as const)("is absent on %s in the %s profile (bug: the inspector compiled into a tester's or player's build)", (target, profile) => {
      const [artifact] = generateCargo(generatorInputFor(target, profile));

      expect(artifact?.content).toContain('tauri = { version = "~2.12", features = [] }');
    });

    it("stays in the sorted, deduped list (bug: the feature named twice, or Cargo.toml churning its order)", () => {
      const capabilities = [resolve("tray"), { ...resolve("store"), cargoFeatures: ["devtools"] }];
      const [artifact] = generateCargo({
        ...generatorInputComposing("ios", capabilities),
        profile: "debug"
      });

      expect(artifact?.content).toContain(
        'tauri = { version = "~2.12", features = ["devtools", "tray-icon"] }'
      );
    });
  });
});
