import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { applyProfileBlock } from "../../../mobile/profile";
import { applySymbolsBlock, patchAndroidSymbols } from "../../../mobile/symbols";

/** The Gradle file `tauri android init` leaves, cut down to what the patch reads. */
const GRADLE = "plugins {}\n";

describe("applySymbolsBlock", () => {
  it("asks for the symbol table on the release build type (bug: Play reports native code without debug symbols)", () => {
    const gradle = applySymbolsBlock(GRADLE);

    expect(gradle.startsWith(`${GRADLE}\n// MOKU-SYMBOLS-START\nandroid {\n`)).toBe(true);
    expect(gradle).toContain(
      '  buildTypes {\n    getByName("release") {\n      ndk { debugSymbolLevel = "SYMBOL_TABLE" }\n    }\n  }\n}\n// MOKU-SYMBOLS-END\n'
    );
  });

  it("points Gradle at the NDK the Rust was built with (bug: no default NDK installed, so the .so ships unstripped and no symbols are extracted)", () => {
    const gradle = applySymbolsBlock(GRADLE);

    expect(gradle).toContain(
      '  (System.getenv("NDK_HOME") ?: System.getenv("ANDROID_NDK_HOME"))\n    ?.takeIf { it.isNotBlank() }\n    ?.let { ndkPath = it }\n'
    );
  });

  it("changes nothing on a second pass (bug: one more block every build)", () => {
    const once = applySymbolsBlock(GRADLE);

    expect(applySymbolsBlock(once)).toBe(once);
  });

  it("replaces an older block in place and leaves the rest alone (bug: an upgrade keeps the old block or moves it)", () => {
    const older = `${GRADLE}\n// MOKU-SYMBOLS-START\nandroid {}\n// MOKU-SYMBOLS-END\ndependencies {}\n`;

    const gradle = applySymbolsBlock(older);

    expect(gradle).toBe(`${applySymbolsBlock(GRADLE).slice(0, -1)}\ndependencies {}\n`);
  });

  it("writes CRLF into a CRLF file (bug: mixed line endings in the Gradle file)", () => {
    const gradle = applySymbolsBlock("plugins {}\r\n");

    expect(gradle.replaceAll("\r\n", "")).not.toContain("\n");
  });

  it("survives a store pass after a debug pass (bug: the profile cut-out takes the symbols block with it)", () => {
    const debug = applySymbolsBlock(applyProfileBlock(GRADLE, "debug"));

    const store = applySymbolsBlock(applyProfileBlock(debug, "store"));

    expect(store).toBe(applySymbolsBlock(GRADLE));
  });
});

describe("patchAndroidSymbols", () => {
  let dir: string;
  let genDir: string;
  let gradlePath: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "moku-native-symbols-"));
    genDir = path.join(dir, "src-tauri", "gen", "android");
    gradlePath = path.join(genDir, "app", "build.gradle.kts");
    await mkdir(path.dirname(gradlePath), { recursive: true });
    await writeFile(gradlePath, GRADLE, "utf8");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("writes the block once, then reports the file unchanged (bug: every build rewrites the Gradle file)", async () => {
    const first = await patchAndroidSymbols(dir, genDir);
    const second = await patchAndroidSymbols(dir, genDir);

    expect(first).toEqual({ patched: [gradlePath], unchanged: [] });
    expect(second).toEqual({ patched: [], unchanged: [gradlePath] });
    expect(await readFile(gradlePath, "utf8")).toBe(applySymbolsBlock(GRADLE));
  });
});
