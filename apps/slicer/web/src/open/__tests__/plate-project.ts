import { Blob as NativeBlob } from "node:buffer";
import { writeArchive } from "@prism3d/shared/archive";

export function mesh(id: number, paint: string) {
  return `<object id="${id}"><mesh><vertices><vertex x="0" y="0" z="0"/>
    <vertex x="3" y="0" z="0"/><vertex x="0" y="2" z="1"/></vertices>
    <triangles><triangle v1="2" v2="0" v3="1" ${paint}/></triangles></mesh></object>`;
}

export function plate(number: number, instances: readonly number[]) {
  const rows = instances.map(
    (index) => `<model_instance><metadata key="object_id" value="7"/>
    <metadata key="instance_id" value="${index}"/></model_instance>`,
  );
  return `<plate><metadata key="plater_id" value="${number}"/>${rows.join("")}</plate>`;
}

export async function plateProject(resources: string, table: string, extra: Record<string, string> = {}) {
  const parts = {
    "[Content_Types].xml": `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>`,
    "_rels/.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="root" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" Target="/3D/a.model"/></Relationships>`,
    "3D/a.model": `<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
      <resources>${resources}</resources>
      <build><item objectid="7"/><item objectid="7" transform="0 1 0 2 0 0 0 0 1 250 20 4"/>
      <item objectid="7" transform="1 0 0 0 1 0 0 0 1 300 20 0"/></build></model>`,
    "Metadata/project_settings.config": JSON.stringify({
      printable_area: ["0x0", "200x0", "200x100", "0x100"],
      start_gcode: "not executable",
    }),
    "Metadata/model_settings.config": `<config>${table}${plate(2, [1, 2])}${plate(1, [0])}</config>`,
    ...extra,
  };
  const file = await writeArchive(
    new Map(Object.entries(parts).map(([path, text]) => [path, new TextEncoder().encode(text)])),
  );
  return new NativeBlob([await file.arrayBuffer()]);
}
