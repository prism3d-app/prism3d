import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Plugin, UserConfig } from "vite";

const root = resolve(import.meta.dirname, "../../../..");

// Only these two local build outputs may enter the fixture. Never execute an
// import from target/ or let Vite serve that directory as public assets.
function verified(name: "browser.mjs" | "browser.wasm") {
  const lock = readFileSync(resolve(root, "tools/ci/orca_wasm/browser.sha256"), "utf8");
  const bytes = readFileSync(resolve(root, "target/orca-browser", name));
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (!lock.split("\n").includes(`${digest}  ${name}`)) throw new Error(`Unexpected ${name} digest`);
  return bytes;
}

function fixtureEngine(): Plugin {
  return {
    name: "stock-u1-proof",
    resolveId(id) {
      return id === "virtual:stock-u1" ? `\0${id}` : null;
    },
    load(id) {
      if (id !== "\0virtual:stock-u1") return;
      const glue = verified("browser.mjs").toString("utf8");
      const binary = verified("browser.wasm").toString("base64");
      return `${glue}\nexport { Module as create };\nexport const encoded = "${binary}";`;
    },
  };
}

const config: UserConfig = {
  resolve: { alias: { lit: resolve(root, "shared/web/node_modules/lit") } },
  build: { outDir: resolve(root, "target/orca-page"), emptyOutDir: true, target: "es2023" },
  worker: { format: "es", plugins: () => [fixtureEngine()] },
  preview: {
    host: "127.0.0.1",
    strictPort: true,
    headers: {
      // The inline worker inherits these restrictions, including connect-src.
      "Content-Security-Policy": [
        "default-src 'none'",
        "script-src 'self' 'wasm-unsafe-eval'",
        "worker-src blob:",
        "connect-src 'none'",
        "style-src 'self' 'unsafe-inline'",
        "base-uri 'none'",
        "form-action 'none'",
        "frame-ancestors 'none'",
      ].join("; "),
    },
  },
};
export default config;
