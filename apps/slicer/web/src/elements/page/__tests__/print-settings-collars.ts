import { writeArchive } from "@prism3d/shared/archive";

// Two named build occurrences of the same 10 × 8 × 3 mm calibration box.
// Neither a mesh handle nor a resource ID identifies the wall override.
export function collars(foreign = false) {
  const vertices = [0, 3].flatMap((z) =>
    [
      [0, 0],
      [10, 0],
      [10, 8],
      [0, 8],
    ].map(([x, y]) => `<vertex x="${x}" y="${y}" z="${z}"/>`),
  );
  const faces = ["0321", "4567", "0154", "1265", "2376", "3047"].flatMap(([a, b, c, d]) => [
    `<triangle v1="${a}" v2="${b}" v3="${c}"/>`,
    `<triangle v1="${a}" v2="${c}" v3="${d}"/>`,
  ]);
  const parts = {
    ...(foreign && {
      "Metadata/project_settings.config": JSON.stringify({
        wall_loops: "3",
        outer_wall_line_width: "0.42",
        scarf_joint_seam: "contour",
      }),
      "Metadata/model_settings.config": `<config>
        <object id="2"><metadata key="name" value="Collar 1"/><metadata key="wall_loops" value="4"/></object>
        <plate><metadata key="plater_id" value="1"/><metadata key="wall_loops" value="5"/>
        <model_instance><metadata key="object_id" value="2"/><metadata key="instance_id" value="0"/></model_instance>
        <model_instance><metadata key="object_id" value="3"/><metadata key="instance_id" value="0"/></model_instance>
        </plate></config>`,
    }),
    "[Content_Types].xml": `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>`,
    "_rels/.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="model" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" Target="/3D/box.model"/></Relationships>`,
    "3D/box.model": `<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" unit="millimeter">
      ${foreign ? '<metadata name="Application">PrusaSlicer-2.9.2</metadata>' : ""}
      <resources>
        <object id="1"><mesh><vertices>${vertices.join("")}</vertices><triangles>${faces.join("")}</triangles></mesh></object>
        <object id="2" name="Collar 1"><components><component objectid="1"/></components></object>
        <object id="3" name="Collar 2"><components><component objectid="1"/></components></object>
      </resources>
      <build>
        <item objectid="2" transform="1 0 0 0 1 0 0 0 1 33 27 0"/>
        <item objectid="3" transform="1 0 0 0 1 0 0 0 1 53 47 0"/>
      </build></model>`,
  };
  return writeArchive(new Map(Object.entries(parts).map(([path, text]) => [path, new TextEncoder().encode(text)])));
}
