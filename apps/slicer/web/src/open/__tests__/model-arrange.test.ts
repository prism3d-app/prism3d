import { expect, test } from "bun:test";
import { Blob as NativeBlob } from "node:buffer";
import type { Bounds } from "@prism3d/shared/viewport";
import { referenceVolume } from "../../physical-target/reference-volume";
import type { ArrangeProposal } from "../arrange-projection";
import { EditorDocument } from "../editor-document";
import { ModelPlacement, type PlacementScene } from "../model-placement";
import { OpenModel } from "../open-model";
import { partKey } from "../part-placements";

const part = { source: 0, plate: 1, index: 0 };
const bounds: Bounds = [
  [0, 0, 0],
  [10, 10, 0],
];
const volume = referenceVolume.volume;

function editor(read: (keys: readonly string[]) => Promise<ArrangeProposal | undefined>) {
  const document = new EditorDocument(
    () => true,
    () => {},
  );
  document.open([{ number: 1, name: "Fixture" }]);
  const scene: PlacementScene = {
    status: "ready",
    area: bounds,
    bed: volume.outlineMm,
    bodies: [],
    occurrences: [{ part, bounds, start: 0, end: 0, name: "Bracket" }],
  };
  const placement = new ModelPlacement(document, undefined, undefined, (_plate, keys) => read(keys));
  const plate = document.read("plate1");
  if (!plate) throw new Error("Missing plate");
  placement.observe(scene, plate.id, plate.membership);
  return { document, arrange: () => placement.arrange("plate1", scene, new Set(), volume) };
}

const proposal: ArrangeProposal = { arranged: 1, unplaced: [], edits: [{ part, deltaMm: [5, 6] }] };

test.each(["lock after request", "change selection", "reply for an unselected occurrence"] as const)(
  "does not apply an arrangement when we %s",
  async (change) => {
    const reply = Promise.withResolvers<ArrangeProposal>();
    const { arrange, document } = editor((requested) => {
      expect(requested).toEqual([partKey(part)]);
      return reply.promise;
    });
    const stage = arrange();
    if (stage?.status !== "ready") throw new Error("No Arrange session");
    const pending = stage.run(() => change !== "change selection");
    if (change === "lock after request") document.setPartLock("plate1", [part], true);
    if (change === "reply for an unselected occurrence")
      reply.resolve({ ...proposal, edits: [{ part: { ...part, index: 1 }, deltaMm: [5, 6] }] });
    else reply.resolve(proposal);
    expect(await pending).toBeUndefined();
    expect(document.read("plate1")?.membership.placements).toBeUndefined();
  },
);

test("real worker arrangement survives writing and reopening the full editable 3MF", async () => {
  const file = new NativeBlob([
    "solid Part\nfacet normal 0 0 1\nouter loop\nvertex 80 60 0\nvertex 88 60 0\nvertex 80 66 0\nendloop\nendfacet\nendsolid",
  ]);
  const model = new OpenModel("Part.stl", file);
  try {
    expect(await model.opened).toMatchObject({ status: "ready" });
    const preview = (await model.preview("plate1"))?.result;
    if (preview?.status !== "ready") throw new Error("No geometry to arrange");
    const stage = model.parts.placement.arrange("plate1", preview, new Set(), volume);
    if (stage?.status !== "ready") throw new Error("No Arrange session");
    expect(await stage.run(() => true)).toMatchObject({
      arranged: 1,
      edits: [{ deltaMm: [-79.5, -59] }],
      unplaced: [],
    });
    const written = await model.writeEditable();
    if (written.status !== "ready") throw new Error(`Could not write arrangement: ${written.status}`);
    const reopened = new OpenModel("Arranged.3mf", written.file);
    try {
      expect(await reopened.opened).toMatchObject({ status: "ready" });
      const restored = (await reopened.preview("plate1"))?.result;
      expect(restored).toMatchObject({
        occurrences: [
          {
            bounds: [
              [0.5, 1, 0],
              [8.5, 7, 0],
            ],
          },
        ],
      });
      expect(reopened.plates).toHaveLength(1);
    } finally {
      reopened.close();
    }
  } finally {
    model.close();
  }
});
