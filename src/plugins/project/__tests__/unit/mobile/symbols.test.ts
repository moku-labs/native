import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { applyProfileBlock } from "../../../mobile/profile";
import { applySymbolsBlock, patchAndroidSymbols } from "../../../mobile/symbols";

/** The Gradle file `tauri android init` leaves, cut down to what the patch reads. */
const GRADLE = "plugins {}\n";

describe("applySymbolsBlock", () => {
  it("asks for the FULL level on the release build type (bug: SYMBOL_TABLE keeps .rodata, where Tauri embeds the frontend, so each symbol file is as big as the library)", () => {
    const gradle = applySymbolsBlock(GRADLE);

    expect(gradle.startsWith(`${GRADLE}\n// MOKU-SYMBOLS-START\nandroid {\n`)).toBe(true);
    expect(gradle).toContain(
      '  buildTypes {\n    getByName("release") {\n      ndk { debugSymbolLevel = "FULL" }\n    }\n  }\n}\n'
    );
  });

  it("points Gradle at the NDK the Rust was built with, version included (bug: CXX1100, the NDK is unusable and the .so ships unstripped)", () => {
    const gradle = applySymbolsBlock(GRADLE);

    expect(gradle).toContain("    ndkPath = mokuNdk\n");
    expect(gradle).toContain('    val sourceProperties = file("$mokuNdk/source.properties")\n');
    expect(gradle).toContain("        ?.let { ndkVersion = it }\n");
  });

  it("empties keepDebugSymbols for the release variants only (bug: Tauri's debug build type fills the global set, so Gradle strips no .so at all)", () => {
    const gradle = applySymbolsBlock(GRADLE);

    expect(gradle).toContain(
      'androidComponents {\n  onVariants(selector().withBuildType("release")) { variant ->\n    variant.packaging.jniLibs.keepDebugSymbols.set(emptySet<String>())\n  }\n}\n// MOKU-SYMBOLS-END\n'
    );
  });

  it("writes exactly the Kotlin a real store build proved (bug: an edit drops the ANDROID_NDK_HOME fallback or a guard, and nothing compiles the block before a phone build)", () => {
    expect(applySymbolsBlock(GRADLE)).toBe(
      [
        "plugins {}",
        "",
        "// MOKU-SYMBOLS-START",
        "android {",
        '  val mokuNdk = (System.getenv("NDK_HOME") ?: System.getenv("ANDROID_NDK_HOME"))',
        "    ?.takeIf { it.isNotBlank() }",
        "  if (mokuNdk != null) {",
        "    ndkPath = mokuNdk",
        '    val sourceProperties = file("$mokuNdk/source.properties")',
        "    if (sourceProperties.isFile) {",
        "      sourceProperties.readLines()",
        '        .firstOrNull { it.substringBefore("=").trim() == "Pkg.Revision" }',
        '        ?.substringAfter("=", "")',
        "        ?.trim()",
        "        ?.takeIf { it.isNotEmpty() }",
        "        ?.let { ndkVersion = it }",
        "    }",
        "  }",
        "  buildTypes {",
        '    getByName("release") {',
        '      ndk { debugSymbolLevel = "FULL" }',
        "    }",
        "  }",
        "}",
        "androidComponents {",
        '  onVariants(selector().withBuildType("release")) { variant ->',
        "    variant.packaging.jniLibs.keepDebugSymbols.set(emptySet<String>())",
        "  }",
        "}",
        "// MOKU-SYMBOLS-END",
        ""
      ].join("\n")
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
