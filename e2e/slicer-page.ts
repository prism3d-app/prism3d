import { expect, type Page } from "@playwright/test";
import type { ViewportView } from "../shared/web/src/viewport/surface";

// A faceted tetrahedron. No second CAD engine or test-only API is needed to make the input.
const pyramid = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('Four faces'),'2;1');
FILE_NAME('Pyramid.step','2026-01-01T00:00:00',('Maker'),('Workshop'),'','','');
FILE_SCHEMA(('AUTOMOTIVE_DESIGN'));
ENDSEC;
DATA;
#1=APPLICATION_CONTEXT('automotive design');
#2=PRODUCT_CONTEXT('',#1,'mechanical');
#3=PRODUCT('Pyramid','Pyramid','',(#2));
#4=PRODUCT_DEFINITION_FORMATION('','',#3);
#5=PRODUCT_DEFINITION_CONTEXT('part definition',#1,'design');
#6=PRODUCT_DEFINITION('design','',#4,#5);
#7=PRODUCT_DEFINITION_SHAPE('','',#6);
#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=FACETED_BREP_SHAPE_REPRESENTATION('',(#10),#30);
#10=FACETED_BREP('Pyramid',#11);
#11=CLOSED_SHELL('',(#12,#13,#14,#15));
#12=FACE_SURFACE('',(#16),#34,.T.);
#13=FACE_SURFACE('',(#17),#35,.T.);
#14=FACE_SURFACE('',(#18),#36,.T.);
#15=FACE_SURFACE('',(#19),#37,.T.);
#16=FACE_OUTER_BOUND('',#20,.T.);
#17=FACE_OUTER_BOUND('',#21,.T.);
#18=FACE_OUTER_BOUND('',#22,.T.);
#19=FACE_OUTER_BOUND('',#23,.T.);
#20=POLY_LOOP('',(#24,#26,#25));
#21=POLY_LOOP('',(#24,#25,#27));
#22=POLY_LOOP('',(#25,#26,#27));
#23=POLY_LOOP('',(#26,#24,#27));
#24=CARTESIAN_POINT('',(0.,0.,0.));
#25=CARTESIAN_POINT('',(10.,0.,0.));
#26=CARTESIAN_POINT('',(0.,10.,0.));
#27=CARTESIAN_POINT('',(0.,0.,10.));
#30=(GEOMETRIC_REPRESENTATION_CONTEXT(3) GLOBAL_UNIT_ASSIGNED_CONTEXT((#31,#32,#33)) REPRESENTATION_CONTEXT('','3D'));
#31=(LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT(.MILLI.,.METRE.));
#32=(NAMED_UNIT(*) PLANE_ANGLE_UNIT() SI_UNIT($,.RADIAN.));
#33=(NAMED_UNIT(*) SI_UNIT($,.STERADIAN.) SOLID_ANGLE_UNIT());
#34=PLANE('',#38);
#35=PLANE('',#39);
#36=PLANE('',#40);
#37=PLANE('',#41);
#38=AXIS2_PLACEMENT_3D('',#24,#42,#46);
#39=AXIS2_PLACEMENT_3D('',#24,#43,#46);
#40=AXIS2_PLACEMENT_3D('',#25,#44,#47);
#41=AXIS2_PLACEMENT_3D('',#24,#45,#48);
#42=DIRECTION('',(0.,0.,-1.));
#43=DIRECTION('',(0.,-1.,0.));
#44=DIRECTION('',(1.,1.,1.));
#45=DIRECTION('',(-1.,0.,0.));
#46=DIRECTION('',(1.,0.,0.));
#47=DIRECTION('',(-1.,1.,0.));
#48=DIRECTION('',(0.,1.,0.));
ENDSEC;
END-ISO-10303-21;`;

export async function openStep(page: Page) {
  const opened = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "From this device" }).click();
  const loaded = page.context().waitForEvent("response", (response) => response.url().endsWith(".wasm"));
  await (await opened).setFiles({ name: "Pyramid.step", mimeType: "model/step", buffer: Buffer.from(pyramid) });
  const kernel = await loaded;
  expect([kernel.status(), kernel.headers()["content-type"]]).toEqual([200, "application/wasm"]);
  await page.getByRole("button", { name: "Plates & parts" }).press("Enter");
  const parts = page.getByRole("list", { name: "Parts on plate 01" });
  await expect(parts.getByText("Pyramid", { exact: true })).toBeVisible({ timeout: 15000 });
  await expect(parts.getByRole("listitem")).toHaveCount(1);
  return new URL(kernel.url()).pathname;
}

/** Used after opening a one-plate file in each packaged shell. */
export async function checkPlateHistory(page: Page) {
  await page.getByRole("button", { name: "Add plate" }).press("Enter");
  await expect(page.getByRole("button", { name: "Plate 02", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByText("Empty plate", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Undo", exact: true }).press("Enter");
  await expect(page.getByRole("button", { name: "Plate 02", exact: true })).toHaveCount(0);
  await expect(page.getByRole("list", { name: "Parts on plate 01" }).getByRole("listitem")).toHaveCount(1);
}

export async function checkPartHistory(page: Page) {
  const file = "Spacer.stl";
  await page.getByRole("button", { name: "Add plate" }).press("Enter");
  await page.getByRole("button", { name: "Add part" }).press("Enter");
  const picker = page.getByRole("dialog", { name: "Add part" }).getByLabel("Part file");
  await picker.setInputFiles({
    name: file,
    mimeType: "model/stl",
    buffer: Buffer.from(
      "solid part\nfacet normal 0 0 1\nouter loop\nvertex 1 1 0\nvertex 4 1 0\nvertex 1 5 0\nendloop\nendfacet\nendsolid",
    ),
  });
  await expect(page.getByRole("list", { name: "Parts on plate 02" }).getByText(file, { exact: true })).toBeVisible();
  const undo = page.getByRole("button", { name: "Undo", exact: true });
  await page.getByRole("button", { name: `Select ${file}`, exact: true }).press("Enter");
  await page
    .getByRole("group", { name: "Part placement" })
    .getByRole("button", { name: "Move", exact: true })
    .press("Enter");
  const position = page.getByRole("spinbutton", { name: "X position (millimetres)" });
  await position.fill("12.5");
  await position.press("Enter");
  const translation = () =>
    page.locator("viewport-view").evaluate((view: ViewportView) => view.bodies[0]?.transform?.[3][0] ?? 0);
  await expect.poll(translation).toBe(10);
  await undo.press("Enter");
  await expect.poll(translation).toBe(0);
  await page.getByRole("button", { name: "Done", exact: true }).press("Enter");
  await checkCopyHistory(page, file);
  await undo.press("Enter");
  await expect(page.getByText("Empty plate", { exact: true })).toBeVisible();
  await undo.press("Enter");
  await expect(page.getByRole("list", { name: "Parts on plate 01" }).getByRole("listitem")).toHaveCount(1);
}

async function checkCopyHistory(page: Page, file: string) {
  const duplicate = page.getByRole("button", { name: "Duplicate…", exact: true });
  await expect(duplicate).toBeEnabled();
  await duplicate.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Copy parts" });
  await expect(dialog.getByRole("spinbutton", { name: "Copies of each" })).toBeFocused();
  await dialog.getByRole("button", { name: "Copy", exact: true }).press("Enter");
  const copy = page.getByRole("button", { name: `Select ${file} (copy 1)`, exact: true });
  await expect(copy).toBeEnabled();
  await page.getByRole("button", { name: "Undo", exact: true }).press("Enter");
  await expect(copy).toHaveCount(0);
  await expect(page.getByRole("button", { name: `Select ${file}`, exact: true })).toBeEnabled();
}
