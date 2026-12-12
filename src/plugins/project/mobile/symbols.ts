/**
 * @file project plugin — the native debug symbols of an Android release build. Cargo keeps
 * the symbol table in the Rust `.so` on Android (`generators/cargo.ts`); this Gradle block
 * makes the Android Gradle plugin copy that table into the `.aab`
 * (`BUNDLE-METADATA/com.android.tools.build.debugsymbols/`), where Play symbolicates the
 * crash and ANR stacks of Android vitals, and strip the `.so` it packs, so the APKs Play
 * serves stay as small as before. Measured on a 400 MB library (2026-12-12): the packed
 * `.so` kept its size, the `.aab` grew by 0.65 MB.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { PatchResult } from "../types";
import { writeIfChanged } from "../writer";
import { lineEnding } from "./profile";

const SYMBOLS_START = "// MOKU-SYMBOLS-START";
const SYMBOLS_END = "// MOKU-SYMBOLS-END";

/**
 * Renders the Gradle symbols block: three settings that only work together.
 *
 * - The NDK. Stripping and extraction run the NDK's `llvm-objcopy`, so `ndkPath` names the
 *   NDK the Rust was compiled with (`NDK_HOME`, else `ANDROID_NDK_HOME`), and `ndkVersion` is
 *   read from its `source.properties`: Gradle refuses a path whose version differs from its
 *   own default (`CXX1100`), and without a usable NDK it packs the `.so` unstripped, with
 *   only a warning.
 * - `keepDebugSymbols` emptied for the release variants. Tauri's template adds every ABI to
 *   it inside the debug build type, but the set is global, so without this Gradle strips no
 *   `.so` in any build type.
 * - `debugSymbolLevel = "FULL"`, which runs `llvm-objcopy --only-keep-debug`: `.symtab` stays,
 *   the loaded sections become empty. `SYMBOL_TABLE` runs `--strip-debug` instead, which
 *   keeps `.rodata`, where Tauri embeds the whole frontend: a symbol file as big as the
 *   library, per ABI. With no DWARF in the release library, `FULL` is the symbol table only.
 *
 * @param eol - The line ending of the Gradle file.
 * @returns The marker-delimited block, without a trailing line ending.
 * @example
 * ```ts
 * symbolsBlock("\n").split("\n")[0]; // "// MOKU-SYMBOLS-START"
 * ```
 */
function symbolsBlock(eol: string): string {
  return [
    SYMBOLS_START,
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
    SYMBOLS_END
  ].join(eol);
}

/**
 * Puts the symbols block into `app/build.gradle.kts`: replaced in place when a previous pass
 * wrote one, else appended on lines of its own. Every profile gets it, since the debug
 * profile is a release build type too and its APK is stripped the same way.
 *
 * @param existing - The current Gradle content.
 * @returns The content with exactly one symbols block.
 * @example
 * ```ts
 * applySymbolsBlock("plugins {}\n").endsWith("// MOKU-SYMBOLS-END\n"); // true
 * ```
 */
export function applySymbolsBlock(existing: string): string {
  const eol = lineEnding(existing);
  const start = existing.indexOf(SYMBOLS_START);
  const end = existing.indexOf(SYMBOLS_END, start);

  // A previous pass wrote one: replace it in place.
  if (start !== -1 && end !== -1) {
    return `${existing.slice(0, start)}${symbolsBlock(eol)}${existing.slice(end + SYMBOLS_END.length)}`;
  }

  // First pass: append on lines of its own.
  const separator = existing.endsWith(eol) ? "" : eol;
  return `${existing}${separator}${eol}${symbolsBlock(eol)}${eol}`;
}

/**
 * Patches the symbols block into `gen/android/app/build.gradle.kts`.
 *
 * @param projectDirectory - The Tauri project root.
 * @param genDirectory - The `src-tauri/gen/android` directory.
 * @returns The Gradle file, patched or unchanged.
 */
export async function patchAndroidSymbols(
  projectDirectory: string,
  genDirectory: string
): Promise<PatchResult> {
  const gradlePath = path.join(genDirectory, "app", "build.gradle.kts");
  const existing = await readFile(gradlePath, "utf8");
  const action = await writeIfChanged(gradlePath, applySymbolsBlock(existing), projectDirectory);
  return action === "written"
    ? { patched: [gradlePath], unchanged: [] }
    : { patched: [], unchanged: [gradlePath] };
}
