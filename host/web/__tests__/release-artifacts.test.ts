import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { type Document, Window } from "happy-dom";
import { isHelpIndex } from "../../../shared/web/src/help/publication.ts";
import { readAppBuild } from "../app-build.ts";
import { hardwareCatalogAsset } from "../hardware-catalog-publication.ts";
import type { releaseDocument } from "../release-document.ts";
import { releaseManifestId } from "../src/release-manifest.ts";

type ReleaseDocument = ReturnType<typeof releaseDocument>;

test.each([
  ["workshop", "login"],
  ["filament", "login"],
  ["projects", "login"],
  ["projects-standalone", "login"],
  ["printers-only", "login"],
  ["workshop", "overlay"],
  ["printers-only", "overlay"],
])("%s %s has no release manifest or dependencies on protected assets", async (output, page) => {
  const window = new Window({ settings: { disableJavaScriptEvaluation: true } });
  try {
    const source = readFileSync(resolve(import.meta.dirname, "../dist-release", output, `${page}.html`), "utf8");
    const html = new window.DOMParser().parseFromString(source, "text/html");
    expect(html.getElementById(releaseManifestId)).toBeNull();
    expect(html.querySelectorAll('script[type="importmap"],[src],link:not([href^="data:"])')).toHaveLength(0);
    expect(html.querySelector("script")?.textContent.length).toBeGreaterThan(0);
    expect(html.querySelector("style")?.textContent.length).toBeGreaterThan(0);
    if (page === "login") {
      expect(html.getElementById("root")?.localName).toBe("div");
      const product = output === "filament" ? "filament" : output === "projects-standalone" ? "workspace" : "workshop";
      expect(html.documentElement.dataset["product"]).toBe(product);
      if (product === "workspace") expect(html.title).toBe("Sign in · Workspace by Prism3D");
    } else {
      expect(html.querySelectorAll("printers-overlay")).toHaveLength(1);
    }
  } finally {
    await window.close();
  }
});

function readBootstrap(html: Document) {
  const resources = html.querySelectorAll('script[type="importmap"],script[type="module"],link[rel="modulepreload"]');
  const first = resources.item(0);
  expect(first?.getAttribute("type")).toBe("importmap");
  expect(html.querySelectorAll('script[type="importmap"]')).toHaveLength(1);
  const importMap: ReleaseDocument["importMap"] = JSON.parse(first?.textContent ?? "");
  const manifest: ReleaseDocument["manifest"] = JSON.parse(html.getElementById(releaseManifestId)?.textContent ?? "");
  const entry = html.querySelector('script[type="module"][src]')?.getAttribute("src");
  if (!entry?.trim()) throw new Error("Release document has no module entry");
  return { importMap, manifest, entry };
}

async function readDocument(output: string, mount = "/", entry = "index.html") {
  const root = resolve(import.meta.dirname, "../dist-release", output);
  const window = new Window({
    settings: { disableJavaScriptEvaluation: true, handleDisabledFileLoadingAsSuccess: true },
  });
  try {
    const html = new window.DOMParser().parseFromString(readFileSync(resolve(root, entry), "utf8"), "text/html");
    if (output === "projects-standalone") expect(html.title).toBe("Library · Workspace by Prism3D");
    const bootstrap = readBootstrap(html);
    const origin = "https://prism3d.example";
    const module = new URL(bootstrap.entry, origin);
    expect(module.origin).toBe(origin);
    expect(module.pathname.slice(0, mount.length)).toBe(mount);
    const file = resolve(root, module.pathname.slice(mount.length));
    expect(statSync(file, { throwIfNoEntry: false })?.isFile()).toBe(true);
    return { root, ...bootstrap };
  } finally {
    await window.close();
  }
}

type BuiltDocument = Awaited<ReturnType<typeof readDocument>>;

function expectHelp(document: BuiltDocument, owner: string, mount: string) {
  const { artifacts, manifest } = readAppBuild(owner);
  const output = `assets/apps/${owner}/`;
  const app = document.manifest.apps.find(({ id }) => id === owner);
  expect(app?.help?.index).toBe(`${mount}${output}help/index.json`);
  const index: unknown = JSON.parse(readFileSync(resolve(document.root, output, "help/index.json"), "utf8"));
  if (!app?.help || !isHelpIndex(index, app.help.ids)) throw new Error(`Invalid help index for ${owner}`);
  expect(app.help.ids).toEqual(manifest.help ?? []);
  expect(index.length).toBeGreaterThan(0);
  for (const { id, title, text } of index) {
    expect(title.trim().length).toBeGreaterThan(0);
    expect(text.trim().length).toBeGreaterThan(0);
    const file = `help/${id}/index.html`;
    expect(readFileSync(resolve(document.root, output, file))).toEqual(readFileSync(resolve(artifacts, file)));
  }
}

function expectOwnerAssets(document: BuiltDocument, owner: string, mount: string) {
  const { artifacts, manifest } = readAppBuild(owner);
  const output = `assets/apps/${owner}/`;
  const app = document.manifest.apps.find(({ id }) => id === owner);
  expect(app?.settingsSections).toEqual(manifest.settingsSections);
  if (manifest.help?.length) expectHelp(document, owner, mount);
  else expect(app?.help).toBeUndefined();
  for (const element of manifest.elements) {
    expect(document.importMap.imports[element.module]).toBe(`${mount}${output}${element.script}`);
    expect(app?.elements.find(({ tag }) => tag === element.tag)?.stylesheet).toBe(
      `${mount}${output}${element.stylesheet}`,
    );
    for (const asset of [element.script, element.stylesheet]) {
      expect(readFileSync(resolve(document.root, output, asset))).toEqual(readFileSync(resolve(artifacts, asset)));
    }
  }
}

test("Workshop and Filament use the owning publications; each document can load all its local assets", async () => {
  const workshop = await readDocument("workshop");
  const filament = await readDocument("filament", "/filament/");
  const projects = await readDocument("projects", "/projects/");
  expect(workshop.manifest.apps.map(({ id }) => id)).toEqual([
    "printers",
    "filament",
    "projects",
    "cad",
    "slicer",
    "automations",
    "help",
    "settings",
  ]);
  expect(readAppBuild("help").manifest.routes).toEqual([
    { path: "/help", element: "help-page" },
    { path: "/help/{app}/{page}", element: "help-page" },
  ]);
  expect(filament.manifest).toEqual(workshop.manifest);
  for (const [document, mount] of [
    [workshop, "/"],
    [filament, "/filament/"],
  ] as const) {
    for (const name of ["lit", "@prism3d/shared/runtime"]) {
      const url = document.importMap.imports[name];
      expect(url?.slice(0, mount.length + "assets/".length)).toBe(`${mount}assets/`);
      expect(existsSync(resolve(document.root, url?.slice(mount.length) ?? "missing"))).toBe(true);
    }
  }
  for (const [app, document, mount] of [
    ["printers", workshop, "/"],
    ["automations", workshop, "/"],
    ["help", workshop, "/"],
    ["settings", workshop, "/"],
    ["filament", filament, "/filament/"],
    ["projects", projects, "/projects/"],
    ["cad", projects, "/projects/"],
    ["slicer", projects, "/projects/"],
  ] as const) {
    expectOwnerAssets(document, app, mount);
  }
  expect(existsSync(resolve(filament.root, "assets/apps/printers"))).toBe(false);
  expect(existsSync(resolve(workshop.root, "assets/apps/filament"))).toBe(false);
  expect(workshop.importMap.imports["@prism3d/filament/spool"]).toBe(
    filament.importMap.imports["@prism3d/filament/spool"],
  );
});

test("standalone Filament shares its inventory entry and omits unrelated apps and publications", async () => {
  const standalone = await readDocument("filament", "/filament/", "standalone.html");
  const bundle = await readDocument("filament", "/filament/");
  expect(standalone.manifest.apps.map(({ id }) => id)).toEqual(["filament", "automations", "help", "settings"]);
  expect(standalone.manifest.apps.flatMap(({ sidebar }) => sidebar.map(({ path }) => path))).toEqual([
    "/filament/spools",
    "/filament/catalog",
    "/filament/places",
    "/automations",
    "/help",
    "/settings",
  ]);
  expect(Object.keys(standalone.importMap.imports)).toEqual([
    "lit",
    "@prism3d/shared/runtime",
    ...readAppBuild("filament").manifest.elements.map(({ module }) => module),
    "@prism3d/automations/page",
    "@prism3d/help/page",
    "@prism3d/help/panel",
    "@prism3d/settings/page",
  ]);
  expect(standalone.importMap.imports["@prism3d/filament/inventory"]).toBe(
    "/filament/assets/apps/filament/elements/filament-inventory.js",
  );
  expectOwnerAssets(standalone, "filament", "/filament/");
  expectOwnerAssets(standalone, "automations", "/filament/");
  expectOwnerAssets(standalone, "help", "/filament/");
  expectOwnerAssets(standalone, "settings", "/filament/");
  expect(standalone.entry).toBe(bundle.entry);
});

test("Workshop publishes one catalog for both apps and each standalone release carries the same catalog", async () => {
  const module = "@prism3d/shared/hardware-catalog";
  const [workshop, projects, printers, workspace, filament] = await Promise.all([
    readDocument("workshop"),
    readDocument("projects", "/projects/"),
    readDocument("printers-only"),
    readDocument("projects-standalone", "/projects/"),
    readDocument("filament", "/filament/", "standalone.html"),
  ]);
  const catalogUrl = `/${hardwareCatalogAsset}`;
  expect(workshop.importMap.imports[module]).toBe(catalogUrl);
  expect(projects.importMap.imports[module]).toBe(catalogUrl);
  expect(printers.importMap.imports[module]).toBe(catalogUrl);
  expect(workspace.importMap.imports[module]).toBe(`/projects${catalogUrl}`);
  expect(filament.importMap.imports[module]).toBeUndefined();
  expect(printers.manifest.apps.some(({ id }) => id === "slicer")).toBe(false);

  const released = readFileSync(resolve(workshop.root, hardwareCatalogAsset));
  expect(readFileSync(resolve(printers.root, hardwareCatalogAsset))).toEqual(released);
  expect(readFileSync(resolve(workspace.root, hardwareCatalogAsset))).toEqual(released);
  expect(existsSync(resolve(projects.root, hardwareCatalogAsset))).toBe(false);
  expect(existsSync(resolve(filament.root, hardwareCatalogAsset))).toBe(false);
});

test("bundled Projects uses the same release manifest as the workshop", async () => {
  const projects = await readDocument("projects", "/projects/");
  const workshop = await readDocument("workshop");
  expect(projects.manifest).toEqual(workshop.manifest);
  const { manifest } = readAppBuild("projects");
  expect(manifest.routes.every((route) => "element" in route && route.element === "projects-page")).toBe(true);
  expect(new Set(manifest.routes.map(({ path }) => path))).toEqual(
    new Set([
      "/workspace",
      "/workspace/library",
      "/workspace/discover",
      "/workspace/library/import",
      "/workspace/library/projects/{id}",
    ]),
  );
});

test("workflow variants add the Print queue without changing the Slicer Settings publication", async () => {
  const workshop = await readDocument("workshop", "/", "with-workflow.html");
  const production = readAppBuild("production").manifest;
  expect(production.routes).toEqual([
    { path: "/printers/queue", element: "production-page" },
    { path: "/printers/queue/uploads", element: "production-uploads", returns: false },
    { path: "/printers/queue/uploads/{id}", element: "production-uploads", returns: false },
  ]);
  expectOwnerAssets(workshop, "production", "/");
  expect(workshop.manifest.apps.map(({ id }) => id)).toEqual([
    "printers",
    "filament",
    "projects",
    "cad",
    "slicer",
    "production",
    "automations",
    "help",
    "settings",
  ]);
  for (const [root, mount] of [
    ["workshop", "/"],
    ["filament", "/filament/"],
    ["projects", "/projects/"],
  ] as const) {
    const selected = await readDocument(root, mount, "with-workflow.html");
    const omitted = await readDocument(root, mount);
    expect(selected.manifest).toEqual(workshop.manifest);
    expect(selected.importMap.imports["@prism3d/production/page"]).toBe(
      "/assets/apps/production/elements/production-page.js",
    );
    expect(omitted.importMap.imports["@prism3d/production/page"]).toBeUndefined();
    expect(omitted.manifest.apps.some(({ id }) => id === "production")).toBe(false);
    for (const { importMap, manifest } of [selected, omitted]) {
      expect(importMap.imports["@prism3d/slicer/settings"]).toBe(
        "/projects/assets/apps/slicer/elements/slicer-settings.js",
      );
      expect(manifest.apps.find(({ id }) => id === "slicer")?.settingsSections).toEqual(["slicer-settings"]);
    }
  }
});

test("the reduced Workshop and its Filament pages list only apps in the deployment", async () => {
  const workshop = await readDocument("workshop", "/", "without-projects.html");
  const filament = await readDocument("filament", "/filament/", "without-projects.html");
  expect(workshop.manifest.apps.map(({ id }) => id)).toEqual([
    "printers",
    "filament",
    "automations",
    "help",
    "settings",
  ]);
  expect(filament.manifest).toEqual(workshop.manifest);
  expect(workshop.importMap.imports["@prism3d/slicer/settings"]).toBeUndefined();
  expect(filament.importMap.imports["@prism3d/slicer/settings"]).toBeUndefined();
});

test("editor documents share one viewport asset, absent from reduced releases", async () => {
  const module = "@prism3d/shared/viewport-view";
  for (const [output, mount] of [
    ["workshop", "/"],
    ["filament", "/filament/"],
    ["projects", "/projects/"],
    ["projects-standalone", "/projects/"],
  ] as const) {
    const { manifest, importMap, root } = await readDocument(output, mount);
    expect(importMap.imports[module]).toBe("/projects/assets/viewport-view.js");
    expect(manifest.hostElements).toContainEqual({
      tag: "viewport-view",
      module,
      stylesheet: "/projects/assets/viewport-view.css",
    });
    expect(existsSync(resolve(root, "assets/viewport-view.js"))).toBe(mount === "/projects/");
    expect(existsSync(resolve(root, "assets/viewport-view.css"))).toBe(mount === "/projects/");
  }
  for (const output of ["printers-only", "workshop"]) {
    const { manifest, importMap } = await readDocument(output, "/", "without-projects.html");
    expect(importMap.imports[module]).toBeUndefined();
    expect(manifest.hostElements).toBeUndefined();
  }
});

test("standalone Projects publishes Workspace destinations without other workshop apps", async () => {
  const standalone = await readDocument("projects-standalone", "/projects/");
  const { manifest, importMap } = standalone;
  expect(manifest.apps.map(({ id }) => id)).toEqual(["projects", "cad", "slicer", "help", "settings"]);
  expect(manifest.apps.find(({ id }) => id === "cad")?.settingsSections).toEqual([]);
  expect(manifest.apps.find(({ id }) => id === "slicer")?.settingsSections).toEqual(["slicer-settings"]);
  expect(manifest.apps.flatMap(({ sidebar }) => sidebar.map(({ path }) => path))).toEqual([
    "/workspace/library",
    "/workspace/discover",
    "/workspace/cad",
    "/workspace/slicer",
    "/help",
    "/settings",
  ]);
  expect(
    manifest.apps.flatMap(({ sidebar }) => sidebar.filter(({ desktopOnly }) => desktopOnly).map(({ path }) => path)),
  ).toEqual(["/workspace/cad", "/workspace/slicer"]);
  expect(Object.keys(importMap.imports)).toEqual([
    "lit",
    "@prism3d/shared/runtime",
    "@prism3d/shared/hardware-catalog",
    "@prism3d/shared/viewport-view",
    "@prism3d/projects/page",
    "@prism3d/projects/library",
    "@prism3d/projects/discover",
    "@prism3d/projects/import-project",
    "@prism3d/projects/project-detail",
    "@prism3d/projects/print-uploads",
    "@prism3d/projects/choose-file",
    "@prism3d/projects/open-revision",
    "@prism3d/projects/save-file",
    "@prism3d/projects/save-revision",
    "@prism3d/projects/save-export",
    "@prism3d/projects/settings",
    "@prism3d/projects/connected-account",
    "@prism3d/cad/page",
    "@prism3d/cad/start",
    "@prism3d/cad/editor",
    "@prism3d/cad/settings",
    "@prism3d/slicer/page",
    "@prism3d/slicer/settings",
    "@prism3d/help/page",
    "@prism3d/help/panel",
    "@prism3d/settings/page",
  ]);
  expectOwnerAssets(standalone, "projects", "/projects/");
  expectOwnerAssets(standalone, "cad", "/projects/");
  expectOwnerAssets(standalone, "slicer", "/projects/");
  expectOwnerAssets(standalone, "help", "/projects/");
  expectOwnerAssets(standalone, "settings", "/projects/");
});

test("the alternate Workshop artifact has no Filament registration or assets", async () => {
  const workshop = await readDocument("printers-only");
  const { root, importMap, manifest } = workshop;
  expect(manifest.apps.map(({ id }) => id)).toEqual(["printers", "help", "settings"]);
  const { manifest: printers } = readAppBuild("printers");
  expect(manifest.apps.find(({ id }) => id === "printers")?.routes).toEqual(
    printers.routes.filter((route) => "element" in route),
  );
  expect(printers.routes).toEqual([
    { path: "/", element: "printers-workshop", returnsWithout: ["prusa", "prusa_id"] },
    { path: "/printers/maintenance", element: "printers-maintenance" },
    { path: "/printers/parts", element: "printers-parts" },
    { path: "/printers/timelapses", element: "printers-timelapses" },
    { path: "/plate-check/{id}", element: "printers-plate-check", sidebarPath: "/", returns: false },
    { path: "/overlay", element: "printers-overlay" },
  ]);
  expect(Object.keys(importMap.imports)).toEqual([
    "lit",
    "@prism3d/shared/runtime",
    "@prism3d/shared/hardware-catalog",
    ...printers.elements.map(({ module }) => module),
    "@prism3d/help/page",
    "@prism3d/help/panel",
    "@prism3d/settings/page",
  ]);
  expectOwnerAssets(workshop, "printers", "/");
  expectOwnerAssets(workshop, "help", "/");
  expectOwnerAssets(workshop, "settings", "/");
  expect(existsSync(resolve(root, "assets/apps/filament"))).toBe(false);
});

test("the CAD engine ships once in each release with Projects, with all notices, and in no other", () => {
  const notices = [
    "LICENSE-APACHE.txt",
    "LICENSE-MIT.txt",
    "LICENSE_LGPL_21.txt",
    "LICENSE_RAPIDJSON.txt",
    "OCCT_LGPL_EXCEPTION.txt",
    "SOURCE.txt",
  ];
  const ships = (output: string) => {
    const root = resolve(import.meta.dirname, "../dist-release", output);
    const files = readdirSync(root, { recursive: true }).map(String);
    const folder = resolve(root, "assets/apps/cad/licenses/occt-wasm");
    const shipped = existsSync(folder) ? readdirSync(folder).sort() : [];
    for (const file of shipped) expect(statSync(resolve(folder, file)).size).toBeGreaterThan(0);
    return { engines: files.filter((file) => file.endsWith(".wasm")).length, notices: shipped };
  };
  for (const output of ["projects", "projects-standalone"]) {
    expect([output, ships(output)]).toEqual([output, { engines: 1, notices }]);
  }
  for (const output of ["workshop", "filament", "printers-only"]) {
    expect([output, ships(output)]).toEqual([output, { engines: 0, notices: [] }]);
  }
});
