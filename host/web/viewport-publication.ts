import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ViteDevServer } from "vite";
import { requireScopedCss } from "../../shared/web/element-styles.ts";

export const viewportSource = resolve(import.meta.dirname, "../../shared/web/src/viewport/surface.ts");
const stylesheetSource = resolve(import.meta.dirname, "../../shared/web/src/viewport/surface.css");
export const viewportStylesheet = "assets/viewport-view.css";
export const viewportScript = "assets/viewport-view.js";

// Every editor release includes Projects. Serve one publication there, even when entering via another app's document.
export const viewportAssets = { script: `/projects/${viewportScript}`, stylesheet: `/projects/${viewportStylesheet}` };

export function viewportCss() {
  const css = readFileSync(stylesheetSource, "utf8");
  requireScopedCss("viewport-view", viewportStylesheet, css);
  return css;
}

export function serveViewportStyles(server: ViteDevServer, path: string) {
  server.middlewares.use((request, response, next) => {
    if (request.url !== path || request.method !== "GET") return next();
    response.setHeader("Content-Type", "text/css; charset=utf-8");
    response.end(viewportCss());
  });
}
