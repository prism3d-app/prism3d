import { type Audit, auditThreeMf } from "./editable-audit";
import { hasMaterialHeader } from "./prepare-stl";
import type { PartSource } from "./source-parts";

function auditWarning(warning: PartSource["model"]["warnings"][number], { block, omit }: Audit) {
  switch (warning.kind) {
    case "stl-attributes":
      return omit("", "STL facet attributes");
    case "step-lines":
      return omit("", "STEP curves and points");
    case "step":
      return omit("", `STEP open surfaces: ${warning.name ?? "unnamed"} (${warning.count})`);
    default:
      return block("path" in warning ? warning.path : "", JSON.stringify(warning));
  }
}

export async function auditSource(source: PartSource, audit: Audit) {
  const model = source.model;
  for (const warning of model.warnings) auditWarning(warning, audit);
  if (model.format === "3mf") await auditThreeMf(source, model.project, audit);
  if (model.format === "stl" && (await hasMaterialHeader(source.file))) audit.omit("", "STL material header");
  if (model.format === "step")
    audit.omit("", "Triangle meshes replace STEP solids; assembly structure and other exchange metadata are not saved");
  if (model.format === "cad") audit.omit("", "Triangle meshes replace CAD solids; design history is not saved");
}
