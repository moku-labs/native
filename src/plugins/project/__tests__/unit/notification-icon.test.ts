import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { readNotificationIcon } from "../../notification-icon";

/** The 8-byte PNG signature plus one marker byte that tells one fake icon from another. */
const pngWith = (marker: number) =>
  Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, marker]);

describe("readNotificationIcon", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "moku-native-notification-icon-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("treats an empty icon setting as unset and reads the app icon (bug: '' resolves to the cwd and fails with a raw EISDIR)", async () => {
    const appIcon = path.join(dir, "app.png");
    await writeFile(appIcon, pngWith(7));

    const bytes = await readNotificationIcon({
      configured: "",
      appIconSource: async () => appIcon
    });

    expect([...bytes]).toEqual([...pngWith(7)]);
  });

  it("fails with the formatted not-found error when the icon path is a directory (bug: a directory passes the existence check and readFile throws a raw EISDIR)", async () => {
    const directory = path.join(dir, "art");
    await mkdir(directory);

    await expect(
      readNotificationIcon({ configured: directory, appIconSource: async () => "unused" })
    ).rejects.toThrow(
      `[native] capabilities.notification.icon "${directory}" was not found at ${directory}.\n  Point it at a PNG file, or remove it to use the app icon.`
    );
  });
});
