/* eslint-disable unicorn/no-null -- the device fields are `null` by contract: `null` is the
   page contract's "unreadable", and a test must write the value the page reads. */
import { Buffer } from "node:buffer";
import { runInThisContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

import type { BuildProfile } from "../../../../../config";
import { shellPageScript } from "../../../generators/shell/page-script";
import { SHELL_DEVICE_PLACEHOLDER } from "../../../generators/shell/rust";
import type { GeneratorInput } from "../../../generators/types";
import { resolve } from "../../../registry";
import { generatorInputWith } from "./fixtures";

/** The IPC entry point the page script calls: `__TAURI_INTERNALS__.invoke`. */
type Invoke = (command: string, args?: unknown) => Promise<unknown>;

/** What a `moku-native:*` event carries in the fake page. */
type PageEvent = { type: string; detail: unknown };

/** The four safe-area insets, in CSS px. */
type Insets = { top: number; right: number; bottom: number; left: number };

/** The device the Rust side reads at start; every field is null when unreadable. */
type Device = {
  model: string | null;
  manufacturer: string | null;
  sdk: number | null;
  ramGb: number | null;
};

/** The page contract v1, as the engine reads it. */
type MokuNative = {
  version: number;
  platform: string;
  build: { profile: string; id: string };
  device: Device;
  ready: Promise<void>;
  display: { maxHz: number | null; setFrameRate(fps: number | null): Promise<unknown> };
  thermal: { read(): Promise<unknown> };
  insets: { current: Insets };
  share?: (file: { name: string; mime: string; bytes: Uint8Array }) => Promise<unknown>;
  purchases?: Purchases;
};

/** The `purchases` member of the contract, as `@moku-labs/game/src/purchases/shell.ts` reads it. */
type Purchases = {
  products(ids: string[]): Promise<unknown>;
  buy(store: string, kind: string): Promise<unknown>;
  records(): Promise<unknown>;
  finish(transactionId: string, kind: string): Promise<unknown>;
};

/** The console levels the debug profile forwards. */
type ConsoleLevel = "log" | "info" | "warn" | "error" | "debug";

/** A minimal page global: IPC, console, the root element's style, events and `btoa`. No DOM lib. */
type FakePage = {
  __TAURI_INTERNALS__?: { invoke: Invoke };
  __MOKU_NATIVE__?: MokuNative;
  __MOKU_NATIVE_PUSH__?: (kind: string, detail: unknown) => void;
  console: Record<ConsoleLevel, (...parts: unknown[]) => void>;
  document: { documentElement: { style: { setProperty(name: string, value: string): void } } };
  dispatchEvent(event: PageEvent): boolean;
  CustomEvent: new (type: string, init?: { detail?: unknown }) => PageEvent;
  btoa(binary: string): string;
  addEventListener(type: string, listener: () => void): void;
};

const APP = { name: "My Cool App", identifier: "com.example.mycoolapp" };

const INPUT = generatorInputWith("android", {
  app: { ...APP, version: "1.2.3", buildNumber: "7" }
});

const IOS_INPUT = generatorInputWith("ios", {
  app: { ...APP, version: "1.2.3", buildNumber: "7" }
});

/** What the Rust side reads on the Samsung A26. */
const A26: Device = { model: "SM-A266B", manufacturer: "samsung", sdk: 36, ramGb: 6 };

/** The device with nothing readable: what the page shows when Rust left the placeholder alone. */
const NO_DEVICE: Device = { model: null, manufacturer: null, sdk: null, ramGb: null };

/** Answers every call the script makes at start; a test overrides single commands. */
const answers =
  (overrides: Partial<Record<string, (args: unknown) => Promise<unknown>>> = {}): Invoke =>
  async (command, args) => {
    const name = command.replace("plugin:moku-shell|", "");
    const override = overrides[name];
    if (override) return override(args);
    if (name === "info") {
      return { device: { model: "SM-A266B", manufacturer: "samsung", sdk: 35 }, maxHz: 120 };
    }
    if (name === "insets") return { top: 0, right: 0, bottom: 0, left: 0 };
    return undefined;
  };

/** Lets the start-up IPC answers land. */
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

/**
 * Evaluates the generated `src/page.js` against a fresh fake page, the way the WebView runs
 * an init script at document start (`times: 2` evaluates it twice on the same page). `device`
 * is what the Rust side puts in place of the placeholder (as JSON); left out, the placeholder
 * stays. `ipc: false` leaves the page without `__TAURI_INTERNALS__`.
 */
function installPage(
  profile: BuildProfile,
  options: {
    invoke?: Invoke;
    input?: GeneratorInput;
    times?: number;
    device?: unknown;
    ipc?: boolean;
  } = {}
) {
  const events: PageEvent[] = [];
  const style = new Map<string, string>();
  const original = { log: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const ipc = vi.fn(options.invoke ?? answers());
  const page: FakePage = {
    ...(options.ipc === false ? {} : { __TAURI_INTERNALS__: { invoke: ipc } }),
    console: { ...original },
    document: {
      documentElement: { style: { setProperty: (name, value) => style.set(name, value) } }
    },
    dispatchEvent: event => events.push(event) > 0,
    CustomEvent: class {
      type: string;
      detail: unknown;
      constructor(type: string, init?: { detail?: unknown }) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
    btoa: binary => Buffer.from(binary, "latin1").toString("base64"),
    addEventListener: vi.fn()
  };

  const generated = shellPageScript(options.input ?? INPUT, profile);
  const script =
    "device" in options
      ? generated.replace(SHELL_DEVICE_PLACEHOLDER, JSON.stringify(options.device))
      : generated;
  const evaluate: (fake: FakePage) => void = runInThisContext(
    `(function (globalThis) {\n${script}\n})`
  );
  for (let run = 0; run < (options.times ?? 1); run += 1) evaluate(page);

  const shell = page.__MOKU_NATIVE__;
  if (!shell) throw new Error("the page script installed no __MOKU_NATIVE__");
  return { page, shell, ipc, events, style, original };
}

/** The IPC calls made for one shell command. */
const callsOf = (ipc: ReturnType<typeof installPage>["ipc"], command: string) =>
  ipc.mock.calls.filter(([name]) => name === `plugin:moku-shell|${command}`);

/** The IPC calls made to the purchases crate. */
const purchasesCalls = (ipc: ReturnType<typeof installPage>["ipc"]) =>
  ipc.mock.calls.filter(([name]) => name.startsWith("plugin:moku-purchases|"));

/** Rejects every purchases command the way a billing setup error does; the shell answers as usual. */
const failingPurchases: Invoke = command =>
  command.startsWith("plugin:moku-purchases|")
    ? Promise.reject(new Error("purchases: billing setup failed (code 3)"))
    : answers()(command);

describe("shellPageScript — the page contract v1", () => {
  it("carries version 1, the platform, and the baked profile and build id (bug: a debug page reads as a store one)", () => {
    expect(installPage("debug").shell).toMatchObject({
      version: 1,
      platform: "android",
      build: { profile: "debug", id: "1.2.3+7-debug" }
    });
    expect(installPage("store").shell.build).toEqual({ profile: "release", id: "1.2.3+7" });

    const noBuildNumber = generatorInputWith("android", { app: { ...APP, version: "2.0.0" } });
    expect(installPage("store", { input: noBuildNumber }).shell.build.id).toBe("2.0.0+0");
  });

  it("the dev profile reads as release: no -debug id, no share, console untouched (bug: share or a console over IPC in a tester's build)", () => {
    const { page, shell, ipc, original } = installPage("dev");

    page.console.log("hello");

    expect(shell.build).toEqual({ profile: "release", id: "1.2.3+7" });
    expect("share" in shell).toBe(false);
    expect(page.console.log).toBe(original.log);
    expect(callsOf(ipc, "log")).toEqual([]);
  });

  it("a pushed insets sets the four CSS variables and dispatches moku-native:insets (bug: the page never sees the safe area)", async () => {
    const { page, shell, events, style } = installPage("store");
    await settle();

    page.__MOKU_NATIVE_PUSH__?.("insets", { top: 24, right: 0, bottom: 48, left: 0 });

    // Bug: written as --moku-safe-*, the inline insets beat a page's own --moku-safe-* rule, and
    // a HUD that adds a gap to the insets lay under the status bar (A26, 34 px instead of 55).
    expect(Object.fromEntries(style)).toEqual({
      "--moku-device-safe-top": "24px",
      "--moku-device-safe-right": "0px",
      "--moku-device-safe-bottom": "48px",
      "--moku-device-safe-left": "0px"
    });
    expect(events.at(-1)).toEqual({
      type: "moku-native:insets",
      detail: { top: 24, right: 0, bottom: 48, left: 0 }
    });
    expect(shell.insets.current).toEqual({ top: 24, right: 0, bottom: 48, left: 0 });
  });

  it("setFrameRate rejects a non-positive or non-finite fps without calling the shell (bug: a 0 Hz request reaches the panel)", async () => {
    const { shell, ipc } = installPage("store");

    await expect(shell.display.setFrameRate(0)).rejects.toThrow(TypeError);
    await expect(shell.display.setFrameRate(Number.NaN)).rejects.toThrow(TypeError);
    expect(callsOf(ipc, "set_frame_rate")).toEqual([]);

    await shell.display.setFrameRate(60);
    expect(callsOf(ipc, "set_frame_rate")).toEqual([
      ["plugin:moku-shell|set_frame_rate", { fps: 60 }]
    ]);
  });

  it("debug forwards console calls to the shell log and keeps the original (bug: no page console in logcat)", () => {
    const { page, ipc, original } = installPage("debug");

    page.console.warn("low fps", { fps: 41 });

    expect(original.warn).toHaveBeenCalledWith("low fps", { fps: 41 });
    expect(callsOf(ipc, "log")).toEqual([
      ["plugin:moku-shell|log", { level: "warn", message: 'low fps {"fps":41}' }]
    ]);
  });

  it("store leaves the console untouched (bug: a store app ships its console over IPC)", () => {
    const { page, ipc, original } = installPage("store");

    page.console.log("hello");

    expect(page.console.log).toBe(original.log);
    expect(callsOf(ipc, "log")).toEqual([]);
  });

  it("a second evaluation on the same page installs nothing twice (bug: every console line forwarded twice)", () => {
    const { page, ipc, original } = installPage("debug", { times: 2 });

    page.console.log("once");

    expect(original.log).toHaveBeenCalledTimes(1);
    expect(callsOf(ipc, "log")).toHaveLength(1);
  });

  it("the first read of device is the Rust value, before any info answer, and frozen (bug: device only after the async ready, so analytics at start reads nothing)", () => {
    const pending = answers({ info: () => new Promise(() => {}) });
    const { shell } = installPage("store", { invoke: pending, device: A26 });

    expect(shell.device).toEqual(A26);
    expect(Object.isFrozen(shell.device)).toBe(true);
    expect(shell.display.maxHz).toBeNull();
  });

  it("an info answer feeds maxHz but never overwrites a Rust field (bug: the Kotlin model beats the Rust one, or maxHz is lost)", async () => {
    const { shell } = installPage("store", {
      device: A26,
      invoke: answers({
        info: async () => ({
          device: { model: "Pixel 9", manufacturer: "google", sdk: 35 },
          maxHz: 120
        })
      })
    });
    const before = shell.device;

    await shell.ready;

    expect(shell.device).toEqual(A26);
    expect(shell.display.maxHz).toBe(120);
    // Nothing to fill: the same frozen object, not a copy.
    expect(shell.device).toBe(before);
  });

  it("info fills only the Rust fields that are null, and never ramGb (bug: a Rust read that failed leaves no model although the shell knows it)", async () => {
    const { shell } = installPage("store", {
      device: { model: null, manufacturer: "samsung", sdk: 36, ramGb: null },
      invoke: answers({
        info: async () => ({
          device: { model: "SM-A266B", manufacturer: "other", sdk: 35, ramGb: 8 },
          maxHz: 90
        })
      })
    });
    expect(shell.device.model).toBeNull();

    await shell.ready;

    expect(shell.device).toEqual({
      model: "SM-A266B",
      manufacturer: "samsung",
      sdk: 36,
      ramGb: null
    });
    expect(Object.isFrozen(shell.device)).toBe(true);
    expect(shell.display.maxHz).toBe(90);
  });

  it("ready resolves when info fails and the Rust device stays (bug: the engine's log header waits forever)", async () => {
    const failing = answers({ info: () => Promise.reject(new Error("no shell")) });
    const { shell } = installPage("store", { invoke: failing, device: A26 });

    await expect(shell.ready).resolves.toBeUndefined();
    expect(shell.device).toEqual(A26);
    expect(shell.display.maxHz).toBeNull();
  });

  it("an unreplaced placeholder gives the all-null device, never null (bug: readers crash on null.model)", () => {
    const pending = answers({ info: () => new Promise(() => {}) });

    expect(installPage("store", { invoke: pending }).shell.device).toEqual(NO_DEVICE);
  });

  it.each([
    ["ramGb 0", { ...A26, ramGb: 0 }, { ...A26, ramGb: null }],
    ["ramGb 5.5", { ...A26, ramGb: 5.5 }, { ...A26, ramGb: null }],
    ["ramGb -2", { ...A26, ramGb: -2 }, { ...A26, ramGb: null }],
    ["sdk 'x'", { ...A26, sdk: "x" }, { ...A26, sdk: null }],
    ["sdk 0", { ...A26, sdk: 0 }, { ...A26, sdk: null }],
    ["an empty model", { ...A26, model: "" }, { ...A26, model: null }],
    ["a blank manufacturer", { ...A26, manufacturer: "  " }, { ...A26, manufacturer: null }],
    ["a model that is a number", { ...A26, model: 5 }, { ...A26, model: null }],
    ["a model with spaces around it", { ...A26, model: " SM-A266B " }, A26],
    ["a device that is 7", 7, NO_DEVICE],
    ["a device that is an array", [], NO_DEVICE]
  ])("normalizes %s (bug: garbage reaches analytics)", (_label, raw, expected) => {
    const pending = answers({ info: () => new Promise(() => {}) });

    expect(installPage("store", { invoke: pending, device: raw }).shell.device).toEqual(expected);
    expect(installPage("store", { input: IOS_INPUT, device: raw }).shell.device).toEqual(expected);
  });

  it("share exists only in the debug profile (bug: a share sheet reachable in a store app)", () => {
    expect("share" in installPage("store").shell).toBe(false);
    expect(installPage("debug").shell.share).toBeTypeOf("function");
  });

  it.each([
    ["a name that climbs out of the folder", "../x", 4],
    ["a dot-only name", "..", 4],
    ["33 MiB of bytes", "perf.log", 33 * 1024 * 1024]
  ])("share refuses %s before calling the shell (bug: path escape / IPC blow-up)", async (_label, name, size) => {
    const { shell, ipc } = installPage("debug");

    await expect(
      shell.share?.({ name, mime: "text/plain", bytes: new Uint8Array(size) })
    ).rejects.toThrow(TypeError);
    expect(callsOf(ipc, "share")).toEqual([]);
  });

  it("share sends the bytes base64-encoded, decoding to the same bytes (bug: a corrupted log)", async () => {
    const sharing = answers({ share: async () => ({ shared: true }) });
    const { shell, ipc } = installPage("debug", { invoke: sharing });
    const bytes = Uint8Array.from({ length: 70_000 }, (_, index) => (index * 31) % 256);

    await expect(shell.share?.({ name: "perf.log", mime: "text/plain", bytes })).resolves.toEqual({
      shared: true
    });
    expect(callsOf(ipc, "share")).toEqual([
      [
        "plugin:moku-shell|share",
        { name: "perf.log", mime: "text/plain", bytes: Buffer.from(bytes).toString("base64") }
      ]
    ]);
  });
});

describe.each([
  ["android", INPUT],
  ["ios", IOS_INPUT]
] as const)("shellPageScript — __MOKU_NATIVE__.purchases (%s)", (_platform, input) => {
  /** The shell's input with `purchases` composed beside the shell. */
  const WITH_PURCHASES: GeneratorInput = {
    ...input,
    capabilities: [resolve("shell"), resolve("purchases")]
  };

  /** What the native side answers for each purchases command, wrapped as the crate wraps it. */
  const PURCHASES_ANSWERS: Readonly<Record<string, unknown>> = {
    products: { items: [{ id: "crystals.100", displayPrice: "€1.99" }] },
    buy: { answer: "pending" },
    records: {
      records: [
        {
          store: "crystals.100",
          state: "purchased",
          transactionId: "token-1",
          since: 1_764_000_000_000,
          source: "store"
        }
      ]
    },
    finish: {}
  };

  /** Answers the purchases commands from PURCHASES_ANSWERS, the shell's own as usual. */
  const withPurchases: Invoke = async (command, args) => {
    const name = command.replace("plugin:moku-purchases|", "");
    if (name !== command) return PURCHASES_ANSWERS[name];
    return answers()(command, args);
  };

  /** The page with purchases composed, and its frozen `purchases` member. */
  const installPurchases = () => {
    const page = installPage("store", { input: WITH_PURCHASES, invoke: withPurchases });
    const { purchases } = page.shell;
    if (!purchases) throw new Error("the page script installed no __MOKU_NATIVE__.purchases");
    return { ...page, purchases };
  };

  it("has no purchases member without the capability (bug: the engine finds a shop whose every call is refused)", () => {
    expect("purchases" in installPage("store", { input }).shell).toBe(false);
    expect("purchases" in installPage("debug", { input }).shell).toBe(false);
  });

  it("each call reaches plugin:moku-purchases with the contract's arguments and unwraps the answer (bug: the engine reads an object where it wants a list, and the shop shows nothing)", async () => {
    const { purchases, ipc } = installPurchases();

    await expect(purchases.products(["crystals.100"])).resolves.toEqual([
      { id: "crystals.100", displayPrice: "€1.99" }
    ]);
    await expect(purchases.buy("crystals.100", "consumable")).resolves.toBe("pending");
    await expect(purchases.records()).resolves.toEqual([
      {
        store: "crystals.100",
        state: "purchased",
        transactionId: "token-1",
        since: 1_764_000_000_000,
        source: "store"
      }
    ]);
    await expect(purchases.finish("token-1", "consumable")).resolves.toBeUndefined();

    expect(purchasesCalls(ipc)).toEqual([
      ["plugin:moku-purchases|products", { ids: ["crystals.100"] }],
      ["plugin:moku-purchases|buy", { store: "crystals.100", kind: "consumable" }],
      ["plugin:moku-purchases|records", {}],
      ["plugin:moku-purchases|finish", { transactionId: "token-1", kind: "consumable" }]
    ]);
  });

  it("a failing call rejects instead of throwing (bug: a shell error escapes the engine's promise)", async () => {
    const { shell } = installPage("store", { input: WITH_PURCHASES, invoke: failingPurchases });

    await expect(shell.purchases?.records()).rejects.toThrow("billing setup failed (code 3)");
  });

  it("the purchases member is frozen (bug: page code swaps buy for its own)", () => {
    const { purchases } = installPurchases();

    expect(Object.isFrozen(purchases)).toBe(true);
  });

  it("a pushed purchase dispatches moku-native:purchase with its detail (bug: a paid purchase is never delivered to the game)", () => {
    const { page, events } = installPurchases();

    page.__MOKU_NATIVE_PUSH__?.("purchase", { store: "crystals.100", transactionId: "token-1" });

    expect(events.at(-1)).toEqual({
      type: "moku-native:purchase",
      detail: { store: "crystals.100", transactionId: "token-1" }
    });
  });
});

describe.each([
  "debug",
  "dev",
  "store"
] as const)("shellPageScript — the iOS minimal contract (%s)", profile => {
  const install = (options: Parameters<typeof installPage>[1] = {}) =>
    installPage(profile, { input: IOS_INPUT, device: A26, ...options });

  it("exposes exactly version, platform, build, device and ready (bug: display on iOS makes the engine's time plugin treat it as a full shell and warn forever; share in debug reaches no Kotlin)", () => {
    const { shell } = install();

    expect(Object.keys(shell)).toEqual(["version", "platform", "build", "device", "ready"]);
    expect(shell).toMatchObject({
      version: 1,
      platform: "ios",
      build: { profile: profile === "debug" ? "debug" : "release" }
    });
    expect(shell.device).toEqual(A26);
    expect(Object.isFrozen(shell.device)).toBe(true);
    expect(Object.isFrozen(shell)).toBe(true);
  });

  it("purchases adds only its member: no display, no share, no IPC at start (bug: a shop on iOS makes the engine take the page for a full shell)", () => {
    const input = { ...IOS_INPUT, capabilities: [resolve("shell"), resolve("purchases")] };
    const { shell, ipc } = install({ input });

    expect(Object.keys(shell).toSorted()).toEqual([
      "build",
      "device",
      "platform",
      "purchases",
      "ready",
      "version"
    ]);
    expect(ipc).not.toHaveBeenCalled();
  });

  it("ready is already resolved and no IPC happens, not even from console calls (bug: calls to a Kotlin side iOS does not have)", async () => {
    const { page, shell, ipc, original } = install();

    await expect(shell.ready).resolves.toBeUndefined();
    page.console.log("hello");
    await settle();

    expect(page.console.log).toBe(original.log);
    expect(ipc).not.toHaveBeenCalled();
    expect(page.__MOKU_NATIVE_PUSH__).toBeUndefined();
  });

  it("runs without __TAURI_INTERNALS__ and a second run is a no-op (bug: the script throws before the page starts, or redefines the contract)", () => {
    const { page, shell } = install({ ipc: false, times: 2 });

    expect(page.__MOKU_NATIVE__).toBe(shell);
    expect(shell.device).toEqual(A26);
  });
});
