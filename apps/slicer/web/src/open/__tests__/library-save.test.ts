import { expect, test } from "bun:test";
import { Blob as NativeBlob } from "node:buffer";
import { Archive, writeArchive } from "@prism3d/shared/archive";
import type { SavedRevision } from "@prism3d/shared/library";
import { BrowserRuntime, type FetchApi } from "@prism3d/shared/runtime";
import { readPlates } from "../../import/plates";
import { currentLibraryRevision, prepareLibrarySave } from "../library-save";
import { OpenModel } from "../open-model";

const selected: SavedRevision = {
  projectId: "fixture-project",
  projectTitle: "Fixture project",
  fileId: "fixture-file",
  revisionId: "older-revision",
  revision: 2,
  fileName: "Bracket.3MF",
};

function runtime(
  fetch: FetchApi = async () => {
    throw new Error("Unexpected request");
  },
  installed = true,
) {
  const requests: { url: string; method: string }[] = [];
  const host = new BrowserRuntime({
    installed: installed ? [{ id: "projects", apiBase: "/api/projects/" }] : [],
    fetch(url, init) {
      requests.push({ url, method: init.method ?? "GET" });
      return fetch(url, init);
    },
  });
  host.setSession({ epoch: 1, access: { role: "user", profile: "maker", version: 1, printer_ids: null } });
  return { host, requests };
}

function bracket(material = false) {
  const bytes = new ArrayBuffer(134);
  const data = new DataView(bytes);
  if (material) new Uint8Array(bytes).set(new TextEncoder().encode("COLOR="));
  data.setUint32(80, 1, true);
  data.setFloat32(108, 4, true);
  data.setFloat32(124, 5, true);
  return new NativeBlob([bytes]);
}

async function source3mf() {
  const model = new OpenModel("Bracket.stl", bracket());
  try {
    expect(await model.opened).toMatchObject({ status: "ready" });
    const saved = await model.writeEditable();
    if (saved.status !== "ready") throw new Error(JSON.stringify(saved));
    return new NativeBlob([await saved.file.arrayBuffer()]);
  } finally {
    model.close();
  }
}

test.each(["3mf", "stl"] as const)("a Library %s uses only the exact authorized revision", async (kind) => {
  const saved = kind === "3mf" ? selected : { ...selected, fileName: "Bracket.stl" };
  const file = kind === "3mf" ? await source3mf() : bracket();
  const { host, requests } = runtime(async () => Object.assign(new Response(), { blob: async () => file }));
  const model = new OpenModel(saved.fileName, { runtime: host, session: host.session, saved });
  try {
    expect(await model.opened).toMatchObject({ status: "ready" });
    expect(model.command({ type: "insert-plate", index: 0 })).toBe(true);
    const review = await prepareLibrarySave(model, host);
    if (review.status !== "ready") throw new Error(JSON.stringify(review));
    expect(review.transfer).toEqual({
      destination: { kind: kind === "3mf" ? "revision" : "derived", from: saved },
      fileName: kind === "3mf" ? saved.fileName : "Bracket.3mf",
      originalName: saved.fileName,
      plateCount: 2,
    });
    const bytes = await review.give();
    if (!bytes) throw new Error("No reviewed bytes");
    expect(await readPlates(bytes)).toMatchObject({
      status: "ready",
      plates: [{ items: [] }, { items: [{}] }],
      editable: {
        origins: expect.arrayContaining([
          {
            name: saved.fileName,
            revision: {
              projectId: saved.projectId,
              fileId: saved.fileId,
              revisionId: saved.revisionId,
            },
          },
        ]),
      },
    });
    expect(requests.filter(({ method }) => method === "GET")).toEqual([
      { url: "/api/projects/library/fixture-project/revisions/older-revision/original", method: "GET" },
    ]);
    const other = runtime().host;
    expect(await prepareLibrarySave(model, other)).toEqual({ status: "stale" });
    host.setSession(null);
    expect(await review.give()).toBeUndefined();
  } finally {
    model.close();
  }
});

test.each(["edit", "cancel", "close", "sign out"] as const)(
  "the device review never yields a payload after %s",
  async (action) => {
    const { host, requests } = runtime();
    const model = new OpenModel("Bracket.stl", bracket());
    const cancel = new AbortController();
    try {
      expect(await model.opened).toMatchObject({ status: "ready" });
      const review = await prepareLibrarySave(model, host, cancel.signal);
      if (review.status !== "ready") throw new Error(JSON.stringify(review));
      expect(review.transfer).toEqual({
        destination: { kind: "choose-project" },
        fileName: "Bracket.3mf",
        originalName: "Bracket.stl",
        plateCount: 1,
      });
      if (action === "edit") model.command({ type: "rename-plate", plate: "plate1", name: "Changed" });
      if (action === "cancel") cancel.abort();
      if (action === "close") model.close();
      if (action === "sign out") host.setSession(null);
      expect(await review.give()).toBeUndefined();
      expect(requests).toEqual([]);
    } finally {
      model.close();
    }
  },
);

test("a material removal has no payload until approved, and approval cannot bypass cancellation or access loss", async () => {
  const { host, requests } = runtime();
  const model = new OpenModel("Color.stl", bracket(true));
  const cancel = new AbortController();
  try {
    expect(await model.opened).toMatchObject({ status: "ready" });
    const review = await prepareLibrarySave(model, host, cancel.signal);
    if (review.status !== "review" || !review.confirm) throw new Error(JSON.stringify(review));
    expect(review).not.toHaveProperty("give");
    expect(review.losses).toEqual([{ source: "Color.stl", detail: "STL material header", path: "" }]);
    const accepted = await review.confirm();
    if (accepted.status !== "ready") throw new Error(JSON.stringify(accepted));
    expect(accepted.losses).toEqual(review.losses);
    expect((await accepted.give())?.type).toBe("model/3mf");
    cancel.abort();
    expect(await review.confirm()).toEqual({ status: "cancelled" });
    host.setSession(null);
    expect(await review.confirm()).toEqual({ status: "stale" });
    expect(await accepted.give()).toBeUndefined();
    expect(requests).toEqual([]);
  } finally {
    model.close();
  }
});

test("unsupported data cannot be approved into a Library transfer", async () => {
  const file = await source3mf();
  const archive = await Archive.open(file, { entries: 10, bytes: 1024 * 1024 });
  const files = new Map<string, Uint8Array>();
  for (const path of archive.paths) files.set(path, await archive.read(path));
  files.set("Metadata/unrecognized.bin", Uint8Array.of(1, 2, 3));
  const modified = new NativeBlob([await (await writeArchive(files)).arrayBuffer()]);
  const { host, requests } = runtime();
  const model = new OpenModel("Unknown.3mf", modified);
  try {
    expect(await model.opened).toMatchObject({ status: "ready" });
    const review = await prepareLibrarySave(model, host);
    expect(review).toMatchObject({ status: "review", losses: [{ path: "Metadata/unrecognized.bin" }] });
    expect(review).not.toHaveProperty("confirm");
    expect(review).not.toHaveProperty("give");
    expect(requests).toEqual([]);
  } finally {
    model.close();
  }
});

test("the Library flow requires Projects and an open editable model", async () => {
  const opening = new OpenModel("Bracket.stl", bracket());
  try {
    expect(await prepareLibrarySave(opening, runtime(undefined, false).host)).toEqual({
      status: "library-unavailable",
    });
    opening.close();
    expect(await prepareLibrarySave(opening, runtime().host)).toEqual({ status: "unavailable" });
  } finally {
    opening.close();
  }
});

test("a receipt checkpoints only the uploaded draft, and the next save uses that receipt", async () => {
  const file = await source3mf();
  const { host } = runtime(async () => Object.assign(new Response(), { blob: async () => file }));
  const model = new OpenModel(selected.fileName, { runtime: host, session: host.session, saved: selected });
  try {
    await model.opened;
    model.command({ type: "rename-plate", plate: "plate1", name: "First saved name" });
    const review = await prepareLibrarySave(model, host);
    if (review.status !== "ready") throw new Error(JSON.stringify(review));
    const uploaded = await review.give();
    if (!uploaded) throw new Error("No reviewed bytes");

    model.command({ type: "rename-plate", plate: "plate1", name: "Later name" });
    const saved = { ...selected, revisionId: "next-revision", revision: 3 };
    expect(review.accept({ ...saved, fileId: "another-file" }, uploaded)).toBe(false);
    expect(review.accept(saved, new Blob())).toBe(false);
    expect(review.accept(saved, uploaded)).toBe(true);
    expect(currentLibraryRevision(model, host)).toEqual(saved);
    expect(model.plates[0]?.name).toBe("Later name");
    expect(model.history.discard).toBe(true);
    expect(await prepareLibrarySave(model, host)).toMatchObject({
      transfer: { destination: { kind: "revision", from: saved } },
    });
    expect(model.stageDiscard()?.()).toBe(true);
    expect(model.plates[0]?.name).toBe("First saved name");
    expect(model.history.discard).toBe(false);
  } finally {
    model.close();
  }
});
