import { describe, expect, it } from "vitest";

import { generateRust } from "../../../generators/rust";
import { generateTauriConf } from "../../../generators/tauri-conf";
import { resolve } from "../../../registry";
import { baseGlobalConfig, generatorInputComposing, generatorInputFor } from "./fixtures";

/** The import the iOS arm of the setup hook needs — cfg-gated, so no other target warns. */
const IOS_MANAGER_IMPORT = ['#[cfg(target_os = "ios")]', "use tauri::Manager;"].join("\n");

/** The safe-area setup hook, line for line as it was verified on the iOS simulator. */
const SAFE_AREA_SETUP = [
  "    .setup(|_app| {",
  "      // wry leaves WKWebView's scroll view on .automatic, which shrinks the page by the",
  "      // safe area (tauri-apps/tauri#8166). .never gives the page the full screen.",
  '      #[cfg(target_os = "ios")]',
  '      if let Some(window) = _app.get_webview_window("main") {',
  "        window.with_webview(|webview| unsafe {",
  "          use objc2::{msg_send, runtime::AnyObject, sel};",
  "          let wk = &*(webview.inner() as *mut AnyObject);",
  "          let scroll: *mut AnyObject = msg_send![wk, scrollView];",
  "          // iOS 26 draws a scroll edge effect under the status bar and the home indicator. With",
  "          // Reduce Transparency it is an opaque band in the page colour over the game, so it is",
  "          // hidden: the page never scrolls. Older iOS has no such selector and is left alone.",
  "          for name in [sel!(topEdgeEffect), sel!(leftEdgeEffect), sel!(bottomEdgeEffect), sel!(rightEdgeEffect)] {",
  "            let has: bool = msg_send![&*scroll, respondsToSelector: name];",
  "            if has {",
  "              let effect: *mut AnyObject = msg_send![&*scroll, performSelector: name];",
  "              let _: () = msg_send![&*effect, setHidden: true];",
  "            }",
  "          }",
  "          // UIScrollViewContentInsetAdjustmentNever = 2",
  "          let _: () = msg_send![&*scroll, setContentInsetAdjustmentBehavior: 2isize];",
  "        })?;",
  "      }",
  "      Ok(())",
  "    })"
].join("\n");

/** The head of `run()`: a phone reads the web build from files, a desktop embeds it. */
const RUN_HEAD = [
  "#[cfg_attr(mobile, tauri::mobile_entry_point)]",
  "pub fn run() {",
  "  #[cfg(mobile)]",
  "  let context = tauri::generate_context!(assets = WebFiles::open());",
  "  #[cfg(not(mobile))]",
  "  let context = tauri::generate_context!();",
  "  tauri::Builder::default()"
].join("\n");

/** The generated lib.rs for an explicit capability composition. */
const libFor = (...args: Parameters<typeof generatorInputComposing>) =>
  generateRust(generatorInputComposing(...args))[0]?.content ?? "";

/** The generated lib.rs of a config whose `app.keepScreenOn` is `keepScreenOn`. */
const libKeeping = (keepScreenOn: boolean) =>
  generateRust({
    ...generatorInputComposing("ios", [resolve("store")]),
    global: { ...baseGlobalConfig, app: { ...baseGlobalConfig.app, keepScreenOn } }
  })[0]?.content;

describe("generateRust", () => {
  it("writes lib.rs and main.rs artifacts", () => {
    const artifacts = generateRust(generatorInputFor("macos"));
    expect(artifacts.map(artifact => artifact.path).toSorted()).toEqual(
      ["src-tauri/src/lib.rs", "src-tauri/src/main.rs"].toSorted()
    );
  });

  it("lib.rs carries the mobile_entry_point cfg_attr split", () => {
    const [lib] = generateRust(generatorInputFor("android"));
    expect(lib?.content).toContain("#[cfg_attr(mobile, tauri::mobile_entry_point)]");
    expect(lib?.content).toContain("pub fn run()");
  });

  it("lib.rs carries one .plugin(...) init line per capability with a real rustInit", () => {
    const [lib] = generateRust(generatorInputFor("macos"));
    expect(lib?.content).toContain(".plugin(tauri_plugin_store::Builder::default().build())");
    expect(lib?.content).toContain(".plugin(tauri_plugin_deep_link::init())");
  });

  it("lib.rs has no .plugin() line for tray (empty rustInit)", () => {
    const [lib] = generateRust(generatorInputFor("macos"));
    expect(lib?.content).not.toContain("tray");
  });

  it("main.rs calls into the underscored lib crate identifier", () => {
    const [, main] = generateRust(generatorInputFor("macos"));
    expect(main?.content).toContain("my_cool_app_lib::run();");
  });

  it("lib.rs opens with the iOS-only Manager import, ahead of the entry point", () => {
    expect(libFor("ios", []).startsWith(`${IOS_MANAGER_IMPORT}\n`)).toBe(true);
  });

  it("lib.rs reads the iOS web build from the folder the before-build command fills (bug: the app opens a blank page)", () => {
    const lib = libFor("ios", []);
    const [conf] = generateTauriConf(generatorInputComposing("ios", []));
    const { script } = JSON.parse(conf?.content ?? "{}").build.beforeBuildCommand;

    expect(lib).toContain('executable.with_file_name("assets").join("web")');
    expect(script).toMatch(/\/gen\/apple\/assets\/web'$/);
  });

  it("lib.rs reads the Android web build from the asset folder the before-build command fills (bug: the app opens a blank page)", () => {
    const lib = libFor("android", []);
    const [conf] = generateTauriConf(generatorInputComposing("android", []));
    const { script } = JSON.parse(conf?.content ?? "{}").build.beforeBuildCommand;

    expect(lib).toContain('format!("web/{}", name.to_str()?)');
    expect(script).toMatch(
      /[/\\]gen[/\\]android[/\\]webassets[/\\]src[/\\]main[/\\]assets[/\\]web/
    );
  });

  it("lib.rs run() is the context, the builder, its sorted plugins, the safe-area hook and run — in that order", () => {
    const lib = libFor("ios", [resolve("store"), resolve("haptics")]);
    expect(lib.slice(lib.indexOf("#[cfg_attr(mobile"))).toBe(
      [
        RUN_HEAD,
        "    .plugin(tauri_plugin_haptics::init())",
        "    .plugin(tauri_plugin_store::Builder::default().build())",
        SAFE_AREA_SETUP,
        "    .run(context)",
        '    .expect("error while running tauri application");',
        "}",
        ""
      ].join("\n")
    );
  });

  it("lib.rs carries the safe-area hook even when no capability is composed", () => {
    expect(libFor("ios", [])).toContain(
      `  tauri::Builder::default()\n${SAFE_AREA_SETUP}\n    .run(context)`
    );
  });

  it.each([
    "macos",
    "windows",
    "linux",
    "android"
  ] as const)("lib.rs on %s is the same file as on ios — the cfg makes the hook a no-op", target => {
    expect(libFor(target, [resolve("store")])).toBe(libFor("ios", [resolve("store")]));
  });

  it("lib.rs never names a window label of its own — the hook reads tauri's default `main`", () => {
    expect(libFor("ios", []).match(/get_webview_window\("([^"]+)"\)/)?.[1]).toBe("main");
  });

  it("lib.rs carries the haptics init line", () => {
    expect(libFor("android", [resolve("haptics")])).toContain(
      "    .plugin(tauri_plugin_haptics::init())\n"
    );
  });

  it("lib.rs carries the opener init line on every target it ships on", () => {
    for (const target of ["macos", "ios", "android"] as const) {
      expect(libFor(target, [resolve("opener")])).toContain(
        "    .plugin(tauri_plugin_opener::init())\n"
      );
    }
  });

  it("lib.rs registers both generated crates when purchases is composed (bug: the purchases commands answer 'plugin not found')", () => {
    const lib = libFor("android", [resolve("purchases"), resolve("shell")]);

    expect(lib).toContain("    .plugin(tauri_plugin_moku_purchases::init())\n");
    expect(lib).toContain("    .plugin(tauri_plugin_moku_shell::init())\n");
  });

  it("lib.rs carries no init line for back (core permissions only)", () => {
    expect(libFor("android", [resolve("back")])).not.toContain(".plugin(");
  });

  describe("app.keepScreenOn", () => {
    /** The last line of the iOS closure, where the idle timer call follows it. */
    const INSET_CALL =
      "          let _: () = msg_send![&*scroll, setContentInsetAdjustmentBehavior: 2isize];\n";

    /** The calls that turn the idle timer off, with their comment. */
    const IDLE_TIMER_CALLS = [
      "          // iOS refuses navigator.wakeLock until the first tap, so the app does it at launch.",
      "          let application: *mut AnyObject = msg_send![objc2::class!(UIApplication), sharedApplication];",
      "          let _: () = msg_send![&*application, setIdleTimerDisabled: true];",
      ""
    ].join("\n");

    it("turns the idle timer off inside the iOS closure, after the inset call (bug: the screen dims on a call off the main thread, or outside the cfg on desktop)", () => {
      expect(libKeeping(true)).toBe(
        libFor("ios", [resolve("store")]).replace(
          INSET_CALL,
          () => `${INSET_CALL}${IDLE_TIMER_CALLS}`
        )
      );
    });

    it("leaves lib.rs byte-identical when the flag is false (bug: an app that never asked keeps the screen on)", () => {
      expect(libKeeping(false)).toBe(libFor("ios", [resolve("store")]));
    });
  });
});
