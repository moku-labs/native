/**
 * @file build plugin — the iOS web files check. On iOS the web build ships as files inside the
 * app, copied twice on the way: by the before-build command into `gen/apple/assets/web`, and by
 * Xcode into the `.app`. An app that lost some of them still builds, signs and starts, and shows
 * a blank page or misses a picture, so the finished `.app` is compared with the staged files.
 */
import { glob, readdir } from "node:fs/promises";
import path from "node:path";
import { genDirectoryPath, IOS_ASSETS_DIRECTORY, IOS_WEB_DIRECTORY } from "../project/layout";
import { IOS_SIMULATOR_PATTERNS } from "./collect";

/** The app a device build archives; the `.ipa` is exported from it. */
const IOS_ARCHIVED_APP_PATTERNS = ["build/*.xcarchive/Products/Applications/*.app"] as const;

/** Names Xcode never copies out of a resource folder, so they are no loss. */
const XCODE_SKIPS: ReadonlySet<string> = new Set([".DS_Store", ".git", ".hg", ".svn", "CVS"]);

/**
 * Lists every file below a directory, without the names Xcode skips.
 *
 * @param directory - The directory to walk.
 * @returns The paths relative to `directory`; empty when there is no such directory.
 * @example
 * ```ts
 * await filesBelow("/repo/.moku/tauri/src-tauri/gen/apple/assets/web"); // Set { "index.html", "board/a.ktx2" }
 * ```
 */
async function filesBelow(directory: string): Promise<Set<string>> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    }
  );
  return new Set(
    entries
      .filter(entry => !entry.isDirectory())
      .map(entry => path.relative(directory, path.join(entry.parentPath, entry.name)))
      .filter(file => !file.split(path.sep).some(part => XCODE_SKIPS.has(part)))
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
  // The staged files are the reference, and the page must be among them.
  const gen = genDirectoryPath(projectDirectory, "ios");
  const webPath = path.join(IOS_ASSETS_DIRECTORY, IOS_WEB_DIRECTORY);
  const staged = await filesBelow(path.join(gen, webPath));
  if (!staged.has("index.html")) {
    throw new Error(
      `[native] The iOS app has no page: index.html is not in ${path.join(gen, webPath)}.\n  Check that web.build writes index.html into web.dist.`
    );
  }

  // Every built app must carry exactly those files.
  let apps = 0;
  for await (const app of glob(simulator ? IOS_SIMULATOR_PATTERNS : IOS_ARCHIVED_APP_PATTERNS, {
    cwd: gen
  })) {
    apps += 1;
    const shipped = await filesBelow(path.join(gen, app, webPath));
    const missing = [...staged].filter(file => !shipped.has(file));
    const stale = [...shipped].filter(file => !staged.has(file));
    if (missing.length === 0 && stale.length === 0) continue;

    // A missing file is named first: it is what breaks the page.
    const [problem, files] =
      missing.length > 0
        ? [`misses ${missing.length} of ${staged.size} web files`, missing]
        : [`carries ${stale.length} web files of an earlier build`, stale];
    throw new Error(
      `[native] The iOS app ${problem} (${files[0]}${files.length > 1 ? ", …" : ""}).\n  Run \`native clean --target ios\` and build again.`
    );
  }

  // No app means nothing was checked.
  if (apps === 0) {
    throw new Error(
      `[native] No built iOS app found in ${path.join(gen, "build")}, so its web files cannot be checked.\n  Run \`native doctor\` to diagnose the build output.`
    );
  }
}
