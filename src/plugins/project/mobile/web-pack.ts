/**
 * @file project plugin — the Android web pack. Tauri embeds the web build in the Rust library,
 * one library per ABI, and Google Play refuses a base module over 500 MB. So the web build ships
 * as files (staged by the before-build command, read by the generated `lib.rs`): an `.aab`
 * carries them as an install-time asset pack, which Play installs together with the app, and an
 * `.apk`, which cannot hold a pack, as the app's own assets. Android shows both to the app the
 * same way. The files are stored uncompressed: measured on a Redmi A5 (2026-12-29), that loads
 * the art faster than a compressed pack.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { ANDROID_SKIPPED_NAME, ANDROID_WEB_PACK } from "../layout";
import type { PatchResult } from "../types";
import { writeIfChanged } from "../writer";
import { placeBlock } from "./marked-block";
import { lineEnding } from "./profile";

const WEB_PACK_START = "// MOKU-WEB-PACK-START";
const WEB_PACK_END = "// MOKU-WEB-PACK-END";

/**
 * The Gradle daemon's memory limit, in megabytes. Signing an `.aab` keeps the packed bytes of
 * every file in memory: with 680 MB of web files Tauri's 2048 ran out in two builds of four
 * (`signUniversalReleaseBundle`, OutOfMemoryError, 2026-12-30).
 */
const GRADLE_HEAP_MB = 4096;

/** The line of `gradle.properties` that carries the daemon's JVM arguments. */
const JVM_ARGUMENTS = /^org\.gradle\.jvmargs=.*$/m;

/** The heap limit inside it, in megabytes or gigabytes. */
const JVM_HEAP = /-Xmx(\d+)([gm])/i;

/** The build file of the pack's own Gradle module. */
const PACK_BUILD_FILE = [
  'plugins { id("com.android.asset-pack") }',
  "",
  "assetPack {",
  `  packName.set("${ANDROID_WEB_PACK}")`,
  '  dynamicDelivery { deliveryType.set("install-time") }',
  "}",
  ""
].join("\n");

/**
 * Renders the block of `app/build.gradle.kts` that puts the staged web files into the app.
 *
 * - The task name decides: `bundle…` makes an `.aab` and takes the pack, anything else the
 *   folder of the same files. Both at once would ship them twice.
 * - The folder goes to the release build type, which every packaged build here is (the debug
 *   profile too). `tauri android dev` builds the debug type and reads its page from `devUrl`.
 * - `noCompress += ""` stores every file of an `.apk` raw, as a pack does by default.
 * - `ignoreAssetsPattern` replaces Android's default, which silently drops names such as
 *   `_folder` and `.file`.
 *
 * @param eol - The line ending of the Gradle file.
 * @returns The marker-delimited block, without a trailing line ending.
 * @example
 * ```ts
 * appBlock("\n").split("\n")[0]; // "// MOKU-WEB-PACK-START"
 * ```
 */
function appBlock(eol: string): string {
  return [
    WEB_PACK_START,
    "val mokuBundle = gradle.startParameter.taskNames.any {",
    '  it.substringAfterLast(":").startsWith("bundle")',
    "}",
    "android {",
    `  androidResources { ignoreAssetsPattern = "!${ANDROID_SKIPPED_NAME}" }`,
    "  if (mokuBundle) {",
    `    assetPacks += listOf(":${ANDROID_WEB_PACK}")`,
    "  } else {",
    `    sourceSets.getByName("release").assets.srcDir("../${ANDROID_WEB_PACK}/src/main/assets")`,
    '    androidResources { noCompress += "" }',
    "  }",
    "}",
    WEB_PACK_END
  ].join(eol);
}

/**
 * Puts the web pack block into `app/build.gradle.kts`, in place of an earlier one.
 *
 * @param existing - The current Gradle content.
 * @returns The content with exactly one web pack block.
 * @example
 * ```ts
 * applyWebPackBlock("plugins {}\n").endsWith("// MOKU-WEB-PACK-END\n"); // true
 * ```
 */
export function applyWebPackBlock(existing: string): string {
  return placeBlock(existing, { start: WEB_PACK_START, end: WEB_PACK_END, render: appBlock });
}

/**
 * Adds the pack's module to `settings.gradle`, in place of an earlier entry.
 *
 * @param existing - The current settings content (Groovy).
 * @returns The content that includes the module exactly once.
 * @example
 * ```ts
 * applyWebPackInclude("include ':app'\n");
 * // "include ':app'\n\n// MOKU-WEB-PACK-START\ninclude ':webassets'\n// MOKU-WEB-PACK-END\n"
 * ```
 */
export function applyWebPackInclude(existing: string): string {
  return placeBlock(existing, {
    start: WEB_PACK_START,
    end: WEB_PACK_END,
    /**
     * Renders the entry.
     *
     * @param eol - The line ending of the settings file.
     * @returns The marker-delimited entry.
     */
    render: eol => [WEB_PACK_START, `include ':${ANDROID_WEB_PACK}'`, WEB_PACK_END].join(eol)
  });
}

/**
 * Raises the memory limit of the Gradle daemon to {@link GRADLE_HEAP_MB}; a higher one stays.
 *
 * @param existing - The current `gradle.properties` content.
 * @returns The content with a high enough `-Xmx`.
 * @example
 * ```ts
 * applyGradleHeap("org.gradle.jvmargs=-Xmx2048m -Dfile.encoding=UTF-8\n");
 * // "org.gradle.jvmargs=-Xmx4096m -Dfile.encoding=UTF-8\n"
 * ```
 */
export function applyGradleHeap(existing: string): string {
  const heap = `-Xmx${GRADLE_HEAP_MB}m`;
  const line = JVM_ARGUMENTS.exec(existing)?.[0];

  // No JVM line at all: append one, with the encoding Tauri's template names.
  if (line === undefined) {
    const eol = lineEnding(existing);
    const separator = existing === "" || existing.endsWith(eol) ? "" : eol;
    return `${existing}${separator}org.gradle.jvmargs=${heap} -Dfile.encoding=UTF-8${eol}`;
  }

  // Raise the limit it names, or give it one.
  const [limit, amount, unit] = JVM_HEAP.exec(line) ?? [];
  if (limit === undefined) return existing.replace(line, () => `${line} ${heap}`);
  const megabytes = Number(amount) * (unit?.toLowerCase() === "g" ? 1024 : 1);
  if (megabytes >= GRADLE_HEAP_MB) return existing;
  return existing.replace(line, () => line.replace(limit, heap));
}

/**
 * Patches the web pack into `gen/android`: the pack's module, its entry in `settings.gradle`,
 * the block of `app/build.gradle.kts` that uses it, and the memory Gradle needs to sign it.
 *
 * @param projectDirectory - The Tauri project root.
 * @param genDirectory - The `src-tauri/gen/android` directory.
 * @returns The four Gradle files, patched or unchanged.
 */
export async function patchAndroidWebPack(
  projectDirectory: string,
  genDirectory: string
): Promise<PatchResult> {
  // The four files and what each must hold.
  const settingsPath = path.join(genDirectory, "settings.gradle");
  const propertiesPath = path.join(genDirectory, "gradle.properties");
  const appPath = path.join(genDirectory, "app", "build.gradle.kts");
  const contents: ReadonlyArray<readonly [string, string]> = [
    [path.join(genDirectory, ANDROID_WEB_PACK, "build.gradle.kts"), PACK_BUILD_FILE],
    [settingsPath, applyWebPackInclude(await readFile(settingsPath, "utf8"))],
    [propertiesPath, applyGradleHeap(await readFile(propertiesPath, "utf8"))],
    [appPath, applyWebPackBlock(await readFile(appPath, "utf8"))]
  ];

  // Write what differs, and report both lists.
  const patched: string[] = [];
  const unchanged: string[] = [];
  for (const [file, content] of contents) {
    const action = await writeIfChanged(file, content, projectDirectory);
    (action === "written" ? patched : unchanged).push(file);
  }
  return { patched, unchanged };
}
