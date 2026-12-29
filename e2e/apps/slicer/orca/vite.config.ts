import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Plugin, UserConfig } from "vite";

const root = resolve(import.meta.dirname, "../../../..");
const measurement = process.env["PRISM3D_ORCA_MEASURE"];
const fine = measurement === "fine";

// Only these two local build outputs may enter the fixture. Never execute an
// import from target/ or let Vite serve that directory as public assets.
function verified(name: "browser.mjs" | "browser.wasm") {
  const variant = fine ? "browser-fine" : "browser";
  const lock = readFileSync(resolve(root, `tools/ci/orca_wasm/${variant}.sha256`), "utf8");
  const bytes = readFileSync(resolve(root, `target/orca-${variant}`, name));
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

// Only the measurement build keeps an editor beside the proof. Use response
// headers, not a simulated crossOriginIsolated property, for the paired runs.
function measurements(): Plugin {
  return {
    name: "measure-orca",
    transformIndexHtml: {
      order: "pre",
      handler(html) {
        const page = fine ? html.replace("0.20 Standard", "0.10 experimental override") : html;
        return page.replace("</body>", '<script type="module" src="./editor.ts"></script></body>');
      },
    },
    configurePreviewServer(server) {
      server.middlewares.use((request, response, next) => {
        if (request.url === "/?isolated") {
          response.setHeader("Cross-Origin-Opener-Policy", "same-origin");
          response.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
        }
        next();
      });
    },
  };
}

const config: UserConfig = {
  plugins: measurement ? [measurements()] : [],
  define: { ORCA_MEASURED: Boolean(measurement) },
  resolve: { alias: { lit: resolve(root, "shared/web/node_modules/lit") } },
  build: { outDir: resolve(root, "target/orca-page"), emptyOutDir: true, target: "es2023" },
  worker: {
    format: "es",
    plugins: () => [fixtureEngine()],
    // A blob worker cannot resolve a relative import of the model reader's
    // split runtime. Keep it local even after the context goes offline.
    rolldownOptions: measurement ? { output: { codeSplitting: false } } : {},
  },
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
