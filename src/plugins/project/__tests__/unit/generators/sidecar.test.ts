import { describe, expect, it } from "vitest";

import type { BuildProfile, Config, Orientation } from "../../../../../config";
import { generateSidecar } from "../../../generators/sidecar";
import type { PlistEntry, ResolvedCapability } from "../../../types";
import { baseGlobalConfig, generatorInputFor, generatorInputWith } from "./fixtures";

/** The plist preamble every generated sidecar opens with. */
const PLIST_HEAD = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
  '<plist version="1.0">'
];

/** A whole sidecar file around the given `<dict>` body lines. */
const plistWith = (...body: string[]) =>
  [...PLIST_HEAD, "<dict>", ...body, "</dict>", "</plist>", ""].join("\n");

/** A capability that carries sidecar entries — no registry row does today. */
const capabilityCarrying = (sidecarPlist: readonly PlistEntry[]): ResolvedCapability => ({
  name: "notification",
  npmPackage: "@tauri-apps/plugin-notification",
  localCrate: { name: "tauri-plugin-notification", directory: "plugins/notification" },
  npmRange: "^2",
  rustInit: "tauri_plugin_notification::init()",
  cargoFeatures: [],
  permissions: ["notification:default", "notification:allow-take-tap"],
  platforms: ["ios"],
  confidence: "medium",
  conf: {},
  sidecarPlist,
  manifest: []
});

/** The ios sidecar for an orientation and an explicit capability set. */
const sidecarFor = (orientation: Orientation | undefined, capabilities: ResolvedCapability[]) =>
  generateSidecar({
    global: {
      ...baseGlobalConfig,
      app: { ...baseGlobalConfig.app, ...(orientation ? { orientation } : {}) }
    },
    target: "ios",
    capabilities,
    profile: "store"
  });

/** The ios sidecar text of a config carrying `ios.infoPlist`. */
const sidecarWith = (
  infoPlist: NonNullable<NonNullable<Config["ios"]>["infoPlist"]>,
  capabilities: ResolvedCapability[] = [],
  orientation?: Orientation
) =>
  generateSidecar({
    global: {
      ...baseGlobalConfig,
      app: { ...baseGlobalConfig.app, ...(orientation ? { orientation } : {}) },
      ios: { infoPlist }
    },
    target: "ios",
    capabilities,
    profile: "store"
  })[0]?.content;

/** The ios sidecar text of a game shipping `localizations`, with `infoPlist` of its own. */
const localizedContent = (
  localizations: readonly string[] | undefined,
  infoPlist: NonNullable<NonNullable<Config["ios"]>["infoPlist"]> = {},
  capabilities: ResolvedCapability[] = []
) =>
  generateSidecar({
    global: {
      ...baseGlobalConfig,
      app: { ...baseGlobalConfig.app, ...(localizations ? { localizations } : {}) },
      ios: { infoPlist }
    },
    target: "ios",
    capabilities,
    profile: "store"
  })[0]?.content;

/** App Transport Security as the debug profile writes it. */
const LOCAL_NETWORKING = [
  "  <key>NSAppTransportSecurity</key>",
  "  <dict>",
  "    <key>NSAllowsLocalNetworking</key>",
  "    <true/>",
  "  </dict>"
].join("\n");

/** A game that sets its own App Transport Security. */
const OWN_TRANSPORT = { NSAppTransportSecurity: { NSAllowsArbitraryLoads: false } };

/** The sidecar text of one target and profile, for a game with `infoPlist`. */
const contentIn = (
  target: "ios" | "android",
  profile: BuildProfile,
  infoPlist: NonNullable<NonNullable<Config["ios"]>["infoPlist"]> = {}
) => generateSidecar(generatorInputWith(target, { ios: { infoPlist } }, profile))[0]?.content;

describe("generateSidecar", () => {
  it("writes an empty dict on ios when nothing contributes a key — a stale lock is cleared", () => {
    expect(generateSidecar(generatorInputFor("ios"))).toEqual([
      { path: "src-tauri/Info.ios.plist", content: plistWith() }
    ]);
    expect(plistWith()).toContain("<dict>\n</dict>");
  });

  it.each([
    "macos",
    "windows",
    "linux",
    "android"
  ] as const)("writes nothing on %s, even with an orientation set", target => {
    const input = generatorInputWith(target, {
      app: { ...baseGlobalConfig.app, orientation: "portrait" }
    });

    expect(generateSidecar(input)).toEqual([]);
  });

  it("serialises the portrait lock as string arrays and a boolean", () => {
    const [artifact] = sidecarFor("portrait", []);

    expect(artifact?.content).toBe(
      plistWith(
        "  <key>UISupportedInterfaceOrientations</key>",
        "  <array>",
        "    <string>UIInterfaceOrientationPortrait</string>",
        "  </array>",
        "  <key>UISupportedInterfaceOrientations~ipad</key>",
        "  <array>",
        "    <string>UIInterfaceOrientationPortrait</string>",
        "    <string>UIInterfaceOrientationPortraitUpsideDown</string>",
        "  </array>",
        "  <key>UIRequiresFullScreen</key>",
        "  <true/>"
      )
    );
  });

  it("serialises a string and a false boolean", () => {
    const [artifact] = sidecarFor(undefined, [
      capabilityCarrying([
        { key: "NSFutureUsageDescription", value: "Explains a future permission." },
        { key: "UIFileSharingEnabled", value: false }
      ])
    ]);

    expect(artifact?.content).toBe(
      plistWith(
        "  <key>NSFutureUsageDescription</key>",
        "  <string>Explains a future permission.</string>",
        "  <key>UIFileSharingEnabled</key>",
        "  <false/>"
      )
    );
  });

  it("XML-escapes keys and every kind of value", () => {
    const [artifact] = sidecarFor(undefined, [
      capabilityCarrying([
        { key: "A&B", value: `Tom & "Jerry" <cat's>` },
        { key: "List", value: ["<a>", "b&c"] }
      ])
    ]);

    expect(artifact?.content).toContain("  <key>A&amp;B</key>");
    expect(artifact?.content).toContain(
      "  <string>Tom &amp; &quot;Jerry&quot; &lt;cat&apos;s&gt;</string>"
    );
    expect(artifact?.content).toContain(
      "    <string>&lt;a&gt;</string>\n    <string>b&amp;c</string>"
    );
  });

  it("merges capability entries first, then the orientation entries", () => {
    const [artifact] = sidecarFor("landscape", [
      capabilityCarrying([{ key: "NSFutureUsageDescription", value: "Explains it." }])
    ]);

    const keys = [...(artifact?.content ?? "").matchAll(/<key>([^<]+)<\/key>/g)].map(
      match => match[1]
    );
    expect(keys).toEqual([
      "NSFutureUsageDescription",
      "UISupportedInterfaceOrientations",
      "UISupportedInterfaceOrientations~ipad",
      "UIRequiresFullScreen"
    ]);
  });

  it("lets the later entry win a duplicate key — orientation over a capability", () => {
    const [artifact] = sidecarFor("portrait", [
      capabilityCarrying([{ key: "UIRequiresFullScreen", value: false }])
    ]);

    expect(artifact?.content.match(/<key>UIRequiresFullScreen<\/key>/g)).toHaveLength(1);
    expect(artifact?.content).toContain("  <key>UIRequiresFullScreen</key>\n  <true/>");
    expect(artifact?.content).not.toContain("<false/>");
  });

  describe("ios.infoPlist", () => {
    it("renders a nested dict and array, every level indented and escaped (bug: a dictionary renders empty)", () => {
      expect(
        sidecarWith({
          ITSAppUsesNonExemptEncryption: false,
          "NSApp&Transport": {
            "Allows<Local>": true,
            Domains: ["a&b", { "lo&cal": ["<x>"] }]
          }
        })
      ).toBe(
        plistWith(
          "  <key>ITSAppUsesNonExemptEncryption</key>",
          "  <false/>",
          "  <key>NSApp&amp;Transport</key>",
          "  <dict>",
          "    <key>Allows&lt;Local&gt;</key>",
          "    <true/>",
          "    <key>Domains</key>",
          "    <array>",
          "      <string>a&amp;b</string>",
          "      <dict>",
          "        <key>lo&amp;cal</key>",
          "        <array>",
          "          <string>&lt;x&gt;</string>",
          "        </array>",
          "      </dict>",
          "    </array>",
          "  </dict>"
        )
      );
    });

    it("beats a capability on a shared key (bug: the app cannot override a capability)", () => {
      const content = sidecarWith({ UIFileSharingEnabled: true }, [
        capabilityCarrying([{ key: "UIFileSharingEnabled", value: false }])
      ]);

      expect(content).toContain("  <key>UIFileSharingEnabled</key>\n  <true/>");
      expect(content).not.toContain("<false/>");
    });

    it("loses to the orientation lock on a shared key (bug: App Store review refuses the app)", () => {
      const content = sidecarWith({ UIRequiresFullScreen: false }, [], "portrait");

      expect(content?.match(/<key>UIRequiresFullScreen<\/key>/g)).toHaveLength(1);
      expect(content).toContain("  <key>UIRequiresFullScreen</key>\n  <true/>");
    });
  });

  describe("app.localizations", () => {
    it("declares the first tag as the development region and every tag as a localization (bug: iOS shows no per-app Language row)", () => {
      expect(localizedContent(["en", "ru"])).toBe(
        plistWith(
          "  <key>CFBundleDevelopmentRegion</key>",
          "  <string>en</string>",
          "  <key>CFBundleLocalizations</key>",
          "  <array>",
          "    <string>en</string>",
          "    <string>ru</string>",
          "  </array>"
        )
      );
    });

    it("loses to ios.infoPlist on a shared key (bug: the app cannot override what the list declares)", () => {
      const content = localizedContent(["en", "ru"], { CFBundleLocalizations: ["de"] });

      expect(content?.match(/<key>CFBundleLocalizations<\/key>/g)).toHaveLength(1);
      expect(content).toContain(
        "  <key>CFBundleLocalizations</key>\n  <array>\n    <string>de</string>\n  </array>"
      );
    });

    it("beats a capability on a shared key (bug: a capability silently replaces the app's languages)", () => {
      const content = localizedContent(["ru"], {}, [
        capabilityCarrying([{ key: "CFBundleDevelopmentRegion", value: "fr" }])
      ]);

      expect(content).toContain("  <key>CFBundleDevelopmentRegion</key>\n  <string>ru</string>");
      expect(content).not.toContain("fr");
    });

    it("adds neither key when unset (bug: a game without the option gets a region it never asked for)", () => {
      expect(localizedContent(undefined)).toBe(plistWith());
    });
  });

  describe("the iOS debug keys", () => {
    it("reach the editor on the local network from ios in the debug profile (bug: iOS blocks the connection and never asks)", () => {
      const content = contentIn("ios", "debug");

      expect(content).toMatch(
        /<key>NSLocalNetworkUsageDescription<\/key>\n {2}<string>[^<]*editor[^<]*local network[^<]*<\/string>/
      );
      expect(content).toContain(LOCAL_NETWORKING);
    });

    it("beat a game's own NSAppTransportSecurity, in debug only (bug: the debug build stays locked out, or a store build loses the game's setting)", () => {
      const debug = contentIn("ios", "debug", OWN_TRANSPORT);

      expect(debug?.match(/<key>NSAppTransportSecurity<\/key>/g)).toHaveLength(1);
      expect(debug).toContain(LOCAL_NETWORKING);
      expect(debug).not.toContain("NSAllowsArbitraryLoads");
      expect(contentIn("ios", "store", OWN_TRANSPORT)).toContain("NSAllowsArbitraryLoads");
      expect(contentIn("ios", "dev", OWN_TRANSPORT)).toContain("NSAllowsArbitraryLoads");
    });

    it.each([
      ["android", "debug"],
      ["ios", "store"],
      ["ios", "dev"]
    ] as const)("stay out on %s in the %s profile (bug: a loosened ATS in a tester's or store build)", (target, profile) => {
      const content = contentIn(target, profile) ?? "";

      expect(content).not.toContain("NSLocalNetworkUsageDescription");
      expect(content).not.toContain("NSAppTransportSecurity");
    });
  });
});
