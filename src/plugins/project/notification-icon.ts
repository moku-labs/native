/**
 * @file project plugin — the Android small notification icon: the drawable name the vendored
 * crate is told to use, where its PNG lands inside the crate, and the read of its source with
 * the PNG check. Android only; the other targets never come here.
 */
import { Buffer } from "node:buffer";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";

/**
 * The drawable name written to `plugins.notification.icon` in tauri.conf.json. The crate's
 * Kotlin side resolves it as an Android drawable resource, which is the PNG written to
 * {@link NOTIFICATION_ICON_FILE}.
 */
export const NOTIFICATION_ICON_NAME = "moku_notification_icon";

/** Where the icon PNG lands, relative to the crate directory: a density-less drawable. */
export const NOTIFICATION_ICON_FILE = `android/src/main/res/drawable-nodpi/${NOTIFICATION_ICON_NAME}.png`;

/** The 8-byte signature every PNG starts with. */
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * Whether the bytes start with the PNG signature.
 *
 * @param bytes - The file content.
 * @returns True for a PNG, false for anything else (a JPEG, an SVG, an empty file).
 * @example
 * ```ts
 * isPng(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])); // true
 * isPng(Buffer.from("<svg/>")); // false
 * ```
 */
function isPng(bytes: Uint8Array): boolean {
  return Buffer.from(bytes.subarray(0, PNG_SIGNATURE.length)).equals(PNG_SIGNATURE);
}

/**
 * Reads the Android small icon's source bytes: the file `capabilities.notification.icon`
 * names (resolved against the cwd), or, when none is set, the app icon source. Both must be
 * PNGs: a file of another type under `.png` fails deep inside the Android resource build.
 *
 * @param options - Where the icon comes from.
 * @param options.configured - `capabilities.notification.icon`, when the app sets it.
 * @param options.appIconSource - Resolves the app icon source path; called only without `configured`.
 * @returns The PNG bytes to write into the crate.
 * @throws {Error} `[native]` when the configured file does not exist or is not a PNG, or when
 *   the app icon fallback is not a PNG.
 * @example
 * ```ts
 * await readNotificationIcon({ configured: "art/bell.png", appIconSource: async () => "/repo/icon.png" });
 * // the bytes of /repo/art/bell.png when it is a PNG
 * ```
 */
export async function readNotificationIcon(options: {
  configured: string | undefined;
  appIconSource: () => Promise<string>;
}): Promise<Uint8Array> {
  if (options.configured === undefined) {
    const source = await options.appIconSource();
    const bytes = await readFile(source);
    if (isPng(bytes)) return bytes;
    throw new Error(
      `[native] app.icon "${source}" is not a PNG, so it cannot be the notification icon.\n  Set capabilities.notification.icon to a white-on-transparent PNG.`
    );
  }

  const resolved = path.resolve(options.configured);
  if (!existsSync(resolved)) {
    throw new Error(
      `[native] capabilities.notification.icon "${options.configured}" was not found at ${resolved}.\n  Point it at a PNG file, or remove it to use the app icon.`
    );
  }
  const bytes = await readFile(resolved);
  if (isPng(bytes)) return bytes;
  throw new Error(
    `[native] capabilities.notification.icon "${options.configured}" is not a PNG.\n  Use a white-on-transparent PNG.`
  );
}
