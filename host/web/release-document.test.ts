import { expect, test } from "bun:test";
import type { PublishedApp } from "../../shared/web/src/manifest.ts";
import { releaseDocument } from "./release-document.ts";
import { publishedElement } from "./src/release-manifest.ts";

const shared = { lit: "/assets/lit.js", runtime: "/assets/runtime.js" };
const printers: PublishedApp = {
  id: "printers",
  elements: [
    {
      tag: "printers-card",
      module: "@prism3d/printers/card",
      script: "elements/printers-card.js",
      stylesheet: "elements/card.css",
    },
  ],
  routes: [
    { path: "/", element: "printers-card", returnsWithout: ["code"] },
    { path: "/old", legacy: true },
  ],
  sidebar: [{ path: "/", label: "Printers" }],
  settingsSections: [],
  uses: ["filament"],
};
const filament: PublishedApp = {
  id: "filament",
  help: ["filament.places", "filament.find-spool"],
  elements: [
    {
      tag: "filament-spool",
      module: "@prism3d/filament/spool",
      script: "elements/filament-spool.js",
      stylesheet: "elements/spool.css",
    },
  ],
  routes: [{ path: "/filament", legacy: true }],
  sidebar: [{ path: "/filament", label: "Filament" }],
  settingsSections: [],
  uses: [],
};
const cad: PublishedApp = {
  id: "cad",
  label: "CAD",
  help: ["cad.start-design"],
  elements: [],
  routes: [{ path: "/workspace/cad", legacy: true }],
  sidebar: [],
  settingsSections: [],
  uses: [],
};
const workshopApp = { manifest: printers, base: "/assets/apps/printers/" };

test("editors share one viewport publication, and other releases omit it", () => {
  const viewport = {
    script: "/projects/assets/viewport-view.js",
    stylesheet: "/projects/assets/viewport-view.css",
  };
  const documents = { ...shared, viewport };
  const editor = releaseDocument([{ manifest: cad, base: "/projects/assets/apps/cad/" }], documents);
  const name = "@prism3d/shared/viewport-view";
  expect(editor.importMap.imports[name]).toBe(viewport.script);
  expect(publishedElement(editor.manifest, "host", "viewport-view")).toEqual({
    tag: "viewport-view",
    module: name,
    stylesheet: viewport.stylesheet,
  });
  const printersOnly = releaseDocument([workshopApp], documents);
  expect(printersOnly.importMap.imports[name]).toBeUndefined();
  expect(publishedElement(printersOnly.manifest, "host", "viewport-view")).toBeUndefined();
});

test("Printers and Slicer resolve the same catalog, but releases with neither omit it", () => {
  const module = "@prism3d/shared/hardware-catalog";
  const path = "/assets/prism3d-hardware-catalog.js";
  const documents = { ...shared, hardwareCatalog: path };
  const slicer: PublishedApp = { ...cad, id: "slicer", routes: [] };
  const editor = { manifest: slicer, base: "/projects/assets/apps/slicer/" };
  expect(releaseDocument([workshopApp, editor], documents).importMap.imports[module]).toBe(path);
  expect(releaseDocument([workshopApp], documents).importMap.imports[module]).toBe(path);
  expect(releaseDocument([editor], documents).importMap.imports[module]).toBe(path);
  expect(
    releaseDocument([{ manifest: filament, base: "/filament/assets/" }], documents).importMap.imports[module],
  ).toBeUndefined();
});

test("Workshop registers both owners with their own asset surfaces and one set of shared modules", () => {
  const document = releaseDocument(
    [workshopApp, { manifest: filament, base: "/filament/assets/apps/filament/" }],
    shared,
  );
  expect(document).toEqual({
    importMap: {
      imports: {
        lit: "/assets/lit.js",
        "@prism3d/shared/runtime": "/assets/runtime.js",
        "@prism3d/printers/card": "/assets/apps/printers/elements/printers-card.js",
        "@prism3d/filament/spool": "/filament/assets/apps/filament/elements/filament-spool.js",
      },
    },
    manifest: {
      apps: [
        {
          id: "printers",
          apiBase: "/api/printers/",
          routes: [{ path: "/", element: "printers-card", returnsWithout: ["code"] }],
          sidebar: [{ path: "/", label: "Printers" }],
          settingsSections: [],
          elements: [
            {
              tag: "printers-card",
              module: "@prism3d/printers/card",
              stylesheet: "/assets/apps/printers/elements/card.css",
            },
          ],
        },
        {
          id: "filament",
          apiBase: "/api/filament/",
          routes: [],
          help: {
            label: "Filament",
            index: "/filament/assets/apps/filament/help/index.json",
            ids: ["filament.places", "filament.find-spool"],
          },
          sidebar: [{ path: "/filament", label: "Filament" }],
          settingsSections: [],
          elements: [
            {
              tag: "filament-spool",
              module: "@prism3d/filament/spool",
              stylesheet: "/filament/assets/apps/filament/elements/spool.css",
            },
          ],
        },
      ],
    },
  });
});

test("Printers-only omits the Filament registration even when Printers declares it as an optional dependency", () => {
  const document = releaseDocument([workshopApp], shared);
  expect(document.manifest.apps.map(({ id }) => id)).toEqual(["printers"]);
  expect(document.manifest.apps.flatMap(({ elements }) => elements.map(({ tag }) => tag))).toEqual(["printers-card"]);
  expect(Object.keys(document.importMap.imports)).toEqual(["lit", "@prism3d/shared/runtime", "@prism3d/printers/card"]);
});

test("an app without a sidebar entry is known by its own label, in Help too", () => {
  const { manifest } = releaseDocument([{ manifest: cad, base: "/projects/assets/apps/cad/" }], shared);
  expect(manifest.apps.map(({ label, help }) => [label, help?.label])).toEqual([["CAD", "CAD"]]);
});
