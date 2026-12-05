import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  applyPbxprojLocalizations,
  applyProjectYmlLocalizations,
  patchAndroidLocalizations,
  patchIosLocalizations
} from "../../../mobile/localizations";
import {
  androidManifest,
  CLEAN_INFO_PLIST,
  REAL_PBXPROJ,
  REAL_PROJECT_YML,
  TEMPLATE_ACTIVITY_ATTRIBUTES
} from "./fixtures";

/** The object `mainGroup` names in {@link REAL_PBXPROJ}. */
const REAL_MAIN_GROUP = "1C51F5B7984430FBC815FE11";

/** The same text in CRLF. */
const crlf = (text: string) => text.replaceAll("\n", "\r\n");

/** The `PBXBuildFile` line of the tag at `index` (three hex digits). */
const buildFileLine = (tag: string, index: string) =>
  `\t\t4D4F4B554C4F43000000B${index} /* ${tag}.lproj in Resources */ = {isa = PBXBuildFile; fileRef = 4D4F4B554C4F43000000F${index} /* ${tag}.lproj */; };\n`;

/** The `PBXFileReference` line of that tag. */
const fileReferenceLine = (tag: string, index: string) =>
  `\t\t4D4F4B554C4F43000000F${index} /* ${tag}.lproj */ = {isa = PBXFileReference; lastKnownFileType = folder; path = "Localizations/${tag}.lproj"; sourceTree = "<group>"; };\n`;

/** The root group child line of that tag. */
const groupChildLine = (tag: string, index: string) =>
  `\t\t\t\t4D4F4B554C4F43000000F${index} /* ${tag}.lproj */,\n`;

/** The Resources phase line of that tag. */
const resourcesLine = (tag: string, index: string) =>
  `\t\t\t\t4D4F4B554C4F43000000B${index} /* ${tag}.lproj in Resources */,\n`;

/** {@link REAL_PBXPROJ} with the lines of `en` and `ru`, each list's new lines at its far end. */
const PBXPROJ_EN_RU = REAL_PBXPROJ.replace(
  "/* Begin PBXBuildFile section */\n",
  begin => `${begin}${buildFileLine("en", "000")}${buildFileLine("ru", "001")}`
)
  .replace(
    "/* Begin PBXFileReference section */\n",
    begin => `${begin}${fileReferenceLine("en", "000")}${fileReferenceLine("ru", "001")}`
  )
  .replace(
    "\t\t\t\t3B6745F18EB3D38993BB513F /* Products */,\n",
    last => `${last}${groupChildLine("en", "000")}${groupChildLine("ru", "001")}`
  )
  .replace(
    "\t\t\t\t851C51E8AD891108A9BF4B73 /* assets in Resources */,\n",
    last => `${last}${resourcesLine("en", "000")}${resourcesLine("ru", "001")}`
  );

/** The `project.yml` entry of one tag. */
const ymlEntry = (tag: string) =>
  `      - path: Localizations/${tag}.lproj\n        type: folder\n        buildPhase: resources\n`;

/** {@link REAL_PROJECT_YML} with `en` and `ru` after the last source of the app target. */
const YML_EN_RU = REAL_PROJECT_YML.replace(
  "      - path: LaunchScreen.storyboard\n",
  last => `${last}${ymlEntry("en")}${ymlEntry("ru")}`
);

/** {@link CLEAN_INFO_PLIST} after a build merged a sidecar declaring `en` and `ru`. */
const DECLARED_INFO_PLIST = CLEAN_INFO_PLIST.replace(
  "<string>$(DEVELOPMENT_LANGUAGE)</string>",
  "<string>en</string>"
).replace(
  "\t<key>CFBundleExecutable</key>",
  key =>
    `\t<key>CFBundleLocalizations</key>\n\t<array>\n\t\t<string>en</string>\n\t\t<string>ru</string>\n\t</array>\n${key}`
);

describe("applyPbxprojLocalizations", () => {
  it("adds a folder reference per tag at the far end of the four lists (bug: Xcode copies no .lproj, or the two patches swap places on every build)", () => {
    expect(applyPbxprojLocalizations(REAL_PBXPROJ, ["en", "ru"])).toBe(PBXPROJ_EN_RU);
  });

  it("numbers the ids in hex (bug: the eleventh tag gets a 25-character id)", () => {
    const tags = ["aa", "ab", "ae", "af", "ak", "am", "an", "ar", "as", "av", "ay"];

    expect(applyPbxprojLocalizations(REAL_PBXPROJ, tags)).toContain(buildFileLine("ay", "00A"));
  });

  it("is a no-op on a second pass", () => {
    expect(applyPbxprojLocalizations(PBXPROJ_EN_RU, ["en", "ru"])).toBe(PBXPROJ_EN_RU);
  });

  it("removes everything to the exact original bytes, CRLF kept (bug: Xcode keeps a reference to a deleted folder)", () => {
    expect(applyPbxprojLocalizations(PBXPROJ_EN_RU, [])).toBe(REAL_PBXPROJ);
    expect(applyPbxprojLocalizations(crlf(REAL_PBXPROJ), ["en", "ru"])).toBe(crlf(PBXPROJ_EN_RU));
    expect(applyPbxprojLocalizations(crlf(PBXPROJ_EN_RU), [])).toBe(crlf(REAL_PBXPROJ));
  });

  it("drops only its own ids, not every moku id (bug: the privacy manifest leaves the project with the languages)", () => {
    const privacy = "\t\t\t\t4D4F4B5500000000000000A2 /* PrivacyInfo.xcprivacy */,\n";

    expect(applyPbxprojLocalizations(privacy, [])).toBe(privacy);
  });

  const mainGroupEnd =
    "\t\t\t\t3B6745F18EB3D38993BB513F /* Products */,\n\t\t\t);\n\t\t\tsourceTree";
  const resourcesEnd = "/* assets in Resources */,\n\t\t\t);";

  it.each([
    [
      "the PBXBuildFile section",
      "/* Begin PBXBuildFile section */",
      "/* Gone */",
      "the PBXBuildFile section"
    ],
    [
      "the PBXFileReference section",
      "/* Begin PBXFileReference section */",
      "/* Gone */",
      "the PBXFileReference section"
    ],
    ["the mainGroup line", `mainGroup = ${REAL_MAIN_GROUP};`, "gone = 1;", "mainGroup"],
    [
      "the end of the main group's children",
      mainGroupEnd,
      mainGroupEnd.replace("\t\t\t);\n", ""),
      "the end of the main group's children"
    ],
    [
      "the Resources phase",
      "/* Begin PBXResourcesBuildPhase section */",
      "/* Gone */",
      "the PBXResourcesBuildPhase section"
    ],
    [
      "the end of the Resources files",
      resourcesEnd,
      resourcesEnd.replace("\n\t\t\t);", ""),
      "the end of the PBXResourcesBuildPhase files"
    ]
  ])("refuses a file without %s (bug: a silent skip ships an app with no Language row)", (_label, anchor, swapped, name) => {
    expect(REAL_PBXPROJ).toContain(anchor);
    expect(() => applyPbxprojLocalizations(REAL_PBXPROJ.replace(anchor, swapped), ["en"])).toThrow(
      `[native] Could not find ${name} in project.pbxproj.`
    );
  });
});

describe("applyProjectYmlLocalizations", () => {
  it("adds a folder entry per tag after the last source of the app target (bug: a later xcodegen drops the languages)", () => {
    expect(applyProjectYmlLocalizations(REAL_PROJECT_YML, ["en", "ru"])).toBe(YML_EN_RU);
  });

  it("is a no-op on a second pass", () => {
    expect(applyProjectYmlLocalizations(YML_EN_RU, ["en", "ru"])).toBe(YML_EN_RU);
  });

  it("removes its entries to the exact original bytes, CRLF kept (bug: the assets entry loses its lines too)", () => {
    expect(applyProjectYmlLocalizations(YML_EN_RU, [])).toBe(REAL_PROJECT_YML);
    expect(applyProjectYmlLocalizations(crlf(REAL_PROJECT_YML), ["en", "ru"])).toBe(
      crlf(YML_EN_RU)
    );
    expect(applyProjectYmlLocalizations(crlf(YML_EN_RU), [])).toBe(crlf(REAL_PROJECT_YML));
  });

  it("takes only the two lines of its own entry (bug: the next entry loses its buildPhase)", () => {
    const next = "        buildPhase: resources\n        type: folder\n";
    const yml = `    - path: Localizations/en.lproj\n      type: folder\n    - path: assets\n${next}`;

    expect(applyProjectYmlLocalizations(yml, [])).toBe(`    - path: assets\n${next}`);
  });

  it("walks past a nested value and stops before the next key at the list's own indent (bug: the entry lands inside another key)", () => {
    const head =
      "targets:\n  app:\n    sources:\n    - path: Sources\n      excludes:\n      - a\n";
    const tail = "\n    info:\n      path: Info.plist\n";

    expect(applyProjectYmlLocalizations(`${head}${tail}`, ["en"])).toBe(
      `${head}    - path: Localizations/en.lproj\n      type: folder\n      buildPhase: resources\n${tail}`
    );
  });

  it("starts a new line after a list that ends the file without one (bug: two entries glued into one line)", () => {
    const yml = "targets:\n  app:\n    sources:\n      - path: Sources";

    expect(applyProjectYmlLocalizations(yml, ["en"])).toBe(
      `${yml}\n      - path: Localizations/en.lproj\n        type: folder\n        buildPhase: resources`
    );
  });

  it("refuses a file without the target's sources list", () => {
    expect(() => applyProjectYmlLocalizations("name: app\n", ["en"])).toThrow(
      "[native] Could not find the target's sources list in project.yml."
    );
  });
});

describe("patchIosLocalizations", () => {
  let dir: string;
  let genDir: string;
  let ymlPath: string;
  let pbxprojPath: string;
  let infoPlistPath: string;
  let localizationsDir: string;

  /** The `InfoPlist.strings` of one tag. */
  const stringsPath = (tag: string) =>
    path.join(localizationsDir, `${tag}.lproj`, "InfoPlist.strings");

  const patch = (localizations: readonly string[] | undefined) =>
    patchIosLocalizations(dir, genDir, localizations);

  /** The two project files as they are now. */
  const projectFiles = () =>
    Promise.all([readFile(ymlPath, "utf8"), readFile(pbxprojPath, "utf8")]);

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "moku-native-ios-localizations-"));
    genDir = path.join(dir, "src-tauri", "gen", "apple");
    ymlPath = path.join(genDir, "project.yml");
    pbxprojPath = path.join(genDir, "store-probe.xcodeproj", "project.pbxproj");
    infoPlistPath = path.join(genDir, "store-probe_iOS", "Info.plist");
    localizationsDir = path.join(genDir, "Localizations");
    await mkdir(path.dirname(pbxprojPath), { recursive: true });
    await mkdir(path.dirname(infoPlistPath), { recursive: true });
    await writeFile(ymlPath, REAL_PROJECT_YML, "utf8");
    await writeFile(pbxprojPath, REAL_PBXPROJ, "utf8");
    await writeFile(infoPlistPath, CLEAN_INFO_PLIST, "utf8");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("writes a comment-only InfoPlist.strings per tag and names the folders in both files (bug: the project names a folder that is not there)", async () => {
    const result = await patch(["en", "ru"]);

    expect(result.patched.toSorted()).toEqual(
      [ymlPath, pbxprojPath, stringsPath("en"), stringsPath("ru")].toSorted()
    );
    expect(await projectFiles()).toEqual([YML_EN_RU, PBXPROJ_EN_RU]);
    expect(await readFile(stringsPath("ru"), "utf8")).toMatch(/^\/\*[^*]+\*\/\n$/);
    expect(await readFile(infoPlistPath, "utf8")).toBe(CLEAN_INFO_PLIST);
  });

  it("reports everything unchanged on a second pass (bug: every build rewrites the project)", async () => {
    await patch(["en", "ru"]);

    const second = await patch(["en", "ru"]);

    expect(second.patched).toEqual([]);
    expect(second.unchanged.toSorted()).toEqual(
      [ymlPath, pbxprojPath, stringsPath("en"), stringsPath("ru")].toSorted()
    );
  });

  it("takes a tag that left the list out of both files and off the disk (bug: the app keeps offering a dropped language)", async () => {
    await patch(["en", "ru"]);

    const result = await patch(["en"]);

    const [yml, pbxproj] = await projectFiles();
    expect(`${yml}${pbxproj}`).not.toContain("ru.lproj");
    expect(yml).toContain(ymlEntry("en"));
    expect(existsSync(path.dirname(stringsPath("ru")))).toBe(false);
    expect(existsSync(stringsPath("en"))).toBe(true);
    expect(result.patched).toContain(stringsPath("ru"));
  });

  it("keeps a left tag's folder that holds another file (bug: a recursive remove takes what native did not write)", async () => {
    await patch(["en", "ru"]);
    const other = path.join(localizationsDir, "ru.lproj", "Other.strings");
    await writeFile(other, "kept\n", "utf8");

    await patch(["en"]);

    expect(existsSync(stringsPath("ru"))).toBe(false);
    expect(await readFile(other, "utf8")).toBe("kept\n");
  });

  it("leaves an InfoPlist.strings native did not write (bug: a hand-made file is deleted)", async () => {
    await mkdir(path.dirname(stringsPath("de")), { recursive: true });
    await writeFile(stringsPath("de"), '"CFBundleName" = "Spiel";\n', "utf8");

    await patch(["en"]);
    await patch(undefined);

    expect(await readFile(stringsPath("de"), "utf8")).toBe('"CFBundleName" = "Spiel";\n');
  });

  it("keeps the file of a tag whose case alone changed (bug: on a case-insensitive disk the removal takes the new file)", async () => {
    await patch(["en"]);

    await patch(["EN"]);

    expect(existsSync(stringsPath("EN"))).toBe(true);
  });

  it("unset restores the project files byte for byte, the plist region and removes the folders (bug: a kept tree keeps what an earlier build declared)", async () => {
    await patch(["en", "ru"]);
    await writeFile(infoPlistPath, DECLARED_INFO_PLIST, "utf8");

    const result = await patch(undefined);

    expect(await projectFiles()).toEqual([REAL_PROJECT_YML, REAL_PBXPROJ]);
    expect(await readFile(infoPlistPath, "utf8")).toBe(CLEAN_INFO_PLIST);
    expect(existsSync(localizationsDir)).toBe(false);
    expect(result.patched.toSorted()).toEqual(
      [ymlPath, pbxprojPath, infoPlistPath, stringsPath("en"), stringsPath("ru")].toSorted()
    );
  });

  it("unset on a tree that never had the entries touches nothing (bug: the app's own CFBundleLocalizations is removed)", async () => {
    await writeFile(infoPlistPath, DECLARED_INFO_PLIST, "utf8");
    await writeFile(pbxprojPath, "// !$*UTF8*$!\n", "utf8");

    await expect(patch(undefined)).resolves.toEqual({ patched: [], unchanged: [] });

    expect(await readFile(infoPlistPath, "utf8")).toBe(DECLARED_INFO_PLIST);
  });

  it("restores the plist before it drops the entries (bug: a half pass leaves the plist declaring languages for good)", async () => {
    await patch(["en"]);
    await writeFile(infoPlistPath, DECLARED_INFO_PLIST, "utf8");
    await chmod(infoPlistPath, 0o444);
    const declared = await projectFiles();

    await expect(patch(undefined)).rejects.toThrow("EACCES");

    expect(await projectFiles()).toEqual(declared);
    await chmod(infoPlistPath, 0o644);
    await patch(undefined);
    expect(await readFile(infoPlistPath, "utf8")).toBe(CLEAN_INFO_PLIST);
  });

  it("finishes a removal that stopped after the entries were gone (bug: the folders stay in the tree for good)", async () => {
    await patch(["en"]);
    await writeFile(ymlPath, REAL_PROJECT_YML, "utf8");
    await writeFile(pbxprojPath, REAL_PBXPROJ, "utf8");

    await patch(undefined);

    expect(existsSync(localizationsDir)).toBe(false);
  });

  it("writes nothing when an anchor is missing (bug: a yml that names folders the pbxproj does not)", async () => {
    await writeFile(pbxprojPath, "// !$*UTF8*$!\n", "utf8");

    await expect(patch(["en"])).rejects.toThrow(
      "[native] Could not find the PBXBuildFile section in project.pbxproj."
    );

    expect(await readFile(ymlPath, "utf8")).toBe(REAL_PROJECT_YML);
    expect(existsSync(localizationsDir)).toBe(false);
  });

  it("writes nothing into a directory with no project file in it", async () => {
    await rm(ymlPath);
    await rm(path.dirname(pbxprojPath), { recursive: true });

    await expect(patch(["en"])).resolves.toEqual({ patched: [], unchanged: [] });

    expect(existsSync(localizationsDir)).toBe(false);
  });
});

/** The template manifest with the locale config attribute on `<application>`. */
const localizedManifest = (value = "@xml/locales_config") =>
  androidManifest().replace(
    "    <application\n",
    open => `${open}        android:localeConfig="${value}"\n`
  );

describe("patchAndroidLocalizations", () => {
  /** A `locales_config.xml` a game wrote by hand. */
  const HAND_MADE = '<locale-config><locale android:name="de" /></locale-config>\n';

  let dir: string;
  let genDir: string;
  let manifestPath: string;
  let configPath: string;

  const patch = (localizations: readonly string[] | undefined) =>
    patchAndroidLocalizations(dir, genDir, localizations);

  /** Writes a `locales_config.xml` into the tree. */
  const seedConfig = async (content: string) => {
    await mkdir(path.dirname(configPath), { recursive: true });
    await writeFile(configPath, content, "utf8");
  };

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "moku-native-android-localizations-"));
    genDir = path.join(dir, "src-tauri", "gen", "android");
    manifestPath = path.join(genDir, "app", "src", "main", "AndroidManifest.xml");
    configPath = path.join(genDir, "app", "src", "main", "res", "xml", "locales_config.xml");
    await mkdir(path.dirname(manifestPath), { recursive: true });
    await writeFile(manifestPath, androidManifest(), "utf8");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("writes the locale config in list order and points <application> at it (bug: Android shows no per-app Language row)", async () => {
    const result = await patch(["ru", "en", "pt-BR"]);

    expect(result).toEqual({ patched: [configPath, manifestPath], unchanged: [] });
    expect(await readFile(configPath, "utf8")).toBe(
      [
        '<?xml version="1.0" encoding="utf-8"?>',
        "<!-- moku:native localizations -->",
        '<locale-config xmlns:android="http://schemas.android.com/apk/res/android">',
        '    <locale android:name="ru" />',
        '    <locale android:name="en" />',
        '    <locale android:name="pt-BR" />',
        "</locale-config>",
        ""
      ].join("\n")
    );
    expect(await readFile(manifestPath, "utf8")).toBe(localizedManifest());
  });

  it("reports both unchanged on a second pass (bug: every build rewrites the manifest)", async () => {
    await patch(["en"]);

    await expect(patch(["en"])).resolves.toEqual({
      patched: [],
      unchanged: [configPath, manifestPath]
    });
  });

  it("unset restores the manifest byte for byte and deletes the file (bug: a kept tree keeps declaring dropped languages)", async () => {
    await patch(["en", "ru"]);

    const result = await patch(undefined);

    expect(result).toEqual({ patched: [manifestPath, configPath], unchanged: [] });
    expect(await readFile(manifestPath, "utf8")).toBe(androidManifest());
    expect(existsSync(configPath)).toBe(false);
  });

  it("unset on a tree that never had it reports nothing", async () => {
    await expect(patch(undefined)).resolves.toEqual({ patched: [], unchanged: [] });
  });

  it("unset leaves a hand-made file and its attribute (bug: the game's own languages vanish)", async () => {
    await seedConfig(HAND_MADE);
    await writeFile(manifestPath, localizedManifest(), "utf8");

    await expect(patch(undefined)).resolves.toEqual({ patched: [], unchanged: [] });

    expect(await readFile(configPath, "utf8")).toBe(HAND_MADE);
    expect(await readFile(manifestPath, "utf8")).toBe(localizedManifest());
  });

  it("unset keeps an attribute that was pointed elsewhere since (bug: another resource's attribute is removed)", async () => {
    await patch(["en"]);
    await writeFile(manifestPath, localizedManifest("@xml/mine"), "utf8");

    await patch(undefined);

    expect(existsSync(configPath)).toBe(false);
    expect(await readFile(manifestPath, "utf8")).toBe(localizedManifest("@xml/mine"));
  });

  it("refuses a hand-made file, leaving the tree as it was (bug: the game's file is overwritten)", async () => {
    await seedConfig(HAND_MADE);

    await expect(patch(["en"])).rejects.toThrow(
      `[native] ${configPath} was not written by native, so app.localizations cannot replace it.\n  Delete the file, or unset config.app.localizations to keep your own.`
    );

    expect(await readFile(configPath, "utf8")).toBe(HAND_MADE);
    expect(await readFile(manifestPath, "utf8")).toBe(androidManifest());
  });

  it("refuses an android:localeConfig naming something else, before any write (bug: the game's attribute is overwritten)", async () => {
    await writeFile(manifestPath, localizedManifest("@xml/mine"), "utf8");

    await expect(patch(["en"])).rejects.toThrow(
      `[native] android:localeConfig in ${manifestPath} is "@xml/mine", not "@xml/locales_config".\n  Remove the attribute, or unset config.app.localizations to keep your own.`
    );

    expect(existsSync(configPath)).toBe(false);
  });

  it.each([
    ["no <application> element", "<manifest />\n", "Could not find the <application> element in"],
    ["no manifest", undefined, "AndroidManifest.xml not found at"]
  ])("refuses a tree with %s, before any write (bug: a resource no manifest names)", async (_label, manifest, message) => {
    await rm(manifestPath);
    if (manifest !== undefined) await writeFile(manifestPath, manifest, "utf8");

    await expect(patch(["en"])).rejects.toThrow(message);

    expect(existsSync(configPath)).toBe(false);
  });

  it("keeps the activity's attributes untouched", async () => {
    await patch(["en"]);

    expect(await readFile(manifestPath, "utf8")).toContain(TEMPLATE_ACTIVITY_ATTRIBUTES.join("\n"));
  });
});
