import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { checkAndroidWebFiles, checkIosWebFiles } from "../../web-files";
import { zipOf } from "../zip-fixture";

const DEVICE_APP = "build/game_iOS.xcarchive/Products/Applications/My Game.app";
const SIMULATOR_APP = "build/arm64-sim/My Game.app";

describe("checkIosWebFiles", () => {
  let projectDir: string;

  beforeEach(async () => {
    projectDir = await mkdtemp(path.join(tmpdir(), "moku-native-web-files-"));
  });
  afterEach(() => rm(projectDir, { recursive: true, force: true }));

  /** Writes empty files below `gen/apple/<directory>`. */
  const write = async (directory: string, files: readonly string[]): Promise<void> => {
    for (const file of files) {
      const target = path.join(projectDir, "src-tauri/gen/apple", directory, file);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, "");
    }
  };

  /** Stages the web files and writes one built app that carries `shipped`. */
  const seed = async (app: string, staged: readonly string[], shipped: readonly string[]) => {
    await write("assets/web", staged);
    await write(app, ["Info.plist"]);
    await write(`${app}/assets/web`, shipped);
  };

  it.each([
    [DEVICE_APP, false],
    [SIMULATOR_APP, true]
  ])("passes an app with every staged file: %s (bug: a good build is refused, a Finder .DS_Store included)", async (app, simulator) => {
    await seed(
      app,
      ["index.html", "board/a.ktx2", "board/.DS_Store"],
      ["index.html", "board/a.ktx2"]
    );

    await expect(checkIosWebFiles(projectDir, simulator)).resolves.toBeUndefined();
  });

  it("refuses an app that lost a picture (bug: it ships and the picture is blank)", async () => {
    await seed(DEVICE_APP, ["index.html", "board/a.ktx2"], ["index.html"]);

    await expect(checkIosWebFiles(projectDir, false)).rejects.toThrow(
      `[native] The iOS app misses 1 of 2 web files (${path.join("board", "a.ktx2")}).`
    );
  });

  it("refuses an app without the web folder (bug: a blank page reaches TestFlight)", async () => {
    await seed(SIMULATOR_APP, ["index.html"], []);

    await expect(checkIosWebFiles(projectDir, true)).rejects.toThrow("misses 1 of 1 web files");
  });

  it("refuses an app that carries files of an earlier build (bug: dropped art keeps shipping)", async () => {
    await seed(DEVICE_APP, ["index.html"], ["index.html", "gone.webp"]);

    await expect(checkIosWebFiles(projectDir, false)).rejects.toThrow(
      "carries 1 web files of an earlier build (gone.webp)"
    );
  });

  it("refuses a staged web build without index.html (bug: every URL answers an error)", async () => {
    await seed(DEVICE_APP, ["page/main.js"], ["page/main.js"]);

    await expect(checkIosWebFiles(projectDir, false)).rejects.toThrow("The iOS app has no page");
  });

  it("refuses when no built app is found (bug: the check passes without checking anything)", async () => {
    await seed(SIMULATOR_APP, ["index.html"], ["index.html"]);

    await expect(checkIosWebFiles(projectDir, false)).rejects.toThrow("No built iOS app found");
  });
});

describe("checkAndroidWebFiles", () => {
  const APK = "app/build/outputs/apk/universal/release/app-universal-release.apk";
  const AAB = "app/build/outputs/bundle/universalRelease/app-universal-release.aab";
  let gen: string;
  let projectDir: string;

  beforeEach(async () => {
    projectDir = await mkdtemp(path.join(tmpdir(), "moku-native-web-files-"));
    gen = path.join(projectDir, "src-tauri/gen/android");
  });
  afterEach(() => rm(projectDir, { recursive: true, force: true }));

  /** Writes one file below `gen/android`. */
  const write = async (file: string, content: string | Uint8Array = ""): Promise<void> => {
    const target = path.join(gen, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content);
  };

  /** Stages the web files where the before-build command puts them. */
  const stage = async (...files: string[]): Promise<void> => {
    for (const file of files) await write(`webassets/src/main/assets/web/${file}`);
  };

  it.each([
    [AAB, true, "webassets/assets/web/"],
    [APK, false, "assets/web/"]
  ])("passes an app with every staged file: %s (bug: a good build is refused, a Finder .DS_Store included)", async (app, aab, prefix) => {
    await stage("index.html", "_art/a.ktx2", "_art/.DS_Store");
    await write(
      app,
      zipOf(["classes.dex", `${prefix}`, `${prefix}index.html`, `${prefix}_art/a.ktx2`])
    );

    await expect(checkAndroidWebFiles(projectDir, aab)).resolves.toBeUndefined();
  });

  it("refuses an .aab whose pack lost a file Android's packer skips by default (bug: it ships and the picture is blank)", async () => {
    await stage("index.html", "_art/a.ktx2");
    await write(AAB, zipOf(["webassets/assets/web/index.html"]));

    await expect(checkAndroidWebFiles(projectDir, true)).rejects.toThrow(
      "[native] The Android app misses 1 of 2 web files (_art/a.ktx2)."
    );
  });

  it("refuses an .aab that carries the files in the app and not in the pack (bug: the base module is over Play's 500 MB again)", async () => {
    await stage("index.html");
    await write(AAB, zipOf(["base/assets/web/index.html"]));

    await expect(checkAndroidWebFiles(projectDir, true)).rejects.toThrow("misses 1 of 1 web files");
  });

  it("refuses an .apk that carries files of an earlier build (bug: dropped art keeps shipping)", async () => {
    await stage("index.html");
    await write(APK, zipOf(["assets/web/index.html", "assets/web/gone.webp"]));

    await expect(checkAndroidWebFiles(projectDir, false)).rejects.toThrow(
      "carries 1 web files of an earlier build (gone.webp)"
    );
  });

  it.each([
    "data/level.json.gz",
    "notes~",
    "CVS/x.txt"
  ])("names the cause when Gradle kept %s out of an .apk (bug: the advice is to clean and build again, which never helps)", async file => {
    await stage("index.html", file);
    await write(APK, zipOf(["assets/web/index.html"]));

    await expect(checkAndroidWebFiles(projectDir, false)).rejects.toThrow(
      `misses ${file}: Gradle keeps such a name out of an .apk`
    );
  });

  it("does not blame the name when an .aab lost a .gz file (bug: the message says to rename a file an .aab can carry)", async () => {
    await stage("index.html", "data/level.json.gz");
    await write(AAB, zipOf(["webassets/assets/web/index.html"]));

    await expect(checkAndroidWebFiles(projectDir, true)).rejects.toThrow(
      "[native] The Android app misses 1 of 2 web files (data/level.json.gz)."
    );
  });

  it("checks the newest of two files with one name (bug: a leftover of an earlier build fails every later one)", async () => {
    const old = "app/build/outputs/apk/arm64/release/app-universal-release.apk";
    await stage("index.html");
    await write(old, zipOf([]));
    await utimes(path.join(gen, old), 1, 1);
    await write(APK, zipOf(["assets/web/index.html"]));

    await expect(checkAndroidWebFiles(projectDir, false)).resolves.toBeUndefined();
  });

  it("refuses when this kind of app was not built (bug: an .aab run passes on an old .apk)", async () => {
    await stage("index.html");
    await write(APK, zipOf(["assets/web/index.html"]));

    await expect(checkAndroidWebFiles(projectDir, true)).rejects.toThrow(
      "No built Android app found"
    );
  });
});
