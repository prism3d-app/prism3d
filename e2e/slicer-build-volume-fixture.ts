import type { Page, Route } from "@playwright/test";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import type { Profile } from "../apps/slicer/web/src/server/wire";
import { isRecord } from "../shared/web/src/cad/shape";

export const stockProfile: Profile = {
  server: "orca_slicer",
  version: `2.5.5+${"a".repeat(64)}`,
  preview: "orca_u1_deposition",
  target: { maker: "other", model: "Snapmaker U1", nozzle_microns: 400 },
  settings: {
    slicer: "orca_slicer",
    profiles: {
      printer: "Snapmaker U1 (0.4 nozzle)",
      process: "0.20 Standard @Snapmaker U1 (0.4 nozzle)",
      filaments: ["Generic PLA @U1 0.4 nozzle"],
      overrides: {},
    },
  },
};
const otherProfile: Profile = {
  server: "bambu_studio",
  version: "2.5.0",
  preview: null,
  target: { maker: "bambu_lab", model: "Bambu Lab A1 mini", nozzle_microns: 400 },
  settings: {
    slicer: "bambu_studio",
    profiles: {
      printer: "Bambu Lab A1 mini 0.4 nozzle",
      process: "0.20mm Standard @BBL A1M",
      filaments: ["Generic PLA"],
      overrides: {},
    },
  },
};

function tetrahedron(id: number, name: string, height: number) {
  return `<object id="${id}" name="${name}" type="model"><mesh><vertices>
    <vertex x="0" y="0" z="0"/><vertex x="10" y="0" z="0"/>
    <vertex x="0" y="10" z="0"/><vertex x="0" y="0" z="${height}"/>
    </vertices><triangles><triangle v1="0" v2="2" v3="1"/><triangle v1="0" v2="1" v3="3"/>
    <triangle v1="0" v2="3" v3="2"/><triangle v1="1" v2="2" v3="3"/></triangles></mesh></object>`;
}

const translate = (x: number, y: number) => `1 0 0 0 1 0 0 0 1 ${x} ${y} 0`;
const item = (id: number, x: number, y: number) => `<item objectid="${id}" transform="${translate(x, y)}"/>`;

export function buildVolumeFile() {
  const path = "3D/3dmodel.model";
  const resources = `${tetrahedron(1, "Inside spacer", 10)}${tetrahedron(2, "Edge wedge", 10)}
    ${tetrahedron(3, "Tall wedge", 290)}<object id="4" name="Offset assembly" type="model"><components>
    <component objectid="1"/><component objectid="1" transform="${translate(280, 0)}"/></components></object>`;
  // The source's 300 mm layout is only for the import grid, not the U1 reference.
  // Plate 02 starts at (360, 0), so its wedge touches X=270.5 in plate-local coordinates.
  // Plate 03 starts at (0, -360), with only vertical overflow.
  const items = item(4, 10, 10) + item(1, 10, 35) + item(2, 620.5, 10) + item(3, 10, -350);
  const plate = (number: number, objects: readonly number[]) =>
    `<plate><metadata key="plater_id" value="${number}"/>${objects
      .map(
        (id) => `<model_instance><metadata key="object_id" value="${id}"/>
      <metadata key="instance_id" value="0"/></model_instance>`,
      )
      .join("")}</plate>`;
  const buffer = Buffer.from(
    zipSync({
      "[Content_Types].xml": strToU8(`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>`),
      "_rels/.rels": strToU8(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="model" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" Target="/${path}"/></Relationships>`),
      [path]: strToU8(`<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" unit="millimeter">
      <resources>${resources}</resources><build>${items}</build></model>`),
      "Metadata/model_settings.config": strToU8(`<config>${plate(1, [4, 1])}${plate(2, [2])}${plate(3, [3])}</config>`),
      "Metadata/project_settings.config": strToU8(
        JSON.stringify({ printable_area: ["0x0", "300x0", "300x300", "0x300"] }),
      ),
    }),
  );
  return { name: "Volume check.3mf", mimeType: "model/3mf", buffer };
}

function submittedPlan(form: FormData) {
  const metadata = form.get("plan");
  if (typeof metadata !== "string") throw new Error("Missing slice plan");
  const plan: unknown = JSON.parse(metadata);
  if (!isRecord(plan) || !isRecord(plan["request"]) || !Array.isArray(plan["plates"])) {
    throw new Error("Invalid slice plan");
  }
  const id = plan["request"]["id"];
  const [plate]: readonly unknown[] = plan["plates"];
  if (typeof id !== "string" || !isRecord(plate) || typeof plate["id"] !== "string") {
    throw new Error("Missing slice job or plate ID");
  }
  return { id, plan, plate: plate["id"] };
}

async function submission(route: Route) {
  const request = route.request();
  const body = request.postDataBuffer();
  const contentType = request.headers()["content-type"];
  if (!body || !contentType) throw new Error("Expected a multipart slice submission");
  const form = await new Response(new Uint8Array(body), { headers: { "content-type": contentType } }).formData();
  const address = submittedPlan(form);
  const file = form.get(address.plate);
  if (!(file instanceof Blob)) throw new Error("Missing prepared plate");
  const model = unzipSync(new Uint8Array(await file.arrayBuffer()))["3D/3dmodel.model"];
  if (!model) throw new Error("Missing prepared 3MF model");
  return { ...address, fields: [...form.keys()], model: strFromU8(model) };
}

export async function interceptBuildVolumeJobs(page: Page) {
  const submissions: Awaited<ReturnType<typeof submission>>[] = [];
  await page.route("**/api/slicer/profiles", (route) => route.fulfill({ json: [stockProfile, otherProfile] }));
  const jobs = "/api/slicer/jobs";
  await page.route(
    (url) => url.pathname === jobs || url.pathname.startsWith(`${jobs}/`),
    async (route) => {
      const request = route.request();
      if (request.method() !== "POST" || new URL(request.url()).pathname !== jobs) {
        return route.fulfill({ status: 404 });
      }
      const sent = await submission(route);
      submissions.push(sent);
      await route.fulfill({
        json: {
          request: { id: sent.id },
          attempt: "28b3e739-0500-4c58-adb5-79e6a128a469",
          server: stockProfile.server,
          version: stockProfile.version,
          plates: [
            {
              id: sent.plate,
              state: { sliced: { size: 1, checksum: Array(32).fill(0), summary: { format: "gcode", messages: [] } } },
            },
          ],
        },
      });
    },
  );
  return submissions;
}
