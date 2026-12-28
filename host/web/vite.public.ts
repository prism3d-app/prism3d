import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { build, type Plugin } from "vite";
import { readAppBuild } from "./app-build.ts";

/** Only the OBS renderer's published entry and its dependencies, never the installed-app manifest. */
function overlayEntry() {
  const { artifacts, manifest } = readAppBuild("printers");
  const overlay = manifest.elements.find(({ tag }) => tag === "printers-overlay");
  if (!overlay) throw new Error("Missing overlay publication");
  return `
    import "@fontsource-variable/figtree";
    import "../../shared/web/foundation-tokens.css";
    import ${JSON.stringify(resolve(artifacts, overlay.stylesheet))};
    import { element } from ${JSON.stringify(resolve(artifacts, overlay.script))};
    customElements.define("printers-overlay", element);
  `;
}

/** A separate graph per public page prevents shared private chunks and asset-prefix exemptions. */
async function publicDocument(page: "login" | "overlay", filament: boolean) {
  const overlay = page === "overlay";
  const entry = resolve(import.meta.dirname, overlay ? "overlay-entry.js" : "src/sign-in/entry.ts");
  const built = await build({
    root: import.meta.dirname,
    configFile: false,
    publicDir: false,
    logLevel: "error",
    plugins: overlay
      ? [
          {
            name: "prism3d-overlay",
            resolveId: (id) => (id === entry ? entry : null),
            load: (id) => (id === entry ? overlayEntry() : null),
          },
        ]
      : [],
    build: {
      write: false,
      lib: { entry, formats: ["iife"], name: "Prism3D" },
    },
  });
  const result = Array.isArray(built) ? built[0] : built;
  if (!result || !("output" in result)) throw new Error(`Missing ${page} build`);
  const script = result.output.find((item) => item.type === "chunk");
  const style = result.output.find((item) => item.type === "asset" && item.fileName.endsWith(".css"));
  if (!script || script.imports.length || result.output.length !== 2 || style?.type !== "asset") {
    throw new Error(`${page} must be self-contained`);
  }
  const icon = readFileSync(resolve(import.meta.dirname, "../../shared/web/favicon.svg")).toString("base64");
  const product = filament ? "filament" : "workshop";
  return `<!doctype html>
<html lang="en" ${overlay ? "data-overlay" : `data-product="${product}"`}>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="referrer" content="no-referrer">
  <link rel="icon" href="data:image/svg+xml;base64,${icon}">
  <title>${overlay ? "Overlay" : "Sign in"} · ${filament ? "Filament by Prism3D" : "Prism3D"}</title>
  <style>:root{font-family:var(--font)}body{margin:0}*{box-sizing:border-box}${String(style.source).replace(/<\/style/gi, "<\\/style")}</style>
</head>
<body>
  ${overlay ? "<printers-overlay></printers-overlay>" : '<div id="root"></div>'}
  <script>${script.code.replace(/<\/script/gi, "<\\/script")}</script>
</body>
</html>`;
}

export function publicPages(entry: "workshop" | "filament" | "projects"): Plugin {
  const filament = entry === "filament";
  return {
    name: "prism3d-public-pages",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const path = request.url?.split("?", 1)[0];
        if (request.method !== "GET" || (path !== "/login" && !(entry === "workshop" && path === "/overlay"))) {
          return next();
        }
        void publicDocument(path === "/login" ? "login" : "overlay", filament).then((html) => {
          response.setHeader("Content-Type", "text/html; charset=utf-8");
          response.setHeader("Cache-Control", "no-store");
          response.end(html);
        }, next);
      });
    },
    async generateBundle() {
      this.emitFile({ type: "asset", fileName: "login.html", source: await publicDocument("login", filament) });
      if (entry === "workshop") {
        this.emitFile({ type: "asset", fileName: "overlay.html", source: await publicDocument("overlay", false) });
      }
    },
  };
}
