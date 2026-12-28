import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";
import { elementApp } from "../../../shared/web/app.config.ts";
import manifest from "./manifest.json" with { type: "json" };

/** The license of the engine asks for its notices to go with every copy of it. */
const NOTICES = [
  "LICENSE-MIT",
  "LICENSE-APACHE",
  "LICENSE_LGPL_21.txt",
  "OCCT_LGPL_EXCEPTION.txt",
  "LICENSE_RAPIDJSON.txt",
  "SOURCE.txt",
];

function engineNotices(): Plugin {
  const { resolve: find } = createRequire(resolve(import.meta.dirname, "package.json"));
  const folder = resolve(dirname(find("occt-wasm/dist/occt-wasm.wasm")), "..");
  return {
    name: "prism3d-cad-engine-notices",
    generateBundle() {
      for (const name of NOTICES) {
        const fileName = `licenses/occt-wasm/${name.replace(/\.txt$/, "")}.txt`;
        this.emitFile({ type: "asset", fileName, source: readFileSync(resolve(folder, name)) });
      }
    },
  };
}

/**
 * The engine's script falls back to a file beside itself. The worker always names the file, and the build would
 * otherwise copy all of it into the worker's script as text.
 */
function oneEngineFile(): Plugin {
  const fallback = 'new URL("occt-wasm.wasm",import.meta.url).href';
  return {
    name: "prism3d-cad-one-engine-file",
    enforce: "pre",
    transform: {
      filter: { id: /\/occt-wasm\/dist\/occt-wasm\.js$/ },
      handler(code) {
        if (!code.includes(fallback)) throw new Error("The engine's script no longer has the fallback this removes");
        return { code: code.replace(fallback, '""'), map: null };
      },
    },
  };
}

const app = elementApp(import.meta.dirname, manifest);

export default defineConfig({
  ...app,
  plugins: [...(app.plugins ?? []), engineNotices()],
  worker: { format: "es", plugins: () => [oneEngineFile()] },
});
