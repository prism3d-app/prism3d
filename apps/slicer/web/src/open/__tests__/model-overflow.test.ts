import { expect, test } from "bun:test";
import { Blob as NativeBlob } from "node:buffer";
import { writeArchive } from "@prism3d/shared/archive";
import { IDENTITY } from "../../../../../../shared/web/src/viewport/geometry";
import { referenceVolume } from "../../physical-target/reference-volume";
import type { ArrangeProposal } from "../arrange-projection";
import { EditorDocument } from "../editor-document";
import { overflowOffers } from "../model-overflow";
import { OpenModel } from "../open-model";
import { containsPart } from "../part-membership";
import { partKey } from "../part-placements";

const from = "plate1";
const parts = [
  { source: 0, plate: 1, index: 1 },
  { source: 0, plate: 1, index: 2 },
] as const;
const volume = referenceVolume.volume;
const good: ArrangeProposal = {
  arranged: 2,
  edits: [{ part: parts[0], deltaMm: [10, 20] }],
  unplaced: [],
};

function editor() {
  const document = new EditorDocument(
    () => true,
    () => {},
  );
  document.open([
    { number: 1, name: "Source" },
    { number: 2, name: "Locked" },
    { number: 3, name: "Existing" },
  ]);
  document.command({ type: "set-plate-lock", plate: "plate2", locked: true });
  return document;
}

test("only a staged, fitting destination is offered and part identities survive a single undo", async () => {
  const document = editor();
  document.editParts({
    type: "position-parts",
    from,
    placements: [
      {
        part: parts[0],
        transform: [IDENTITY[0], IDENTITY[1], IDENTITY[2], [3, 4, 0]],
      },
    ],
  });
  const before = document.snapshot();
  const candidates: string[] = [];
  const offers = await overflowOffers(
    document,
    from,
    parts,
    ["plate2", "plate3"],
    new AbortController().signal,
    async ({ id, membership }, keys) => {
      candidates.push(id);
      expect(membership.added.map(partKey)).toEqual(parts.map(partKey));
      expect(keys).toEqual(parts.map(partKey));
      return good;
    },
  );
  if (offers.status !== "ready") throw new Error(`Unexpected ${offers.status}`);
  expect(candidates).toEqual(["plate4", "plate3"]);
  expect(document.snapshot()).toEqual(before);
  expect(offers.existing?.apply()).toBe("plate3");
  expect(document.read(from)?.membership.excluded).toEqual([1, 2]);
  expect(document.read("plate3")?.membership).toMatchObject({
    added: parts,
    placements: [{ part: parts[0], transform: [IDENTITY[0], IDENTITY[1], IDENTITY[2], [13, 24, 0]] }],
  });
  expect(offers.fresh.apply()).toBeUndefined();
  expect(document.command({ type: "undo" })).toBe(true);
  expect(document.snapshot()).toEqual(before);
  expect(document.command({ type: "redo" })).toBe(true);
  expect(document.read("plate3")?.membership.added).toEqual([...parts]);
});

test("an empty plate is refused when the complete group cannot be placed", async () => {
  const document = editor();
  const before = document.snapshot();
  const cancel = new AbortController();
  const plan = { arranged: 1, edits: [], unplaced: [{ part: parts[1], name: "Too wide" }] };
  expect(await overflowOffers(document, from, parts, ["plate3"], cancel.signal, async () => plan)).toEqual({
    status: "no-fit",
  });
  expect(document.snapshot()).toEqual(before);
});

test("cancellation, locks and intervening document changes invalidate prepared choices", async () => {
  const document = editor();
  const cancel = new AbortController();
  const first = await overflowOffers(document, from, parts, [], cancel.signal, async () => good);
  if (first.status !== "ready") throw new Error(`Unexpected ${first.status}`);
  cancel.abort();
  expect(first.fresh.apply()).toBeUndefined();
  const second = await overflowOffers(
    document,
    from,
    parts,
    ["plate3"],
    new AbortController().signal,
    async () => good,
  );
  if (second.status !== "ready") throw new Error(`Unexpected ${second.status}`);
  expect(second.existing?.plate).toBe("plate3");
  document.command({ type: "set-plate-lock", plate: "plate3", locked: true });
  expect(second.existing?.apply()).toBeUndefined();
  expect(second.fresh.apply()).toBeUndefined();
  document.setPartLock(from, [parts[0]], true);
  expect(await overflowOffers(document, from, parts, [], new AbortController().signal, async () => good)).toEqual({
    status: "unavailable",
  });
  expect(document.snapshot().plates).toHaveLength(3);
});

function mesh(id: number, name: string, size: number) {
  return `<object id="${id}" name="${name}"><mesh><vertices>
    <vertex x="0" y="0" z="0"/><vertex x="${size}" y="0" z="0"/><vertex x="0" y="${size}" z="0"/>
    </vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object>`;
}

async function fixture() {
  const path = "3D/Plate.model";
  const files = {
    "[Content_Types].xml": `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>`,
    "_rels/.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="root" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" Target="/${path}"/></Relationships>`,
    [path]: `<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
      <resources>${mesh(1, "Main", 200)}${mesh(2, "Second", 120)}${mesh(3, "Third", 120)}</resources><build>
      <item objectid="1" transform="1 0 0 0 1 0 0 0 1 330 20 0"/>
      <item objectid="2" transform="1 0 0 0 1 0 0 0 1 550 45 0"/>
      <item objectid="3" transform="1 0 0 0 1 0 0 0 1 700 45 0"/>
      </build></model>`,
  };
  const encoder = new TextEncoder();
  const file = await writeArchive(new Map(Object.entries(files).map(([path, xml]) => [path, encoder.encode(xml)])));
  return new NativeBlob([await file.arrayBuffer()]);
}

test("a real worker packs only the unplaced group on a new plate, and the resulting 3MF reopens it", async () => {
  const model = new OpenModel("Fixture.3mf", await fixture());
  try {
    expect(await model.opened).toMatchObject({ status: "ready" });
    const scene = (await model.preview(from))?.result;
    if (scene?.status !== "ready") throw new Error("No placement scene");
    const arrangement = model.parts.placement.arrange(from, scene, new Set(), volume);
    if (arrangement?.status !== "ready") throw new Error("No arrangement");
    const result = await arrangement.run(() => true);
    expect(result?.unplaced.map(({ name }) => name)).toEqual(["Second", "Third"]);
    const group = result?.unplaced.map(({ part }) => part) ?? [];
    const signal = new AbortController().signal;
    const offers = await model.parts.overflow(from, group, [from], volume, signal);
    if (offers.status !== "ready") throw new Error(`Overflow ${offers.status}`);
    expect(offers.fresh.apply()).toBe("plate2");
    const document = model.editableSnapshot();
    expect(document).toBeDefined();
    const newParts = await model.items("plate2", 0);
    expect(newParts?.map(({ ref }) => ref)).toEqual(group);
    const written = await model.writeEditable();
    if (written.status !== "ready") throw new Error(`Save ${written.status}`);
    const reopened = new OpenModel("Saved.3mf", written.file);
    try {
      expect(await reopened.opened).toMatchObject({ status: "ready" });
      expect(reopened.plates.map(({ items }) => items)).toEqual([1, 2]);
      const restored = (await reopened.preview("plate2"))?.result;
      if (restored?.status !== "ready") throw new Error("No saved destination");
      expect(restored.occurrences.map(({ bounds }) => bounds[0])).toEqual([
        [0.5, 1, 0],
        [122.5, 1, 0],
      ]);
    } finally {
      reopened.close();
    }
    expect(model.command({ type: "undo" })).toBe(true);
    expect(model.plates.map(({ items }) => items)).toEqual([3]);
    expect(
      group.every((part) =>
        containsPart(
          {
            sourceNumber: 1,
            membership: model.parts.membership(from) ?? { added: [], excluded: [] },
          },
          part,
        ),
      ),
    ).toBe(true);
  } finally {
    model.close();
  }
});
