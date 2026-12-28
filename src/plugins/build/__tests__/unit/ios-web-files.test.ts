import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { checkIosWebFiles } from "../../ios-web-files";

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
