import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Page } from "@playwright/test";
import { build } from "vite";
import { releaseDocument } from "../host/web/release-document";
import { type ReleaseManifest, releaseManifestId } from "../host/web/src/release-manifest";
import { elementApp } from "../shared/web/app.config";
import { readPublishedApp } from "../shared/web/src/manifest";
import { browserScratch } from "./browser-scratch";

async function publish() {
  const root = resolve(import.meta.dirname, "fixtures/stand-in/web");
  const outDir = browserScratch("prism3d-stand-in-");
  const config = elementApp(root, JSON.parse(await readFile(resolve(root, "manifest.json"), "utf8")));
  await build({ ...config, configFile: false, logLevel: "warn", build: { ...config.build, outDir } });
  return { outDir, manifest: readPublishedApp(JSON.parse(await readFile(resolve(outDir, "manifest.json"), "utf8"))) };
}

let published: ReturnType<typeof publish> | undefined;

/** The document's import map, and the release manifest named by `releaseManifestId`. */
const scripts = {
  imports: /(<script type="importmap">)([^<]*)(<\/script>)/,
  manifest: /(<script type="application\/json" id="prism3d-release">)([^<]*)(<\/script>)/,
};

function rewrite<T>(html: string, script: keyof typeof scripts, change: (value: T) => T) {
  const pattern = scripts[script];
  if (!pattern.test(html)) throw new Error(`The release document has no ${script} script`);
  return html.replace(pattern, (_, open, json, close) => open + JSON.stringify(change(JSON.parse(json))) + close);
}

/**
 * Add the stand-in app to the packaged release, as its build would: in the document's import map and manifest.
 * The server does not know its address, so reach it from an installed section.
 */
export const standInCad = "/workspace/cad";

export async function installStandIn(page: Page, prefix = "", destination: "stand-in" | "cad" = "stand-in") {
  published ??= publish();
  const { outDir, manifest } = await published;
  const base = `${prefix}/stand-in/assets/`;
  const added = releaseDocument([{ manifest, base }], { lit: "", runtime: "" });
  const apps = added.manifest.apps.map((app) =>
    destination === "cad"
      ? {
          ...app,
          routes: [{ path: standInCad, element: "stand-in-design" }],
          sidebar: [{ path: standInCad, label: "CAD", group: "workspace" as const, desktopOnly: true }],
        }
      : app,
  );
  await page.route(
    ({ pathname }) => pathname.startsWith(base),
    (route) => route.fulfill({ path: resolve(outDir, new URL(route.request().url()).pathname.slice(base.length)) }),
  );
  await page.route("**/*", async (route) => {
    if (!route.request().isNavigationRequest()) return route.fallback();
    const response = await route.fetch({ maxRedirects: 0 });
    const html = await response.text();
    if (!html.includes(releaseManifestId)) return route.fulfill({ response });
    type ImportMap = typeof added.importMap;
    const mapped = rewrite<ImportMap>(html, "imports", ({ imports }) => ({
      imports: { ...added.importMap.imports, ...imports },
    }));
    const body = rewrite<ReleaseManifest>(mapped, "manifest", (release) => ({
      // The CAD stand-in must own its route for the lifetime of this
      // fixture, not compete with the real CAD page on the same path.
      apps: [...release.apps.filter((app) => destination !== "cad" || app.id !== "cad"), ...apps],
    }));
    return route.fulfill({ response, body });
  });
}
