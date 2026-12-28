import { expect, type Page } from "@playwright/test";
import type { ChooseFiles } from "../../shared/web/src/library";
import { type ContractHost, test } from "./fixture";

async function mount({ open, page }: ContractHost, choice: ChooseFiles) {
  await open();
  const events = await page.evaluateHandle(
    async (choice) => ({ list: await window.contractHost.mountFileChooser(choice) }),
    choice,
  );
  return () => events.evaluate(({ list }) => list);
}

const button = (page: Page, name: string | RegExp) => page.getByRole("button", { name });

test("choosing a project and then a file gives the page that exact revision", async ({ host }) => {
  const { page } = host;
  const events = await mount(host, { extensions: ["cad"], noun: "CAD design" });
  await button(page, "Weather station").click();
  await expect(page.getByRole("heading", { name: "Weather station" })).toBeVisible();
  await button(page, /^Sensor case\.cad\s+Revision 2/).click();
  expect(await events()).toEqual([
    {
      projectId: "station",
      projectTitle: "Weather station",
      fileId: "design-1",
      revisionId: "revision-2",
      revision: 2,
      fileName: "Sensor case.cad",
    },
  ]);
});

test("a Library without a file of that type says so, and Cancel tells the page", async ({ host }) => {
  const { page } = host;
  const events = await mount(host, { extensions: ["stl"], noun: "mesh" });
  await expect(page.getByRole("status")).toContainText("No projects in Library contain a mesh yet.");
  await button(page, "Cancel").click();
  expect(await events()).toEqual(["cancel"]);
});

test("an extension set and full history can select an earlier revision", async ({ host }) => {
  const { page } = host;
  const events = await mount(host, {
    extensions: ["3mf", "stl", "step", "stp", "cad"],
    noun: "Slicer model",
    history: true,
  });
  await button(page, "Weather station").click();
  await expect(button(page, /^Sensor case\.cad\s+Revision 2/)).toBeVisible();
  await button(page, /^Sensor case\.cad\s+Revision 1/).click();
  expect(await events()).toEqual([
    {
      projectId: "station",
      projectTitle: "Weather station",
      fileId: "design-1",
      revisionId: "revision-1",
      revision: 1,
      fileName: "Sensor case.cad",
    },
  ]);
});
