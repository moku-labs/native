/**
 * @file Builds the app of the chain test: a page with nothing of its own, packaged by the real
 * framework for the iOS Simulator with `purchases` composed. `chain.sh` runs it.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { createApp } from "../../../../../../index";

const root = path.join(import.meta.dir, "../.build/chain");
const dist = path.join(root, "web");
await mkdir(dist, { recursive: true });
await writeFile(path.join(dist, "index.html"), "<!doctype html><title>Purchases</title>");

const app = createApp({
  config: {
    app: { name: "Purchases", identifier: "app.moku.purchases.chain" },
    web: { build: "true", devCommand: "true", devUrl: "http://localhost:1", dist, cwd: root },
    system: [{ name: "purchases" }],
    projectDir: path.join(root, "project"),
    outDir: path.join(root, "out"),
    targets: ["ios"]
  }
});
await app.start();
await app.build.run({ target: "ios", simulator: true });
await app.stop();
