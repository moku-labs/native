import { describe, expect, it } from "vitest";

import type { BuildProfile } from "../../../../../config";
import { generateShell } from "../../../generators/shell";
import { SHELL_DEVICE_PLACEHOLDER } from "../../../generators/shell/rust";
import { resolve } from "../../../registry";
import { generatorInputComposing } from "./fixtures";

/** Where the shell crate lives, relative to `projectDir`. */
const CRATE = "plugins/moku-shell";

/** One file of the shell crate generated for a target (android by default) with the shell composed. */
const shellFile = (
  profile: BuildProfile,
  relative: string,
  target: "android" | "ios" = "android"
) =>
  generateShell(generatorInputComposing(target, [resolve("shell")]), profile).find(
    artifact => artifact.path === `${CRATE}/${relative}`
  )?.content ?? "";

/** How often `text` contains `part`. */
const occurrences = (text: string, part: string) => text.split(part).length - 1;

/** Every double-quoted string inside the `[ … ]` assigned to `anchor` (`anchor … = [ … ]`). */
const quotedListAfter = (text: string, anchor: string) => {
  const start = text.indexOf("[", text.indexOf("=", text.indexOf(anchor)));
  const list = text.slice(start, text.indexOf("]", start));
  return [...list.matchAll(/"([^"]+)"/g)].map(match => match[1]);
};

describe("generateShell", () => {
  it("generates nothing under plugins/ when shell is not composed (backward compatibility)", () => {
    const input = generatorInputComposing("android", [resolve("store"), resolve("haptics")]);

    expect(generateShell(input, "debug")).toEqual([]);
  });

  it("Cargo.toml carries `links` (bug: the CLI never finds the plugin's Android library)", () => {
    expect(shellFile("store", "Cargo.toml")).toContain('links = "tauri-plugin-moku-shell"');
  });

  it("Cargo.toml pins tauri to 2.12.x (bug: a caret lets cargo take tauri 2.13 against @tauri-apps/api 2.12)", () => {
    expect(shellFile("store", "Cargo.toml")).toContain('tauri = { version = "~2.12" }');
  });

  it("MokuShellProfile.DEBUG follows the profile (bug: WebView debugging left on in a store app)", () => {
    const debugProfile = "android/src/main/java/app/moku/shell/MokuShellProfile.kt";

    expect(shellFile("debug", debugProfile)).toContain("const val DEBUG = true");
    expect(shellFile("store", debugProfile)).toContain("const val DEBUG = false");
  });

  it("MokuShellProfile.DEBUG stays off in the dev profile (bug: WebView debugging in a tester's build)", () => {
    const debugProfile = "android/src/main/java/app/moku/shell/MokuShellProfile.kt";

    expect(shellFile("dev", debugProfile)).toContain("const val DEBUG = false");
  });

  it("default.toml grants exactly the six commands build.rs declares (bug: share or info denied at runtime)", () => {
    const commands = quotedListAfter(shellFile("store", "build.rs"), "COMMANDS");
    const granted = quotedListAfter(shellFile("store", "permissions/default.toml"), "permissions");

    expect(commands).toEqual(["set_frame_rate", "thermal", "insets", "log", "share", "info"]);
    expect(granted).toEqual(commands.map(command => `allow-${command?.replaceAll("_", "-")}`));
  });

  it.each([
    ["android", "debug"],
    ["android", "dev"],
    ["android", "store"],
    ["ios", "debug"],
    ["ios", "dev"],
    ["ios", "store"]
  ] as const)("the device placeholder occurs once in page.js, and lib.rs names the same token (%s, %s) (bug: Rust replacen misses, so the device is always null)", (target, profile) => {
    const page = shellFile(profile, "src/page.js", target);

    expect(occurrences(page, SHELL_DEVICE_PLACEHOLDER)).toBe(1);
    expect(page).toContain(`var DEVICE = ${SHELL_DEVICE_PLACEHOLDER};`);
    expect(occurrences(shellFile(profile, "src/lib.rs", target), SHELL_DEVICE_PLACEHOLDER)).toBe(1);
  });

  it("an iOS tree still carries the Android module (bug: build.rs android_path points at a folder that is gone)", () => {
    const generated = generateShell(
      generatorInputComposing("ios", [resolve("shell")]),
      "store"
    ).map(artifact => artifact.path);

    expect(generated).toContain(`${CRATE}/android/build.gradle.kts`);
    expect(generated).toContain(`${CRATE}/src/lib.rs`);
    expect(generated).toContain(`${CRATE}/src/page.js`);
  });

  it("Cargo.toml depends on libc (bug: the device read does not compile on a platform with no libc crate)", () => {
    expect(shellFile("store", "Cargo.toml")).toContain('libc = "0.2"');
  });
});

describe("generateShell — lib.rs reads the device in Rust", () => {
  const lib = shellFile("store", "src/lib.rs");
  const testModule = lib.slice(lib.indexOf("#[cfg(test)]"));

  it("defines the pure helpers and a cfg arm per platform, with a host fallback (bug: the crate does not compile on the host, or reads nothing on one platform)", () => {
    for (const name of ["clean", "parse_sdk", "ram_gb", "phys_bytes", "read_device"]) {
      expect(lib, name).toContain(`fn ${name}(`);
    }
    expect(lib).toContain('#[cfg(target_os = "ios")]\nfn read_device()');
    expect(lib).toContain('#[cfg(target_os = "android")]\nfn read_device()');
    expect(lib).toContain(
      '#[cfg(not(any(target_os = "ios", target_os = "android")))]\nfn read_device()'
    );
    expect(lib).toContain("libc::sysctlbyname");
    expect(lib).toContain("libc::__system_property_get");
  });

  it("rounds RAM up and guards the multiplication (bug: round instead of ceil reads 5 GB on the A26, a plain product overflows on 32-bit)", () => {
    expect(lib).toContain("div_ceil(1 << 30)");
    expect(lib).toContain("checked_mul");
    expect(lib).toContain("sysconf(libc::_SC_PHYS_PAGES) as i64");
    expect(lib).toContain("sysconf(libc::_SC_PAGESIZE) as i64");
  });

  it("never panics: no unwrap, expect or panic anywhere in the file (bug: a failing read aborts the app at init)", () => {
    expect(lib).not.toMatch(/\.unwrap\(\)|\.expect\(|panic!/);
  });

  it("replaces the placeholder once, in the init script (bug: the page script runs with a null device)", () => {
    expect(lib).toContain("replacen(DEVICE_PLACEHOLDER");
    expect(lib).toContain(".js_init_script(page_script(&read_device()))");
  });

  it("ships a test module with the cases the rules stand on (bug: a rule changes and no cargo test notices)", () => {
    expect(testModule.startsWith("#[cfg(test)]\nmod tests {")).toBe(true);
    // The A26 reads 5_691_174_912 bytes and is a 6 GB phone.
    expect(testModule).toContain("assert_eq!(ram_gb(Some(5_691_174_912)), Some(6));");
    expect(testModule).toContain("assert_eq!(phys_bytes(1_500_000, 4096), Some(6_144_000_000));");
    expect(testModule).toContain("assert_eq!(phys_bytes(-1, 4096), None);");
    expect(testModule).toContain('assert_eq!(parse_sdk("x"), None);');
    expect(testModule).toContain('assert_eq!(clean("  "), None);');
  });
});
