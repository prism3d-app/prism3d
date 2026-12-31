import { expect, test } from "@playwright/test";
import type { OpenModel } from "../../../apps/slicer/web/src/open/open-model";
import type * as Runtime from "../../../shared/web/src/runtime";
import { openStep } from "../../slicer-page";
import { userSession } from "../session";

const stl = Buffer.from(`solid Bracket
facet normal 0 0 1
outer loop
vertex 0 0 0
vertex 5 0 0
vertex 0 5 0
endloop
endfacet
endsolid Bracket
`);

test("the published Slicer worker writes a document the app can reopen as editable 3MF", async ({ page }) => {
  await userSession(page);
  await page.goto("/workspace/slicer");
  await page.getByLabel("Device file").setInputFiles({ name: "Bracket.stl", mimeType: "model/stl", buffer: stl });
  await expect(page.getByRole("button", { name: "Add plate" })).toBeVisible();
  const saved = await page.evaluate(async () => {
    const specifier = "@prism3d/shared/runtime";
    const { runtimeFor }: typeof Runtime = await import(specifier);
    const { openWork } = runtimeFor(document);
    const model = openWork.sessions.find(({ address }) => address === "/workspace/slicer") as OpenModel | undefined;
    if (!model) throw new Error("Missing Slicer session");
    model.command({ type: "insert-plate", index: 0 });
    model.command({ type: "rename-plate", plate: "plate2", name: "Empty fixture plate" });
    const saved = await model.writeEditable();
    if (saved.status !== "ready") throw new Error(JSON.stringify(saved));
    openWork.close(model);
    return [...new Uint8Array(await saved.file.arrayBuffer())];
  });
  await page.getByLabel("Device file").setInputFiles({
    name: "Edited.3mf",
    mimeType: "model/3mf",
    buffer: Buffer.from(saved),
  });
  await expect(page.getByRole("button", { name: "Plate 01 Empty fixture plate" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Add plate" })).toBeVisible();
  expect(
    await page.evaluate(async () => {
      const specifier = "@prism3d/shared/runtime";
      const { runtimeFor }: typeof Runtime = await import(specifier);
      const model = runtimeFor(document).openWork.sessions.find(({ name }) => name === "Edited.3mf") as OpenModel;
      return { plates: model.plates.map(({ id, items }) => ({ id, items })), history: model.history };
    }),
  ).toEqual({
    plates: [
      { id: "plate2", items: 0 },
      { id: "plate1", items: 1 },
    ],
    history: { undo: false, redo: false, discard: false },
  });
});

test("the published worker converts a reviewed STEP and reopens the printable solid", async ({ page }) => {
  await userSession(page);
  await page.goto("/workspace/slicer");
  await openStep(page);
  const saved = await page.evaluate(async () => {
    const specifier = "@prism3d/shared/runtime";
    const { runtimeFor }: typeof Runtime = await import(specifier);
    const { openWork } = runtimeFor(document);
    const model = openWork.sessions.find(({ name }) => name === "Pyramid.step") as OpenModel | undefined;
    if (!model) throw new Error("Missing STEP session");
    const review = await model.writeEditable();
    if (review.status !== "review" || !review.confirm || "file" in review) throw new Error(JSON.stringify(review));
    const converted = await review.confirm();
    if (converted.status !== "converted") throw new Error(JSON.stringify(converted));
    openWork.close(model);
    return [...new Uint8Array(await converted.file.arrayBuffer())];
  });
  const file = Buffer.from(saved);
  await page.getByLabel("Device file").setInputFiles({ name: "Pyramid.3mf", mimeType: "model/3mf", buffer: file });
  const parts = page.getByRole("list", { name: "Parts on plate 01" });
  await expect(parts.getByText("Pyramid", { exact: true })).toBeVisible();
  await expect(parts.getByRole("listitem")).toHaveCount(1);
});
