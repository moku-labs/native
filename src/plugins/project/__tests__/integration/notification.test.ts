import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Config } from "../../../../config";
import { coreConfig, createCore } from "../../../../config";
import { VENDORED_FILES } from "../../generators/notification/vendored";
import { projectPlugin } from "../../index";

/** The 8-byte PNG signature, then bytes that tell one fake icon from another. */
const pngWith = (marker: number) =>
  Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, marker, marker]);

/** Where the Android small icon lands, relative to `projectDir`. */
const ICON_PATH =
  "plugins/notification/android/src/main/res/drawable-nodpi/moku_notification_icon.png";

describe("notification crate and Android small icon (integration)", () => {
  let projectDir: string;
  let sources: string;

  beforeEach(async () => {
    projectDir = await mkdtemp(path.join(tmpdir(), "moku-native-notification-"));
    sources = await mkdtemp(path.join(tmpdir(), "moku-native-notification-src-"));
  });

  afterEach(async () => {
    await rm(projectDir, { recursive: true, force: true });
    await rm(sources, { recursive: true, force: true });
  });

  /** An app composing notification, with the given icon settings. */
  const createApp = (options: { icon?: string; appIcon?: string } = {}) => {
    const config: Partial<Config> = {
      app: {
        name: "Test App",
        identifier: "com.example.testapp",
        ...(options.appIcon ? { icon: options.appIcon } : {})
      },
      web: {
        build: "bun run build",
        devCommand: "bun run dev",
        devUrl: "http://localhost:5173",
        dist: "dist"
      },
      system: [{ name: "notification" }],
      capabilities: options.icon ? { notification: { icon: options.icon } } : {},
      projectDir
    };
    return createCore(coreConfig, { plugins: [projectPlugin] }).createApp({ config });
  };

  /** Writes a source file below the scratch directory and returns its absolute path. */
  const source = async (name: string, bytes: Uint8Array | string) => {
    const file = path.join(sources, name);
    await writeFile(file, bytes);
    return file;
  };

  const iconOnDisk = () => readFile(path.join(projectDir, ICON_PATH));

  it("writes the whole vendored crate under plugins/notification for a desktop build (bug: the path dependency points at nothing)", async () => {
    const app = createApp();

    const result = await app.project.generate({ target: "macos" });

    for (const file of VENDORED_FILES) {
      expect(existsSync(path.join(projectDir, "plugins/notification", file.path)), file.path).toBe(
        true
      );
    }
    expect(result.written).toContain(path.join(projectDir, "plugins/notification/Cargo.toml"));
    expect(await readFile(path.join(projectDir, "src-tauri/Cargo.toml"), "utf8")).toContain(
      'tauri-plugin-notification = { path = "../plugins/notification" }'
    );
  });

  describe("android", () => {
    it("writes the bytes of capabilities.notification.icon (bug: the status bar shows the default icon)", async () => {
      const custom = await source("bell.png", pngWith(1));
      const app = createApp({ icon: custom });

      const result = await app.project.generate({ target: "android" });

      expect([...(await iconOnDisk())]).toEqual([...pngWith(1)]);
      expect(result.written).toContain(path.join(projectDir, ICON_PATH));
    });

    it("falls back to the app icon source when no icon is set (bug: the notification icon is missing for every app that never set one)", async () => {
      const appIcon = await source("app.png", pngWith(2));
      const app = createApp({ appIcon });

      await app.project.generate({ target: "android" });

      expect([...(await iconOnDisk())]).toEqual([...pngWith(2)]);
    });

    it("falls back to the generated placeholder when the app has no icon either", async () => {
      await createApp().project.generate({ target: "android" });

      const placeholder = await readFile(path.join(projectDir, "placeholder-icon.png"));
      expect([...(await iconOnDisk())]).toEqual([...placeholder]);
    });

    it("reports the icon as unchanged on the second pass (bug: every build rewrites the file and churns Gradle)", async () => {
      const app = createApp({ icon: await source("bell.png", pngWith(3)) });
      await app.project.generate({ target: "android" });

      const second = await app.project.generate({ target: "android" });

      expect(second.unchanged).toContain(path.join(projectDir, ICON_PATH));
      expect(second.written).toEqual([]);
    });

    it("fails naming the path when the configured icon does not exist (bug: a typo builds an app with no icon)", async () => {
      const missing = path.join(sources, "gone.png");
      const app = createApp({ icon: missing });

      await expect(app.project.generate({ target: "android" })).rejects.toThrow(
        `[native] capabilities.notification.icon "${missing}" was not found at ${missing}.\n  Point it at a PNG file, or remove it to use the app icon.`
      );
    });

    it("fails when the configured icon is not a PNG (bug: aapt rejects the file deep inside Gradle)", async () => {
      const jpeg = await source("bell.jpg", Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]));
      const app = createApp({ icon: jpeg });

      await expect(app.project.generate({ target: "android" })).rejects.toThrow(
        `[native] capabilities.notification.icon "${jpeg}" is not a PNG.\n  Use a white-on-transparent PNG.`
      );
    });

    it("fails before any file is written when the icon is bad (bug: a half-generated tree after a config typo)", async () => {
      const app = createApp({ icon: path.join(sources, "gone.png") });

      await expect(app.project.generate({ target: "android" })).rejects.toThrow("[native]");

      expect(existsSync(path.join(projectDir, "plugins"))).toBe(false);
    });

    it("fails when the app icon used as the fallback is not a PNG (bug: an SVG app icon breaks the Android resource build)", async () => {
      const appIcon = await source("app.svg", "<svg></svg>");
      const app = createApp({ appIcon });

      await expect(app.project.generate({ target: "android" })).rejects.toThrow(
        `[native] app.icon "${appIcon}" is not a PNG, so it cannot be the notification icon.\n  Set capabilities.notification.icon to a white-on-transparent PNG.`
      );
    });
  });

  it.each([
    "macos",
    "ios"
  ] as const)("never reads or writes the icon on %s (bug: a desktop or iOS build fails on an Android-only setting)", async target => {
    const app = createApp({ icon: path.join(sources, "gone.png") });

    await expect(app.project.generate({ target })).resolves.toBeDefined();

    expect(existsSync(path.join(projectDir, ICON_PATH))).toBe(false);
  });
});
