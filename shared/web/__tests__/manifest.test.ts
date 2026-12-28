import { expect, test } from "bun:test";
import { importsFor } from "../src/import-map";
import { appLabel, ManifestError, readAppManifest, readPublishedApp } from "../src/manifest";

const shared = { lit: "/ingress/lit.js", runtime: "/ingress/runtime.js" };

function manifestProblem(check: () => unknown) {
  try {
    check();
  } catch (error) {
    if (!(error instanceof ManifestError)) throw error;
    return error.problem;
  }
  throw new Error("The invalid manifest was accepted");
}

function declaration(id = "fixture", tag = `${id}-record`, path = "/fixture") {
  return {
    id,
    routes: [{ path, element: tag }],
    sidebar: [{ path, label: id }],
    settingsSections: ["appearance"],
    elements: [{ tag }],
    uses: ["optional"],
  };
}

function publication(id: string, tag: string, job: string, path: string) {
  return readPublishedApp({
    ...declaration(id, tag, path),
    elements: [
      {
        tag,
        module: `@prism3d/${id}/${job}`,
        script: `elements/${tag}.js`,
        stylesheet: `elements/${tag}.css`,
      },
    ],
  });
}

test("a publication maps installed apps to their own URLs, not its uninstalled dependencies", () => {
  const printer = publication("printer", "printer-card", "card", "/printers");
  const library = publication("library", "library-record", "record", "/library");
  const imports = importsFor(
    [
      { manifest: printer, base: "/ingress/printers/" },
      { manifest: library, base: "/ingress/library/" },
    ],
    shared,
  );
  expect(imports).toEqual({
    lit: "/ingress/lit.js",
    "@prism3d/shared/runtime": "/ingress/runtime.js",
    "@prism3d/printer/card": "/ingress/printers/elements/printer-card.js",
    "@prism3d/library/record": "/ingress/library/elements/library-record.js",
  });
});

test("app names with overlapping prefixes cannot publish the same tag", () => {
  const left = publication("paint", "paint-box-tile", "box-tile", "/paint");
  const right = publication("paint-box", "paint-box-tile", "tile", "/box");
  expect(
    manifestProblem(() =>
      importsFor(
        [
          { manifest: left, base: "./paint/" },
          { manifest: right, base: "./box/" },
        ],
        shared,
      ),
    ),
  ).toEqual({ code: "duplicate", field: "element tag", value: "paint-box-tile" });
});

test("two installed apps cannot claim the same route", () => {
  const left = publication("printer", "printer-card", "card", "/");
  const right = publication("library", "library-record", "record", "/");
  expect(
    manifestProblem(() =>
      importsFor(
        [
          { manifest: left, base: "./printer/" },
          { manifest: right, base: "./library/" },
        ],
        shared,
      ),
    ),
  ).toEqual({ code: "duplicate", field: "route", value: "/" });
});

test("a publication cannot replace the shared runtime module", () => {
  const app = publication("shared", "shared-runtime", "runtime", "/shared");
  expect(manifestProblem(() => importsFor([{ manifest: app, base: "./" }], shared))).toEqual({
    code: "duplicate",
    field: "module",
    value: "@prism3d/shared/runtime",
  });
});

test("a route cannot place a tag absent from its own manifest", () => {
  const manifest = { ...declaration(), routes: [{ path: "/fixture", element: "other-record" }] };
  expect(manifestProblem(() => readAppManifest(manifest))).toEqual({
    code: "unpublished-route-tag",
    path: "/fixture",
    tag: "other-record",
  });
});

test("a legacy destination belongs to its app without claiming an element publication", () => {
  const settings = {
    id: "settings",
    routes: [{ path: "/settings", legacy: true as const }],
    sidebar: [{ path: "/settings", label: "Settings" }],
    settingsSections: [],
    elements: [],
    uses: [],
  };
  const manifest = readPublishedApp(settings);
  expect(manifest).toEqual(settings);
  expect(importsFor([{ manifest, base: "/settings/" }], shared)).toEqual({
    lit: "/ingress/lit.js",
    "@prism3d/shared/runtime": "/ingress/runtime.js",
  });
});

test("a destination cannot claim both a legacy screen and a published tag", () => {
  const manifest = { ...declaration(), routes: [{ path: "/fixture", element: "fixture-record", legacy: true }] };
  expect(manifestProblem(() => readAppManifest(manifest))).toEqual({ code: "invalid-shape" });
});

test("an app is called by its label, then by its first sidebar entry, then by its ID", () => {
  const named = readAppManifest({ ...declaration(), label: "Fixture app" });
  expect(appLabel({ ...named, sidebar: [{ path: "/fixture", label: "Shelf" }] })).toBe("Fixture app");
  expect(appLabel({ id: "fixture", sidebar: [{ path: "/fixture", label: "Shelf" }] })).toBe("Shelf");
  expect(appLabel({ ...named, sidebar: [] })).toBe("Fixture app");
  expect(appLabel({ id: "fixture", sidebar: [] })).toBe("fixture");
  expect(manifestProblem(() => readAppManifest({ ...declaration(), label: " " }))).toEqual({ code: "invalid-shape" });
});

test("an app without pages or elements has no manifest to install", () => {
  const manifest = { ...declaration(), routes: [], elements: [], sidebar: [] };
  expect(manifestProblem(() => readAppManifest(manifest))).toEqual({ code: "empty-declaration", id: "fixture" });
});

test("a published stylesheet must be an asset relative to the owning build", () => {
  const app = publication("library", "library-record", "record", "/library");
  const malformed = { ...app, elements: [{ ...app.elements[0], stylesheet: "../elsewhere.css" }] };
  expect(manifestProblem(() => readPublishedApp(malformed))).toEqual({ code: "bad-assets", id: "library" });
});

test.each([null, "fixture.page", { theme: "" }, { "bad key": "fixture.page" }, { theme: 1 }])(
  "invalid Settings help declarations are refused: %j",
  (settingsHelp) => {
    expect(manifestProblem(() => readAppManifest({ ...declaration(), settingsHelp }))).toEqual({
      code: "invalid-shape",
    });
  },
);

test("a manifest lists its app's help pages in order", () => {
  const manifest = { ...declaration(), help: ["fixture.second", "fixture.first"] };
  expect(readAppManifest(manifest).help).toEqual(["fixture.second", "fixture.first"]);
});

test.each(["other.page", "fixture.", "fixture.Page", "page"])("an app cannot list the help ID %s", (page) => {
  const manifest = { ...declaration(), help: [page] };
  expect(manifestProblem(() => readAppManifest(manifest))).toEqual({ code: "bad-help-id", id: "fixture", page });
});

test("an app cannot list a help page twice", () => {
  const manifest = { ...declaration(), help: ["fixture.page", "fixture.page"] };
  expect(manifestProblem(() => readAppManifest(manifest))).toEqual({
    code: "duplicate",
    field: "help page",
    value: "fixture.page",
  });
});

test.each([{ returns: "no" }, { returnsWithout: "new" }, { returnsWithout: [""] }, { sidebarPath: "fixture" }])(
  "a page route rejects malformed navigation metadata: %j",
  (fault) => {
    const [route] = declaration().routes;
    const manifest = { ...declaration(), routes: [{ ...route, ...fault }] };
    expect(manifestProblem(() => readAppManifest(manifest))).toEqual({ code: "invalid-shape" });
  },
);

test("a page route can say what its section returns to", () => {
  const route = { path: "/fixture", element: "fixture-record", returns: false, returnsWithout: ["new"] };
  const manifest = { ...declaration(), routes: [route] };
  expect(readAppManifest(manifest)).toEqual(manifest);
});

test("a page outside the sidebar subtree can point to an existing destination, not just a route", () => {
  const manifest = declaration();
  const route = { path: "/search", element: "fixture-record", sidebarPath: "/fixture" };
  const routes = [...manifest.routes, route];
  expect(readAppManifest({ ...manifest, routes }).routes).toEqual(routes);
  expect(() => readAppManifest({ ...manifest, routes, sidebar: [] })).toThrow(
    "Route /search refers to undeclared sidebar destination /fixture",
  );
});

test.each(["user", "admin"] as const)("a %s destination can join a navigation group and be desktop-only", (access) => {
  const manifest = declaration();
  const sidebar = [
    { path: "/fixture", label: "Fixture", group: "workspace", desktopOnly: true, access, order: 2 },
  ] as const;
  expect(readAppManifest({ ...manifest, sidebar }).sidebar).toEqual(sidebar);
});

test.each([
  { group: "unknown" },
  { desktopOnly: "yes" },
  { group: null },
  { access: "guest" },
  { access: "member" },
  { order: 1.5 },
])("a sidebar destination refuses malformed metadata: %j", (fault) => {
  const manifest = declaration();
  const sidebar = [{ path: "/fixture", label: "Fixture", ...fault }];
  expect(manifestProblem(() => readAppManifest({ ...manifest, sidebar }))).toEqual({ code: "invalid-shape" });
});
