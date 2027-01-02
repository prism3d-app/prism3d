import { ArchiveError } from "@prism3d/shared/archive";
import { type Audit, auditThreeMf, type WriteLoss } from "./editable-audit";
import { hasMaterialHeader } from "./prepare-stl";
import type { PartSource } from "./source-parts";

const maxLosses = 256;
const order = (a: string, b: string) => (a < b ? -1 : Number(a > b));

export function lossReport() {
  const rows = new Map<string, WriteLoss>();
  let blocked = false;
  const record = (source: string, path: string, detail: string) => {
    const row = { source: source.slice(0, 4096), path, detail: detail.slice(0, 4096) };
    const key = JSON.stringify(row);
    if (rows.size >= maxLosses && !rows.has(key)) throw new ArchiveError("too-large");
    rows.set(key, row);
  };
  const source = (name: string) => (path: string, detail: string) => {
    blocked = true;
    record(name, path, detail);
  };
  return {
    review() {
      if (!rows.size) return;
      const losses = Array.from(rows.values()).sort(
        (a, b) => order(a.source, b.source) || order(a.path, b.path) || order(a.detail, b.detail),
      );
      return { status: "review", canSave: !blocked, losses } as const;
    },
    source,
    audit: (name: string) => ({
      block: source(name),
      omit: (path: string, detail: string) => record(name, path, detail),
    }),
  };
}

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
