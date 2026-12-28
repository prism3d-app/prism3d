import { expect, type Page } from "@playwright/test";
import { type ContractHost, test } from "./fixture";

async function mount({ open, page }: ContractHost, extension: string, noun: string) {
  await open();
  const events = await page.evaluateHandle(
    async ([extension, noun]) => ({ list: await window.contractHost.mountFileChooser(extension, noun) }),
    [extension, noun] as const,
  );
  return () => events.evaluate(({ list }) => list);
}

const button = (page: Page, name: string | RegExp) => page.getByRole("button", { name });

test("choosing a project and then a file gives the page that exact revision", async ({ host }) => {
  const { page } = host;
  const events = await mount(host, "cad", "CAD design");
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
  const events = await mount(host, "stl", "mesh");
  await expect(page.getByRole("status")).toContainText("No projects in Library contain a mesh yet.");
  await button(page, "Cancel").click();
  expect(await events()).toEqual(["cancel"]);
});
