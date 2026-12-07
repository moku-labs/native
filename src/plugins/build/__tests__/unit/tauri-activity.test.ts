import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ensureTauriActivity,
  libraryNameOf,
  lockedVersion,
  packageDirectoryOf,
  renderCodegen
} from "../../tauri-activity";
import type { BuildContext } from "../../types";
import {
  createHarness,
  createProjectDir,
  createRepo,
  createSandbox,
  createWorktree,
  type Harness,
  type Sandbox
} from "./shared-fixtures";

/** The tauri version the fixtures lock. */
const TAURI_VERSION = "2.12.7";

/** A shortened tauri `mobile/android-codegen/TauriActivity.kt`. */
const TEMPLATE = "package {{package}}\n\nabstract class TauriActivity : WryActivity()\n";

/** A Cargo.lock naming tauri among other packages. */
const LOCK = [
  "version = 4",
  "",
  "[[package]]",
  'name = "tao"',
  'version = "0.34.0"',
  "",
  "[[package]]",
  'name = "tauri"',
  `version = "${TAURI_VERSION}"`,
  'source = "registry+https://github.com/rust-lang/crates.io-index"',
  "",
  "[[package]]",
  'name = "tauri-build"',
  'version = "2.7.6"',
  ""
].join("\n");

/** The app manifest of a generated project. */
const MANIFEST = '[package]\nname = "memory-missing"\n\n[lib]\nname = "memory_missing_lib"\n';

/** Writes a file, creating its directory. */
const put = async (file: string, text: string): Promise<void> => {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text, "utf8");
};

/** The app package directory of a generated project for an identifier. */
const packageDirectory = (projectDir: string, identifier: string): string =>
  packageDirectoryOf(
    path.join(projectDir, "src-tauri", "gen", "android", "app", "src", "main", "java"),
    identifier
  );

/** Lays out what `tauri android init` and the shared Cargo.lock give a copy. */
const plantProject = async (projectDir: string, identifier: string): Promise<void> => {
  await put(path.join(projectDir, "src-tauri", "Cargo.lock"), LOCK);
  await put(path.join(projectDir, "src-tauri", "Cargo.toml"), MANIFEST);
  await put(
    path.join(packageDirectory(projectDir, identifier), "MainActivity.kt"),
    `package ${identifier}\n\nclass MainActivity : TauriActivity()\n`
  );
};

/** Plants tauri's template in a cargo home's registry. */
const plantRegistry = async (cargoHome: string, template: string = TEMPLATE): Promise<void> => {
  const crate = path.join(cargoHome, "registry", "src", "index.crates.io-1949cf8c6b5b557f");
  await put(
    path.join(crate, `tauri-${TAURI_VERSION}`, "mobile", "android-codegen", "TauriActivity.kt"),
    template
  );
};

describe("the Kotlin package directory", () => {
  it("is the identifier's labels, a dash read as an underscore", () => {
    expect(packageDirectoryOf("/p/java", "studio.kitto.memorymissing.sparks")).toBe(
      "/p/java/studio/kitto/memorymissing/sparks"
    );
    expect(packageDirectoryOf("/p/java", "com.acme.my-game")).toBe("/p/java/com/acme/my_game");
  });
});

describe("the locked tauri version", () => {
  it("reads tauri's own block, not tauri-build's or the one before it", () => {
    expect(lockedVersion(LOCK, "tauri")).toBe(TAURI_VERSION);
    expect(lockedVersion(LOCK, "tauri-build")).toBe("2.7.6");
  });

  it("is undefined when the lock does not name the package", () => {
    expect(lockedVersion(LOCK, "wry")).toBeUndefined();
    expect(lockedVersion("", "tauri")).toBeUndefined();
  });
});

describe("the library name", () => {
  it("is the [lib] name, not the [package] name", () => {
    expect(libraryNameOf(MANIFEST)).toBe("memory_missing_lib");
  });

  it("is undefined without a [lib] table", () => {
    expect(libraryNameOf('[package]\nname = "memory-missing"\n')).toBeUndefined();
  });
});

describe("filling a template", () => {
  it("replaces the package and the library like tauri's build.rs", () => {
    expect(renderCodegen("package {{package}} // {{library}}", "com.acme.demo", "demo_lib")).toBe(
      "package com.acme.demo // demo_lib"
    );
  });

  it("refuses a template that names the library when the library is unknown", () => {
    expect(renderCodegen("{{library}}", "com.acme.demo", undefined)).toBeUndefined();
  });
});

describe("ensureTauriActivity", () => {
  let sandbox: Sandbox;
  let projectDir: string;
  let cargoHome: string;
  let log: Record<"info" | "warn" | "debug", ReturnType<typeof vi.fn>>;
  let ctx: BuildContext;

  beforeEach(async () => {
    sandbox = await createSandbox();
    projectDir = await createProjectDir(await createRepo(sandbox, "memory_missing"));
    cargoHome = path.join(sandbox.home, ".cargo");
    log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    ctx = { log } as unknown as BuildContext;
  });

  afterEach(async () => {
    await sandbox.dispose();
  });

  it("writes TauriActivity.kt into a new app id's generated directory (bug: tauri's build script stays fresh on another id's file, Unresolved reference 'TauriActivity')", async () => {
    const identifier = "studio.kitto.memorymissing.sparks";
    await plantProject(projectDir, identifier);
    await plantRegistry(cargoHome);

    const written = await ensureTauriActivity(ctx, { projectDir, cargoHome, identifier });

    const file = path.join(
      packageDirectory(projectDir, identifier),
      "generated",
      "TauriActivity.kt"
    );
    expect(written).toEqual([file]);
    expect(await readFile(file, "utf8")).toBe(
      "package studio.kitto.memorymissing.sparks\n\nabstract class TauriActivity : WryActivity()\n"
    );
    expect(log.info).toHaveBeenCalledWith("build:tauri-activity", {
      version: TAURI_VERSION,
      written: [file]
    });
  });

  it("takes the package from MainActivity.kt, so a Kotlin keyword label stays escaped as init wrote it", async () => {
    const identifier = "com.acme.in";
    await plantProject(projectDir, identifier);
    await put(
      path.join(packageDirectory(projectDir, identifier), "MainActivity.kt"),
      "package com.acme.`in`\n"
    );
    await plantRegistry(cargoHome);

    const [file] = await ensureTauriActivity(ctx, { projectDir, cargoHome, identifier });

    expect(file).toBeDefined();
    expect(await readFile(file ?? "", "utf8")).toMatch(/^package com\.acme\.`in`\n/);
  });

  it("leaves a file that already has the content alone (bug: a rewrite on every build recompiles the Kotlin)", async () => {
    const identifier = "studio.kitto.memorymissing";
    await plantProject(projectDir, identifier);
    await plantRegistry(cargoHome);
    await ensureTauriActivity(ctx, { projectDir, cargoHome, identifier });

    expect(await ensureTauriActivity(ctx, { projectDir, cargoHome, identifier })).toEqual([]);
  });

  it("rewrites a file another tauri version left (bug: the copy keeps an older TauriActivity.kt than its tauri)", async () => {
    const identifier = "studio.kitto.memorymissing";
    await plantProject(projectDir, identifier);
    await plantRegistry(cargoHome);
    const file = path.join(
      packageDirectory(projectDir, identifier),
      "generated",
      "TauriActivity.kt"
    );
    await put(file, "package studio.kitto.memorymissing\n// older\n");

    expect(await ensureTauriActivity(ctx, { projectDir, cargoHome, identifier })).toEqual([file]);
    expect(await readFile(file, "utf8")).not.toContain("older");
  });

  it("skips a tree without MainActivity.kt for the identifier, writing nothing", async () => {
    await plantProject(projectDir, "studio.kitto.memorymissing");
    await plantRegistry(cargoHome);

    const written = await ensureTauriActivity(ctx, {
      projectDir,
      cargoHome,
      identifier: "studio.kitto.other"
    });

    expect(written).toEqual([]);
    expect(existsSync(path.join(packageDirectory(projectDir, "studio.kitto.other")))).toBe(false);
    expect(log.debug).toHaveBeenCalledWith("build:tauri-activity:skip", expect.any(Object));
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("skips a project without a Cargo.lock", async () => {
    const identifier = "studio.kitto.memorymissing";
    await plantProject(projectDir, identifier);
    await writeFile(path.join(projectDir, "src-tauri", "Cargo.lock"), "version = 4\n", "utf8");
    await plantRegistry(cargoHome);

    expect(await ensureTauriActivity(ctx, { projectDir, cargoHome, identifier })).toEqual([]);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("warns and writes nothing when the locked tauri is not in the cargo registry", async () => {
    const identifier = "studio.kitto.memorymissing";
    await plantProject(projectDir, identifier);

    expect(await ensureTauriActivity(ctx, { projectDir, cargoHome, identifier })).toEqual([]);
    expect(log.warn).toHaveBeenCalledWith("build:tauri-activity:no-template", {
      version: TAURI_VERSION,
      cargoHome
    });
  });

  it("warns and skips a template that needs a library the manifest does not name", async () => {
    const identifier = "studio.kitto.memorymissing";
    await plantProject(projectDir, identifier);
    await writeFile(path.join(projectDir, "src-tauri", "Cargo.toml"), "[package]\n", "utf8");
    await plantRegistry(cargoHome, "package {{package}} // {{library}}\n");

    expect(await ensureTauriActivity(ctx, { projectDir, cargoHome, identifier })).toEqual([]);
    expect(log.warn).toHaveBeenCalledWith("build:tauri-activity:unrendered", {
      template: "TauriActivity.kt",
      library: undefined
    });
  });
});

describe("an android build in the shared Rust cache", () => {
  let sandbox: Sandbox;
  let harness: Harness;
  let copyA: string;

  beforeEach(async () => {
    sandbox = await createSandbox();
    harness = createHarness(sandbox);
    const main = await createRepo(sandbox, "memory_missing");
    copyA = await createProjectDir(await createWorktree(sandbox, main, "copy-a", "relative"));
  });

  afterEach(async () => {
    await sandbox.dispose();
  });

  it("has this copy's TauriActivity.kt before tauri build starts (bug: Kotlin compile fails for a temporary app id)", async () => {
    // The harness configures app.identifier "com.example.memory".
    await plantProject(copyA, "com.example.memory");
    await plantRegistry(path.join(sandbox.home, ".cargo"));
    const file = path.join(
      packageDirectory(copyA, "com.example.memory"),
      "generated",
      "TauriActivity.kt"
    );
    let seenByTauri = "";
    harness.onBuild.run = async () => {
      seenByTauri = await readFile(file, "utf8");
    };

    await harness.build({ projectDir: copyA, target: "android" });

    expect(seenByTauri).toMatch(/^package com\.example\.memory\n/);
  });

  it("an ios build writes no Kotlin", async () => {
    await plantProject(copyA, "com.example.memory");
    await plantRegistry(path.join(sandbox.home, ".cargo"));

    await harness.build({ projectDir: copyA, target: "ios" });

    const generated = path.join(packageDirectory(copyA, "com.example.memory"), "generated");
    expect(existsSync(generated)).toBe(false);
  });
});
