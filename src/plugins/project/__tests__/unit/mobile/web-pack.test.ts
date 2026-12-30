import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  applyGradleHeap,
  applyWebPackBlock,
  applyWebPackInclude,
  patchAndroidWebPack
} from "../../../mobile/web-pack";

/** The settings file `tauri android init` leaves. */
const SETTINGS = "include ':app'\n\napply from: 'tauri.settings.gradle'\n";

describe("applyWebPackBlock", () => {
  it("writes exactly the Kotlin real builds proved: the pack for a bundle task, the same folder for the rest (bug: an .apk without a page, an .aab with the art twice, names like _art dropped)", () => {
    expect(applyWebPackBlock("plugins {}\n")).toBe(
      [
        "plugins {}",
        "",
        "// MOKU-WEB-PACK-START",
        "val mokuBundle = gradle.startParameter.taskNames.any {",
        '  it.substringAfterLast(":").startsWith("bundle")',
        "}",
        "android {",
        '  androidResources { ignoreAssetsPattern = "!.DS_Store" }',
        "  if (mokuBundle) {",
        '    assetPacks += listOf(":webassets")',
        "  } else {",
        '    sourceSets.getByName("release").assets.srcDir("../webassets/src/main/assets")',
        '    androidResources { noCompress += "" }',
        "  }",
        "}",
        "// MOKU-WEB-PACK-END",
        ""
      ].join("\n")
    );
  });

  it("replaces an older block in place (bug: `val mokuBundle` declared twice, Gradle does not compile)", () => {
    const older =
      "plugins {}\n\n// MOKU-WEB-PACK-START\nandroid {}\n// MOKU-WEB-PACK-END\ndependencies {}\n";

    expect(applyWebPackBlock(older)).toBe(
      `${applyWebPackBlock("plugins {}\n").slice(0, -1)}\ndependencies {}\n`
    );
  });
});

describe("applyWebPackInclude", () => {
  it("writes CRLF into a CRLF file (bug: mixed line endings in the settings file)", () => {
    const settings = applyWebPackInclude("include ':app'\r\n");

    expect(settings).toContain("\r\ninclude ':webassets'\r\n");
    expect(settings.replaceAll("\r\n", "")).not.toContain("\n");
  });

  it("starts on a line of its own after a file without a final newline (bug: the marker is glued to the last include)", () => {
    expect(applyWebPackInclude("include ':app'")).toBe(
      "include ':app'\n\n// MOKU-WEB-PACK-START\ninclude ':webassets'\n// MOKU-WEB-PACK-END\n"
    );
  });
});

describe("applyGradleHeap", () => {
  it.each([
    [
      "raises Tauri's 2 GB",
      "a=1\norg.gradle.jvmargs=-Xmx2048m -Dfile.encoding=UTF-8\nb=2\n",
      "a=1\norg.gradle.jvmargs=-Xmx4096m -Dfile.encoding=UTF-8\nb=2\n"
    ],
    [
      "raises a limit in gigabytes",
      "org.gradle.jvmargs=-Xmx3g\n",
      "org.gradle.jvmargs=-Xmx4096m\n"
    ],
    [
      "gives a line without a limit one",
      "org.gradle.jvmargs=-Dfile.encoding=UTF-8\n",
      "org.gradle.jvmargs=-Dfile.encoding=UTF-8 -Xmx4096m\n"
    ],
    ["adds the line", "a=1", "a=1\norg.gradle.jvmargs=-Xmx4096m -Dfile.encoding=UTF-8\n"]
  ])("%s (bug: Gradle runs out of memory while it signs the .aab)", (_, before, after) => {
    expect(applyGradleHeap(before)).toBe(after);
  });

  it.each([
    "org.gradle.jvmargs=-Xmx4096m\n",
    "org.gradle.jvmargs=-Xmx8g\n"
  ])("leaves %j alone (bug: a limit set high enough by hand is lowered)", properties => {
    expect(applyGradleHeap(properties)).toBe(properties);
  });
});

describe("patchAndroidWebPack", () => {
  let dir: string;
  let genDir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "moku-native-web-pack-"));
    genDir = path.join(dir, "src-tauri", "gen", "android");
    await mkdir(path.join(genDir, "app"), { recursive: true });
    await writeFile(path.join(genDir, "app", "build.gradle.kts"), "plugins {}\n", "utf8");
    await writeFile(path.join(genDir, "settings.gradle"), SETTINGS, "utf8");
    await writeFile(path.join(genDir, "gradle.properties"), "org.gradle.jvmargs=-Xmx2048m\n");
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it("makes the pack an install-time module of the tree, once (bug: Gradle finds no :webassets project, or every build rewrites the files)", async () => {
    const files = [
      path.join(genDir, "webassets", "build.gradle.kts"),
      path.join(genDir, "settings.gradle"),
      path.join(genDir, "gradle.properties"),
      path.join(genDir, "app", "build.gradle.kts")
    ];

    expect(await patchAndroidWebPack(dir, genDir)).toEqual({ patched: files, unchanged: [] });
    expect(await patchAndroidWebPack(dir, genDir)).toEqual({ patched: [], unchanged: files });
    expect(await readFile(files[0] ?? "", "utf8")).toContain('deliveryType.set("install-time")');
    expect(await readFile(files[1] ?? "", "utf8")).toBe(
      `${SETTINGS}\n// MOKU-WEB-PACK-START\ninclude ':webassets'\n// MOKU-WEB-PACK-END\n`
    );
  });
});
