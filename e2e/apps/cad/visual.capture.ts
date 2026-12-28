import { expect, type Page, test } from "@playwright/test";
import { capture, fixedWorkshop } from "../../visual";
import { userSession } from "../session";

fixedWorkshop();

const elements = "apps/cad/web/src/elements";
const shared = ["shared/web/action.css", "shared/web/document.css"];
const page = [`${elements}/page/page.ts`, `${elements}/page/page.css`, ...shared];
const start = [`${elements}/start/start.ts`, `${elements}/start/start.css`, ...shared];
const editor = [`${elements}/editor/editor.ts`, `${elements}/editor/editor.css`, ...shared];

async function open(page: Page) {
  await userSession(page);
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
  await open(visit);
  const blank = visit.getByRole("button", { name: "Blank design" });
  const view = visit.getByRole("region", { name: "Design", exact: true });
  // CAD asks for a wider screen on a phone, so there is no design to open.
  if (await blank.isVisible()) {
    await blank.click();
    await expect(view).toHaveAttribute("aria-busy", "false");
  }
  await capture(visit, info, "cad-design", {
    toolbar: { locator: visit.getByRole("toolbar", { name: "Tools" }), sources: editor },
    steps: {
      locator: visit.getByRole("complementary", { name: "Steps" }),
      sources: [`${elements}/editor/panel.ts`, `${elements}/editor/bodies.ts`, ...editor],
    },
    view: { locator: view, sources: editor },
    close: { locator: visit.getByRole("button", { name: "Open…" }), sources: editor },
  });
});
