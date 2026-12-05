/**
 * @file project plugin — the localization patches: what `app.localizations` declares in a kept
 * mobile tree, so the phone lists the app under its per-app language setting.
 *
 * iOS: one `gen/apple/Localizations/<tag>.lproj/InfoPlist.strings` per tag, each folder a
 * resource of the app target in `project.yml` AND in every `project.pbxproj` (see
 * `ios-project.ts` for why both). Its lines sit at the far end of each list from the privacy
 * manifest's, so the two patches never swap places. The `Info.plist` keys travel in the
 * sidecar (`generators/sidecar.ts`); unsetting the option restores them here, because
 * `tauri ios build` merges the sidecar into `Info.plist` for good.
 *
 * Android: `res/xml/locales_config.xml` and `android:localeConfig` on `<application>`. Only a
 * config carrying the moku marker is ever replaced or deleted.
 */
import { existsSync } from "node:fs";
import { readdir, readFile, rm, rmdir } from "node:fs/promises";
import path from "node:path";
import { DEVELOPMENT_REGION_KEY, LOCALIZATIONS_KEY } from "../generators/sidecar";
import type { ManifestEntry, PatchResult } from "../types";
import { escapeXml } from "../xml";
import {
  androidLocalesConfigPath,
  IOS_LOCALIZATIONS_DIRECTORY,
  iosInfoPlistFiles,
  iosLocalizationsDirectory,
  iosPatchFiles
} from "./files";
import { removePlistKeys } from "./ios-plist";
import type { Rewrite } from "./ios-project";
import {
  firstTargetSource,
  missingAnchorError,
  resourcesFiles,
  rootGroupChildren,
  sectionBounds,
  transformFiles,
  writeRewrites
} from "./ios-project";
import { androidManifestPath, applicationAttribute, applyManifestEntries } from "./manifest";
import type { SourceLine } from "./xcode-settings";
import { collectBlock, indentOf, joinLines, splitLines } from "./xcode-settings";

/**
 * What every localization object id of a pbxproj opens with: `MOKULOC` in ASCII and zeros.
 * Narrower than `MOKU`, which the privacy manifest's ids open with too.
 */
const ID_PREFIX = "4D4F4B554C4F43000000";

/** The hex digits of the tag's index that close an id. */
const ID_INDEX_DIGITS = 3;

/** The first line of the `project.yml` entry of one folder, trimmed. */
const YML_PATH_PATTERN = /^- path: Localizations\/[^/]+\.lproj$/;

/** The two other lines of that entry, in the order they are written. */
const YML_ENTRY_LINES = ["type: folder", "buildPhase: resources"];

/** The first line of a YAML list entry. */
const YML_LIST_ITEM_PATTERN = /^[ \t]*- /;

/** How a list entry's other lines sit below its `- `. */
const YML_ENTRY_INDENT = "  ";

/** How the folder of one language ends. */
const LPROJ_SUFFIX = ".lproj";

/** The file that makes a `<tag>.lproj` folder real. */
const STRINGS_FILE = "InfoPlist.strings";

/** Its whole content: a comment, which is also how a pass knows the file is its own. */
const STRINGS_CONTENT = "/* moku:native localization: this folder declares the language. */\n";

/** The development region of the `Info.plist` Tauri generates. */
const XCODE_DEVELOPMENT_LANGUAGE = "$(DEVELOPMENT_LANGUAGE)";

/** The development region's `<string>` in `Info.plist`. Group 1 is everything before its text. */
const DEVELOPMENT_REGION_PATTERN = new RegExp(
  String.raw`(<key>${DEVELOPMENT_REGION_KEY}</key>\s*<string>)[^<]*`
);

/** The comment that marks the locale config as this plugin's. */
const LOCALES_MARKER = "<!-- moku:native localizations -->";

/** The `<application>` attribute that names the locale config. */
const LOCALE_CONFIG_ATTRIBUTE = "android:localeConfig";

/** The resource the attribute names. */
const LOCALE_CONFIG_RESOURCE = "@xml/locales_config";

/**
 * Renders the four pbxproj lines of one language folder.
 *
 * @param tag - The language tag.
 * @param index - The tag's place in `app.localizations`, which its two ids carry.
 * @returns The `PBXBuildFile`, `PBXFileReference`, group child and Resources phase lines.
 * @example
 * ```ts
 * pbxprojLines("ru", 1).groupChild; // "\t\t\t\t4D4F4B554C4F43000000F001 /* ru.lproj *\/,"
 * ```
 */
function pbxprojLines(
  tag: string,
  index: number
): { buildFile: string; fileReference: string; groupChild: string; resource: string } {
  const suffix = index.toString(16).toUpperCase().padStart(ID_INDEX_DIGITS, "0");
  const buildFileId = `${ID_PREFIX}B${suffix}`;
  const fileId = `${ID_PREFIX}F${suffix}`;
  const folder = `${tag}${LPROJ_SUFFIX}`;

  return {
    buildFile: `\t\t${buildFileId} /* ${folder} in Resources */ = {isa = PBXBuildFile; fileRef = ${fileId} /* ${folder} */; };`,
    fileReference: `\t\t${fileId} /* ${folder} */ = {isa = PBXFileReference; lastKnownFileType = folder; path = "${IOS_LOCALIZATIONS_DIRECTORY}/${folder}"; sourceTree = "<group>"; };`,
    groupChild: `\t\t\t\t${fileId} /* ${folder} */,`,
    resource: `\t\t\t\t${buildFileId} /* ${folder} in Resources */,`
  };
}

/**
 * Finds the `);` that closes a pbxproj list, walking its items: a list that never closes is
 * refused rather than closed by the next one's `);`.
 *
 * @param lines - Every line of the file.
 * @param open - Index of the line that opens the list.
 * @param list - How an error names the list.
 * @returns The closing line's index.
 * @throws {Error} `[native]` when the items do not end in `);`.
 * @example
 * ```ts
 * listEnd(splitLines("files = (\n\tAA,\n);\n"), 0, "the files"); // 2
 * ```
 */
function listEnd(lines: readonly SourceLine[], open: number, list: string): number {
  const { next } = collectBlock(lines, open + 1, line => line.body.trimEnd().endsWith(","));
  if (lines[next]?.body.trim() !== ");") {
    throw missingAnchorError(`the end of ${list}`, "project.pbxproj");
  }
  return next;
}

/**
 * Keeps the language folders in a generated `project.pbxproj`: per tag a `PBXBuildFile` and a
 * `PBXFileReference` right after their section's `Begin` comment, and the last entries of the
 * root group's `children` and of the Resources phase. Every line with a localization id is
 * dropped first, so a second pass is a no-op and an empty list gives back the file as it was,
 * needing no anchor.
 *
 * @param existing - The current `project.pbxproj` content.
 * @param localizations - The language tags; empty to remove every folder.
 * @returns The content naming exactly those folders.
 * @throws {Error} `[native]` when the list is not empty and the file lacks an anchor.
 * @example
 * ```ts
 * applyPbxprojLocalizations("// !$*UTF8*$!\n", []); // "// !$*UTF8*$!\n"
 * ```
 */
export function applyPbxprojLocalizations(
  existing: string,
  localizations: readonly string[]
): string {
  // Drop every earlier localization line; an empty list needs nothing more.
  const lines = splitLines(existing).filter(line => !line.body.includes(ID_PREFIX));
  if (localizations.length === 0) return joinLines(lines);

  // The new lines go before the line at their index, and take that line's terminator.
  const entries = localizations.map((tag, index) => pbxprojLines(tag, index));
  const inserted = new Map([
    [sectionBounds(lines, "PBXBuildFile").begin + 1, entries.map(entry => entry.buildFile)],
    [sectionBounds(lines, "PBXFileReference").begin + 1, entries.map(entry => entry.fileReference)],
    [
      listEnd(lines, rootGroupChildren(lines), "the main group's children"),
      entries.map(entry => entry.groupChild)
    ],
    [
      listEnd(lines, resourcesFiles(lines), "the PBXResourcesBuildPhase files"),
      entries.map(entry => entry.resource)
    ]
  ]);

  // Splice the new lines in.
  return joinLines(
    lines.flatMap((line, index) => [
      ...(inserted.get(index) ?? []).map(body => ({ body, ending: line.ending })),
      line
    ])
  );
}

/**
 * Drops every language folder entry from `project.yml`: the `- path:` line, and those of its
 * own two lines that follow it, never the same line of another entry.
 *
 * @param lines - Every line of the file.
 * @returns The lines without the entries.
 * @example
 * ```ts
 * dropYmlEntries(splitLines("- path: Localizations/en.lproj\n  type: folder\n")); // []
 * ```
 */
function dropYmlEntries(lines: readonly SourceLine[]): SourceLine[] {
  const kept: SourceLine[] = [];
  const owned = new Set<string>();

  for (const line of lines) {
    const text = line.body.trim();
    // A new entry of ours: its other lines may follow.
    if (YML_PATH_PATTERN.test(text)) {
      for (const own of YML_ENTRY_LINES) owned.add(own);
      continue;
    }
    if (owned.delete(text)) continue;

    // Any other line ends the entry.
    owned.clear();
    kept.push(line);
  }

  return kept;
}

/**
 * Whether a line still belongs to a YAML list whose entries sit at `indent`: an entry, a line
 * nested below one, or a blank line.
 *
 * @param body - The line's text.
 * @param indent - The indentation of the list's `- `.
 * @returns True while the list goes on.
 * @example
 * ```ts
 * isListMember("    info:", "    "); // false
 * ```
 */
function isListMember(body: string, indent: string): boolean {
  if (body.trim().length === 0) return true;
  const depth = indentOf(body).length;
  if (depth > indent.length) return true;
  return depth === indent.length && YML_LIST_ITEM_PATTERN.test(body);
}

/**
 * Adds lines right after the last entry of the app target's `sources:` list, at the list's
 * indentation. A list that ends a file without a final line break stays without one.
 *
 * @param lines - Every line of the file.
 * @param localizations - The language tags, at least one.
 * @returns The lines with one folder entry per tag.
 * @throws {Error} `[native]` when there is no such list.
 * @example
 * ```ts
 * appendYmlEntries(splitLines("targets:\n  app:\n    sources:\n      - path: Sources\n"), ["en"]).length; // 7
 * ```
 */
function appendYmlEntries(
  lines: readonly SourceLine[],
  localizations: readonly string[]
): SourceLine[] {
  // Walk the list from its first entry to its last line that is not blank.
  const first = firstTargetSource(lines);
  const indent = indentOf(first.line.body);
  const { block } = collectBlock(lines, first.index, line => isListMember(line.body, indent));
  const end = first.index + block.findLastIndex(line => line.body.trim().length > 0) + 1;

  // The new lines take the terminator of the line they follow.
  const previous = lines[end - 1] ?? first.line;
  const ending = previous.ending || "\n";
  const added = localizations
    .flatMap(tag => [
      `${indent}- path: ${IOS_LOCALIZATIONS_DIRECTORY}/${tag}${LPROJ_SUFFIX}`,
      ...YML_ENTRY_LINES.map(line => `${indent}${YML_ENTRY_INDENT}${line}`)
    ])
    .map(body => ({ body, ending }));
  const result = lines.toSpliced(end, 0, ...added);
  if (previous.ending !== "") return result;

  // The list ended the file without a line break: only the new last line goes without.
  return result
    .with(end - 1, { body: previous.body, ending })
    .with(-1, { body: result.at(-1)?.body ?? "", ending: "" });
}

/**
 * Keeps the language folders in a generated `project.yml`, as the last entries of the app
 * target's sources, so a later xcodegen writes them back into the pbxproj. Every
 * `- path: Localizations/*.lproj` entry is dropped first, so a second pass is a no-op and an
 * empty list gives back the file as it was, needing no anchor.
 *
 * @param existing - The current `project.yml` content.
 * @param localizations - The language tags; empty to remove every folder.
 * @returns The content naming exactly those folders.
 * @throws {Error} `[native]` when the list is not empty and the file has no target sources list.
 * @example
 * ```ts
 * applyProjectYmlLocalizations("name: app\n", []); // "name: app\n"
 * ```
 */
export function applyProjectYmlLocalizations(
  existing: string,
  localizations: readonly string[]
): string {
  const lines = dropYmlEntries(splitLines(existing));
  if (localizations.length === 0) return joinLines(lines);
  return joinLines(appendYmlEntries(lines, localizations));
}

/**
 * Takes the declared languages out of an `Info.plist`: `CFBundleLocalizations` goes, and the
 * development region becomes Xcode's variable again. The sidecar merge of the next build
 * writes back whatever `ios.infoPlist` asks for.
 *
 * @param existing - The current `Info.plist` content.
 * @returns The restored content.
 * @throws {Error} `[native]` when `CFBundleLocalizations` has no value after it.
 * @example
 * ```ts
 * restoreInfoPlist("<key>CFBundleDevelopmentRegion</key><string>en</string>");
 * // "<key>CFBundleDevelopmentRegion</key><string>$(DEVELOPMENT_LANGUAGE)</string>"
 * ```
 */
function restoreInfoPlist(existing: string): string {
  return removePlistKeys(existing, [LOCALIZATIONS_KEY]).replace(
    DEVELOPMENT_REGION_PATTERN,
    (_match, opening: string) => `${opening}${XCODE_DEVELOPMENT_LANGUAGE}`
  );
}

/**
 * Returns where the `InfoPlist.strings` of one language sits.
 *
 * @param genDirectory - The `src-tauri/gen/apple` directory.
 * @param tag - The language tag.
 * @returns The file's path.
 * @example
 * ```ts
 * stringsPath("/gen/apple", "ru"); // "/gen/apple/Localizations/ru.lproj/InfoPlist.strings"
 * ```
 */
function stringsPath(genDirectory: string, tag: string): string {
  return path.join(iosLocalizationsDirectory(genDirectory), `${tag}${LPROJ_SUFFIX}`, STRINGS_FILE);
}

/**
 * Lists the `InfoPlist.strings` files an earlier pass wrote for tags the list no longer
 * names. A file with other content is not this plugin's, and is never listed.
 *
 * @param genDirectory - The `src-tauri/gen/apple` directory.
 * @param localizations - The tags that stay.
 * @returns The files to remove, sorted.
 */
async function leftStringsFiles(
  genDirectory: string,
  localizations: readonly string[]
): Promise<string[]> {
  // A tree without the root folder never had a language.
  const root = iosLocalizationsDirectory(genDirectory);
  if (!existsSync(root)) return [];

  // Collect our own files in the folders of tags that left.
  const kept = new Set(localizations.map(tag => `${tag}${LPROJ_SUFFIX}`));
  const left: string[] = [];
  for (const folder of await readdir(root)) {
    if (!folder.endsWith(LPROJ_SUFFIX) || kept.has(folder)) continue;
    const file = path.join(root, folder, STRINGS_FILE);
    if (existsSync(file) && (await readFile(file, "utf8")) === STRINGS_CONTENT) left.push(file);
  }
  return left.toSorted();
}

/**
 * Removes a directory only when nothing is in it.
 *
 * @param directory - An existing directory.
 * @returns Resolves once the directory is gone, or was kept.
 * @example
 * ```ts
 * await removeIfEmpty("/gen/apple/Localizations/ru.lproj");
 * ```
 */
async function removeIfEmpty(directory: string): Promise<void> {
  const entries = await readdir(directory);
  if (entries.length === 0) await rmdir(directory);
}

/**
 * Removes the `InfoPlist.strings` files of tags that left, then each folder they leave empty.
 * Single named files and empty directories only, never a recursive remove.
 *
 * @param genDirectory - The `src-tauri/gen/apple` directory.
 * @param files - The files from {@link leftStringsFiles}.
 * @returns Resolves once they are gone.
 */
async function removeStringsFiles(genDirectory: string, files: readonly string[]): Promise<void> {
  if (files.length === 0) return;
  for (const file of files) {
    await rm(file, { force: true });
    await removeIfEmpty(path.dirname(file));
  }
  await removeIfEmpty(iosLocalizationsDirectory(genDirectory));
}

/**
 * Takes what an earlier build declared out of a kept iOS tree. `Info.plist` is restored
 * first: while the entries or files are still there, a pass that fails half way restores it
 * again. A tree that never had either is not touched.
 *
 * @param projectDirectory - The Tauri project root.
 * @param genDirectory - The `src-tauri/gen/apple` directory.
 * @param projects - The project files, already transformed to name no folder.
 * @returns The paths patched vs. left unchanged; nothing for a tree that never declared.
 * @throws {Error} `[native]` when `Info.plist` is broken.
 */
async function undeclareIos(
  projectDirectory: string,
  genDirectory: string,
  projects: readonly Rewrite[]
): Promise<PatchResult> {
  // Find what was declared; a tree that never declared is left alone.
  const files = await leftStringsFiles(genDirectory, []);
  const named = projects.some(project => project.content !== project.existing);
  if (!named && files.length === 0) return { patched: [], unchanged: [] };

  // Restore Info.plist first, then drop the project entries and the files.
  const infoPlists = await transformFiles(await iosInfoPlistFiles(genDirectory), restoreInfoPlist);
  const restored = await writeRewrites(projectDirectory, infoPlists);
  const dropped = await writeRewrites(projectDirectory, projects);
  await removeStringsFiles(genDirectory, files);

  // Report both passes, with each removed file as patched.
  return {
    patched: [...restored.patched, ...dropped.patched, ...files],
    unchanged: [...restored.unchanged, ...dropped.unchanged]
  };
}

/**
 * Keeps the declared languages of a kept iOS tree. With a list: each
 * `Localizations/<tag>.lproj` holds its `InfoPlist.strings` and is a resource folder in
 * `project.yml` and each `project.pbxproj`, and the files of tags that left are removed.
 * Unset: what an earlier build declared goes, `Info.plist` included. Every project file is
 * transformed before the first write. A tree with no project file gets nothing. Idempotent.
 *
 * @param projectDirectory - The Tauri project root.
 * @param genDirectory - The `src-tauri/gen/apple` directory.
 * @param localizations - `app.localizations`, or undefined when unset.
 * @returns The paths patched vs. left unchanged; a removed file counts as patched.
 * @throws {Error} `[native]` when a list meets a project file that lacks an anchor (nothing
 *   is written), or an unset list meets a broken `Info.plist`.
 * @example
 * ```ts
 * await patchIosLocalizations(projectDir, path.join(projectDir, "src-tauri/gen/apple"), ["en", "ru"]);
 * ```
 */
export async function patchIosLocalizations(
  projectDirectory: string,
  genDirectory: string,
  localizations: readonly string[] | undefined
): Promise<PatchResult> {
  const tags = localizations ?? [];

  // Transform every project file first, so a refusal leaves the tree untouched.
  const projects = await transformFiles(await iosPatchFiles(genDirectory), (text, file) =>
    file.endsWith(".yml")
      ? applyProjectYmlLocalizations(text, tags)
      : applyPbxprojLocalizations(text, tags)
  );
  if (projects.length === 0) return { patched: [], unchanged: [] };
  if (tags.length === 0) return undeclareIos(projectDirectory, genDirectory, projects);

  // Removals before writes: on a case-insensitive disk `en.lproj` and `EN.lproj` are one.
  const left = await leftStringsFiles(genDirectory, tags);
  await removeStringsFiles(genDirectory, left);
  const strings = tags.map(tag => ({
    file: stringsPath(genDirectory, tag),
    content: STRINGS_CONTENT
  }));
  const written = await writeRewrites(projectDirectory, [...strings, ...projects]);
  return { patched: [...left, ...written.patched], unchanged: written.unchanged };
}

/**
 * Renders the Android locale config: the marker line, then one locale per tag, in order.
 *
 * @param localizations - The language tags.
 * @returns The file content.
 * @example
 * ```ts
 * localesConfig(["en"]).split("\n")[3]; // '    <locale android:name="en" />'
 * ```
 */
function localesConfig(localizations: readonly string[]): string {
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    LOCALES_MARKER,
    '<locale-config xmlns:android="http://schemas.android.com/apk/res/android">',
    ...localizations.map(tag => `    <locale android:name="${escapeXml(tag)}" />`),
    "</locale-config>",
    ""
  ].join("\n");
}

/**
 * Reads a text file that may not be there.
 *
 * @param file - The path to read.
 * @returns The content, or undefined when there is no file.
 * @example
 * ```ts
 * await readIfPresent("/nowhere/locales_config.xml"); // undefined
 * ```
 */
async function readIfPresent(file: string): Promise<string | undefined> {
  return existsSync(file) ? readFile(file, "utf8") : undefined;
}

/**
 * Sets (a value) or removes (`undefined`) the locale config attribute on `<application>`.
 *
 * @param manifest - The manifest content.
 * @param value - The attribute value, or undefined to remove it.
 * @param manifestPath - The manifest's path, named in an error.
 * @returns The manifest with the attribute applied.
 * @throws {Error} `[native]` when a value meets a manifest without `<application>`.
 * @example
 * ```ts
 * withLocaleConfig("<application>", "@xml/locales_config", "AndroidManifest.xml");
 * // '<application android:localeConfig="@xml/locales_config">'
 * ```
 */
function withLocaleConfig(
  manifest: string,
  value: string | undefined,
  manifestPath: string
): string {
  const entry: ManifestEntry = {
    kind: "application-attribute",
    name: LOCALE_CONFIG_ATTRIBUTE,
    value
  };
  return applyManifestEntries(manifest, [entry], manifestPath);
}

/**
 * Checks that the Android tree can take the declared languages, and computes its manifest:
 * a locale config native did not write, or an `android:localeConfig` naming something else,
 * is the game's own and is never overwritten.
 *
 * @param genDirectory - The `src-tauri/gen/android` directory.
 * @returns The manifest's path and its wanted content.
 * @throws {Error} `[native]` when the file or the attribute is the game's own, or there is no
 *   manifest with an `<application>`.
 */
async function planAndroidManifest(
  genDirectory: string
): Promise<{ file: string; content: string }> {
  // A locale config without the marker is the game's own.
  const configPath = androidLocalesConfigPath(genDirectory);
  const config = await readIfPresent(configPath);
  if (config !== undefined && !config.includes(LOCALES_MARKER)) {
    throw new Error(
      `[native] ${configPath} was not written by native, so app.localizations cannot replace it.\n  Delete the file, or unset config.app.localizations to keep your own.`
    );
  }

  // There has to be a manifest to patch.
  const manifestPath = androidManifestPath(genDirectory);
  const manifest = await readIfPresent(manifestPath);
  if (manifest === undefined) {
    throw new Error(
      `[native] AndroidManifest.xml not found at ${manifestPath}.\n  Re-run the mobile init pass (tauri android init) before patching the manifest.`
    );
  }

  // An attribute naming another resource is the game's own too.
  const value = applicationAttribute(manifest, LOCALE_CONFIG_ATTRIBUTE);
  if (value !== undefined && value !== LOCALE_CONFIG_RESOURCE) {
    throw new Error(
      `[native] ${LOCALE_CONFIG_ATTRIBUTE} in ${manifestPath} is "${value}", not "${LOCALE_CONFIG_RESOURCE}".\n  Remove the attribute, or unset config.app.localizations to keep your own.`
    );
  }

  // Point <application> at the locale config.
  return {
    file: manifestPath,
    content: withLocaleConfig(manifest, LOCALE_CONFIG_RESOURCE, manifestPath)
  };
}

/**
 * Refuses, before the Android pass writes anything, a tree that cannot take
 * `app.localizations`. Unset asks nothing of the tree.
 *
 * @param genDirectory - The `src-tauri/gen/android` directory.
 * @param localizations - `app.localizations`, or undefined when unset.
 * @returns Resolves when the tree can take the list.
 * @throws {Error} `[native]` when the locale config or the `android:localeConfig` attribute is
 *   the game's own, or there is no manifest with an `<application>`.
 * @example
 * ```ts
 * await assertAndroidLocalizations("/repo/.moku/tauri/src-tauri/gen/android", undefined);
 * ```
 */
export async function assertAndroidLocalizations(
  genDirectory: string,
  localizations: readonly string[] | undefined
): Promise<void> {
  if (localizations !== undefined) await planAndroidManifest(genDirectory);
}

/**
 * Takes the declared languages out of a kept Android tree, when the locale config carries the
 * moku marker. The attribute goes before the file, so a pass that fails half way finds the
 * marker again; an attribute pointed elsewhere since stays.
 *
 * @param projectDirectory - The Tauri project root.
 * @param genDirectory - The `src-tauri/gen/android` directory.
 * @returns The paths patched; nothing when the config is absent or the game's own.
 */
async function undeclareAndroid(
  projectDirectory: string,
  genDirectory: string
): Promise<PatchResult> {
  // Only a config carrying the marker shows that native declared languages.
  const configPath = androidLocalesConfigPath(genDirectory);
  const config = await readIfPresent(configPath);
  if (!config?.includes(LOCALES_MARKER)) return { patched: [], unchanged: [] };

  // Remove the attribute while it still names our resource.
  const manifestPath = androidManifestPath(genDirectory);
  const manifest = await readIfPresent(manifestPath);
  const patched: string[] = [];
  if (
    manifest !== undefined &&
    applicationAttribute(manifest, LOCALE_CONFIG_ATTRIBUTE) === LOCALE_CONFIG_RESOURCE
  ) {
    const content = withLocaleConfig(manifest, undefined, manifestPath);
    const written = await writeRewrites(projectDirectory, [{ file: manifestPath, content }]);
    patched.push(...written.patched);
  }

  // Single named file inside res/xml, never a recursive remove.
  await rm(configPath, { force: true });
  return { patched: [...patched, configPath], unchanged: [] };
}

/**
 * Keeps the declared languages of a kept Android tree. With a list:
 * `res/xml/locales_config.xml` names each tag in order and `<application>` points at it with
 * `android:localeConfig`. Unset: both go, only when the file carries the moku marker.
 * Idempotent.
 *
 * @param projectDirectory - The Tauri project root.
 * @param genDirectory - The `src-tauri/gen/android` directory.
 * @param localizations - `app.localizations`, or undefined when unset.
 * @returns The paths patched vs. left unchanged; a removed file counts as patched.
 * @throws {Error} What {@link assertAndroidLocalizations} throws, before any write.
 * @example
 * ```ts
 * await patchAndroidLocalizations(projectDir, path.join(projectDir, "src-tauri/gen/android"), ["en", "ru"]);
 * ```
 */
export async function patchAndroidLocalizations(
  projectDirectory: string,
  genDirectory: string,
  localizations: readonly string[] | undefined
): Promise<PatchResult> {
  if (localizations === undefined) return undeclareAndroid(projectDirectory, genDirectory);

  // The file before the attribute: an attribute naming no resource breaks the build.
  const manifest = await planAndroidManifest(genDirectory);
  const config = {
    file: androidLocalesConfigPath(genDirectory),
    content: localesConfig(localizations)
  };
  return writeRewrites(projectDirectory, [config, manifest]);
}
