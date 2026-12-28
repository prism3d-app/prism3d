import { expect, type Page, test } from "@playwright/test";
import type { Design } from "../../../apps/cad/web/src/design/design";
import { writePackage } from "../../../apps/cad/web/src/package/package";
import { capture, fixedWorkshop } from "../../visual";

fixedWorkshop();

const elements = "apps/cad/web/src/elements";
const shared = ["shared/web/action.css", "shared/web/document.css"];
const page = [`${elements}/page/page.ts`, `${elements}/page/page.css`, ...shared];
const start = [`${elements}/start/start.ts`, `${elements}/start/start.css`, ...shared];
const editor = [`${elements}/editor/editor.ts`, `${elements}/editor/editor.css`, ...shared];

const sized: Design = {
  units: "mm",
  parameters: [
    { id: "p_wall", name: "wall", kind: "length", value: "2 mm", note: "" },
    { id: "p_depth", name: "depth", kind: "length", value: "wall * 12", note: "Inside" },
  ],
  steps: [],
  bodies: [],
};

async function open(page: Page) {
  await page.route("**/api/session/permissions", (route) =>
    route.fulfill({ json: { role: "member", profile: "maker", version: 1, printer_ids: null } }),
  );
  await page.goto("/workspace/cad");
  await expect(page.getByRole("heading", { level: 1, name: "CAD" })).toBeVisible();
}

test("capture where a design starts", async ({ page: visit }, info) => {
  await open(visit);
  await capture(visit, info, "cad", {
    title: { locator: visit.getByRole("heading", { level: 1 }), sources: [...page, ...start] },
    card: { locator: visit.getByRole("region", { name: "Start a design" }), sources: start },
    blank: { locator: visit.getByRole("button", { name: "Blank design" }), sources: start },
    device: { locator: visit.getByRole("button", { name: "From this device" }), sources: start },
    library: { locator: visit.getByRole("link", { name: "Go to Library" }), sources: page },
  });
});

test("capture an open design", async ({ page: visit }, info) => {
  const file = await writePackage({ design: sized });
  if (!file) throw new Error("The design is too large");
  await open(visit);
  const input = visit.getByLabel("CAD design");
  const view = visit.getByRole("region", { name: "Design", exact: true });
  // CAD asks for a wider screen on a phone, so there is nothing to open a file with.
  if (await input.count()) {
    await input.setInputFiles({
      name: "Sensor case.cad",
      mimeType: "application/zip",
      buffer: Buffer.from(await file.arrayBuffer()),
    });
    await expect(view).toHaveAttribute("aria-busy", "false");
  }
  await capture(visit, info, "cad-design", {
    toolbar: { locator: visit.getByRole("toolbar", { name: "Tools" }), sources: editor },
    steps: {
      locator: visit.getByRole("complementary", { name: "Steps" }),
      sources: [`${elements}/editor/panel.ts`, ...editor],
    },
    view: { locator: view, sources: editor },
    close: { locator: visit.getByRole("button", { name: "Open…" }), sources: editor },
  });
});
