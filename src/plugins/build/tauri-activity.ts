/**
 * @file build plugin — the Kotlin files tauri's own build script writes for android
 * (`TauriActivity.kt`, N-ID). `tauri`'s `build.rs` copies `mobile/android-codegen/*.kt` into
 * `WRY_ANDROID_KOTLIN_FILES_OUT_DIR` with the app's package, but it declares no
 * `rerun-if-env-changed`: cargo reruns it only when one of its `rerun-if-changed` paths changes,
 * and one of those paths is the `TauriActivity.kt` it wrote last. In the shared Rust cache that
 * file belongs to whichever copy ran the script last, so a copy with another app id (or another
 * worktree path) finds the script fresh, gets no `TauriActivity.kt`, and the Kotlin compile
 * fails with `Unresolved reference 'TauriActivity'`. wry declares its env vars and reruns, which
 * is why its files are there. So before an android build in the shared cache, the build writes
 * the same files itself, from the same template of the locked tauri version, only when their
 * content differs. No Rust recompiles: the script's fingerprint is left alone.
 */
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { BuildContext } from "./types";

/** Where `tauri android init` writes the app's Kotlin sources, below `src-tauri`. */
const ANDROID_JAVA_SEGMENTS = ["gen", "android", "app", "src", "main", "java"];

/** The activity `tauri android init` writes into the app's package directory. */
const MAIN_ACTIVITY_FILE = "MainActivity.kt";

/** The directory beside MainActivity.kt that tauri's and wry's build scripts write into. */
const GENERATED_DIRECTORY = "generated";

/** Where the template lives inside the tauri crate (tauri's `build.rs` reads the same path). */
const CODEGEN_SEGMENTS = ["mobile", "android-codegen"];

/** The placeholders tauri's `build.rs` replaces. */
const PACKAGE_PLACEHOLDER = "{{package}}";
const LIBRARY_PLACEHOLDER = "{{library}}";

/** `package <name>` at the start of a Kotlin line, the name captured. */
const PACKAGE_LINE_PATTERN = /^package\s+(\S+)/m;

/** `name = "<value>"` in a TOML table, the value captured. */
const NAME_LINE_PATTERN = /^\s*name\s*=\s*"([^"]+)"/;

/** `version = "<value>"` in a TOML table, the value captured. */
const VERSION_LINE_PATTERN = /^\s*version\s*=\s*"([^"]+)"/;

/** Where one android build's Kotlin files go and what they are filled with. */
export type TauriActivityInput = {
  /** The generated project directory (`.moku/tauri`). */
  projectDir: string;
  /** The cargo home whose `registry/src` holds the tauri crate. */
  cargoHome: string;
  /** The configured `app.identifier`. */
  identifier: string;
};

/**
 * Names the app's package directory the way `tauri android init` lays it out: the identifier's
 * labels as directories, a `-` read as `_`.
 *
 * @param javaDirectory - The `gen/android/app/src/main/java` directory.
 * @param identifier - The app identifier.
 * @returns The package directory.
 * @example
 * ```ts
 * packageDirectoryOf("/p/java", "studio.kitto.memorymissing.sparks"); // "/p/java/studio/kitto/memorymissing/sparks"
 * ```
 */
export function packageDirectoryOf(javaDirectory: string, identifier: string): string {
  return path.join(javaDirectory, ...identifier.replaceAll("-", "_").split("."));
}

/**
 * Reads the version of one registry package from a `Cargo.lock`. A lock that names the package
 * twice (two semver-incompatible versions) gives the first.
 *
 * @param lock - The `Cargo.lock` text.
 * @param name - The package name.
 * @returns The version, or undefined when the lock does not name the package.
 * @example
 * ```ts
 * lockedVersion('[[package]]\nname = "tauri"\nversion = "2.12.7"\n', "tauri"); // "2.12.7"
 * ```
 */
export function lockedVersion(lock: string, name: string): string | undefined {
  for (const block of lock.split("[[package]]").slice(1)) {
    let blockName: string | undefined;
    let version: string | undefined;
    for (const line of block.split("\n")) {
      blockName ??= NAME_LINE_PATTERN.exec(line)?.[1];
      version ??= VERSION_LINE_PATTERN.exec(line)?.[1];
    }
    if (blockName === name && version !== undefined) return version;
  }
  return undefined;
}

/**
 * Reads the `[lib] name` of a `Cargo.toml`: the library tauri's `build.rs` gets as
 * `WRY_ANDROID_LIBRARY`.
 *
 * @param manifest - The `Cargo.toml` text.
 * @returns The library name, or undefined when there is no `[lib]` table with a name.
 * @example
 * ```ts
 * libraryNameOf('[lib]\nname = "a_memory_missing_lib"\n'); // "a_memory_missing_lib"
 * ```
 */
export function libraryNameOf(manifest: string): string | undefined {
  let inLibrary = false;
  for (const line of manifest.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith("[")) inLibrary = trimmed === "[lib]";
    else if (inLibrary) {
      const name = NAME_LINE_PATTERN.exec(line)?.[1];
      if (name !== undefined) return name;
    }
  }
  return undefined;
}

/**
 * Fills one template the way tauri's `build.rs` does.
 *
 * @param template - The template text.
 * @param kotlinPackage - The package, as MainActivity.kt names it.
 * @param library - The Rust library name, needed only when the template names it.
 * @returns The file content, or undefined when the template needs a library that is unknown.
 * @example
 * ```ts
 * renderCodegen("package {{package}}\n", "com.acme.demo", undefined); // "package com.acme.demo\n"
 * ```
 */
export function renderCodegen(
  template: string,
  kotlinPackage: string,
  library: string | undefined
): string | undefined {
  if (template.includes(LIBRARY_PLACEHOLDER) && library === undefined) return undefined;
  return template
    .replaceAll(PACKAGE_PLACEHOLDER, kotlinPackage)
    .replaceAll(LIBRARY_PLACEHOLDER, library ?? "");
}

/**
 * Reads a UTF-8 file, or nothing when it cannot be read.
 *
 * @param file - The file.
 * @returns Its text, or undefined.
 */
async function readText(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * Finds the template directory of one tauri version among the cargo home's registry sources
 * (one directory per registry index).
 *
 * @param cargoHome - The cargo home.
 * @param version - The locked tauri version.
 * @returns The `mobile/android-codegen` directory, or undefined when no registry has it.
 */
async function findCodegenDirectory(
  cargoHome: string,
  version: string
): Promise<string | undefined> {
  const sources = path.join(cargoHome, "registry", "src");
  let indexes: string[];
  try {
    indexes = await readdir(sources);
  } catch {
    return undefined;
  }
  for (const index of indexes.toSorted()) {
    const candidate = path.join(sources, index, `tauri-${version}`, ...CODEGEN_SEGMENTS);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Writes the Kotlin files of tauri's `mobile/android-codegen` into the app package's
 * `generated` directory, each only when its content differs, so a copy built against a shared
 * Rust cache always has its own `TauriActivity.kt`. A tree with no MainActivity.kt for the
 * identifier, or a project with no `Cargo.lock`, is left alone (debug log); a tauri version
 * whose template is not in the cargo registry is a warn, and the build goes on as before.
 *
 * @param ctx - The build pipeline's domain context (the log).
 * @param input - The project directory, cargo home and identifier.
 * @returns The files written (absolute paths), possibly none.
 */
export async function ensureTauriActivity(
  ctx: BuildContext,
  input: TauriActivityInput
): Promise<string[]> {
  const sourceTauri = path.join(input.projectDir, "src-tauri");
  const packageDirectory = packageDirectoryOf(
    path.join(sourceTauri, ...ANDROID_JAVA_SEGMENTS),
    input.identifier
  );

  // The package exactly as init wrote it (a Kotlin keyword label comes escaped).
  const activity = await readText(path.join(packageDirectory, MAIN_ACTIVITY_FILE));
  const kotlinPackage =
    activity === undefined ? undefined : PACKAGE_LINE_PATTERN.exec(activity)?.[1];
  const lock = await readText(path.join(sourceTauri, "Cargo.lock"));
  const version = lock === undefined ? undefined : lockedVersion(lock, "tauri");
  if (kotlinPackage === undefined || version === undefined) {
    ctx.log.debug("build:tauri-activity:skip", { packageDirectory, kotlinPackage, version });
    return [];
  }

  const codegen = await findCodegenDirectory(input.cargoHome, version);
  if (codegen === undefined) {
    ctx.log.warn("build:tauri-activity:no-template", { version, cargoHome: input.cargoHome });
    return [];
  }

  // Fill every template like tauri's build.rs, writing only what differs.
  const manifest = await readText(path.join(sourceTauri, "Cargo.toml"));
  const library = manifest === undefined ? undefined : libraryNameOf(manifest);
  const outDirectory = path.join(packageDirectory, GENERATED_DIRECTORY);
  const written: string[] = [];
  const templates = await readdir(codegen);
  for (const name of templates.toSorted()) {
    const template = await readText(path.join(codegen, name));
    const content =
      template === undefined ? undefined : renderCodegen(template, kotlinPackage, library);
    if (content === undefined) {
      ctx.log.warn("build:tauri-activity:unrendered", { template: name, library });
      continue;
    }
    const file = path.join(outDirectory, name);
    if ((await readText(file)) === content) continue;
    await mkdir(outDirectory, { recursive: true });
    await writeFile(file, content, "utf8");
    written.push(file);
  }

  if (written.length > 0) ctx.log.info("build:tauri-activity", { version, written });
  return written;
}
