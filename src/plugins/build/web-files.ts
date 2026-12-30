/**
 * @file build plugin — the web files check of a phone build. On a phone the web build ships as
 * files inside the app, copied twice on the way: by the before-build command into
 * `gen/<platform>`, and by Xcode or Gradle into the app. An app that lost some of them still
 * builds, signs and starts, and shows a blank page or misses a picture, so the finished app is
 * compared with the staged files.
 */
import { glob, readdir } from "node:fs/promises";
import path from "node:path";
import {
  ANDROID_SKIPPED_NAME,
  ANDROID_WEB_PACK,
  genDirectoryPath,
  IOS_ASSETS_DIRECTORY,
  stagedWebPath,
  WEB_DIRECTORY
} from "../project/layout";
import {
  ANDROID_AAB_PATTERN,
  ANDROID_APK_PATTERN,
  IOS_SIMULATOR_PATTERNS,
  newestMatchPerName
} from "./collect";
import { zipNames } from "./zip-names";

/** The app a device build archives; the `.ipa` is exported from it. */
const IOS_ARCHIVED_APP_PATTERNS = ["build/*.xcarchive/Products/Applications/*.app"] as const;

/** Names Xcode never copies out of a resource folder, so they are no loss. */
const XCODE_SKIPS: ReadonlySet<string> = new Set([".DS_Store", ".git", ".hg", ".svn", "CVS"]);

/** The one name the generated Gradle block leaves out. */
const GRADLE_SKIPS: ReadonlySet<string> = new Set([ANDROID_SKIPPED_NAME]);

/**
 * What Gradle's asset merger does to an `.apk` whatever the settings say, seen in a real build:
 * it unpacks a `.gz` file and drops the ending, and leaves out `name~` and a `CVS` folder. An
 * `.aab` pack does not go through it and keeps them.
 */
const GRADLE_DROPS = /\.gz$|~$|(?:^|\/)CVS\//i;

/** The two phones, as the messages name them, and the names their packers leave out. */
const PHONES = {
  ios: { label: "iOS", skips: XCODE_SKIPS },
  android: { label: "Android", skips: GRADLE_SKIPS }
} as const;

/** A phone whose app this file checks. */
type Phone = keyof typeof PHONES;

/**
 * Drops the names a phone's packer leaves out on purpose.
 *
 * @param files - `/`-separated paths.
 * @param phone - Whose packer.
 * @returns The remaining paths.
 * @example
 * ```ts
 * packable(["index.html", "board/.DS_Store"], "android"); // Set { "index.html" }
 * ```
 */
function packable(files: readonly string[], phone: Phone): Set<string> {
  const { skips } = PHONES[phone];
  return new Set(files.filter(file => !file.split("/").some(part => skips.has(part))));
}

/**
 * Lists every file below a directory.
 *
 * @param directory - The directory to walk.
 * @returns The `/`-separated paths relative to `directory`; empty when there is no such directory.
 * @example
 * ```ts
 * await filesBelow("/repo/.moku/tauri/src-tauri/gen/apple/assets/web"); // ["index.html", "board/a.ktx2"]
 * ```
 */
async function filesBelow(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    }
  );
  return entries
    .filter(entry => !entry.isDirectory())
    .map(entry => path.relative(directory, path.join(entry.parentPath, entry.name)))
    .map(file => file.replaceAll(path.sep, "/"));
}

/**
 * Lists the web files inside an `.aab` (in the asset pack's module) or an `.apk` (in the app's
 * own assets).
 *
 * @param archive - The path of the finished `.aab` or `.apk`.
 * @param prefix - The web folder inside the archive, with its closing slash.
 * @returns The paths relative to the web folder.
 * @throws {Error} `[native]` when the archive cannot be read.
 * @example
 * ```ts
 * await filesInArchive("/repo/app-universal-release.apk", "assets/web/"); // ["index.html", …]
 * ```
 */
async function filesInArchive(archive: string, prefix: string): Promise<string[]> {
  const names = await zipNames(archive);
  return names
    .filter(name => name.startsWith(prefix) && !name.endsWith("/"))
    .map(name => name.slice(prefix.length));
}

/**
 * Lists the files staged for a build, the reference its app is compared with.
 *
 * @param projectDirectory - The generated Tauri project root (contains `src-tauri/`).
 * @param phone - The phone the build is for.
 * @returns The staged paths.
 * @throws {Error} `[native]` when `index.html` is not among them.
 */
async function stagedFiles(projectDirectory: string, phone: Phone): Promise<Set<string>> {
  const directory = stagedWebPath(projectDirectory, phone);
  const staged = packable(await filesBelow(directory), phone);
  if (staged.has("index.html")) return staged;
  throw new Error(
    `[native] The ${PHONES[phone].label} app has no page: index.html is not in ${directory}.\n  Check that web.build writes index.html into web.dist.`
  );
}

/**
 * Compares one finished app with the staged files, by name.
 *
 * @param phone - The phone the build is for.
 * @param staged - The staged paths.
 * @param inApp - The paths found in the app.
 * @param drops - The names this kind of app can never carry, when there are any.
 * @throws {Error} `[native]` when the app misses a staged file or carries one that was not staged.
 */
function assertSameFiles(
  phone: Phone,
  staged: ReadonlySet<string>,
  inApp: readonly string[],
  drops?: RegExp
): void {
  const shipped = packable(inApp, phone);
  const missing = [...staged].filter(file => !shipped.has(file));
  const stale = [...shipped].filter(file => !staged.has(file));
  if (missing.length === 0 && stale.length === 0) return;

  // A name Gradle never lets into an .apk: building again would not help.
  const dropped = missing.find(file => drops?.test(file));
  if (dropped !== undefined) {
    throw new Error(
      `[native] The Android app misses ${dropped}: Gradle keeps such a name out of an .apk.\n  Give the file another name in the web build.`
    );
  }

  // A missing file is named first: it is what breaks the page.
  const [problem, files] =
    missing.length > 0
      ? [`misses ${missing.length} of ${staged.size} web files`, missing]
      : [`carries ${stale.length} web files of an earlier build`, stale];
  throw new Error(
    `[native] The ${PHONES[phone].label} app ${problem} (${files[0]}${files.length > 1 ? ", …" : ""}).\n  Run \`native clean --target ${phone}\` and build again.`
  );
}

/**
 * Builds the refusal of a build whose app is nowhere to be found: nothing was checked.
 *
 * @param phone - The phone the build is for.
 * @param directory - Where the app was looked for.
 * @returns A formatted `[native] ...` error.
 * @example
 * ```ts
 * throw noAppError("ios", "/repo/.moku/tauri/src-tauri/gen/apple/build");
 * ```
 */
function noAppError(phone: Phone, directory: string): Error {
  return new Error(
    `[native] No built ${PHONES[phone].label} app found in ${directory}, so its web files cannot be checked.\n  Run \`native doctor\` to diagnose the build output.`
  );
}

/**
 * Checks that a finished iOS build carries exactly the files staged for it, by name, `index.html`
 * among them. The previous build output is removed before the compile, so every app found here
 * is this build's.
 *
 * @param projectDirectory - The generated Tauri project root (contains `src-tauri/`).
 * @param simulator - Whether the build was for the simulator.
 * @returns Nothing.
 * @throws {Error} `[native]` when the staged web build has no `index.html`, when no built app is
 *   found, or when an app misses a staged file or carries one that was not staged.
 * @example
 * ```ts
 * await checkIosWebFiles("/repo/.moku/tauri", false);
 * // throws: [native] The iOS app misses 2 of 2231 web files (board/a.ktx2, …).
 * ```
 */
export async function checkIosWebFiles(
  projectDirectory: string,
  simulator: boolean
): Promise<void> {
  const staged = await stagedFiles(projectDirectory, "ios");
  const gen = genDirectoryPath(projectDirectory, "ios");

  // Every built app must carry exactly those files.
  let apps = 0;
  for await (const app of glob(simulator ? IOS_SIMULATOR_PATTERNS : IOS_ARCHIVED_APP_PATTERNS, {
    cwd: gen
  })) {
    apps += 1;
    const web = path.join(gen, app, IOS_ASSETS_DIRECTORY, WEB_DIRECTORY);
    assertSameFiles("ios", staged, await filesBelow(web));
  }
  if (apps === 0) throw noAppError("ios", path.join(gen, "build"));
}

/**
 * Checks that a finished Android build carries exactly the files staged for it, by name,
 * `index.html` among them. Gradle keeps earlier output, so of several files with one name the
 * newest is checked, the one the collect phase delivers.
 *
 * @param projectDirectory - The generated Tauri project root (contains `src-tauri/`).
 * @param aab - Whether the build made an `.aab` (an `.apk` otherwise).
 * @returns Nothing.
 * @throws {Error} `[native]` when the staged web build has no `index.html`, when no built app is
 *   found or it cannot be read, or when it misses a staged file or carries one that was not staged.
 * @example
 * ```ts
 * await checkAndroidWebFiles("/repo/.moku/tauri", true);
 * // throws: [native] The Android app misses 1 of 2231 web files (_art/a.ktx2).
 * ```
 */
export async function checkAndroidWebFiles(projectDirectory: string, aab: boolean): Promise<void> {
  const staged = await stagedFiles(projectDirectory, "android");
  const gen = genDirectoryPath(projectDirectory, "android");

  // An `.aab` keeps the pack in a module folder of its own; an `.apk` has the app's assets.
  const pattern = aab ? ANDROID_AAB_PATTERN : ANDROID_APK_PATTERN;
  const module = aab ? `${ANDROID_WEB_PACK}/` : "";
  const prefix = `${module}assets/${WEB_DIRECTORY}/`;
  const apps = await newestMatchPerName(gen, [pattern]);
  if (apps.size === 0) throw noAppError("android", path.join(gen, "app", "build", "outputs"));

  // Only an `.apk` goes through the merger that drops names.
  const drops = aab ? undefined : GRADLE_DROPS;
  for (const { relativePath } of apps.values()) {
    const inApp = await filesInArchive(path.join(gen, relativePath), prefix);
    assertSameFiles("android", staged, inApp, drops);
  }
}
