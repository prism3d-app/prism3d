import { readdir, readFile } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import type { Plugin } from "vite";
import { publicationType, readAppBuild } from "../../host/web/app-build";
import { hardwareCatalogSource } from "../../host/web/hardware-catalog-publication";
import { releaseDocument } from "../../host/web/release-document";
import { releaseManifestId } from "../../host/web/src/release-manifest";
import { serveViewportStyles, viewportSource, viewportStylesheet } from "../../host/web/viewport-publication";
import { type AppOwner, publishStandIn } from "../contracts/publications";
import { matchedRoute } from "./routes";
import type { browserApp } from "./selection";

/** The app whose published elements another one places. A test asks for its stand-in in the address. */
const peers: ReadonlyMap<string, AppOwner> = new Map([
  ["printers", "filament"],
  ["settings", "filament"],
  ["cad", "projects"],
  ["slicer", "projects"],
]);

// The release owns these documents; the isolated fixture opens just their Projects publication.
const projectsUploadRoutes = [
  { path: "/printers/queue/uploads", element: "projects-print-uploads" },
  { path: "/printers/queue/uploads/{id}", element: "projects-print-uploads" },
];

export function isolatedPublications(owner: ReturnType<typeof browserApp>, scratch: string): Plugin {
  const latest = readAppBuild(owner);
  const owned = { ...latest, base: `/published/owner/${owner}/` };
  const root = resolve(import.meta.dirname, "../..");
  const viewport =
    owner === "cad" || owner === "slicer"
      ? {
          script: fsUrl(relative(root, viewportSource)),
          stylesheet: `/${viewportStylesheet}`,
        }
      : undefined;
  const shared = {
    lit: fsUrl("host/web/lit.ts"),
    runtime: fsUrl("shared/web/src/runtime/index.ts"),
    hardwareCatalog: fsUrl(relative(root, hardwareCatalogSource)),
    ...(viewport && { viewport }),
  };
  const assets = new Map<string, string>();
  let standIn: Awaited<ReturnType<typeof publishStandIn>> | undefined;

  function fsUrl(file: string) {
    return encodeURI(`/@fs/${resolve(root, file).split(sep).join("/")}`);
  }

  async function index({ artifacts, base }: typeof owned) {
    for (const file of await readdir(artifacts, { withFileTypes: true, recursive: true })) {
      if (!file.isFile() || file.name === "manifest.json") continue;
      const path = join(file.parentPath, file.name);
      const asset = relative(artifacts, path).split(sep).join("/");
      assets.set(encodeURI(`${base}${asset}`), path);
    }
  }

  return {
    name: "prism3d-test-installed-publications",
    async configureServer(server) {
      if (viewport) serveViewportStyles(server, viewport.stylesheet);
      const peer = peers.get(owner);
      if (peer) {
        standIn = await publishStandIn(peer, join(scratch, peer));
        await index(standIn);
      }
      await index(owned);
      server.middlewares.use(async (request, response, next) => {
        if (request.method !== "GET") return next();
        const asset = assets.get(request.url?.split("?")[0] ?? "");
        if (!asset) return next();
        try {
          response.setHeader("Content-Type", publicationType(asset));
          response.end(await readFile(asset));
        } catch (error) {
          next(error);
        }
      });
    },
    transformIndexHtml: {
      order: "post",
      handler(_, { originalUrl }) {
        const url = new URL(originalUrl ?? "/", "http://localhost");
        const apps = standIn && url.searchParams.get(standIn.manifest.id) === "stand-in" ? [owned, standIn] : [owned];
        const { importMap, manifest } = releaseDocument(apps, shared);
        const routes =
          owner === "projects" ? [...owned.manifest.routes, ...projectsUploadRoutes] : owned.manifest.routes;
        const route = matchedRoute(routes, url.pathname);
        return [
          {
            tag: "script",
            attrs: { type: "importmap" },
            children: JSON.stringify(importMap),
            injectTo: "head-prepend",
          },
          {
            tag: "script",
            attrs: { type: "application/json", id: releaseManifestId },
            children: JSON.stringify(manifest),
            injectTo: "head-prepend",
          },
          {
            tag: "script",
            attrs: { type: "application/json", id: "isolated-route" },
            children: JSON.stringify({ owner, tag: route?.element }).replaceAll("<", "\\u003c"),
            injectTo: "head-prepend",
          },
        ];
      },
    },
  };
}
