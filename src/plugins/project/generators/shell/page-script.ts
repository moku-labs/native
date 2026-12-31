/**
 * @file project plugin generator — the shell crate's `src/page.js`: the page contract
 * `globalThis.__MOKU_NATIVE__` v1, installed before page scripts. Android gets the full
 * contract; iOS gets the minimal one (its shell has no native side, so no IPC of its own). Both
 * get the `purchases` member when the `purchases` crate is composed beside the shell, and carry the device Rust read
 * at start, in place of the device placeholder.
 */
import type { BuildProfile } from "../../../../config";
import type { GeneratorInput } from "../types";
import { SHELL_DEVICE_PLACEHOLDER } from "./device-rs";
import { SHELL_GENERATED_NOTICE } from "./rust";

/** The version the build id falls back to — the same default Cargo.toml and tauri.conf.json use. */
const DEFAULT_VERSION = "0.1.0";

/**
 * The device normalizer both platforms share, after the baked constants (`DEVICE` among them).
 * `model` and `manufacturer` come out a non-empty trimmed string or `null`, `sdk` and `ramGb`
 * a positive integer or `null`; anything that is not an object reads as all-null. The result
 * is frozen, and is never `null` itself.
 */
const DEVICE_BODY = `  function text(value) {
    return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
  }

  function count(value) {
    return typeof value === "number" && isFinite(value) && value > 0 && Math.floor(value) === value
      ? value
      : null;
  }

  function normalizeDevice(raw) {
    var source = raw !== null && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    return Object.freeze({
      model: text(source.model),
      manufacturer: text(source.manufacturer),
      sdk: count(source.sdk),
      ramGb: count(source.ramGb)
    });
  }
`;

/**
 * What talks to the native side on either platform: the IPC call, the event, and the frozen
 * `purchases` member over the `moku-purchases` crate, which `@moku-labs/game`'s purchases shell
 * reads. The crate wraps every answer in an object; the contract hands the page the field.
 */
const NATIVE_BODY = `  function noop() {}

  function invokePlugin(plugin, command, args) {
    try {
      return Promise.resolve(
        g.__TAURI_INTERNALS__.invoke("plugin:" + plugin + "|" + command, args || {})
      );
    } catch (error) {
      return Promise.reject(error);
    }
  }

  function dispatch(type, detail) {
    if (typeof g.dispatchEvent !== "function" || typeof g.CustomEvent !== "function") return;
    g.dispatchEvent(new g.CustomEvent(type, { detail: detail }));
  }

  function field(key) {
    return function (answer) {
      return answer && typeof answer === "object" ? answer[key] : undefined;
    };
  }

  function createPurchases() {
    function call(command, args) {
      return invokePlugin("moku-purchases", command, args);
    }
    return Object.freeze({
      products: function (ids) {
        return call("products", { ids: ids }).then(field("items"));
      },
      buy: function (store, kind) {
        return call("buy", { store: store, kind: kind }).then(field("answer"));
      },
      records: function () {
        return call("records").then(field("records"));
      },
      finish: function (transactionId, kind) {
        return call("finish", { transactionId: transactionId, kind: kind }).then(noop);
      }
    });
  }
`;

/**
 * The Android contract, after the baked constants (`PLATFORM`, `PROFILE`, `BUILD_ID`,
 * `DEVICE`, `PURCHASES`), {@link DEVICE_BODY} and {@link NATIVE_BODY}.
 * Plain ES2019 that reaches the page only through `globalThis`, so a test can run it
 * against a fake page. IPC goes through `__TAURI_INTERNALS__.invoke`, which every Tauri page
 * carries, looked up at call time. `device` is the Rust value from the first read on; the
 * Kotlin `info` answer only fills what Rust could not read. Additive changes keep `version: 1`.
 */
const ANDROID_BODY = String.raw`  var MAX_SHARE_BYTES = 32 * 1024 * 1024;
  var MAX_LOG_CHARS = 4000;
  var LEVELS = ["log", "info", "warn", "error", "debug"];
  var state = {
    insets: Object.freeze({ top: 0, right: 0, bottom: 0, left: 0 }),
    device: normalizeDevice(DEVICE),
    maxHz: null
  };

  function call(command, args) {
    return invokePlugin("moku-shell", command, args);
  }

  function edge(value) {
    return typeof value === "number" && isFinite(value) ? value : 0;
  }

  // The system insets go in --moku-device-safe-*, never in --moku-safe-*: an inline property on
  // the root beats every stylesheet rule, so a page that sets --moku-safe-* from the insets (a gap
  // added to them) would lose its rule. A page reads them as
  // var(--moku-safe-top, var(--moku-device-safe-top, env(safe-area-inset-top))).
  function paintInsets() {
    var root = g.document && g.document.documentElement;
    if (!root) return false;
    root.style.setProperty("--moku-device-safe-top", state.insets.top + "px");
    root.style.setProperty("--moku-device-safe-right", state.insets.right + "px");
    root.style.setProperty("--moku-device-safe-bottom", state.insets.bottom + "px");
    root.style.setProperty("--moku-device-safe-left", state.insets.left + "px");
    return true;
  }

  // Called by the Kotlin shell through evaluateJavascript.
  function push(kind, detail) {
    if (kind === "insets" && detail) {
      state.insets = Object.freeze({
        top: edge(detail.top),
        right: edge(detail.right),
        bottom: edge(detail.bottom),
        left: edge(detail.left)
      });
      if (!paintInsets() && typeof g.addEventListener === "function") {
        g.addEventListener("DOMContentLoaded", paintInsets, { once: true });
      }
      dispatch("moku-native:insets", state.insets);
    } else if (kind === "thermal") {
      dispatch("moku-native:thermal", detail);
    } else if (kind === "purchase") {
      dispatch("moku-native:purchase", detail);
    }
  }

  // The Rust read wins: a field that is null there is taken from the Kotlin answer, and the
  // frozen device is swapped only when one changed. ramGb has no fallback (Kotlin has none).
  function fill(answer) {
    if (!answer || typeof answer !== "object") return;
    if (answer.device && typeof answer.device === "object") {
      var fallback = normalizeDevice(answer.device);
      var next = {
        model: state.device.model,
        manufacturer: state.device.manufacturer,
        sdk: state.device.sdk,
        ramGb: state.device.ramGb
      };
      var changed = false;
      ["model", "manufacturer", "sdk"].forEach(function (key) {
        if (next[key] === null && fallback[key] !== null) {
          next[key] = fallback[key];
          changed = true;
        }
      });
      if (changed) state.device = Object.freeze(next);
    }
    if (typeof answer.maxHz === "number") state.maxHz = answer.maxHz;
  }

  function toBase64(bytes) {
    var binary = "";
    for (var start = 0; start < bytes.length; start += 0x8000) {
      binary += String.fromCharCode.apply(null, bytes.subarray(start, start + 0x8000));
    }
    return g.btoa(binary);
  }

  function share(file) {
    var name = file && file.name;
    var bytes = file && file.bytes;
    if (typeof name !== "string" || name === "" || /[\/\\]/.test(name) || /^\.+$/.test(name)) {
      return Promise.reject(new TypeError("__MOKU_NATIVE__.share needs a plain file name"));
    }
    if (!(bytes instanceof Uint8Array)) {
      return Promise.reject(new TypeError("__MOKU_NATIVE__.share needs the bytes as a Uint8Array"));
    }
    if (bytes.length > MAX_SHARE_BYTES) {
      return Promise.reject(new TypeError("__MOKU_NATIVE__.share takes at most 32 MiB"));
    }
    var mime = typeof file.mime === "string" && file.mime ? file.mime : "application/octet-stream";
    return call("share", { name: name, mime: mime, bytes: toBase64(bytes) });
  }

  function describe(value) {
    if (typeof value === "string") return value;
    if (value instanceof Error) return value.stack || String(value);
    if (value !== null && typeof value === "object") {
      try {
        var json = JSON.stringify(value);
        if (typeof json === "string") return json;
      } catch {}
    }
    return String(value);
  }

  // Debug only: every console call still runs, and also reaches logcat as "moku-page".
  function forwardConsole() {
    var target = g.console;
    if (!target) return;
    LEVELS.forEach(function (level) {
      var original = target[level];
      if (typeof original !== "function") return;
      target[level] = function () {
        original.apply(target, arguments);
        var parts = [];
        for (var index = 0; index < arguments.length; index += 1) {
          parts.push(describe(arguments[index]));
        }
        var message = parts.join(" ");
        if (message.length > MAX_LOG_CHARS) message = message.slice(0, MAX_LOG_CHARS);
        call("log", { level: level, message: message }).catch(noop);
      };
    });
  }

  var display = Object.freeze({
    get maxHz() {
      return state.maxHz;
    },
    setFrameRate: function (fps) {
      if (fps !== null && !(typeof fps === "number" && isFinite(fps) && fps > 0)) {
        return Promise.reject(
          new TypeError("__MOKU_NATIVE__.display.setFrameRate needs a positive fps, or null")
        );
      }
      return call("set_frame_rate", { fps: fps });
    }
  });

  var shell = {
    version: 1,
    platform: PLATFORM,
    build: Object.freeze({ profile: PROFILE, id: BUILD_ID }),
    // The Rust read from the first script on; the info answer may fill a null field of it.
    get device() {
      return state.device;
    },
    // Resolves once the one info call answered, or failed: never rejects, never hangs.
    ready: call("info").then(fill).then(noop, noop),
    display: display,
    thermal: Object.freeze({
      read: function () {
        return call("thermal");
      }
    }),
    insets: Object.freeze({
      get current() {
        return state.insets;
      }
    })
  };
  if (PROFILE === "debug") shell.share = share;
  if (PURCHASES) shell.purchases = createPurchases();

  Object.defineProperty(g, "__MOKU_NATIVE_PUSH__", { value: push });
  Object.defineProperty(g, "__MOKU_NATIVE__", { value: Object.freeze(shell), enumerable: true });

  if (PROFILE === "debug") forwardConsole();
  // A push that came before this script is lost; the shell's last insets cover it.
  call("insets").then(function (answer) {
    push("insets", answer);
  }, noop);`;

/**
 * The iOS contract, after the baked constants (`PLATFORM`, `PROFILE`, `BUILD_ID`, `DEVICE`) and
 * {@link DEVICE_BODY}. The iOS shell has no native side: no IPC, no push, no console forwarding,
 * no `display`, `thermal`, `insets` or `share` (a `display.setFrameRate` that always rejects
 * would make the engine's time plugin treat iOS as a full shell). `ready` is already resolved.
 * Only `device` carries data. {@link IOS_PURCHASES} goes between the two halves.
 */
const IOS_SHELL = `  var shell = {
    version: 1,
    platform: PLATFORM,
    build: Object.freeze({ profile: PROFILE, id: BUILD_ID }),
    device: normalizeDevice(DEVICE),
    ready: Promise.resolve()
  };`;

/** The second half of the iOS contract: the page gets the frozen shell. */
const IOS_INSTALL = `  Object.defineProperty(g, "__MOKU_NATIVE__", { value: Object.freeze(shell), enumerable: true });`;

/** With `purchases` composed, after {@link NATIVE_BODY}: the member, and the push Swift calls. */
const IOS_PURCHASES = `  shell.purchases = createPurchases();
  // Called by the Swift purchases plugin through evaluateJavaScript.
  Object.defineProperty(g, "__MOKU_NATIVE_PUSH__", {
    value: function (kind, detail) {
      if (kind === "purchase") dispatch("moku-native:purchase", detail);
    }
  });`;

/**
 * Builds the page contract script for one app and profile. The build profile and id are
 * baked in at generate time: the store and dev profiles read `"release"` on the page, and the
 * id is `"<app.version>+<app.buildNumber ?? 0>"`, with `"-debug"` in the debug profile.
 * The script carries the device placeholder once ({@link SHELL_DEVICE_PLACEHOLDER}): the
 * crate's Rust replaces it with the device it read, and `__MOKU_NATIVE__.device` is that value,
 * frozen, from the first script on (never `null`; unreplaced it is the all-null object).
 * For `target: "ios"` the script is the minimal contract (`version`, `platform`, `build`,
 * `device`, `ready`) and never calls IPC by itself. Otherwise it is the full Android contract.
 * On both, `purchases` in `input.capabilities` adds the frozen `__MOKU_NATIVE__.purchases`. A second run of the script in the same
 * frame is a no-op.
 *
 * @param input - The generator input (target, app version and build number, capabilities).
 * @param profile - The build profile baked into the script.
 * @returns The `src/page.js` text.
 * @example
 * ```ts
 * shellPageScript(input, "debug").includes('var BUILD_ID = "1.2.3+7-debug";'); // true for 1.2.3, build 7
 * ```
 */
export function shellPageScript(input: GeneratorInput, profile: BuildProfile): string {
  const { version, buildNumber } = input.global.app;
  const build = `${version ?? DEFAULT_VERSION}+${buildNumber ?? "0"}`;
  const id = profile === "debug" ? `${build}-debug` : build;
  const pageProfile = profile === "debug" ? "debug" : "release";
  const ios = input.target === "ios";
  const purchases = input.capabilities.some(capability => capability.name === "purchases");

  return [
    `// ${SHELL_GENERATED_NOTICE}`,
    "// The page contract globalThis.__MOKU_NATIVE__ v1.",
    "(function () {",
    '  "use strict";',
    "  var g = globalThis;",
    "  if (g.__MOKU_NATIVE__) return;",
    "",
    `  var PLATFORM = ${JSON.stringify(input.target)};`,
    `  var PROFILE = ${JSON.stringify(pageProfile)};`,
    `  var BUILD_ID = ${JSON.stringify(id)};`,
    // Rust replaces this token with the device JSON at init(); until then it reads null.
    `  var DEVICE = ${SHELL_DEVICE_PLACEHOLDER};`,
    ...(ios ? [] : [`  var PURCHASES = ${String(purchases)};`]),
    DEVICE_BODY,
    ...(ios
      ? [IOS_SHELL, ...(purchases ? [NATIVE_BODY, IOS_PURCHASES] : []), IOS_INSTALL]
      : [NATIVE_BODY, ANDROID_BODY]),
    "})();",
    ""
  ].join("\n");
}
